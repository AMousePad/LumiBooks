import { AsyncLocalStorage } from "node:async_hooks";
import { t as tr } from "../i18n";
import { clearSummaryShelf, editSummaryEntry, removeSummaryEntry } from "./shelf-actions";
import { loadPromptBreakdown } from "./prompt-breakdown";
import { getSummaryTransfer, runSummaryTransfer } from "./summary-transfer";
import { TIER_KINDS, HIGHER_TIERS, type HigherTier, type SummaryTier } from "../shared";
import { isExtraCategory, presetKeyFor, presetKeyPatch } from "../prompts/categories";
import { createHigherFromEntries, drainHigherBacklog } from "./pipeline";
import { ensureChatEntrySettings, forgetChatEntrySettings } from "./entry-settings";
import { contextIsFull, releaseContextRelief, relieveContext, rememberContextStats, takeContextStats, type ContextStats } from "./context-relief";
import { selectedChapterRuns } from "./coverage";
import { clearCodexStaleFlags } from "./codex/store";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import type { InterceptorResultDTO, LlmMessageDTO } from "lumiverse-spindle-types";
import type { FrontendToBackend } from "../types";
import { mergeProfilePatch } from "../profile-patch";
import { CACHE_BREAKING_ACTIONS, cacheFriendlyFileLocked, CODEX_ENTRY_EXTENSION_KEY, EXTENSION_KEY, enterCacheFriendly, leaveCacheFriendly, makeDefaultProfile, normalizeProfile, normalizeCustomPreset } from "../shared";
import {
  debug,
  describeError,
  ensureUserFolders,
  error,
  info,
  send,
  warn,
} from "./runtime";
import { chatScope, syncScopeVisibility } from "./scope";
import { SCOPE_MODES, type ScopeMode } from "../shared";
import { loadSettings, mutateSettings, patchSettings } from "./storage";
import {
  codexGated,
  completeLessonCourse,
  effectiveProfile,
  ensureLessons,
  patchLessonCourse,
  registerLessonsAnomalyCallback,
  resetLessonCourse,
  skipCourseSeal,
} from "./lessons";
import {
  applySummaryActivation,
  ensureBookForChat,
  listLmbEntries,
  invalidateBookCache,
  findChatIdForBook,
  findCachedChatIdForBook,
  invalidateAllBookCacheEntriesForBook,
  followChatName,
  reassertChatBinding,
  registerBookAnomalyCallback,
} from "./world-book";
import { buildInjection, registerInjectionAnomalyCallback } from "./injection";
import {
  abortBusy,
  acceptPreview,
  cleanupGhostsAfterModeOff, promoteGhostChapters,
  createArcFromChapters,
  maybeRunArcCheck,
  createChapterAuto,
  createChapterFromRange,
  createVolumeFromArcs,
  drainArcBacklog,
  drainChapterBacklog,
  drainGhostBacklog,
  dropPendingPreview,
  extraContextActive,
  dryRunArc,
  dryRunChapter,
  dryRunVolume,
  getBusy,
  clearLastFailure,
  getLastFailure,
  maybeRunPipeline,
  patchPendingPreview,
  recordFreedGhostNumber,
  registerPipelineCallbacks,
  resumeSummaryBinding,
  setBusy,
  setStreamWatcher,
} from "./pipeline";
import { clearBusy } from "./pipeline";
import { buildCoverage, countCompressibleEligible, resyncVisibility, syncHiddenForCoveredMessages, unhideCoveredMessages } from "./coverage";
import {
  dryRunCodex,
  getCodexRevision,
  invalidateCodexInjectionCache,
  invalidateCodexTokenCounts,
  maybeRunCodex,
  publishCodexPool,
  rebuildCodex,
  rebuildCodexFiles,
  refreshCodexFiles,
  registerCodexCallbacks,
  runCodexNow, acceptHistoryEdits,
  runCodexTidy,
  setCodexFileState,
} from "./codex/index";
import { adoptCodexFrom, codexPresence, deleteCodex, loadCodex, loadCursor, readCodexFilesRaw, saveCodexFile, saveCursor, withCursorLock, refreshCodexExclusions } from "./codex/store";
import { applyCodexBackup, buildCodexBackup, clearCodexUndo, parseCodexBackup, readCodexUndo, snapshotCodexForUndo } from "./codex/backup";
import { codexActivationCuts, readEntryMeta, registerCodexCutWarning, retireCodexChat, syncCodexEntries, wipeCodexEntries } from "./codex/sync";
import { createCodexCutWarning } from "./codex/cut-warnings";
import { filedMessageChanged, lumiCacheAvailable, runCacheFriendlyWindow } from "./cache-friendly";
import { bumpCacheEpoch } from "./hooks";
import { repairCodexReferences, saveCodexEdit } from "./codex/repair";
import { registerLumiAgentCodex } from "./codex/lumiagent";
import { applyLessonDelivery } from "./lessons";
import { shortErrorText } from "./pipeline";
import { CODEX_FILE_KEYS, checkIntegrity, isCodexFileKey, validateCodexFile } from "./codex/schema";
import { registerForkAnomalyCallback } from "./fork";
import { captureDiagnosticSnapshot, clearDiagnostics, exportDiagnostics, recordFrontendAction, recordDiagnostic, recordUiDiagnostics } from "./diagnostics";
import { rebaseRoot, rebuildRoot, detachRoot } from "./rebase";
import { invalidateConnectionsCache } from "./summarizer";
import { invalidateRegexCache, listRegexScriptsPage, missingScriptIds } from "./regex";
import { publishCodexWiped, registerHookEndpoints } from "./hooks";
import { buildTransfer, importTransfer } from "./migration";
import { buildState } from "./state";
import { summaryRuns } from "./binding";
import { parseStmbPresetExport } from "./presets";

if (!spindle.host?.capabilities["account-scoped-rpc-pool-v1"]) throw new Error("LumiBooks requires account-scoped Shared RPC. Update Lumiverse.");

async function notify(
  userId: string,
  tone: "success" | "info" | "warn" | "error",
  text: string,
  automation = false,
): Promise<void> {
  try {
    if (automation && tone !== "error") {
      const settings = await loadSettings(userId).catch(() => null);
      if (settings && !settings.showAutomationToasts) return;
    }
    // One toast system only: the frontend's styled stack. Doubling up with
    // the host's toast rendered the same message twice in the same corner.
    // Errors are additionally logged server-side so they survive even if no
    // frontend is listening.
    if (tone === "error") error(`toast(error): ${text}`);
    send({ type: "toast", tone, text }, userId);
  } catch (err) {
    warn(`toast delivery failed: ${describeError(err)}`);
  }
}

const PUSH_DEBOUNCE_MS = 30;
const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingPushChatIds = new Map<string, string | null>();
const pendingPushResolvers = new Map<string, Array<() => void>>();

const profileSaveAcks = new Map<string, Map<string, number>>();
const BOOT_ID = crypto.randomUUID();

async function doPushState(userId: string, chatId?: string | null): Promise<void> {
  // Read before the state is built, so the settings in it are at least as new as the save it confirms.
  const saveAcks = { boot: BOOT_ID, sessions: Object.fromEntries(profileSaveAcks.get(userId) ?? []) };
  try {
    if (chatId) {
      const active = await spindle.chats.getActive(userId).catch(() => null);
      if (active && active.id !== chatId) return;
    }
    const state = await buildState(userId, chatId);
    if (chatId) {
      const active = await spindle.chats.getActive(userId).catch(() => null);
      if (active && active.id !== chatId) return;
    }
    send({ type: "state", state: { ...state, profileSaveAcks: saveAcks } }, userId);
    if (state.activeChatId) {
      const status = getSummaryTransfer(userId, state.activeChatId);
      if (status) send({ type: "summary_transfer_status", status }, userId);
    }
  } catch (err) {
    error(`pushState failed: ${describeError(err)}`);
    send({ type: "state_error", text: tr("backend.index.doPushState.lumiBooksStateRefreshFailed", { describeError: describeError(err) }) }, userId);
  }
}

function pushState(userId: string, chatId?: string | null): Promise<void> {
  pendingPushChatIds.set(userId, chatId ?? null);
  const prev = pushTimers.get(userId);
  if (prev) clearTimeout(prev);
  return new Promise((resolve) => {
    const resolvers = pendingPushResolvers.get(userId) ?? [];
    resolvers.push(resolve);
    pendingPushResolvers.set(userId, resolvers);
    const timer = setTimeout(() => {
      pushTimers.delete(userId);
      const finalChatId = pendingPushChatIds.get(userId) ?? null;
      pendingPushChatIds.delete(userId);
      const waiting = pendingPushResolvers.get(userId) ?? [];
      pendingPushResolvers.delete(userId);
      doPushState(userId, finalChatId).finally(() => {
        for (const r of waiting) {
          try { r(); } catch (_) { void _; }
        }
      });
    }, PUSH_DEBOUNCE_MS);
    pushTimers.set(userId, timer);
  });
}

async function resumeActiveSummaryBinding(userId: string, chatId?: string | null): Promise<void> {
  const chat = chatId ? await spindle.chats.get(chatId, userId) : await spindle.chats.getActive(userId);
  if (chat) {
    const settings = await loadSettings(userId);
    if (settings.scopes) await syncScopeVisibility(userId, chat.id);
    await resumeSummaryBinding(chat.id, userId);
  }
}

registerPipelineCallbacks({
  onBusyChange(userId, entries) {
    send({ type: "busy", entries }, userId);
  },
  onToast(userId, tone, text, automation) {
    void notify(userId, tone, text, automation === true);
  },
  onStateChange(userId, chatId) {
    void pushState(userId, chatId);
  },
  onStreamText(userId, chatId, kind, snap) {
    send({ type: "stream_text", chatId, kind, content: snap.content, thinking: snap.thinking, running: snap.running }, userId);
  },
});

registerCodexCallbacks({
  onToast(userId, tone, text, automation) {
    void notify(userId, tone, text, automation === true);
  },
  onStateChange(userId, chatId) {
    void pushState(userId, chatId);
  },
  onToolsHint(userId, chatId) {
    void (async () => {
      const settings = await loadSettings(userId).catch(() => null);
      if (settings?.suppressToolCallingPrompt) return;
      send({ type: "codex_tools_hint", chatId }, userId);
    })();
  },
});

const warnOnNewCodexCuts = createCodexCutWarning((userId) => {
  void notify(userId, "warn", tr("backend.cacheFriendly.codexPartiallyCut"));
});
registerCodexCutWarning(warnOnNewCodexCuts);

