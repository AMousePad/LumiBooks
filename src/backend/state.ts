import { summaryBindingRule, countBindingBacklog } from "./binding";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import type { ChapterView, ArcView, FrontendState, ConnectionOption, MessageStub, RootSourceOption } from "../types";
import type { ChatMessage } from "./coverage";
import { approximateTokensFromChars } from "../shared";
import { loadSettings } from "./storage";
import { buildCoverage, computeCoverageStats, countCompressibleEligible, withLiveMessageRanges } from "./coverage";
import { memoryScope } from "../shared";
import { findBookForChat, listLmbEntries, listRootCandidates, reassertChatBinding } from "./world-book";
import { listConnections, resolveConnection } from "./summarizer";
import { extraContextActive, getBusy, getLastFailure, getPendingPreviews } from "./pipeline";
import { getCodexTokenCounts, getCodexPanelState, getCodexRevision, getCodexStatus } from "./codex/index";
import { codexUndoInfo } from "./codex/backup";
import { listCodexChatIds, loadCursor } from "./codex/store";
import { effectiveProfile, ensureLessons } from "./lessons";
import { ensureForkAdoption } from "./fork";
import { describeError, warn } from "./runtime";
import { lumiCacheAvailable } from "./cache-friendly";
import { BUILTIN_ARC_PRESETS, BUILTIN_CHAPTER_PRESETS, BUILTIN_CODEX_PRESETS, BUILTIN_VOLUME_PRESETS } from "./presets";

type ChatMessageDTO = ChatMessage;

const CODEX_SOURCES_TTL_MS = 8000;
const codexSourcesCache = new Map<string, { at: number; data: RootSourceOption[] }>();

/** Chats holding a codex this one could continue from. Cached: this runs on
 * every state push for a chat without a codex, and costs a read per chat. */
async function listCodexSources(chatId: string, userId: string): Promise<RootSourceOption[]> {
  const cached = codexSourcesCache.get(userId);
  const all = cached && Date.now() - cached.at < CODEX_SOURCES_TTL_MS
    ? cached.data
    : await (async () => {
        const ids = await listCodexChatIds(userId);
        const out: RootSourceOption[] = [];
        for (const id of ids) {
          const chat = await spindle.chats.get(id, userId).catch(() => null);
          if (!chat) continue;
          out.push({ chatId: id, chatName: chat.name?.trim() || id.slice(0, 8), entryCount: 0 });
        }
        out.sort((a, b) => a.chatName.localeCompare(b.chatName));
        if (codexSourcesCache.size > 200) codexSourcesCache.clear();
        codexSourcesCache.set(userId, { at: Date.now(), data: out });
        return out;
      })();
  return all.filter((s) => s.chatId !== chatId);
}

