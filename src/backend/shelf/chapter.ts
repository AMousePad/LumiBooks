import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import { approximateTokensFromChars } from "../../shared/numbers";
import { buildChapterHeader } from "../../shared/tiers";
import { type LMBEntryMeta } from "../../shared/entry-meta";
import { type LMBProfile } from "../../shared/profile";
import { type LMBSettings } from "../../shared/settings";
import type { PendingPreview } from "../../shared/wire";
import { msgSig } from "../codex/store";
import { buildCoverage } from "./coverage";
import { type CoverageMap } from "../rules/coverage";
import { isExcluded } from "../rules/messages";
import { liveEndPosition, selectUncoveredChapterWindow } from "../rules/window";
import { syncHiddenForCoveredMessages } from "./visibility";
import { diagnosticEntries, diagnosticErrorReason, recordDiagnostic, recordSelection } from "../host/diagnostics";
import { requireForkShelf } from "../chat/fork";
import { publishChapterCreated } from "../host/hooks";
import { describeError, warn } from "../host/runtime";
import { chatPolicy } from "../chat/scope";
import { AbortedSummarizerError, type SummarizationResult, summarizeChapter } from "./summarizer";
import { withCommitMutex } from "../host/commit-lock";
import { createChapterEntry, deleteEntry, ensureBookForChat, invalidateBookCache, listLmbEntries } from "../host/world-book";
import { type LMBEntry } from "../types";
import { aborters, appendStreamText, busyKey, clearBusy, registerAborter, setBusy, updateProgressNumbers } from "./busy";
import { clearLastFailure, recordFailure, runWithRetry } from "./failures";
import { cb, failToast, nyaaToast } from "./feedback";
import { extraContextActive, recordFreedGhostNumber, takeFreedGhostNumber } from "./ghosts";
import { getPendingPreviews, makePreview, pushPreview } from "./previews";
import { assertReplacementActive, captureReplacement, changedSources, type ChatMessageDTO, deriveTitle, messageSource, nextSceneNumber, replacementSources } from "./sources";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export async function createChapterAuto(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
  ghost = false,
  /** A hand-pressed File chapter files what is there, ignoring the window
   * cadence. The lag reserve still holds: it keeps recent turns raw. */
  manual = false,
): Promise<string | null> {
  // An unread draft already holds this window, and drafting it again would pay for it twice.
  if (automation && !ghost && getPendingPreviews(userId, chatId).some((p) => p.kind === "chapter")) {
    void recordDiagnostic(userId, { event: "automation", chatId, step: "chapters", outcome: "skipped", reason: "preview" });
    return null;
  }
  if (!setBusy(userId, chatId, "chapter", tr("backend.pipeline.createChapterAuto.memoriaIsFilingAChapter"))) return null;
  try {
    await requireForkShelf(chatId, userId);
    // The caller's profile snapshot can be from before a mode toggle; a
    // drain loop must stop minting ghosts the moment the live mode is off.
    if (ghost) {
      const { profile: liveProfile } = await chatPolicy(userId, chatId);
      if (!liveProfile || !extraContextActive(liveProfile)) {
        void recordDiagnostic(userId, { event: "automation", chatId, step: "chapters", mode: "ghost", outcome: "skipped", reason: "stale" });
        return null;
      }
    }
    const messages = await readMessages(chatId);
    if (!messages || messages.length === 0) {
      void recordDiagnostic(userId, { event: "automation", chatId, step: "chapters", outcome: "skipped", reason: "empty" });
      return null;
    }
    // Ghost generation runs against the codex lag (the generation lag); the
    // profile lag stays the injection lag that promotion answers to.
    const effProfile: LMBProfile = ghost
      ? { ...profile, lagUnit: profile.codexLagUnit, lagValue: profile.codexLagValue }
      : profile;
    const includeGhosts = ghost || extraContextActive(profile);
    const coverage = await buildCoverage(chatId, userId, undefined, includeGhosts);
    const window = selectUncoveredChapterWindow(messages, coverage, effProfile, manual && !ghost);
    recordSelection(userId, chatId, effProfile, messages, coverage, window, ghost ? "ghost" : manual ? "manual" : "automatic");
    if (window.length === 0) return null;
    return await runChapter(chatId, profile, settings, userId, messages, window, { automation, ghost });
  } finally {
    clearBusy(userId, chatId, "chapter");
  }
}