async function warnIfFiledMessageChanged(chatId: string, messageId: string | undefined, userId: string, deleted: boolean): Promise<void> {
  if (!messageId || !(await loadSettings(userId)).cacheFriendly) return;
  if (await filedMessageChanged(chatId, messageId, userId, deleted)) {
    await notify(userId, "warn", tr("backend.cacheFriendly.filedMessageChanged"));
  }
}

/** Host kills the world-info handler at 10s and discards the whole vote. */
const CODEX_GATE_TIMEOUT_MS = 9000;

spindle.registerWorldInfoInterceptor(async (ctx) => {
  const lmbIds: string[] = [];
  const disabledIds: string[] = [];
  const codexIds: string[] = [];
  for (const entry of ctx.entries) {
    const ext = entry.extensions as Record<string, unknown> | undefined;
    if (!ext) continue;
    if (ext[EXTENSION_KEY]) {
      lmbIds.push(entry.id);
      disabledIds.push(entry.id);
    }
    else if (ext[CODEX_ENTRY_EXTENSION_KEY]) {
      if (readEntryMeta(entry)?.retired) disabledIds.push(entry.id);
      else codexIds.push(entry.id);
    }
  }
  if (codexIds.length > 0) {
    const userId = ctx.userId;
    activateRpc(userId);
    if (userId) {
      let gateTimer: ReturnType<typeof setTimeout> | undefined;
      const gate = (async (): Promise<{ off: boolean; cut: string[] }> => {
        const settings = await loadSettings(userId);
        const rawProfile = settings.profiles.find((p) => p.id === settings.activeProfileId) ?? null;
        const scope = await chatScope(userId, ctx.chatId, settings);
        const profile = rawProfile ? effectiveProfile({ ...rawProfile, codexEnabled: scope.codex }, await ensureLessons(userId)) : null;
        if (!settings.enabled || !profile || !profile.codexEnabled) return { off: true, cut: [] };
        return { off: false, cut: codexActivationCuts(ctx.entries, ctx.messages, (ctx as { activationSettings?: { globalScanDepth: number | null } }).activationSettings?.globalScanDepth ?? null, profile) };
      })();
      gate.catch(() => {});
      const deadline = new Promise<"timeout">((resolve) => {
        gateTimer = setTimeout(() => resolve("timeout"), CODEX_GATE_TIMEOUT_MS);
      });
      try {
        const off = await Promise.race([gate, deadline]);
        if (off === "timeout") {
          warn("world-info codex gate timed out, leaving codex entries active this turn");
        } else if (off.off) {
          disabledIds.push(...codexIds);
        } else {
          disabledIds.push(...off.cut);
          if (off.cut.length) {
            const cutIds = new Set(off.cut);
            const records = ctx.entries.flatMap(entry => {
              const meta = cutIds.has(entry.id) ? readEntryMeta(entry) : null;
              return meta ? [meta.record] : [];
            });
            warnOnNewCodexCuts(userId, ctx.chatId, records);
          }
        }
      } catch (err) {
        warn(`world-info codex gate failed, leaving codex entries active: ${describeError(err)}`);
      } finally {
        if (gateTimer) clearTimeout(gateTimer);
      }
    }
  }
  if (disabledIds.length === 0) return undefined;
  const contracts = (spindle as unknown as {
    contracts?: Readonly<Record<string, number>>;
  }).contracts;
  return {
    disabled: disabledIds,
    ...(lmbIds.length > 0 && (contracts?.["worldInfoActivationCapture"] ?? 0) >= 1
      ? { captured: lmbIds }
      : {}),
  };
}, 90);

spindle.registerInterceptor(async (messages, context) => {
  try {
    const interceptorContext =
      context && typeof context === "object"
        ? (context as unknown as Record<string, unknown>)
        : null;
    const chatId =
      interceptorContext && typeof interceptorContext["chatId"] === "string"
        ? interceptorContext["chatId"]
        : null;
    if (!chatId) return messages;
    const capturedValue = interceptorContext?.["capturedWorldInfo"];
    const capturedWorldInfo = Array.isArray(capturedValue)
      ? capturedValue.flatMap((value) =>
          value &&
          typeof value === "object" &&
          typeof (value as { id?: unknown }).id === "string"
            ? [{ id: (value as { id: string }).id }]
            : [],
        )
      : undefined;
    const contracts = (spindle as unknown as {
      contracts?: Readonly<Record<string, number>>;
    }).contracts;
    const worldInfoActivationCapture =
      (contracts?.["worldInfoActivationCapture"] ?? 0) >= 1;
    const userId = typeof interceptorContext?.userId === "string" ? interceptorContext.userId : undefined;
    activateRpc(userId);
    if (!userId) return messages;
    const settings = await loadSettings(userId);
    if (!(await chatScope(userId, chatId, settings)).books) return messages;
    const result = await buildInjection(
      chatId,
      messages as LlmMessageDTO[],
      userId,
      {
        capturedWorldInfo,
        worldInfoActivationCapture,
      },
    );
    if (!result) return messages;
    return { messages: result.messages, breakdown: result.breakdown };
  } catch (err) {
    warn(`interceptor failed: ${describeError(err)}`);
    return messages;
  }
}, 40);

// Coalesce edits from other extensions and bulk imports. Refresh even if
// cache-friendly automation has no chapter to file and never pushes state.
const statusTimers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleStatusRefresh(userId: string, chatId: string) {
  clearTimeout(statusTimers.get(userId));
  statusTimers.set(userId, setTimeout(() => {
    statusTimers.delete(userId);
    void pushState(userId, chatId);
  }, 750));
}

spindle.on("MESSAGE_SENT", async (payload: unknown, userId?: string) => {
  activateRpc(userId);
  const p = payload as { chatId?: string; messageId?: string };
  if (!p?.chatId) return;
  if (!userId) return;
  void recordDiagnostic(userId, { event: "message", chatId: p.chatId, entryId: p.messageId, outcome: "created" });
  void syncChatEntrySettings(userId, p.chatId);
  scheduleStatusRefresh(userId, p.chatId);
});

const onHostEvent = spindle.on as unknown as (event: string, handler: (payload: unknown) => void) => void;
onHostEvent("GENERATION_IN_PROGRESS", (payload) => {
  const p = payload as { generationId?: string; contextClipStats?: ContextStats };
  rememberContextStats(p?.generationId, p?.contextClipStats);
});
spindle.on("GENERATION_STOPPED", (payload: { generationId?: string }) => { takeContextStats(payload?.generationId); });

spindle.on("GENERATION_ENDED", async (payload: unknown, userId?: string) => {
  activateRpc(userId);
  const p = payload as { chatId?: string; error?: string; generationId?: string; usage?: { prompt_tokens?: number } };
  const contextStats = takeContextStats(p?.generationId);
  if (!p?.chatId || p.error) return;
  if (!userId) return;
  await ensureUserFolders(userId).catch(() => {});
  let settings = await loadSettings(userId).catch(() => null);
  if (!settings?.enabled) return;
  try {
    if (await releaseContextRelief(userId, contextStats?.maxContext)) settings = await loadSettings(userId);
  } catch (err) {
    warn(`context relief reset failed: ${describeError(err)}`);
    void notify(userId, "error", tr("backend.contextRelief.failed", { error: shortErrorText(err) }));
  }
  if (contextIsFull(contextStats, p.usage?.prompt_tokens)) {
    try {
      const relieved = await relieveContext(userId, (text) => void notify(userId, "warn", text), contextStats?.maxContext ?? null);
      if (relieved) {
        settings = relieved;
        await syncChatEntrySettings(userId, p.chatId);
        await pushState(userId, p.chatId);
      }
    } catch (err) {
      warn(`context relief failed: ${describeError(err)}`);
      void notify(userId, "error", tr("backend.contextRelief.failed", { error: shortErrorText(err) }));
    }
  }
  scheduleStatusRefresh(userId, p.chatId);
  const activeSettings = settings;
  const rawProfile = activeSettings.profiles.find((x) => x.id === activeSettings.activeProfileId);
  if (!rawProfile) return;
  const scope = await chatScope(userId, p.chatId, settings);
  const profile = effectiveProfile({ ...rawProfile, codexEnabled: scope.codex }, await ensureLessons(userId));
  if (!scope.books) {
    if (profile.codexEnabled) await maybeRunCodex(p.chatId, profile, settings, userId);
    return;
  }
  await reassertChatBinding(p.chatId, userId).catch(() => {});
  await syncChatEntrySettings(userId, p.chatId);
  if (settings.cacheFriendly) {
    await runCacheFriendlyWindow(p.chatId, profile, settings, userId, (tone, text) => void notify(userId, tone, text)).catch((err) => {
      warn(`cache friendly window failed: ${describeError(err)}`);
      void notify(userId, "error", tr("backend.cacheFriendly.windowFailed", { error: shortErrorText(err) }));
    });
    return;
  }
  await maybeRunPipeline(p.chatId, profile, settings, userId).catch((err) => {
    warn(`pipeline failed: ${describeError(err)}`);
  });
  await maybeRunCodex(p.chatId, profile, settings, userId).catch((err) => {
    warn(`codex run failed: ${describeError(err)}`);
  });
});

spindle.on("CHAT_SWITCHED", async (payload: unknown, userId?: string) => {
  activateRpc(userId);
  const p = payload as { chatId?: string | null };
  if (!userId) return;
  invalidateConnectionsCache(userId);
  await pushState(userId, p?.chatId ?? null);
  await syncChatEntrySettings(userId, p?.chatId);
  await pushState(userId, p?.chatId ?? null);
  await resumeActiveSummaryBinding(userId, p?.chatId).catch((err) => notify(userId, "error", tr("backend.index.messages.summaryRepairFailed", { describeError: describeError(err) })));
  await pushState(userId, p?.chatId ?? null);
});

spindle.on("CHAT_DELETED", async (payload: unknown, userId?: string) => {
  const p = payload as { id?: string };
  if (!p?.id) return;
  if (!userId) return;
  forgetChatEntrySettings(userId, p.id);
  try {
    if ((await codexPresence(p.id, userId)) !== "absent") await retireCodexChat(p.id, userId);
  } catch (err) {
    warn(`retiring deleted chat ${p.id} failed: ${describeError(err)}`);
  }
});

