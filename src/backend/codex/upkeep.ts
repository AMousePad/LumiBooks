import { readMessages } from "../host/messages";
import { type CodexTidyTarget, resolveTidyTarget } from "../../shared/codex-tidy";
import { t as tr } from "../../i18n";
import type { LMBProfile } from "../../shared/profile";
import { describeError, warn } from "../host/runtime";
import { appendStreamText, clearBusy, registerAborter, setBusy, updateProgressNumbers } from "../shelf/busy";
import { loadSettings } from "../host/storage";
import { AbortedSummarizerError } from "../shelf/summarizer";
import { CodexContextError, CodexValidationError, runCodexAgent } from "./agent";
import { snapshotCodexForUndo } from "./backup";
import { invalidateCodexInjectionCache, publishCodexPool } from "./cache";
import { cb, CONTEXT_ERROR_RE, reportCodexFailure } from "./callbacks";
import { activatedLoreText, activeStoryContext, effectiveLoreLimitTokens } from "./context";
import { syncEntriesGuarded } from "./mirror";
import { buildCodexRebuildMessage, buildCodexRefreshMessage, buildCodexTidyMessage, type CodexRunNotes, frozenCodexFiles, makeCodexPromptCtx, renderCodexFileSections } from "./prompt";
import { CODEX_FILE_KEYS, type CodexBundle, type CodexFileKey, type CodexFileValue, emptyCodexFile, isCodexFileKey } from "./schema";
import { applyCodexFileState, type CodexFileState, loadCodex, loadCursor, saveCursor, withCursorLock } from "./store";
import { countCodexText } from "./tokens";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export async function setCodexFileState(
  chatId: string,
  userId: string,
  file: CodexFileKey,
  state: CodexFileState,
  relationsTableFallback?: boolean,
): Promise<void> {
  await withCursorLock(chatId, userId, async () => {
    const cursor = await loadCursor(chatId, userId);
    applyCodexFileState(cursor, file, state);
    await saveCursor(chatId, cursor, userId);
  });
  invalidateCodexInjectionCache(chatId, false);
  // Only cursor policy changed; cached file contents are still current.
  // Mirror the switch onto the synced entries (disabled flag, and relations
  // folding in or out of entity entries).
  await syncEntriesGuarded(chatId, userId, relationsTableFallback);
}