export async function createChapterFromRange(
  chatId: string,
  messageIds: string[],
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  opts: { replacesEntryId?: string } = {},
): Promise<string | null> {
  if (!setBusy(userId, chatId, "chapter", tr("backend.pipeline.createChapterFromRange.memoriaIsFilingAChapter"))) return null;
  try {
    await requireForkShelf(chatId, userId);
    const messages = await readMessages(chatId);
    const set = new Set(messageIds);
    const liveIds = new Set(messages.map((m) => m.id));
    const window = messages.filter((m) => set.has(m.id) && !isExcluded(m));
    if (window.length !== set.size) throw changedSources();
    const entries = await listLmbEntries(chatId, userId, true);
    const coverage = await buildCoverage(chatId, userId, entries, extraContextActive(profile));
    const realCoverage = await buildCoverage(chatId, userId, entries.filter((e) => e.raw.id !== opts.replacesEntryId));
    // Manual intent may replace staged ghosts, but never an already-filed
    // summary. Check before paying for generation, then recheck at commit.
    if (window.some((m) => realCoverage.coveredBy.has(m.id))) {
      throw new Error(tr("backend.pipeline.createChapterFromRange.alreadyFiled"));
    }
    recordSelection(userId, chatId, profile, messages, coverage, window, opts.replacesEntryId ? "regenerate" : "selected", opts.replacesEntryId);
    void recordDiagnostic(userId, { event: "action", chatId, mode: opts.replacesEntryId ? "regenerate" : "selected", numbers: { requested: messageIds.length, selected: window.length, missing: messageIds.filter((id) => !liveIds.has(id)).length } });
    if (window.length === 0) return null;
    return await runChapter(chatId, profile, settings, userId, messages, window, { replacesEntryId: opts.replacesEntryId });
  } finally {
    clearBusy(userId, chatId, "chapter");
  }
}

/** Previous memories must precede the source window, including on regeneration
 * and gap refills. Resolve IDs against the live chat; stored ranges can be stale. */
export function selectPreviousChapters(
  coverage: CoverageMap,
  messages: ChatMessageDTO[],
  window: ChatMessageDTO[],
  count: number,
  replacesEntryId?: string,
): LMBEntry[] {
  if (count <= 0) return [];
  const positions = new Map(messages.map((m, i) => [m.id, i]));
  const first = positions.get(window[0]!.id)!;
  const end = (e: LMBEntry) => e.meta.isRoot
    ? (e.meta.lastMsgIdx ?? -1)
    : liveEndPosition(e.meta.msgIds, undefined, positions);
  return coverage.activeEntries
    .filter((e) => e.meta.tier === 1 && e.raw.id !== replacesEntryId && end(e) < first)
    .sort((a, b) => end(a) - end(b))
    .slice(-count);
}

async function runChapter(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  allMessages: ChatMessageDTO[],
  window: ChatMessageDTO[],
  opts: { replacesEntryId?: string; automation?: boolean; ghost?: boolean } = {},
): Promise<string | null> {
  const { replacesEntryId } = opts;
  const replacement = await captureReplacement(chatId, userId, replacesEntryId, window.map((m) => m.id));
  const automation = opts.automation === true;
  const ghost = opts.ghost === true;
  const retrySelection = ghost ? undefined : { sourceMessageIds: window.map((m) => m.id), replacesEntryId };
  nyaaToast(userId, "fire", automation);
  const entries = await listLmbEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries, ghost || extraContextActive(profile));
  const previousMemories = selectPreviousChapters(coverage, allMessages, window, profile.previousMemoriesCount, replacesEntryId);
  void recordDiagnostic(userId, { event: "context", chatId, replacesEntryId, mode: "chapter", flags: { automation, ghost, regeneration: !!replacesEntryId }, messageScope: "selected", numbers: { previous: previousMemories.length, selected: window.length },
    messages: window.map((m) => ({ id: m.id, index: m.index_in_chat })), entries: diagnosticEntries(previousMemories) });
  const provisionalSceneNumber = await nextSceneNumber(chatId, 1, userId);
  const opener = buildChapterHeader(provisionalSceneNumber, window.length);

  const outcome = await runWithRetry(profile.retryCount + 1, async () => {
    const controller = new AbortController();
    registerAborter(userId, chatId, "chapter", controller);
    try {
      return await summarizeChapter(
        profile, settings.customPresets, chatId, window, previousMemories, userId, opener,
        {
          externalSignal: controller.signal,
          onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, "chapter", chars, thinking),
          onDelta: (kind, delta) => appendStreamText(userId, chatId, "chapter", kind, delta),
        },
      );
    } finally {
      aborters.delete(busyKey(userId, chatId, "chapter"));
    }
  }, (n, err) => {
    void recordDiagnostic(userId, { event: "retry", chatId, mode: "chapter", outcome: "failed", reason: diagnosticErrorReason(err), numbers: { attempt: n } });
    warn(`chapter attempt ${n} failed: ${describeError(err)}`);
    nyaaToast(userId, "retry", automation);
  });

  if (!outcome.ok) {
    if (outcome.err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.pipeline.runChapter.memoriaSetsThePenDown"));
      cb?.onStateChange(userId, chatId);
      return null;
    }
    recordFailure(userId, chatId, "chapter", outcome.retries, outcome.err, retrySelection);
    failToast(userId, "chapter", outcome.err);
    cb?.onStateChange(userId, chatId);
    return null;
  }
  clearLastFailure(userId, chatId);

  const result = outcome.value;
  if (replacement) replacementSources.set(result, replacement);
  const firstIdx = window[0]!.index_in_chat;
  const lastIdx = window[window.length - 1]!.index_in_chat;

  if (profile.showMemoryPreviews && !ghost) {
    const draft: PendingPreview = makePreview("chapter", chatId, window, result, firstIdx, lastIdx, replacesEntryId);
    pushPreview(userId, chatId, draft);
    cb?.onStateChange(userId, chatId);
    return null;
  }
  try {
    const entryId = await commitChapter(chatId, profile, userId, window, result, firstIdx, lastIdx, allMessages, false, replacesEntryId, ghost);
    nyaaToast(userId, "success", automation);
    return entryId;
  } catch (err) {
    warn(`commitChapter failed: ${describeError(err)}`);
    recordFailure(userId, chatId, "chapter", 0, err, retrySelection, "save");
    failToast(userId, "chapter", err);
    cb?.onStateChange(userId, chatId);
    return null;
  }
}