spindle.on("MESSAGE_DELETED", async (payload: unknown, userId?: string) => {
  const p = payload as { chatId?: string; messageId?: string };
  if (!p?.chatId) return;
  if (!userId) return;
  void recordDiagnostic(userId, { event: "message", chatId: p.chatId, entryId: p.messageId, outcome: "removed" });
  invalidateBookCache(userId, p.chatId);
  await warnIfFiledMessageChanged(p.chatId, p.messageId, userId, true).catch((err) => warn(`filed message check failed: ${describeError(err)}`));
  await pushState(userId, p.chatId);
});

spindle.on("MESSAGE_EDITED", async (payload: unknown, userId?: string) => {
  const p = payload as { chatId?: string; message?: { id?: string } };
  if (!p?.chatId) return;
  if (!userId) return;
  scheduleStatusRefresh(userId, p.chatId);
  await warnIfFiledMessageChanged(p.chatId, p.message?.id, userId, false).catch((err) => warn(`filed message check failed: ${describeError(err)}`));
});

spindle.on("WORLD_BOOK_ENTRY_DELETED", async (payload: unknown, hostUserId?: string) => {
  if (!hostUserId) return;
  const p = payload as { worldBookId?: string };
  if (!p?.worldBookId) return;
  await handleExternalEntryDeletion(hostUserId, p.worldBookId, false);
});

spindle.on("WORLD_BOOK_DELETED", async (payload: unknown, hostUserId?: string) => {
  if (!hostUserId) return;
  const p = payload as { id?: string };
  if (!p?.id) return;
  await handleExternalEntryDeletion(hostUserId, p.id, true);
});

spindle.on("REGEX_SCRIPT_CHANGED", (_payload: unknown, hostUserId?: string) => {
  if (hostUserId) invalidateRegexCache(hostUserId);
});
async function forgetRegexScripts(userId: string, ids: Set<string>): Promise<void> {
  if (!ids.size) return;
  const keep = (id: string) => !ids.has(id);
  await mutateSettings(userId, cur => ({ ...cur, profiles: cur.profiles.map(p => ({
    ...p, regexOutgoingScriptIds: p.regexOutgoingScriptIds.filter(keep),
    regexIncomingScriptIds: p.regexIncomingScriptIds.filter(keep),
  })) }));
  await pushState(userId);
}
spindle.on("REGEX_SCRIPT_DELETED", async (payload: unknown, hostUserId?: string) => {
  if (!hostUserId) return;
  invalidateRegexCache(hostUserId);
  const id = (payload as { id?: unknown })?.id;
  if (typeof id === "string") await forgetRegexScripts(hostUserId, new Set([id]))
    .catch(err => warn("Regex cleanup failed " + describeError(err)));
});
spindle.on("CONNECTION_PROFILE_LOADED", (_payload: unknown, hostUserId?: string) => {
  if (hostUserId) {
    invalidateConnectionsCache(hostUserId);
    invalidateCodexTokenCounts(hostUserId);
  }
});
spindle.on("MAIN_API_CHANGED", (_payload: unknown, hostUserId?: string) => {
  if (hostUserId) {
    invalidateConnectionsCache(hostUserId);
    invalidateCodexTokenCounts(hostUserId);
  }
});

async function handleExternalEntryDeletion(userId: string, bookId: string, isBookDeletion: boolean): Promise<void> {
  const chatId = isBookDeletion
    ? findCachedChatIdForBook(userId, bookId)
    : await findChatIdForBook(userId, bookId).catch(() => null);
  if (isBookDeletion) invalidateAllBookCacheEntriesForBook(userId, bookId);
  if (!chatId) return;
  if (!isBookDeletion) invalidateBookCache(userId, chatId);
  try {
    const settings = await loadSettings(userId);
    const profile = settings.profiles.find((p) => p.id === settings.activeProfileId);
    const desiredHidden = (await chatScope(userId, chatId, settings)).books && (profile ? profile.hideCoveredMessages : true);
    const { unhidden } = await resyncVisibility(chatId, userId, desiredHidden);
    if (unhidden > 0) {
      await notify(userId, "info", tr("backend.index.handleExternalEntryDeletion.memoriaUnhidMessageAfterAnExternalLorebook", { unhidden: unhidden }));
    }
  } catch (err) {
    warn(`external deletion resync failed: ${describeError(err)}`);
  }
  await pushState(userId, chatId);
}

/** Delete every LumiBooks-managed entry for a chat (roots and ghosts
 * included) and let its hidden messages back into the prompt. */
async function wipeBooksEntries(chatId: string, userId: string): Promise<number> {
  try {
    return await clearSummaryShelf(chatId, userId);
  } finally {
    // A partially cleared shelf still needs its newly uncovered messages back.
    const settings = await loadSettings(userId);
    const profile = settings.profiles.find((p) => p.id === settings.activeProfileId);
    await resyncVisibility(chatId, userId, profile ? profile.hideCoveredMessages : true);
  }
}

/** Shared by the profile handlers: when the resulting active profile lacks
 * effective extra mode, pending ghosts in this chat must not strand. */
async function cleanupGhostsIfModeOff(userId: string, chatId: string, context: string): Promise<void> {
  const after = await loadSettings(userId);
  const activeProfile = after.profiles.find((p) => p.id === after.activeProfileId);
  if (!activeProfile || extraContextActive(activeProfile)) return;
  await cleanupGhostsAfterModeOff(chatId, activeProfile, userId).catch((err) =>
    warn(`${context} ghost cleanup failed: ${describeError(err)}`),
  );
}

async function collectActiveChapterIds(chatId: string, userId: string): Promise<string[]> {
  const entries = await listLmbEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries);
  return summaryRuns(coverage.activeEntries, 1)[0]?.entries.map((e) => e.raw.id) ?? [];
}

async function collectActiveArcIds(chatId: string, userId: string): Promise<string[]> {
  const entries = await listLmbEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries);
  return summaryRuns(coverage.activeEntries, 2)[0]?.entries.map((e) => e.raw.id) ?? [];
}

export async function retryLastFailure(
  chatId: string,
  userId: string,
  profile: Parameters<typeof createChapterAuto>[1],
  settings: Parameters<typeof createChapterAuto>[2],
): Promise<void> {
  const last = getLastFailure(userId, chatId);
  if (last?.kind === "chapter" && last.sourceMessageIds) {
    await createChapterFromRange(chatId, last.sourceMessageIds, profile, settings, userId, { replacesEntryId: last.replacesEntryId });
    await maybeRunArcCheck(chatId, profile, settings, userId);
    return;
  }
  if (last && TIER_KINDS.indexOf(last.kind) >= 2) {
    const tier = (TIER_KINDS.indexOf(last.kind) + 1) as HigherTier;
    const coverage = await buildCoverage(chatId, userId);
    const ids = last.sourceEntryIds ?? summaryRuns(coverage.activeEntries, (tier - 1) as SummaryTier)[0]?.entries.map((e) => e.raw.id) ?? [];
    if (ids.length) await createHigherFromEntries(tier, chatId, ids, profile, settings, userId, { replacesEntryId: last.replacesEntryId });
    return;
  }
  if (last?.kind === "arc") {
    const ids = last.sourceEntryIds ?? await collectActiveChapterIds(chatId, userId);
    if (ids.length === 0) {
      clearLastFailure(userId, chatId);
      const msg = tr("backend.index.msg.memoriaHasNoChaptersLeftToRetry");
      await notify(userId, "warn", msg);
      return;
    }
    await createArcFromChapters(chatId, ids, profile, settings, userId, { replacesEntryId: last.replacesEntryId });
    return;
  }
  if (extraContextActive(profile)) {
    // A failed generation in extra mode was a ghost run: retrying through the
    // real-chapter path would gate on the injection lag and silently no-op.
    const made = await drainGhostBacklog(chatId, profile, settings, userId);
    if (made === 0) {
      await notify(userId, "info", tr("backend.index.retryLastFailure.nothingToRetryYetMemoriaWillCatch"));
    }
  } else {
    await createChapterAuto(chatId, profile, settings, userId);
  }
  await maybeRunArcCheck(chatId, profile, settings, userId);
}


async function syncChatEntrySettings(userId: string, chatId: string | null | undefined): Promise<void> {
  if (!chatId) return;
  try {
    const { summaryFailed, codexError } = await ensureChatEntrySettings(userId, chatId);
    if (summaryFailed) await notify(userId, "warn", tr("backend.entrySettings.summaryFailed", { failed: summaryFailed }));
    if (codexError) {
      warn(`Codex settings sync failed for ${chatId}: ${codexError}`);
      await notify(userId, "warn", tr("backend.entrySettings.codexFailed", { error: codexError }));
    }
  } catch (err) {
    warn(`entry settings sync failed for ${chatId}: ${describeError(err)}`);
    await notify(userId, "error", tr("backend.entrySettings.failed", { error: shortErrorText(err) }));
  }
}