/** Tidy to a measured size with a hard shared cap of six model calls. */
export async function runCodexTidy(
  chatId: string,
  profile: LMBProfile,
  userId: string,
  only: CodexFileKey[] | undefined,
  target: CodexTidyTarget,
): Promise<void> {
  if (!setBusy(userId, chatId, "codex", tr("backend.codex.index.runCodexTidy.memoriaIsTidyingTheCodex"))) {
    cb?.onToast(userId, "warn", tr("backend.codex.index.runCodexTidy.memoriaIsAlreadyWorkingOnTheCodex"));
    return;
  }
  const controller = new AbortController();
  registerAborter(userId, chatId, "codex", controller);
  const callBudget = { remaining: 6, used: 0 };
  let started = false;
  try {
    const cursor = await loadCursor(chatId, userId);
    if (cursor.relationsTableMode !== null && cursor.relationsTableMode !== profile.codexRelationsTable) {
      cb?.onToast(userId, "warn", tr("backend.codex.index.runCodexTidy.theRelationsFormatChangedRunUpdateNow"));
      return;
    }
    const diskMode = cursor.relationsTableMode ?? profile.codexRelationsTable;
    let { bundle, problems } = await loadCodex(chatId, userId, { relationsTable: diskMode });
    const frozenFiles = frozenCodexFiles(cursor.fileStates);
    const broken = new Set(problems.map((p) => p.file));
    const targets = [...new Set(only ?? CODEX_FILE_KEYS)].filter(
      (k) => !frozenFiles.has(k) && !broken.has(k) && !fileIsEmpty(bundle, k),
    );
    if (!targets.length) {
      cb?.onToast(userId, "info", tr("backend.codex.index.runCodexTidy.nothingToTidyThoseRecordsAreEmpty"));
      return;
    }
    const measure = async (): Promise<{ tokens: number; approximate: boolean }> => {
      const sections = renderCodexFileSections(bundle);
      let tokens = 0;
      let approximate = false;
      for (const key of targets) {
        const count = await countCodexText(sections[key], userId);
        tokens += count.tokens;
        approximate ||= count.approximate;
      }
      return { tokens, approximate };
    };
    let current = await measure();
    // Resolve percentages once against the starting size, never the shrinking size.
    const { limit, modelTarget } = resolveTidyTarget(current.tokens, target);
    if (current.tokens <= limit) {
      cb?.onToast(userId, "info", tr("backend.codex.index.runCodexTidy.theSelectedRecordsAlreadyFitTokensLimit", { limit: limit }));
      return;
    }
    await snapshotCodexForUndo(chatId, userId, "tidy");
    started = true;
    const tidySettings = await loadSettings(userId);
    // A single batched reply leaves the six-call budget available for compaction.
    const promptCtx = { ...makeCodexPromptCtx(profile, tidySettings.customPresets, frozenFiles), sequential: false };
    const progressBase = { chars: 0, thinking: 0 };
    while (current.tokens > limit && callBudget.remaining > 0) {
      if (controller.signal.aborted) throw new AbortedSummarizerError();
      appendStreamText(userId, chatId, "codex", "text", tr("backend.codex.index.runCodexTidy.tidyTokensLimitModelTargetCallsLeft", { tokens: current.tokens, limit: limit, modelTarget: modelTarget, remaining: callBudget.remaining }));
      const result = await runCodexAgent({
        chatId, userId, profile, promptCtx, bundle,
        chunk: [], chunkLabel: "", chunkFirstIndex: 0,
        notes: { reconcile: false, migrateToTable: false, migrateToInline: false, loadProblems: [] },
        lore: null, storySoFar: null,
        userTextOverride: buildCodexTidyMessage(promptCtx, bundle, targets, { current: current.tokens, modelTarget, limit, callsLeft: callBudget.remaining }),
        coverageFiles: targets, writableFiles: targets, skipVerify: true, callBudget, progressBase,
        externalSignal: controller.signal,
        onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, "codex", chars, thinking),
        onDelta: (kind, delta) => appendStreamText(userId, chatId, "codex", kind, delta),
      });
      const reloaded = await loadCodex(chatId, userId, { relationsTable: diskMode });
      const reloadProblems = reloaded.problems.filter((p) => targets.includes(p.file));
      if (reloadProblems.length) {
        // Preserve the file and first underlying reason in the toast. The generic
        // error path shortens messages to one sentence and would hide the remedy.
        const details = reloadProblems.map((p) => {
          const reason = p.errors[0]!.replace(/\s+/g, " ").trim();
          return `${p.file}.json: ${reason.length > 240 ? `${reason.slice(0, 239)}…` : reason}`;
        }).join("; ");
        throw new CodexValidationError(tr("backend.codex.index.runCodexTidy.aCodexFileCouldNotBeRead", { details }));
      }
      bundle = reloaded.bundle;
      current = await measure();
      invalidateCodexInjectionCache(chatId);
      if (result.changedFiles.length) {
        await publishCodexPool(chatId, userId, profile, result.changedFiles, "tidy");
        await syncEntriesGuarded(chatId, userId, profile.codexRelationsTable);
      }
      cb?.onStateChange(userId, chatId);
    }
    const size = `${current.approximate ? "~" : ""}${current.tokens}`;
    cb?.onToast(userId, current.tokens <= limit ? "success" : "warn",
      current.tokens <= limit
        ? tr("backend.codex.index.runCodexTidy.codexTidiedToTokensLimitInModel", { size: size, limit: limit, used: callBudget.used })
        : tr("backend.codex.index.runCodexTidy.stoppedAfterModelCallsTokensStillAbove", { used: callBudget.used, size: size, limit: limit }));
  } catch (err) {
    if (err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.codex.index.runCodexTidy.tidyingStoppedCompletedEditsAreKeptUndo"));
      return;
    }
    warn(`codex tidy failed: ${describeError(err)}`);
    reportCodexFailure(userId, chatId, "tidy", err);
  } finally {
    // Validation failures can keep clean files; cancellation can follow a completed pass.
    if (started) {
      invalidateCodexInjectionCache(chatId);
      await syncEntriesGuarded(chatId, userId, profile.codexRelationsTable).catch((err) => warn(`tidy sync: ${describeError(err)}`));
      cb?.onStateChange(userId, chatId);
    }
    clearBusy(userId, chatId, "codex");
  }
}

/** One ultra-shaped pass that rewrites the refresh-pending files from the
 * story's active context. The cursor never moves. */