export async function buildState(userId: string, requestedChatId?: string | null): Promise<FrontendState> {
  const settings = await loadSettings(userId);
  const activeProfile =
    settings.profiles.find((p) => p.id === settings.activeProfileId) ?? settings.profiles[0]!;
  const lessons = await ensureLessons(userId);
  // Codex-derived fields respect the Course 2 gate; the raw profile still
  // ships so Tuning shows the user's real values.

  let chat;
  if (requestedChatId) {
    chat = await spindle.chats.get(requestedChatId, userId).catch(() => null);
  } else {
    chat = await spindle.chats.getActive(userId).catch(() => null);
  }

  const scope = memoryScope(settings, chat?.id ?? "", chat?.character_id);
  const codexProfile = effectiveProfile({ ...activeProfile, codexEnabled: scope.codex }, lessons);
  const [connectionsRaw, rootCandidatesRaw] = await Promise.all([
    listConnections(userId),
    listRootCandidates(userId).catch(() => []),
  ]);
  const connections: ConnectionOption[] = connectionsRaw.map((c) => ({
    id: c.id,
    name: c.name,
    provider: c.provider,
    model: c.model,
    isDefault: c.is_default,
    hasApiKey: c.has_api_key,
  }));
  const allRootCandidates: RootSourceOption[] = rootCandidatesRaw.map((c) => ({
    chatId: c.chatId,
    chatName: c.chatName,
    entryCount: c.entryCount,
  }));
  const resolved = await resolveConnection(activeProfile, userId).catch(() => null);
  const lumiCache = await lumiCacheAvailable(userId).catch((err) => {
    warn(`LumiCache status read failed: ${describeError(err)}`);
    return false;
  });

  const baseState: FrontendState = {
    userId,
    activeChatId: null,
    activeChatName: null,
    activeCharacterId: null,
    activeCharacterName: null,
    settings,
    activeProfile,
    chapters: [],
    arcs: [],
    volumes: [],
    higherBooks: [],
    bookId: null,
    bookName: null,
    connections,
    resolvedSidecarConnectionId: resolved?.id ?? null,
    coverage: {
      totalMessages: 0,
      coveredMessages: 0,
      uncoveredMessages: 0,
      approxUncoveredTokens: 0,
      lagSatisfied: false,
      windowAvailable: false,
    },
    busy: getBusy(userId),
    lastFailure: null,
    messages: [],
    chapterPresets: BUILTIN_CHAPTER_PRESETS,
    arcPresets: BUILTIN_ARC_PRESETS,
    volumePresets: BUILTIN_VOLUME_PRESETS,
    codexPresets: BUILTIN_CODEX_PRESETS,
    customPresets: settings.customPresets,
    pendingPreviews: [],
    backlogChapters: 0,
    backlogArcs: 0,
    rootOrigin: null,
    rootOriginName: null,
    rootEntryCount: 0,
    availableRoots: allRootCandidates,
    codexExists: false,
    codexBacklog: 0,
    codexBacklogPasses: 0,
    codexLastRunAt: null,
    codexUndoAt: null,
    codexUndoReason: null,
    codexSources: [],
    codexRootOrigin: null,
    codexRootOriginName: null,
    codexInjectedTokens: 0,
    codexFileStates: {},
    codexStaleFiles: [],
    codexRefreshPending: [],
    codexFileTokens: {},
    codexTokensApproximate: true,
    codexTokensError: null,
    codexRevision: 0,
    lessons,
    lumiCacheAvailable: lumiCache,
  };

  if (!chat) return baseState;

  if (settings.enabled) {
    await ensureForkAdoption(chat.id, userId).catch(() => {});
    await reassertChatBinding(chat.id, userId).catch(() => {});
  }

  const bookId = await findBookForChat(chat.id, userId);
  const bookName =
    bookId !== null ? (await spindle.world_books.get(bookId, userId).catch(() => null))?.name ?? null : null;

  let messages: ChatMessageDTO[] = [];
  try {
    messages = await spindle.chat.getMessages(chat.id);
  } catch (err) {
    warn(`failed to read messages for chat ${chat.id.slice(0, 8)}: ${describeError(err)}`);
  }

  const entries = withLiveMessageRanges(await listLmbEntries(chat.id, userId).catch(() => []), messages);
  const coverage = await buildCoverage(chat.id, userId, entries);
  // The advertised backlog must match what the filing paths can actually
  // drain, which in extra-context mode means ghost-aware coverage.
  const backlogCoverage = extraContextActive(activeProfile)
    ? await buildCoverage(chat.id, userId, entries, true)
    : coverage;
  const fileable = computeCoverageStats(messages, extraContextActive(codexProfile) ? backlogCoverage : coverage, activeProfile);
  const stats = { ...computeCoverageStats(messages, coverage, activeProfile), lagSatisfied: fileable.lagSatisfied, windowAvailable: fileable.windowAvailable };
  const compressibleSize = countCompressibleEligible(messages, backlogCoverage, activeProfile);
  const windowDenom = Math.max(1, activeProfile.windowValue);
  const backlogChapters = Math.max(0, Math.floor(compressibleSize / windowDenom));
  const backlogArcs = countBindingBacklog(coverage.activeEntries, 1, summaryBindingRule(activeProfile, 2));

  const activeIds = new Set(coverage.activeEntries.map((e) => e.raw.id));

  const chapters: ChapterView[] = [];
  const arcs: ArcView[] = [];
  const volumes: ArcView[] = [];
  const higherBooks: ArcView[] = [];
  for (const e of entries) {
    const view: ChapterView = {
      entryId: e.raw.id,
      bookId: e.raw.world_book_id,
      comment: e.raw.comment || "",
      content: e.raw.content || "",
      meta: e.meta,
      active: activeIds.has(e.raw.id),
      contentTokens: approximateTokensFromChars((e.raw.content || "").length),
      contentChars: (e.raw.content || "").length,
      sourceTokensInput: e.meta.tokenCountInput || 0,
      isRoot: !!e.meta.isRoot,
      isGhost: e.meta.ghost === true,
    };
    if (e.meta.tier > 3) {
      higherBooks.push({ ...view, sourceChapterEntryIds: e.meta.sourceChapterEntryIds ?? [] });
    } else if (e.meta.tier === 3) {
      volumes.push({ ...view, sourceChapterEntryIds: e.meta.sourceChapterEntryIds ?? [] });
    } else if (e.meta.tier === 2) {
      arcs.push({ ...view, sourceChapterEntryIds: e.meta.sourceChapterEntryIds ?? [] });
    } else {
      chapters.push(view);
    }
  }
  chapters.sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0));
  arcs.sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0));
  volumes.sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0));

  const stagedIds = new Set(backlogCoverage.activeEntries.filter((e) => e.meta.ghost && e.raw.disabled).flatMap((e) => e.meta.msgIds));
  const messageStubs: MessageStub[] = messages.map((m) => {
    const covered = coverage.coveredBy.get(m.id) ?? null;
    const hidden = !!(m.extra && (m.extra as Record<string, unknown>).hidden);
    const excluded = !!((m as { metadata?: Record<string, unknown> }).metadata?.["lmb_excluded"] === true);
    const preview = (m.content || "").slice(0, 220).replace(/\s+/g, " ").trim();
    const charCount = (m.content || "").length;
    return {
      id: m.id,
      role: m.role,
      preview,
      charCount,
      approxTokens: approximateTokensFromChars(charCount),
      hidden,
      covered: !!covered,
      staged: stagedIds.has(m.id),
      coveredByEntryId: covered,
      indexInChat: m.index_in_chat,
      excluded,
    };
  });

  let characterName: string | null = null;
  if (chat.character_id) {
    try {
      const character = await spindle.characters.get(chat.character_id, userId);
      characterName = character?.name ?? null;
    } catch (_) { void _; }
  }

  const codexStatus = await getCodexStatus(chat.id, userId, codexProfile).catch((err) => {
    warn(`codex status failed: ${describeError(err)}`);
    return { exists: false, backlog: 0, lastRunAt: null, backlogPasses: 0, unavailable: true, replayPaused: false };
  });
  const codexPanel = await getCodexPanelState(chat.id, userId).catch(() => ({ fileStates: {}, staleFiles: [], refreshPending: [] }));
  const undo = await codexUndoInfo(chat.id, userId).catch(() => null);
  // Mutually exclusive: the picker only shows without a codex, the origin
  // line only with one, so this costs one read either way.
  const codexSources: RootSourceOption[] = codexStatus.exists
    ? []
    : await listCodexSources(chat.id, userId).catch(() => []);
  const codexCursor = codexStatus.exists
    ? await loadCursor(chat.id, userId).catch(() => null)
    : null;
  const codexRootOrigin = codexCursor?.rootOrigin ?? null;
  const codexRootOriginName = codexRootOrigin
    ? ((await spindle.chats.get(codexRootOrigin, userId).catch(() => null))?.name?.trim()
      || codexRootOrigin.slice(0, 8))
    : null;
  let codexTokensError: string | null = null;
  const codexCounts = await getCodexTokenCounts(chat.id, userId, codexProfile).catch((err) => {
    codexTokensError = describeError(err);
    warn(`codex token count failed for ${chat.id}: ${codexTokensError}`);
    return { files: {}, constant: 0, approximate: true };
  });
  const codexFileTokens = codexCounts.files;
  const codexInjectedTokens = settings.enabled && codexProfile.codexEnabled ? codexCounts.constant : 0;

  const rootEntries = entries.filter((e) => e.meta.isRoot);
  const rootOrigin = rootEntries.find((e) => e.meta.rootOrigin)?.meta.rootOrigin ?? null;
  const rootOriginName = rootOrigin
    ? (allRootCandidates.find((c) => c.chatId === rootOrigin)?.chatName ?? rootOrigin.slice(0, 8))
    : null;

  return {
    ...baseState,
    activeChatId: chat.id,
    activeChatName: chat.name,
    activeCharacterId: chat.character_id,
    activeCharacterName: characterName,
    chapters,
    arcs,
    volumes,
    higherBooks,
    bookId,
    bookName,
    coverage: stats,
    lastFailure: getLastFailure(userId, chat.id),
    messages: messageStubs,
    pendingPreviews: getPendingPreviews(userId, chat.id),
    backlogChapters,
    backlogArcs,
    rootOrigin,
    rootOriginName,
    rootEntryCount: rootEntries.length,
    availableRoots: allRootCandidates.filter((c) => c.chatId !== chat.id),
    codexExists: codexStatus.exists,
    codexBacklog: codexStatus.backlog,
    codexReplayPaused: codexStatus.replayPaused,
    codexEditVersion: "editVersion" in codexStatus ? codexStatus.editVersion : undefined,
    codexStatusUnavailable: codexStatus.unavailable,
    codexBacklogPasses: codexStatus.backlogPasses,
    codexLastRunAt: codexStatus.lastRunAt,
    codexUndoAt: undo?.savedAt ?? null,
    codexUndoReason: undo?.reason ?? null,
    codexSources,
    codexRootOrigin,
    codexRootOriginName,
    codexInjectedTokens,
    codexFileStates: codexPanel.fileStates,
    codexStaleFiles: codexPanel.staleFiles,
    codexRefreshPending: codexPanel.refreshPending,
    codexFileTokens,
    codexTokensApproximate: codexCounts.approximate,
    codexTokensError,
    codexRevision: getCodexRevision(chat.id),
  };
}