export async function commitChapter(
  chatId: string,
  profile: LMBProfile,
  userId: string,
  window: ChatMessageDTO[],
  result: SummarizationResult,
  firstIdx: number,
  lastIdx: number,
  allMessages: ChatMessageDTO[],
  fromPreview: boolean,
  replacesEntryId?: string,
  ghost = false,
): Promise<string> {
  return withCommitMutex(userId, chatId, async () => {
  // The summarize call ran unfenced: if extra mode went off meanwhile, the
  // cleanup pass already ran and committing this ghost would strand it.
  if (ghost) {
    const { profile: liveProfile } = await chatPolicy(userId, chatId);
    if (!liveProfile || !extraContextActive(liveProfile)) {
      throw new Error(tr("backend.pipeline.commitChapter.extraContextModeWasTurnedOffWhile"));
    }
  }
  const liveMessages = await readMessages(chatId);
  const liveById = new Map(liveMessages.map((m) => [m.id, m]));
  if (window.some((m) => {
    const live = liveById.get(m.id);
    return !live || isExcluded(live) || messageSource(live) !== messageSource(m);
  })) throw changedSources();
  window = window.map((m) => liveById.get(m.id)!);
  allMessages = liveMessages;
  firstIdx = window[0]!.index_in_chat;
  lastIdx = window[window.length - 1]!.index_in_chat;
  const freshEntries = await listLmbEntries(chatId, userId, true);
  await assertReplacementActive(freshEntries, replacesEntryId, chatId, userId, result);
  const entriesForCoverage = replacesEntryId
    ? freshEntries.filter((e) => e.raw.id !== replacesEntryId)
    : freshEntries;
  // Staged ghosts reserve automatic generation, not an explicit real chapter.
  // They remain intact until the replacement has been saved successfully.
  const freshCoverage = await buildCoverage(chatId, userId, entriesForCoverage, ghost);
  const validWindow = window.filter((m) => !freshCoverage.coveredBy.has(m.id));
  if (validWindow.length === 0) {
    // A concurrent ghost result can already have staged this entire window.
    const ghostById = new Map(freshEntries.map((e) => [e.raw.id, e.meta.ghost === true] as const));
    const allGhost = window.every((m) => ghostById.get(freshCoverage.coveredBy.get(m.id) ?? "") === true);
    throw new Error(allGhost
      ? tr("backend.pipeline.commitChapter.thoseMessagesAreAlreadyStagedAsA")
      : tr("backend.pipeline.commitChapter.allMessagesInThisWindowWereJust"));
  }
  if (validWindow.length < window.length) {
    void recordDiagnostic(userId, { event: "commit", chatId, mode: "chapter", outcome: "pending", reason: "coverage_changed", numbers: { requested: window.length, selected: validWindow.length } });
    throw changedSources();
  }
  const book = await ensureBookForChat(chatId, userId);
  // On regenerate, keep the replaced chapter's scene number so a mid-list
  // regen doesn't jump to the end (nextSceneNumber returns max+1, and the
  // entry being replaced still exists at this point). Ghost refills likewise
  // reuse the number a swept ghost freed for the same span.
  const replacedEntry = replacesEntryId ? freshEntries.find((e) => e.raw.id === replacesEntryId) : undefined;
  let sceneNumber: number;
  let freedTaken: number | null = null;
  if (typeof replacedEntry?.meta.sceneNumber === "number") {
    sceneNumber = replacedEntry.meta.sceneNumber;
  } else {
    freedTaken = ghost ? takeFreedGhostNumber(userId, chatId, new Set(window.map((m) => m.id))) : null;
    sceneNumber = freedTaken ?? await nextSceneNumber(chatId, 1, userId);
  }
  const title = fromPreview
    ? (result.title?.trim() || tr("backend.pipeline.title.chapterMsgs", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 }))
    : deriveTitle(result, firstIdx + 1, lastIdx + 1);
  const msgIds = window.map((m) => m.id);
  const meta: LMBEntryMeta = {
    tier: 1,
    chatId,
    msgIds,
    firstMsgIdx: firstIdx >= 0 ? firstIdx : undefined,
    lastMsgIdx: lastIdx >= 0 ? lastIdx : undefined,
    tokenCountInput: window.reduce((acc, m) => acc + approximateTokensFromChars((m.content || "").length), 0),
    tokenCountOutput: result.usageCompletionTokens || approximateTokensFromChars(result.content.length),
    model: result.model,
    connectionId: result.connectionId,
    createdAt: Date.now(),
    title,
    shortComment: result.shortComment,
    presetKey: result.presetKey,
    sceneNumber,
    rawOutput: result.rawOutput,
    ...(ghost ? { ghost: true, msgSigs: window.map((m) => msgSig(m.role, m.content || "")) } : {}),
  };
  const baseComment = meta.title ?? tr("backend.pipeline.baseComment.chapterMsgs", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 });
  const comment = `#${sceneNumber} - ${baseComment}`;
  const opener = buildChapterHeader(sceneNumber, msgIds.length);
  const finalContent = `${opener}\n\n${result.content}`;
  let entry: Awaited<ReturnType<typeof createChapterEntry>>;
  try {
    entry = await createChapterEntry(book.id, meta, finalContent, comment, userId, result.keywords ?? [], ghost, replacedEntry);
  } catch (err) {
    // The freed ordinal must survive a failed commit or the retried refill
    // falls back to max+1 and jumps out of story order.
    if (freedTaken !== null) recordFreedGhostNumber(userId, chatId, msgIds, freedTaken);
    throw err;
  }
  void recordDiagnostic(userId, { event: "commit", chatId, entryId: entry.id, replacesEntryId, outcome: "success", entries: diagnosticEntries([{ raw: entry, meta }]) });
  if (!ghost) {
    const selectedIds = new Set(msgIds);
    for (const staged of freshEntries) {
      if (staged.meta.tier !== 1 || !staged.meta.ghost || !staged.raw.disabled
        || !staged.meta.msgIds.some((id) => selectedIds.has(id))) continue;
      try {
        await deleteEntry(staged.raw.id, userId);
        void recordDiagnostic(userId, { event: "ghost", chatId, entryId: staged.raw.id, outcome: "removed", reason: "coverage_changed" });
        const remaining = staged.meta.msgIds.filter((id) => !selectedIds.has(id));
        if (remaining.length && typeof staged.meta.sceneNumber === "number") {
          recordFreedGhostNumber(userId, chatId, remaining, staged.meta.sceneNumber);
        }
      } catch (err) {
        // The chapter already saved. Coverage ignores this overlapping ghost,
        // and the regular promotion pass retries cleanup without duplicating it.
        warn(`failed to remove replaced ghost ${staged.raw.id}: ${describeError(err)}`);
      }
    }
  }
  invalidateBookCache(userId, chatId);

  if (profile.hideCoveredMessages && !ghost) {
    try {
      await syncHiddenForCoveredMessages(
        chatId,
        allMessages,
        {
          coveredBy: new Map(window.map((m) => [m.id, entry.id])),
          activeEntries: [],
          volumes: [],
          arcs: [],
          chapters: [],
        },
        userId,
        true,
      );
    } catch (err) {
      cb?.onToast(userId, "warn", tr("updates.visibility"));
      warn(`setMessagesHidden failed: ${describeError(err)}`);
    }
  }
  // Ghosts announce themselves on promotion instead: to the outside world a
  // chapter only exists once it starts covering messages.
  if (!ghost) {
    publishChapterCreated(userId, {
      chatId,
      chapterEntryId: entry.id,
      bookId: book.id,
      sourceMessageIds: meta.msgIds,
      summaryText: finalContent,
      model: result.model,
      title: meta.title,
    });
  }
  cb?.onStateChange(userId, chatId);
  return entry.id;
  });
}