export async function refreshCodexFiles(chatId: string, profile: LMBProfile, userId: string): Promise<void> {
  if (!setBusy(userId, chatId, "codex", tr("backend.codex.index.refreshCodexFiles.memoriaIsCatchingUpReEnabledRecords"))) {
    cb?.onToast(userId, "warn", tr("backend.codex.index.refreshCodexFiles.memoriaIsAlreadyWorkingOnTheCodex"));
    return;
  }
  const controller = new AbortController();
  registerAborter(userId, chatId, "codex", controller);
  try {
    const cursor = await loadCursor(chatId, userId);
    if (cursor.relationsTableMode !== null && cursor.relationsTableMode !== profile.codexRelationsTable) {
      cb?.onToast(userId, "warn", tr("backend.codex.index.refreshCodexFiles.theRelationsFormatChangedRunUpdateNow"));
      return;
    }
    const frozen = frozenCodexFiles(cursor.fileStates);
    const targets = cursor.refreshPending.filter((f): f is CodexFileKey => isCodexFileKey(f) && !frozen.has(f));
    if (targets.length === 0) {
      cb?.onToast(userId, "info", tr("backend.codex.index.refreshCodexFiles.noReEnabledRecordsAreWaitingFor"));
      return;
    }
    await snapshotCodexForUndo(chatId, userId, "catch-up");
    const diskMode = cursor.relationsTableMode ?? profile.codexRelationsTable;
    const { bundle, problems } = await loadCodex(chatId, userId, { relationsTable: diskMode });
    const messages = await readMessages(chatId);
    const { books, tailTranscript } = await activeStoryContext(chatId, userId, messages);
    const lore = await activatedLoreText(chatId, userId, effectiveLoreLimitTokens(profile));
    const notes: CodexRunNotes = {
      reconcile: false,
      migrateToTable: false,
      migrateToInline: false,
      loadProblems: problems.map((p) => `${p.file}.json`),
    };
    const refreshSettings = await loadSettings(userId);
    const promptCtx = makeCodexPromptCtx(profile, refreshSettings.customPresets, frozen);
    const result = await runCodexAgent({
      chatId,
      userId,
      profile,
      promptCtx,
      bundle,
      chunk: [],
      chunkLabel: "",
      chunkFirstIndex: 0,
      notes,
      lore,
      storySoFar: null,
      userTextOverride: buildCodexRefreshMessage(promptCtx, bundle, targets, books, tailTranscript, notes, lore),
      coverageFiles: targets,
      skipVerify: true,
      externalSignal: controller.signal,
      onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, "codex", chars, thinking),
      onDelta: (kind, delta) => appendStreamText(userId, chatId, "codex", kind, delta),
    });
    invalidateCodexInjectionCache(chatId);
    await withCursorLock(chatId, userId, async () => {
      const live = await loadCursor(chatId, userId);
      live.refreshPending = live.refreshPending.filter((f) => !(targets as string[]).includes(f));
      await saveCursor(chatId, live, userId);
    });
    await publishCodexPool(chatId, userId, profile, result.changedFiles, "refresh");
    await syncEntriesGuarded(chatId, userId, profile.codexRelationsTable);
    cb?.onToast(userId, "success", tr("backend.codex.index.refreshCodexFiles.memoriaCaughtUpRecord", { length: targets.length }));
    cb?.onStateChange(userId, chatId);
  } catch (err) {
    if (err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.codex.index.refreshCodexFiles.memoriaSetsTheCatchUpAside"));
      return;
    }
    warn(`codex refresh failed: ${describeError(err)}`);
    reportCodexFailure(userId, chatId, "refresh", err);
    if (!(err instanceof CodexContextError) && CONTEXT_ERROR_RE.test(describeError(err))) {
      cb?.onToast(userId, "warn", tr("backend.codex.index.refreshCodexFiles.theCatchUpPassNeedsTheCodex"));
    }
  } finally {
    clearBusy(userId, chatId, "codex");
  }
}

function fileIsEmpty(bundle: CodexBundle, key: CodexFileKey): boolean {
  const v = bundle[key] as unknown as Record<string, unknown[]>;
  return Object.values(v).every((arr) => !Array.isArray(arr) || arr.length === 0);
}

/** The rebuild pass's prompt view: targets blanked so stale contents cannot
 * anchor the rewrite. User-locked entities (whole-row or field locks) stay
 * visible, the agent must keep building around them. */