spindle.onFrontendMessage(async (raw, userId) => {
  if (!userId) return;
  activateRpc(userId);
  if ((raw as {type?: string} | null)?.type === "lv_host_check") return;
  const msg = raw as FrontendToBackend;
  if (msg.type === "ui_diagnostics") {
    await recordUiDiagnostics(userId, msg.rows);
    return;
  }

  try {
    await ensureUserFolders(userId);
    recordFrontendAction(userId, msg, "started");
    // A stale panel or another tab may still offer an action after a scope change.
    const booksAction = /^(create_(chapter|arc|all_|higher|volume)|promote_ghost|rebuild_books|regenerate_entry|accept_preview|resync_hidden|retry_last_failure)/.test(msg.type);
    const codexAction = /^codex_(update_now|rebuild|tidy|refresh)/.test(msg.type);
    if ((booksAction || codexAction) && "chatId" in msg && msg.chatId) {
      const settings = await loadSettings(userId);
      const scope = await chatScope(userId, msg.chatId, settings);
      if (!(booksAction ? scope.books : scope.codex)) {
        await notify(userId, "warn", tr("updates.paused"));
        return;
      }
    }
    switch (msg.type) {
      case "set_scope": {
        const chat = await spindle.chats.get(msg.chatId, userId);
        const id = msg.target === "chat" ? chat?.id : chat?.character_id;
        if (!id || (msg.mode && !SCOPE_MODES.includes(msg.mode as ScopeMode))) break;
        if (getBusy(userId).some(b => msg.target === "character" || b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.waitForTheCurrentTaskToFinish"));
          await pushState(userId, msg.chatId);
          break;
        }
        await mutateSettings(userId, cur => {
          const scopes = { ...cur.scopes };
          const key = msg.target + ":" + id;
          if (msg.mode) scopes[key] = msg.mode as ScopeMode;
          else delete scopes[key];
          return { ...cur, scopes };
        });
        await syncScopeVisibility(userId, msg.chatId);
        await pushState(userId, msg.chatId);
        break;
      }
      case "lesson_delivery": {
        const lessons = await applyLessonDelivery(userId, msg);
        send({ type: "lesson_saved", id: msg.id, userId, lessons }, userId);
        if (msg.message.type !== "lesson_patch") await pushState(userId, msg.message.chatId);
        break;
      }
      case "regex_scripts_page": {
        try {
          const page = await listRegexScriptsPage(userId, msg.offset, msg.query,
            (progress) => send({ type: "regex_scripts_page", requestId: msg.requestId, progress }, userId), msg.refresh);
          send({ type: "regex_scripts_page", requestId: msg.requestId, page }, userId);
          if (msg.refresh || (!msg.offset && !msg.query)) {
            const settings = await loadSettings(userId);
            const selected = settings.profiles.flatMap(p => [...p.regexIncomingScriptIds, ...p.regexOutgoingScriptIds]);
            await missingScriptIds(userId, selected).then(ids => forgetRegexScripts(userId, ids))
              .catch(err => warn("Regex verification failed " + describeError(err)));
          }
        } catch (err) {
          send({ type: "regex_scripts_page", requestId: msg.requestId, error: describeError(err) }, userId);
        }
        break;
      }
      case "prompt_breakdown":
        send({ type: "prompt_breakdown", requestId: msg.requestId, chatId: msg.chatId, result: await loadPromptBreakdown(msg, userId) }, userId);
        break;
      case "diagnostics_export": {
        if (msg.chatId) await captureDiagnosticSnapshot(userId, msg.chatId);
        const content = await exportDiagnostics(userId);
        send({ type: "diagnostics_export_data", filename: "lumibooks-diagnostics.json", content }, userId);
        break;
      }
      case "diagnostics_clear":
        await clearDiagnostics(userId);
        await notify(userId, "success", tr("backend.index.messages.savedDiagnosticsCleared"));
        break;
      case "ready":
      case "refresh":
        send({ type: "state_loading" }, userId);
        await pushState(userId, msg.chatId);
        await resumeActiveSummaryBinding(userId, msg.chatId);
        await pushState(userId, msg.chatId);
        break;

      case "cache_friendly_set": {
        const current = await loadSettings(userId);
        if (msg.enabled === current.cacheFriendly) break;
        // Before the Codex course, the user picks Codex off or skips the course to force it on.
        const gated = msg.enabled && codexGated(await ensureLessons(userId));
        const codexChoice = gated && (msg.codex === "off" || msg.codex === "force") ? msg.codex : null;
        if (msg.enabled) {
          if (gated && !codexChoice) {
            await notify(userId, "warn", tr("backend.cacheFriendly.finishCodexCourse"));
            break;
          }
          if (!(await lumiCacheAvailable())) {
            await notify(userId, "error", tr("backend.cacheFriendly.needsLumiCache"));
            break;
          }
          if (codexChoice === "force") await skipCourseSeal(userId, "codex");
        }
        await mutateSettings(userId, (cur) => msg.enabled
          ? { ...cur, cacheFriendly: true, cacheFriendlySummaryMode: cur.summaryActivationMode, profiles: cur.profiles.map((p) =>
            enterCacheFriendly(codexChoice && p.id === cur.activeProfileId ? { ...p, codexEnabled: codexChoice === "force" } : p)) }
          : { ...cur, cacheFriendly: false, summaryActivationMode: cur.cacheFriendlySummaryMode ?? cur.summaryActivationMode, cacheFriendlySummaryMode: null, profiles: cur.profiles.map(leaveCacheFriendly) });
        await pushState(userId, msg.chatId);
        if (msg.enabled) {
          const after = await loadSettings(userId);
          const codexOn = after.profiles.find((p) => p.id === after.activeProfileId)?.codexEnabled;
          await notify(userId, "info", codexOn ? tr("backend.cacheFriendly.enabledCost") : tr("backend.cacheFriendly.enabledNoCodex"));
        }
        await syncChatEntrySettings(userId, msg.chatId);
        if (msg.chatId) await cleanupGhostsIfModeOff(userId, msg.chatId, "cache-friendly-off");
        await pushState(userId, msg.chatId);
        break;
      }

      case "save_settings":
        await patchSettings(userId, msg.patch);
        if ("enabled" in msg.patch && msg.chatId) await syncScopeVisibility(userId, msg.chatId);
        if ("profiles" in msg.patch || "activeProfileId" in msg.patch || "summaryActivationMode" in msg.patch) {
          await syncChatEntrySettings(userId, msg.chatId);
        }
        if (msg.patch.followChatNames && msg.chatId) {
          await followChatName(msg.chatId, userId).catch((err) => notify(userId, "warn", tr("backend.index.messages.followChatNameFailed", { error: shortErrorText(err) })));
        }
        await pushState(userId, msg.chatId);
        break;

      case "save_profile": {
        const incoming = msg.profile;
        const id = typeof incoming?.id === "string" && incoming.id.trim() ? incoming.id : null;
        if (!id) {
          send({ type: "error", text: tr("backend.index.messages.invalidProfilePayload") }, userId);
          break;
        }
        let prevHide: boolean | null = null;
        let nextHide: boolean | null = null;
        let prevExtra: boolean | null = null;
        let nextExtra: boolean | null = null;
        let activeBefore: string | null = null;
        let missing = false;
        const save = msg.save;
        const ack = () => {
          if (!save) return;
          const sessions = profileSaveAcks.get(userId) ?? new Map<string, number>();
          sessions.set(save.session, Math.max(sessions.get(save.session) ?? 0, save.seq));
          profileSaveAcks.set(userId, sessions);
        };
        try { await mutateSettings(userId, (cur) => {
          activeBefore = cur.activeProfileId;
          const existing = cur.profiles.find((p) => p.id === id);
          if (!existing) {
            missing = true;
            return cur;
          }
          const merged = normalizeProfile({ ...mergeProfilePatch(existing, incoming), id });
          if (!merged) return cur;
          prevHide = existing.hideCoveredMessages;
          nextHide = merged.hideCoveredMessages;
          prevExtra = extraContextActive(existing);
          nextExtra = extraContextActive(merged);
          return { ...cur, profiles: cur.profiles.map((p) => (p.id === id ? merged : p)) };
        }); } finally {
          // Acknowledged even when dropped or failed, so the UI stops overlaying an edit the backend never kept.
          ack();
        }
        if (missing) {
          warn(`save_profile dropped: no profile with id "${id}"`);
          send({ type: "error", text: tr("backend.index.messages.profileNoLongerExists", { id: id }) }, userId);
          break;
        }
        if (
          prevHide !== null
          && nextHide !== null
          && prevHide !== nextHide
          && id === activeBefore
          && msg.chatId
        ) {
          try {
            await syncScopeVisibility(userId, msg.chatId);
          } catch (err) {
            warn(`hideCoveredMessages re-sync failed: ${describeError(err)}`);
          }
        }
        if (id === activeBefore && ["codexActivationMode", "codexInjectionPosition", "codexInjectionDepth", "codexTokenLimits"].some((key) => key in incoming)) {
          await pushState(userId, msg.chatId);
          await syncChatEntrySettings(userId, msg.chatId);
        }
        // The effective-mode off transition (extra toggle OR codex disable)
        // must clean up pending ghosts here too, independent of automation.
        if (prevExtra === true && nextExtra === false && id === activeBefore && msg.chatId) {
          await cleanupGhostsIfModeOff(userId, msg.chatId, "mode-off");
        }
        await pushState(userId, msg.chatId);
        break;
      }

      case "save_samplers": {
        await mutateSettings(userId, (cur) => {
          const idx = cur.profiles.findIndex((p) => p.id === msg.profileId);
          if (idx === -1) return cur;
          const current = cur.profiles[idx]!;
          const profiles = cur.profiles.slice();
          if (msg.target === "codex") {
            profiles[idx] = { ...current, codexSamplers: { ...current.codexSamplers, ...msg.samplers } };
          } else {
            profiles[idx] = { ...current, samplers: { ...current.samplers, ...msg.samplers } };
          }
          return { ...cur, profiles };
        });
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_profile": {
        let missing = false;
        await mutateSettings(userId, (cur) => {
          const id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          const name = (msg.name || tr("backend.index.next.newProfile")).slice(0, 60);
          const source = msg.copyFromId ? cur.profiles.find((p) => p.id === msg.copyFromId) : makeDefaultProfile(id, name);
          if (!source) { missing = true; return cur; }
          const next = { ...structuredClone(source), id, name };
          return { ...cur, profiles: [...cur.profiles, next], activeProfileId: id };
        });
        if (missing) {
          send({ type: "error", text: tr("backend.index.messages.profileNoLongerExists", { id: msg.copyFromId! }) }, userId);
          break;
        }
        await syncChatEntrySettings(userId, msg.chatId);
        if (msg.chatId) await cleanupGhostsIfModeOff(userId, msg.chatId, "profile-create");
        await pushState(userId, msg.chatId);
        break;
      }

      case "delete_profile": {
        let warned = false;
        await mutateSettings(userId, (cur) => {
          if (cur.profiles.length <= 1) {
            warned = true;
            return cur;
          }
          const profiles = cur.profiles.filter((p) => p.id !== msg.profileId);
          const activeProfileId = cur.activeProfileId === msg.profileId ? profiles[0]!.id : cur.activeProfileId;
          return { ...cur, profiles, activeProfileId };
        });
        if (warned) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaKeepsAtLeastOneProfile"));
        }
        // Deleting the active profile falls back to another one, which may
        // lack effective extra mode: same ghost cleanup as set_active_profile.
        await syncChatEntrySettings(userId, msg.chatId);
        if (msg.chatId) {
          await cleanupGhostsIfModeOff(userId, msg.chatId, "profile-delete");
        }
        await pushState(userId, msg.chatId);
        break;
      }

      case "set_active_profile": {
        await mutateSettings(userId, (cur) => {
          if (!cur.profiles.some((p) => p.id === msg.profileId)) return cur;
          return { ...cur, activeProfileId: msg.profileId };
        });
        await syncChatEntrySettings(userId, msg.chatId);
        // Switching to a profile without effective extra mode strands any
        // pending ghosts: they belong to the chat, not the profile.
        if (msg.chatId) {
          await cleanupGhostsIfModeOff(userId, msg.chatId, "profile-switch");
        }
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_chapter": {
        const cur = await loadSettings(userId);
        const rawProfile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!rawProfile) break;
        const profile = effectiveProfile({ ...rawProfile, codexEnabled: (await chatScope(userId, msg.chatId, cur)).codex }, await ensureLessons(userId));
        if (getBusy(userId).some((b) => b.kind === "chapter" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyFilingAChapter"));
          break;
        }
        // A ghost already past the lag files here instead of waiting for the next reply.
        if (extraContextActive(profile) && await promoteGhostChapters(msg.chatId, profile, userId) > 0) {
          await maybeRunArcCheck(msg.chatId, profile, cur, userId);
          await pushState(userId, msg.chatId);
          break;
        }
        const chapterMessages = await spindle.chat.getMessages(msg.chatId);
        // The gate must see the same coverage createChapterAuto will, ghosts
        // included, or the click silently no-ops without the toast below.
        const chapterCoverage = await buildCoverage(msg.chatId, userId, undefined, extraContextActive(profile));
        // A hand-pressed button files whatever sits behind the lag. Only the
        // lag reserve blocks it: the window is an automation cadence.
        if (countCompressibleEligible(chapterMessages, chapterCoverage, profile) === 0) {
          const staged = extraContextActive(profile)
            && countCompressibleEligible(chapterMessages, await buildCoverage(msg.chatId, userId), profile) > 0;
          await notify(userId, "info", staged
            ? tr("backend.pipeline.commitChapter.thoseMessagesAreAlreadyStagedAsA")
            : tr("backend.index.messages.yourStoryNeedsMoreMessagesForMe"));
          break;
        }
        await createChapterAuto(msg.chatId, profile, cur, userId, false, false, true);
        await maybeRunArcCheck(msg.chatId, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_chapter_range": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (getBusy(userId).some((b) => b.kind === "chapter" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyFilingAChapter"));
          break;
        }
        const rangeMessages = await spindle.chat.getMessages(msg.chatId);
        const runs = selectedChapterRuns(rangeMessages, msg.messageIds);
        for (const run of runs) {
          await createChapterFromRange(msg.chatId, run, profile, cur, userId);
        }
        await maybeRunArcCheck(msg.chatId, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_all_chapters": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (getBusy(userId).some((b) => b.kind === "chapter" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyFilingAChapter"));
          break;
        }
        await drainChapterBacklog(msg.chatId, profile, cur, userId);
        await maybeRunArcCheck(msg.chatId, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_arc": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (getBusy(userId).some((b) => b.kind === "arc" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBindingAnArc"));
          break;
        }
        const ids = await collectActiveChapterIds(msg.chatId, userId);
        await createArcFromChapters(msg.chatId, ids, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_arc_from": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (getBusy(userId).some((b) => b.kind === "arc" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBindingAnArc"));
          break;
        }
        await createArcFromChapters(msg.chatId, msg.chapterEntryIds, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_all_arcs": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (getBusy(userId).some((b) => b.kind === "arc" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBindingAnArc"));
          break;
        }
        await drainArcBacklog(msg.chatId, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_higher_from":
      case "create_higher_auto": {
        if (!HIGHER_TIERS.includes(msg.tier)) break;
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (msg.type === "create_higher_from") await createHigherFromEntries(msg.tier, msg.chatId, msg.entryIds, profile, cur, userId);
        else await drainHigherBacklog(msg.tier, msg.chatId, profile, cur, userId);
        await maybeRunArcCheck(msg.chatId, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "create_volume_from": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (getBusy(userId).some((b) => b.kind === "volume" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyPressingAVolume"));
          break;
        }
        await createVolumeFromArcs(msg.chatId, msg.arcEntryIds, profile, cur, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "retry_last_failure": {
        const cur = await loadSettings(userId);
        const rawProfile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!rawProfile) break;
        const profile = effectiveProfile(rawProfile, await ensureLessons(userId));
        await retryLastFailure(msg.chatId, userId, profile, cur);
        await pushState(userId, msg.chatId);
        break;
      }

      case "promote_ghost": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find(p => p.id === cur.activeProfileId);
        if (!cur.enabled || !profile || !msg.entryId) break;
        if (!await promoteGhostChapters(msg.chatId, profile, userId, false, msg.entryId)) {
          await notify(userId, "warn", tr("updates.unpromotable"));
        }
        await pushState(userId, msg.chatId);
        break;
      }
      case "delete_entry":
      case "release_entry": {
        const release = msg.type === "release_entry";
        const entry = await removeSummaryEntry(msg.chatId, msg.entryId, userId, release);
        if (!entry) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaCanTFindThatEntry"));
          break;
        }
        if (entry.meta.ghost && typeof entry.meta.sceneNumber === "number") {
          recordFreedGhostNumber(userId, msg.chatId, entry.meta.msgIds, entry.meta.sceneNumber);
        }
        if (release) await notify(userId, "success", tr("backend.index.messages.memoriaReleasedTheEntryToYourLorebook"));
        await pushState(userId, msg.chatId);
        break;
      }

      case "regenerate_entry": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        const entries = await listLmbEntries(msg.chatId, userId);
        const entry = entries.find((e) => e.raw.id === msg.entryId);
        if (!entry) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaCanTFindThatEntryTo"));
          break;
        }
        const tier = entry.meta.tier;
        const busyKind = TIER_KINDS[tier - 1]!;
        if (getBusy(userId).some((b) => b.kind === busyKind && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBusyWithA", { busyKind: busyKind }));
          break;
        }
        if (entry.meta.isRoot && tier === 1) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaCanTRegenerateInheritedChapters"));
          break;
        }
        if (entry.meta.ghost) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaCanTRegenerateAGhostChapter"));
          break;
        }
        const isArc = tier === 2;
        const isVolume = tier >= 3;
        const msgIds = entry.meta.msgIds.slice();
        const sourceIds = Array.isArray(entry.meta.sourceChapterEntryIds)
          ? entry.meta.sourceChapterEntryIds.slice()
          : [];
        if (isVolume && sourceIds.length === 0) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoArcSourcesToRegenerate"));
          break;
        }
        if (isArc && sourceIds.length === 0) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoChapterSourcesToRegenerate"));
          break;
        }
        if (!isArc && !isVolume && msgIds.length === 0) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoMessagesToRegenerateThis"));
          break;
        }
        if (!isArc && !isVolume) {
          const otherEntries = entries.filter((e) => e.raw.id !== msg.entryId);
          const otherCoverage = await buildCoverage(msg.chatId, userId, otherEntries);
          const blockingIds = entry.meta.msgIds.filter((id) => otherCoverage.coveredBy.has(id));
          if (blockingIds.length > 0) {
            const blockerEntryId = otherCoverage.coveredBy.get(blockingIds[0]!);
            const blocker = otherEntries.find((e) => e.raw.id === blockerEntryId);
            const blockerLabel = blocker?.meta.tier === 3 ? tr("backend.index.blockerLabel.aVolume") : blocker?.meta.tier === 2 ? tr("backend.index.blockerLabel.anArc") : tr("backend.index.blockerLabel.anotherEntry");
            await notify(userId, "warn", tr("backend.index.messages.theseMessagesAreBoundIntoReleaseOr", { blockerLabel: blockerLabel }));
            break;
          }
        }
        if (isVolume) {
          await createHigherFromEntries(tier as HigherTier, msg.chatId, sourceIds, profile, cur, userId, { replacesEntryId: msg.entryId });
        } else if (isArc) {
          await createArcFromChapters(msg.chatId, sourceIds, profile, cur, userId, { replacesEntryId: msg.entryId });
        } else {
          await createChapterFromRange(msg.chatId, msgIds, profile, cur, userId, { replacesEntryId: msg.entryId });
        }
        await pushState(userId, msg.chatId);
        break;
      }

      case "update_entry": {
        await editSummaryEntry(msg.chatId, msg.entryId, msg.patch, userId);
        invalidateBookCache(userId, msg.chatId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "resync_hidden": {
        const messages = await spindle.chat.getMessages(msg.chatId);
        const coverage = await buildCoverage(msg.chatId, userId);
        await syncHiddenForCoveredMessages(msg.chatId, messages, coverage, userId, true);
        await pushState(userId, msg.chatId);
        break;
      }

      case "dry_run_chapter": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        try {
          const result = await dryRunChapter(msg.chatId, profile, cur, userId);
          send({ type: "dry_run_result", kind: "chapter", messages: result.messages, diagnostics: result.diagnostics }, userId);
        } catch (err) {
          const text = describeError(err);
          warn(`dry_run_chapter failed: ${text}`);
          await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
        }
        break;
      }

      case "dry_run_arc": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        try {
          const result = await dryRunArc(msg.chatId, profile, cur, userId);
          send({ type: "dry_run_result", kind: "arc", messages: result.messages, diagnostics: result.diagnostics }, userId);
        } catch (err) {
          const text = describeError(err);
          warn(`dry_run_arc failed: ${text}`);
          await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
        }
        break;
      }

      case "dry_run_volume": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        try {
          const tier = msg.tier ?? 3;
          if (!HIGHER_TIERS.includes(tier)) throw new Error("Invalid summary tier");
          const result = await dryRunVolume(msg.chatId, profile, cur, userId, tier);
          send({ type: "dry_run_result", kind: TIER_KINDS[tier - 1]!, messages: result.messages, diagnostics: result.diagnostics }, userId);
        } catch (err) {
          const text = describeError(err);
          warn(`dry_run_volume failed: ${text}`);
          await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
        }
        break;
      }

      case "dry_run_codex": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        try {
          const result = await dryRunCodex(msg.chatId, profile, cur, userId);
          send({ type: "dry_run_result", kind: "codex", messages: result.messages, diagnostics: result.diagnostics }, userId);
        } catch (err) {
          const text = describeError(err);
          warn(`dry_run_codex failed: ${text}`);
          await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
        }
        break;
      }

      case "abort_busy": {
        const aborted = abortBusy(userId, msg.chatId, msg.kind);
        if (!aborted) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsNotInTheMiddleOf"));
        }
        break;
      }

      case "watch_stream": {
        setStreamWatcher(userId, msg.chatId, msg.kind, msg.on);
        break;
      }

      case "set_summary_activation": {
        await patchSettings(userId, { summaryActivationMode: msg.mode });
        const { updated, failed } = msg.chatId ? await applySummaryActivation(msg.chatId, userId) : { updated: 0, failed: 0 };
        await notify(userId, failed ? "warn" : "info", failed
          ? tr("backend.index.messages.recallSettingSavedEntryOrBookUpdates", { failed: failed })
          : tr("backend.index.messages.summaryRecallSavedEntriesUpdated", { updated: updated }));
        await pushState(userId, msg.chatId);
        break;
      }

      case "resync_visibility": {
        const settings = await loadSettings(userId);
        const profile = settings.profiles.find((p) => p.id === settings.activeProfileId);
        const desiredHidden = (await chatScope(userId, msg.chatId, settings)).books && (profile ? profile.hideCoveredMessages : true);
        const { unhidden, hidden } = await resyncVisibility(msg.chatId, userId, desiredHidden);
        const total = unhidden + hidden;
        const text = total === 0
          ? tr("backend.index.text.memoriaSShelfIsAlreadyAlignedNya")
          : tr("backend.index.text.memoriaResyncedMessageHiddenUnhidden", { total: total, hidden: hidden, unhidden: unhidden });
        await notify(userId, "info", text);
        await pushState(userId, msg.chatId);
        break;
      }

      case "migration_export":
      case "migration_import": {
        if (getBusy(userId).length) throw new Error(tr("backend.index.messages.waitForTheCurrentTaskToFinish"));
        const label = tr("updates.transferBusy");
        if (!setBusy(userId, msg.chatId, "chapter", label)) break;
        try {
          if (!setBusy(userId, msg.chatId, "codex", label)) break;
          try {
            if (msg.type === "migration_export") {
              const file = await buildTransfer(userId, msg.chatId, msg.all);
              send({ type: "migration_data", filename: "lumibooks-transfer-" + Date.now() + ".json", content: JSON.stringify(file) }, userId);
            } else {
              const result = await importTransfer(userId, msg.chatId, msg.part, msg.raw);
              invalidateCodexInjectionCache(msg.chatId);
              await syncChatEntrySettings(userId, msg.chatId);
              await notify(userId, "success", result);
            }
          } finally { clearBusy(userId, msg.chatId, "codex"); }
        } finally {
          clearBusy(userId, msg.chatId, "chapter");
          await pushState(userId, msg.chatId);
        }
        break;
      }
      case "summary_export": {
        await runSummaryTransfer(userId, msg.chatId, { type: "export" });
        break;
      }
      case "summary_import":
      case "summary_import_resolve": {
        if (msg.type === "summary_import_resolve" && msg.choice === "cancel") {
          await runSummaryTransfer(userId, msg.chatId, { type: "resolve", id: msg.id, choice: msg.choice });
          break;
        }
        if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
          send({ type: "summary_transfer_status", status: { id: msg.type === "summary_import_resolve" ? msg.id : "busy", chatId: msg.chatId, stage: "error", text: tr("backend.index.messages.waitForTheCurrentTaskToFinish") } }, userId); break;
        }
        if (!setBusy(userId, msg.chatId, "chapter", tr("backend.index.messages.importingSummaries"))) break;
        try {
          const imported = await runSummaryTransfer(userId, msg.chatId, msg.type === "summary_import"
            ? { type: "import", raw: msg.raw }
            : { type: "resolve", id: msg.id, choice: msg.choice, through: msg.through });
          if (imported) {
            const settings = await loadSettings(userId);
            const profile = settings.profiles.find((p) => p.id === settings.activeProfileId);
            if (profile?.hideCoveredMessages) await syncScopeVisibility(userId, msg.chatId);
          }
        } finally { clearBusy(userId, msg.chatId, "chapter"); }
        await pushState(userId, msg.chatId);
        break;
      }

      case "ensure_book": {
        await ensureBookForChat(msg.chatId, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "import_preset": {
        const parsed = parseStmbPresetExport(msg.raw, msg.category);
        if (parsed.length === 0) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaFoundNoUsablePresetsInThat"));
          break;
        }
        await mutateSettings(userId, (cur) => {
          const merged = [...cur.customPresets];
          for (const p of parsed) {
            const existing = merged.findIndex((c) => c.key === p.key && c.category === msg.category);
            const record = { ...p, category: msg.category, createdAt: Date.now() };
            if (existing >= 0) merged[existing] = record;
            else merged.push(record);
          }
          return { ...cur, customPresets: merged };
        });
        await notify(userId, "success", tr("backend.index.messages.memoriaImportedPreset", { length: parsed.length }));
        await pushState(userId, msg.chatId);
        break;
      }

      case "save_custom_preset": {
        const next = normalizeCustomPreset(msg.preset);
        if (!next) {
          send({ type: "error", text: tr("backend.index.messages.invalidPresetPayload") }, userId);
          break;
        }
        await mutateSettings(userId, (cur) => {
          const idx = cur.customPresets.findIndex((p) => p.key === next.key && p.category === next.category);
          const list = cur.customPresets.slice();
          if (idx >= 0) list[idx] = next; else list.push(next);
          return { ...cur, customPresets: list };
        });
        await pushState(userId, msg.chatId);
        break;
      }

      case "delete_custom_preset": {
        const fallbackChapter = "summary";
        const fallbackArc = "arc_default";
        const fallbackVolume = "volume_default";
        const fallbackCodex = "codex_default";
        await mutateSettings(userId, (cur) => {
          const list = cur.customPresets.filter((p) => !(p.key === msg.key && p.category === msg.category));
          const profiles = cur.profiles.map((p) => {
            if (msg.category === "chapter" && p.chapterPresetKey === msg.key) {
              return { ...p, chapterPresetKey: fallbackChapter };
            }
            if (msg.category === "arc" && p.arcPresetKey === msg.key) {
              return { ...p, arcPresetKey: fallbackArc };
            }
            if (msg.category === "volume" && p.volumePresetKey === msg.key) {
              return { ...p, volumePresetKey: fallbackVolume };
            }
            if (msg.category === "codex" && p.codexPresetKey === msg.key) {
              return { ...p, codexPresetKey: fallbackCodex };
            }
            if (isExtraCategory(msg.category) && presetKeyFor(p, msg.category) === msg.key) {
              return { ...p, higherTierPresetKeys: { ...p.higherTierPresetKeys, ...presetKeyPatch(msg.category, "").higherTierPresetKeys } };
            }
            return p;
          });
          return { ...cur, customPresets: list, profiles };
        });
        await pushState(userId, msg.chatId);
        break;
      }

      case "accept_preview": {
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        const accepted = await acceptPreview(msg.chatId, msg.draftId, profile, userId);
        if (accepted && cur.enabled) await resumeSummaryBinding(msg.chatId, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "discard_preview": {
        dropPendingPreview(userId, msg.chatId, msg.draftId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "edit_preview": {
        patchPendingPreview(userId, msg.chatId, msg.draftId, msg.patch);
        break;
      }

      case "rebase_root": {
        if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
          break;
        }
        const result = await rebaseRoot(msg.chatId, msg.sourceChatId, userId);
        if (!result.ok) {
          const text = result.reason === "has_own"
            ? tr("backend.index.text.thisChatAlreadyHasMemoriesUseRebuild")
            : result.reason === "empty_source"
              ? tr("backend.index.text.thatChatHasNoMemoriesToInherit")
              : result.reason === "busy"
                ? tr("backend.index.text.memoriaIsAlreadyRebasingThisChat")
                : tr("backend.index.text.memoriaCanTRebaseAChatOnto");
          await notify(userId, "warn", text);
        } else {
          await notify(userId, "success", tr("backend.index.messages.memoriaSeededInheritedMemorBeforeTheGreeting", { count: result.count }));
          await resumeSummaryBinding(msg.chatId, userId);
        }
        await pushState(userId, msg.chatId);
        break;
      }

      case "rebuild_root": {
        if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
          break;
        }
        const result = await rebuildRoot(msg.chatId, msg.sourceChatId, userId);
        if (!result.ok) {
          const text = result.reason === "empty_source"
            ? tr("backend.index.text.thatChatHasNoMemoriesToInherit")
            : result.reason === "busy"
              ? tr("backend.index.text.memoriaIsAlreadyRebuildingThisChat")
              : tr("backend.index.text.memoriaCanTRebuildAChatOnto");
          await notify(userId, "warn", text);
          await pushState(userId, msg.chatId);
          break;
        }
        await notify(userId, "success", tr("backend.index.messages.memoriaRebuiltOntoInheritedMemorAndIs", { count: result.count }));
        await pushState(userId, msg.chatId);
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (profile) {
          await drainChapterBacklog(msg.chatId, profile, cur, userId).catch((err) => warn(`rebuild re-summarize failed: ${describeError(err)}`));
          await maybeRunArcCheck(msg.chatId, profile, cur, userId).catch(() => {});
          await resyncVisibility(msg.chatId, userId, profile.hideCoveredMessages).catch((err) => warn(`rebuild visibility resync failed: ${describeError(err)}`));
          await pushState(userId, msg.chatId);
        }
        break;
      }

      case "set_message_excluded": {
        const ids = Array.isArray(msg.messageIds) ? msg.messageIds.filter((x): x is string => typeof x === "string") : [];
        if (ids.length === 0) break;
        const messages = await spindle.chat.getMessages(msg.chatId);
        const byId = new Map(messages.map((m) => [m.id, m] as const));
        const coveredNow = msg.excluded ? (await buildCoverage(msg.chatId, userId)).coveredBy : null;
        const hideToUnhide: string[] = [];
        for (const id of ids) {
          const m = byId.get(id);
          if (!m) continue;
          const cur = (m as { metadata?: Record<string, unknown> }).metadata;
          const next: Record<string, unknown> = cur && typeof cur === "object" ? { ...cur } : {};
          if (msg.excluded) {
            next["lmb_excluded"] = true;
            const hidden = !!(m.extra && (m.extra as Record<string, unknown>).hidden);
            if (hidden && coveredNow?.has(id)) hideToUnhide.push(id);
          } else {
            delete next["lmb_excluded"];
          }
          await spindle.chat.updateMessage(msg.chatId, id, { metadata: next, skipChunkRebuild: true }).then(() => { m.metadata = next; }).catch((err) => {
            warn(`set_message_excluded: updateMessage failed for ${id}: ${describeError(err)}`);
          });
        }
        await refreshCodexExclusions(msg.chatId, userId, messages);
        if (hideToUnhide.length > 0) {
          await unhideCoveredMessages(msg.chatId, hideToUnhide, userId).catch(() => {});
        }
        if (!msg.excluded) {
          const cur = await loadSettings(userId);
          const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
          if (profile?.hideCoveredMessages) {
            const fresh = await spindle.chat.getMessages(msg.chatId);
            const coverage = await buildCoverage(msg.chatId, userId);
            const idSet = new Set(ids);
            const reincluded = fresh.filter((m) => idSet.has(m.id) && coverage.coveredBy.has(m.id));
            if (reincluded.length > 0) {
              await syncHiddenForCoveredMessages(msg.chatId, reincluded, coverage, userId, true).catch(() => {});
            }
          }
        }
        await notify(userId, "info", msg.excluded
          ? tr("backend.index.messages.memoriaWillLeaveMessageUntouched", { length: ids.length })
          : tr("backend.index.messages.memoriaWillCompressMessageAgain", { length: ids.length }));
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_accept_edits": {
        if (!setBusy(userId, msg.chatId, "codex", tr("updates.keep"))) break;
        try { await acceptHistoryEdits(msg.chatId, userId, msg.version); }
        finally { clearBusy(userId, msg.chatId, "codex"); await pushState(userId, msg.chatId); }
        break;
      }
      case "codex_update_now": {
        if (codexGated(await ensureLessons(userId))) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (!(await chatScope(userId, msg.chatId, cur)).codex) {
          await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
          break;
        }
        await snapshotCodexForUndo(msg.chatId, userId, "update");
        const scope = await chatScope(userId, msg.chatId, cur);
        await runCodexNow(msg.chatId, { ...profile, codexEnabled: true, autoCreate: profile.autoCreate && scope.books }, userId, msg.mode ?? "slow", cur);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_clear_stale": {
        if (!setBusy(userId, msg.chatId, "codex", tr("backend.index.messages.acceptingCurrentCodexRecords"))) break;
        try {
          await snapshotCodexForUndo(msg.chatId, userId, tr("backend.index.messages.clearStaleTags"));
          await clearCodexStaleFlags(msg.chatId, userId);
        } finally {
          clearBusy(userId, msg.chatId, "codex");
        }
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_read": {
        const files = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files, revision: getCodexRevision(msg.chatId) }, userId);
        break;
      }

      case "codex_backup": {
        const backup = await buildCodexBackup(msg.chatId, userId);
        const stamp = new Date(backup.savedAt).toISOString().replace(/[:.]/g, "-").slice(0, 19);
        send({
          type: "codex_backup_data",
          chatId: msg.chatId,
          filename: `lumibooks-codex-${msg.chatId.slice(0, 8)}-${stamp}.json`,
          content: JSON.stringify(backup, null, 2),
        }, userId);
        break;
      }

      case "codex_restore": {
        if (getBusy(userId).some((b) => b.kind === "codex" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexRestoreAgain"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        const profileMode = profile ? profile.codexRelationsTable : true;
        const cursor = await loadCursor(msg.chatId, userId);
        const parsedBackup = parseCodexBackup(msg.raw, cursor.relationsTableMode ?? profileMode);
        if ("error" in parsedBackup) {
          await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTRestoreThatBackup", { error: parsedBackup.error }));
          break;
        }
        await applyCodexBackup(msg.chatId, userId, parsedBackup);
        invalidateCodexInjectionCache(msg.chatId);
        const restoredFiles = parsedBackup.values.map((v) => v.key);
        if (profile) await publishCodexPool(msg.chatId, userId, profile, restoredFiles, "edit");
        try {
          await syncCodexEntries(msg.chatId, userId, parsedBackup.relationsTableMode ?? profileMode);
        } catch (err) {
          warn(`codex_restore entry sync failed: ${describeError(err)}`);
          await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
        }
        await notify(userId, "success", tr("backend.index.messages.memoriaRestoredCodexFile", { length: restoredFiles.length }));
        const files = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files, revision: getCodexRevision(msg.chatId) }, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_adopt": {
        if (getBusy(userId).some((b) => b.kind === "codex" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
          break;
        }
        const outcome = await adoptCodexFrom(msg.sourceChatId, msg.chatId, userId).catch((err) => {
          warn(`codex adopt failed: ${describeError(err)}`);
          return err instanceof Error ? err : new Error(String(err));
        });
        if (outcome instanceof Error) {
          await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTCarryThatCodexOver", { shortErrorText: shortErrorText(outcome) }));
          break;
        }
        if (outcome !== "ok") {
          const text = outcome === "has_own"
            ? tr("backend.index.text.thisChatAlreadyHasACodexWipe")
            : outcome === "no_source"
              ? tr("backend.index.text.thatChatHasNoCodexToCarry")
              : tr("backend.index.text.memoriaCanTCarryACodexOnto");
          await notify(userId, "warn", text);
          break;
        }
        invalidateCodexInjectionCache(msg.chatId);
        const adoptSettings = await loadSettings(userId);
        const adoptProfile = adoptSettings.profiles.find((p) => p.id === adoptSettings.activeProfileId);
        if (adoptProfile) await publishCodexPool(msg.chatId, userId, adoptProfile, [...CODEX_FILE_KEYS], "edit");
        try {
          await syncCodexEntries(msg.chatId, userId, adoptProfile?.codexRelationsTable);
        } catch (err) {
          warn(`codex_adopt entry sync failed: ${describeError(err)}`);
          await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
        }
        await notify(userId, "success", tr("backend.index.messages.memoriaCarriedTheCodexOverSheWill"));
        const adopted = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files: adopted, revision: getCodexRevision(msg.chatId) }, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_undo": {
        if (getBusy(userId).some((b) => b.kind === "codex" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
          break;
        }
        const snap = await readCodexUndo(msg.chatId, userId);
        if (!snap) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoCodexSnapshotToUndo"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        const profileMode = profile ? profile.codexRelationsTable : true;
        const parsedSnap = parseCodexBackup(snap, profileMode);
        if ("error" in parsedSnap) {
          await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTUndo", { error: parsedSnap.error }));
          break;
        }
        await applyCodexBackup(msg.chatId, userId, parsedSnap, snap.cursor);
        invalidateCodexInjectionCache(msg.chatId);
        // One undo per snapshot: keeping it would silently re-apply stale files.
        await clearCodexUndo(msg.chatId, userId);
        const undoneFiles = parsedSnap.values.map((v) => v.key);
        if (profile) await publishCodexPool(msg.chatId, userId, profile, undoneFiles, "edit");
        try {
          await syncCodexEntries(msg.chatId, userId, parsedSnap.relationsTableMode ?? profileMode);
        } catch (err) {
          warn(`codex_undo entry sync failed: ${describeError(err)}`);
          await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
        }
        await notify(userId, "success", tr("backend.index.messages.memoriaRolledTheCodexBack"));
        const undoneRaw = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files: undoneRaw, revision: getCodexRevision(msg.chatId) }, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_write_file": {
        if (!isCodexFileKey(msg.file)) {
          send({ type: "error", text: tr("backend.index.messages.unknownCodexFile", { file: msg.file }) }, userId);
          break;
        }
        if (!setBusy(userId, msg.chatId, "codex", tr("codexRepair.saving"))) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexSaveAgain"));
          break;
        }
        let files: Record<string, string>;
        try {
          const cur = await loadSettings(userId);
          const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
          const profileMode = profile ? profile.codexRelationsTable : true;
          // Hand-saves validate against the DISK mode so the file stays
          // consistent with its siblings. Overwriting a non-null recorded mode
          // here would cancel a pending migration and brick the old-mode files.
          const cursor = await loadCursor(msg.chatId, userId);
          const relationsTable = cursor.relationsTableMode ?? profileMode;
          let parsed: unknown;
          try {
            parsed = JSON.parse(msg.content);
          } catch (err) {
            await notify(userId, "error", tr("backend.index.messages.thatIsNotValidJson", { describeError: describeError(err) }));
            break;
          }
          const result = validateCodexFile(msg.file, parsed, { relationsTable });
          if (!result.ok) {
            const extra = result.errors.length > 1 ? tr("backend.index.extra.more", { length1: result.errors.length - 1 }) : "";
            await notify(userId, "error", tr("backend.index.messages.validationFailed", { errors0: result.errors[0], extra: extra }));
            break;
          }
          const changedFiles = await saveCodexEdit(msg.chatId, userId, msg.file, result.value, relationsTable);
          invalidateCodexInjectionCache(msg.chatId);
          // A hand-seeded codex must count as existing: injection and status key
          // off the cursor.
          await withCursorLock(msg.chatId, userId, async () => {
            const cur = await loadCursor(msg.chatId, userId);
            if (cur.relationsTableMode === null) {
              cur.relationsTableMode = relationsTable;
              await saveCursor(msg.chatId, cur, userId);
            }
          });
          if (profile) await publishCodexPool(msg.chatId, userId, profile, changedFiles, "edit");
          try {
            await syncCodexEntries(msg.chatId, userId, relationsTable);
          } catch (err) {
            warn(`codex_write_file entry sync failed: ${describeError(err)}`);
            await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
          }
          const { bundle, problems } = await loadCodex(msg.chatId, userId, { relationsTable });
          if (problems.length > 0) {
            // A dangling count computed against a bundle missing corrupt siblings
            // would blame references whose targets are fine on disk. Point at the
            // real culprit instead.
            const names = problems.map((p) => `${p.file}.json`).join(", ");
            await notify(userId, "warn", tr("backend.index.messages.savedButCouldNotBeReadSo", { names: names }));
          } else {
            const dangling = checkIntegrity(bundle);
            if (dangling.length > 0) {
              await notify(userId, "warn", tr("backend.index.messages.savedWithDanglingReferenceToFixIn", { length: dangling.length }));
            } else {
              await notify(userId, "success", tr("backend.index.messages.memoriaSavedJson", { file: msg.file }));
            }
          }
          files = await readCodexFilesRaw(msg.chatId, userId);
        } finally {
          invalidateCodexInjectionCache(msg.chatId);
          clearBusy(userId, msg.chatId, "codex");
        }
        send({ type: "codex_files", chatId: msg.chatId, files, savedFile: msg.file, savedSeq: msg.seq, revision: getCodexRevision(msg.chatId) }, userId);
        if ((await loadSettings(userId)).cacheFriendly) await notify(userId, "warn", tr("backend.cacheFriendly.handEditBreaksCache"));
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_reset": {
        if (!setBusy(userId, msg.chatId, "codex", tr("backend.index.messages.memoriaIsClearingTheCodex"))) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
          break;
        }
        try {
          await snapshotCodexForUndo(msg.chatId, userId, "wipe");
          const failed = await deleteCodex(msg.chatId, userId);
          invalidateCodexInjectionCache(msg.chatId);
          if (failed.length > 0) {
            await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTClearCodexFileTry", { length: failed.length }));
          } else {
            publishCodexWiped(msg.chatId, userId);
            let entriesCleared = true;
            try {
              await wipeCodexEntries(msg.chatId, userId);
            } catch (err) {
              entriesCleared = false;
              warn(`codex_reset entry wipe failed: ${describeError(err)}`);
              await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTClearTheCodexLorebook", { shortErrorText: shortErrorText(err) }));
            }
            if (entriesCleared) {
              await notify(userId, "info", tr("backend.index.messages.memoriaClearedTheCodexForThisChat"));
            }
          }
        } finally {
          clearBusy(userId, msg.chatId, "codex");
        }
        // The codex tab caches file contents; without a fresh push it keeps
        // rendering the wiped records.
        const wiped = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files: wiped, revision: getCodexRevision(msg.chatId) }, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_rebuild": {
        if (codexGated(await ensureLessons(userId))) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (!(await chatScope(userId, msg.chatId, cur)).codex) {
          await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
          break;
        }
        if (getBusy(userId).some((b) => b.kind === "codex" && b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
          break;
        }
        await snapshotCodexForUndo(msg.chatId, userId, "rebuild");
        await rebuildCodex(msg.chatId, profile, userId, msg.mode ?? "slow", cur);
        const rebuilt = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files: rebuilt, revision: getCodexRevision(msg.chatId) }, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_repair_references": {
        if (!setBusy(userId, msg.chatId, "codex", tr("codexRepair.busy"))) break;
        try {
          const settings = await loadSettings(userId);
          const profile = settings.profiles.find(p => p.id === settings.activeProfileId);
          if (!profile) break;
          const changed = await repairCodexReferences(msg.chatId, userId, profile.codexRelationsTable);
          if (changed.length) {
            invalidateCodexInjectionCache(msg.chatId);
            await publishCodexPool(msg.chatId, userId, profile, changed, "edit");
            await syncCodexEntries(msg.chatId, userId, profile.codexRelationsTable);
          }
          await notify(userId, "success", changed.length ? tr("codexRepair.success") : tr("codexRepair.noChanges"));
        } finally {
          invalidateCodexInjectionCache(msg.chatId);
          clearBusy(userId, msg.chatId, "codex");
          const files = await readCodexFilesRaw(msg.chatId, userId);
          send({ type: "codex_files", chatId: msg.chatId, files, revision: getCodexRevision(msg.chatId) }, userId);
          await pushState(userId, msg.chatId);
        }
        break;
      }

      case "codex_tidy": {
        if (codexGated(await ensureLessons(userId))) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (!(await chatScope(userId, msg.chatId, cur)).codex) {
          await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
          break;
        }
        const files = Array.isArray(msg.files) ? msg.files.filter(isCodexFileKey) : undefined;
        await runCodexTidy(msg.chatId, profile, userId, files && files.length ? files : undefined, msg.target);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_rebuild_files": {
        if (codexGated(await ensureLessons(userId))) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (!(await chatScope(userId, msg.chatId, cur)).codex) {
          await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
          break;
        }
        const files = Array.isArray(msg.files) ? msg.files.filter(isCodexFileKey) : [];
        if (files.length === 0) break;
        await snapshotCodexForUndo(msg.chatId, userId, tr("backend.index.messages.rebuildFiles"));
        await rebuildCodexFiles(msg.chatId, profile, userId, files);
        const rebuiltFiles = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files: rebuiltFiles, revision: getCodexRevision(msg.chatId) }, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_refresh": {
        if (codexGated(await ensureLessons(userId))) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        if (!profile.codexEnabled) {
          await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
          break;
        }
        await snapshotCodexForUndo(msg.chatId, userId, "catch-up");
        await refreshCodexFiles(msg.chatId, profile, userId);
        const refreshed = await readCodexFilesRaw(msg.chatId, userId);
        send({ type: "codex_files", chatId: msg.chatId, files: refreshed, revision: getCodexRevision(msg.chatId) }, userId);
        await pushState(userId, msg.chatId);
        break;
      }

      case "codex_set_file_state": {
        if (!isCodexFileKey(msg.file)) {
          send({ type: "error", text: tr("backend.index.messages.unknownCodexFile", { file: msg.file }) }, userId);
          break;
        }
        let profile: ReturnType<typeof normalizeProfile> = null;
        try {
          const cur = await loadSettings(userId);
          if (cur.cacheFriendly && cacheFriendlyFileLocked(msg.file)) {
            throw new Error(tr("backend.cacheFriendly.fileLocked"));
          }
          profile = cur.profiles.find((p) => p.id === cur.activeProfileId) ?? null;
          await setCodexFileState(msg.chatId, userId, msg.file, msg.state, profile?.codexRelationsTable);
        } catch (err) {
          if (msg.seq !== undefined) send({ type: "codex_file_state_saved", chatId: msg.chatId, file: msg.file, state: msg.state, seq: msg.seq, error: describeError(err) }, userId);
          throw err;
        }
        if (msg.seq !== undefined) send({ type: "codex_file_state_saved", chatId: msg.chatId, file: msg.file, state: msg.state, seq: msg.seq }, userId);
        if (profile) await publishCodexPool(msg.chatId, userId, profile, [msg.file], "states");
        await pushState(userId, msg.chatId);
        break;
      }

      case "wipe_books": {
        if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
          break;
        }
        const removed = await wipeBooksEntries(msg.chatId, userId);
        await notify(userId, removed > 0 ? "success" : "info",
          removed > 0
            ? tr("backend.index.messages.memoriaClearedEntrFromTheShelf", { removed: removed })
            : tr("backend.index.messages.theShelfIsAlreadyEmpty"));
        await pushState(userId, msg.chatId);
        break;
      }

      case "rebuild_books": {
        if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
          await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
          break;
        }
        const cur = await loadSettings(userId);
        const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
        if (!profile) break;
        const removed = await wipeBooksEntries(msg.chatId, userId);
        await notify(userId, "info", tr("backend.index.messages.memoriaClearedEntrAndIsReSummarizing", { removed: removed }));
        await pushState(userId, msg.chatId);
        await drainChapterBacklog(msg.chatId, profile, cur, userId).catch((err) => warn(`rebuild books re-summarize failed: ${describeError(err)}`));
        await maybeRunArcCheck(msg.chatId, profile, cur, userId).catch(() => {});
        await resyncVisibility(msg.chatId, userId, profile.hideCoveredMessages).catch(() => {});
        await pushState(userId, msg.chatId);
        break;
      }

      case "detach_root": {
        const removed = await detachRoot(msg.chatId, userId);
        const text = removed === 0
          ? tr("backend.index.text.thisChatHasNoInheritedMemoriesTo")
          : tr("backend.index.text.memoriaDetachedInheritedMemor", { removed: removed });
        await notify(userId, "info", text);
        await pushState(userId, msg.chatId);
        break;
      }

      case "lesson_patch": {
        if (msg.course !== "books" && msg.course !== "codex") break;
        // Persist silently: a state push here would re-render over the stage.
        await patchLessonCourse(userId, msg.course, msg.patch ?? {});
        break;
      }

      case "lesson_complete": {
        if (msg.course !== "books" && msg.course !== "codex") break;
        const grade =
          msg.grade === "gilded" || msg.grade === "silver" || msg.grade === "bronze" || msg.grade === "apprentice"
            ? msg.grade
            : "apprentice";
        const wrong = typeof msg.wrong === "number" && Number.isFinite(msg.wrong) ? Math.max(0, Math.round(msg.wrong)) : 0;
        const total = typeof msg.total === "number" && Number.isFinite(msg.total) ? Math.max(0, Math.round(msg.total)) : 0;
        await completeLessonCourse(userId, msg.course, wrong, total, grade, msg.signedName ?? null, msg.answers);
        await pushState(userId, msg.chatId);
        break;
      }

      case "lesson_reset": {
        if (msg.course !== "books" && msg.course !== "codex") break;
        await resetLessonCourse(
          userId,
          msg.course,
          msg.mode === "section" ? "section" : "course",
          msg.section,
          msg.answerIds,
        );
        await pushState(userId, msg.chatId);
        break;
      }

      case "lesson_seal_skip": {
        await skipCourseSeal(userId, msg.course === "codex" ? "codex" : "books");
        await pushState(userId, msg.chatId);
        break;
      }

      default:
        debug(userId, `unknown frontend msg type`, (msg as { type?: string }).type);
    }
    if (CACHE_BREAKING_ACTIONS.has(msg.type) && "chatId" in msg && msg.chatId && (await loadSettings(userId)).cacheFriendly) bumpCacheEpoch(msg.chatId, userId);
    recordFrontendAction(userId, msg, "finished");
  } catch (err) {
    recordFrontendAction(userId, msg, "failed");
    const description = describeError(err);
    if (msg.type === "prompt_breakdown") {
      send({ type: "prompt_breakdown", requestId: msg.requestId, chatId: msg.chatId, error: description }, userId);
      return;
    }
    error(`frontend handler failed: ${description}`);
    if (msg.type === "summary_import" || msg.type === "summary_export" || msg.type === "summary_import_resolve") {
      send({ type: "summary_transfer_status", status: { id: getSummaryTransfer(userId, msg.chatId)?.id ?? "local", chatId: msg.chatId, stage: "error", text: description } }, userId);
      return;
    }
    send({ type: msg.type === "ready" || msg.type === "refresh" ? "state_error" : "error", text: description }, userId);
  }
});

registerBookAnomalyCallback((userId, tone, text) => {
  void notify(userId, tone, text);
});

registerInjectionAnomalyCallback((userId, text) => {
  void notify(userId, "error", text);
});

registerLessonsAnomalyCallback((userId, text) => {
  void notify(userId, "error", text);
});

registerForkAnomalyCallback((userId, text) => {
  void notify(userId, "error", text);
});

const rpcAccounts = new Set<string>();
function activateRpc(account?: string) {
  if (!account || rpcAccounts.has(account)) return;
  registerHookEndpoints(account);
  // The state push can outlive the delegated Codex write.
  registerLumiAgentCodex(AsyncLocalStorage.bind((_userId: string, chatId: string) => {
    invalidateCodexInjectionCache(chatId);
    void pushState(account, chatId);
  }), account);
  rpcAccounts.add(account);
  void loadSettings(account).catch(err => warn(`cache mode initialization failed: ${describeError(err)}`));
}
spindle.on("GENERATION_STARTED", (_, user) => activateRpc(user));
info("LumiBooks loaded.");