function blankTargets(bundle: CodexBundle, targets: readonly CodexFileKey[]): CodexBundle {
  const out: CodexBundle = { ...bundle };
  for (const t of targets) {
    if (t === "characters" || t === "locations" || t === "things") {
      out[t] = {
        entities: bundle[t].entities.filter(
          (e) => e.locked === true || (Array.isArray(e.lockedFields) && e.lockedFields.length > 0),
        ),
      };
    } else {
      (out as Record<CodexFileKey, CodexFileValue>)[t] = emptyCodexFile(t);
    }
  }
  return out;
}

/** One ultra-shaped pass that regenerates the chosen files from the story's
 * active context. Non-destructive: the disk files are only replaced when the
 * run finishes clean, and the cursor never moves. */
export async function rebuildCodexFiles(
  chatId: string,
  profile: LMBProfile,
  userId: string,
  only: CodexFileKey[],
): Promise<void> {
  if (!setBusy(userId, chatId, "codex", tr("backend.codex.index.rebuildCodexFiles.memoriaIsRebuildingCodexRecords"))) {
    cb?.onToast(userId, "warn", tr("backend.codex.index.rebuildCodexFiles.memoriaIsAlreadyWorkingOnTheCodex"));
    return;
  }
  const controller = new AbortController();
  registerAborter(userId, chatId, "codex", controller);
  try {
    const cursor = await loadCursor(chatId, userId);
    if (cursor.relationsTableMode !== null && cursor.relationsTableMode !== profile.codexRelationsTable) {
      cb?.onToast(userId, "warn", tr("backend.codex.index.rebuildCodexFiles.theRelationsFormatChangedRunUpdateNow"));
      return;
    }
    const frozen = frozenCodexFiles(cursor.fileStates);
    const targets = only.filter((k) => !frozen.has(k));
    if (targets.length === 0) {
      cb?.onToast(userId, "info", tr("backend.codex.index.rebuildCodexFiles.thoseRecordsAreFrozenUnfreezeThemFirst"));
      return;
    }
    await snapshotCodexForUndo(chatId, userId, tr("backend.index.messages.rebuildFiles"));
    const diskMode = cursor.relationsTableMode ?? profile.codexRelationsTable;
    const { bundle, problems } = await loadCodex(chatId, userId, { relationsTable: diskMode });
    const messages = await readMessages(chatId);
    const { books, tailTranscript } = await activeStoryContext(chatId, userId, messages);
    const lore = await activatedLoreText(chatId, userId, effectiveLoreLimitTokens(profile));
    const notes: CodexRunNotes = {
      reconcile: false,
      migrateToTable: false,
      migrateToInline: false,
      loadProblems: problems.map((p) => `${p.file}.json`),
    };
    const rebuildSettings = await loadSettings(userId);
    const promptCtx = makeCodexPromptCtx(profile, rebuildSettings.customPresets, frozen);
    // The prompt shows the targets wiped while staging runs against the real
    // files, so locked rows, locked fields, and the resolved-thread archive
    // all survive through the agent's rewrite.
    const promptBundle = blankTargets(bundle, targets);
    const result = await runCodexAgent({
      chatId,
      userId,
      profile,
      promptCtx,
      bundle,
      chunk: [],
      chunkLabel: "",
      chunkFirstIndex: 0,
      notes,
      lore,
      storySoFar: null,
      userTextOverride: buildCodexRebuildMessage(promptCtx, promptBundle, targets, books, tailTranscript, notes, lore),
      coverageFiles: targets,
      skipVerify: true,
      externalSignal: controller.signal,
      onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, "codex", chars, thinking),
      onDelta: (kind, delta) => appendStreamText(userId, chatId, "codex", kind, delta),
    });
    invalidateCodexInjectionCache(chatId);
    await publishCodexPool(chatId, userId, profile, result.changedFiles, "refresh");
    await syncEntriesGuarded(chatId, userId, profile.codexRelationsTable);
    cb?.onToast(userId, "success", tr("backend.codex.index.rebuildCodexFiles.memoriaRebuiltRecordFromTheStory", { length: targets.length }));
    cb?.onStateChange(userId, chatId);
  } catch (err) {
    if (err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.codex.index.rebuildCodexFiles.memoriaSetsTheRebuildAside"));
      return;
    }
    warn(`codex record rebuild failed: ${describeError(err)}`);
    reportCodexFailure(userId, chatId, "rebuild", err);
    if (!(err instanceof CodexContextError) && CONTEXT_ERROR_RE.test(describeError(err))) {
      cb?.onToast(userId, "warn", tr("backend.codex.index.rebuildCodexFiles.theRebuildPassNeedsTheCodexModel"));
    }
  } finally {
    clearBusy(userId, chatId, "codex");
  }
}
