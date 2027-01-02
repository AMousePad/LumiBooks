import { t as tr } from "../../i18n";
import { approximateTokensFromChars } from "../../shared/numbers";
import { buildArcHeader, type HigherTier, type SummaryKind, TIER_KINDS, TIER_NAMES, tierHeader } from "../../shared/tiers";
import { type LMBEntryMeta } from "../../shared/entry-meta";
import { type LMBProfile } from "../../shared/profile";
import { type LMBSettings } from "../../shared/settings";
import { assertContiguousBinding } from "../rules/binding";
import { buildCoverage } from "./coverage";
import { diagnosticEntries, diagnosticErrorReason, recordDiagnostic } from "../host/diagnostics";
import { publishArcCreated, publishVolumeCreated } from "../host/hooks";
import { describeError, warn } from "../host/runtime";
import { AbortedSummarizerError, type SummarizationResult, summarizeArc, summarizeVolume } from "./summarizer";
import { withCommitMutex } from "../host/commit-lock";
import { createChapterEntry, ensureBookForChat, invalidateBookCache, patchEntryMeta } from "../host/world-book";
import { type LMBEntry } from "../types";
import { aborters, appendStreamText, busyKey, clearBusy, registerAborter, setBusy, updateProgressNumbers } from "./busy";
import { clearLastFailure, recordFailure, runWithRetry } from "./failures";
import { cb, failToast, nyaaToast } from "./feedback";
import { makeGroupPreview, pushPreview } from "./previews";
import { assertReplacementActive, captureReplacement, changedSources, deriveTitle, entrySource, listTimelineEntries, nextSceneNumber, replacementSources } from "./sources";

export async function createArcFromChapters(
  chatId: string,
  chapterEntryIds: string[],
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  opts: { replacesEntryId?: string; automation?: boolean } = {},
): Promise<string | null> {
  if (!setBusy(userId, chatId, "arc", tr("backend.pipeline.createArcFromChapters.memoriaIsBindingAnArc"))) return null;
  try {
    const entries = await listTimelineEntries(chatId, userId, true);
    const entriesForSelection = opts.replacesEntryId
      ? entries.filter((e) => e.raw.id !== opts.replacesEntryId)
      : entries;
    const coverage = await buildCoverage(chatId, userId, entriesForSelection);
    const wanted = new Set(chapterEntryIds);
    const chapters = coverage.activeEntries
      .filter((e) => e.meta.tier === 1 && wanted.has(e.raw.id))
      .sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0));
    if (chapters.length !== wanted.size) throw changedSources();
    if (chapters.length === 0) return null;
    assertContiguousBinding(coverage.activeEntries, chapters);
    return await runArc(chatId, profile, settings, userId, chapters, opts);
  } finally {
    clearBusy(userId, chatId, "arc");
  }
}

async function runArc(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  selected: LMBEntry[],
  opts: { replacesEntryId?: string; automation?: boolean } = {},
): Promise<string | null> {
  const { replacesEntryId } = opts;
  const replacement = await captureReplacement(chatId, userId, replacesEntryId, selected.map((e) => e.raw.id));
  const automation = opts.automation === true;
  nyaaToast(userId, "arc_fire", automation);
  void recordDiagnostic(userId, { event: "context", chatId, mode: "arc", replacesEntryId, flags: { automation, regeneration: !!replacesEntryId }, numbers: { selected: selected.length }, entries: diagnosticEntries(selected) });
  const totalTurns = selected.reduce((acc, c) => acc + c.meta.msgIds.length, 0);
  const provisionalSceneNumber = await nextSceneNumber(chatId, 2, userId);
  const opener = buildArcHeader(provisionalSceneNumber, selected.length, totalTurns);
  const outcome = await runWithRetry(profile.retryCount + 1, async () => {
    const controller = new AbortController();
    registerAborter(userId, chatId, "arc", controller);
    try {
      return await summarizeArc(
        profile, settings.customPresets, chatId, selected, userId, opener,
        {
          externalSignal: controller.signal,
          onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, "arc", chars, thinking),
          onDelta: (kind, delta) => appendStreamText(userId, chatId, "arc", kind, delta),
        },
      );
    } finally {
      aborters.delete(busyKey(userId, chatId, "arc"));
    }
  }, (n, err) => {
    void recordDiagnostic(userId, { event: "retry", chatId, mode: "arc", outcome: "failed", reason: diagnosticErrorReason(err), numbers: { attempt: n } });
    warn(`arc attempt ${n} failed: ${describeError(err)}`);
    nyaaToast(userId, "retry", automation);
  });

  if (!outcome.ok) {
    if (outcome.err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.pipeline.runArc.memoriaSetsThePenDown"));
      cb?.onStateChange(userId, chatId);
      return null;
    }
    recordFailure(userId, chatId, "arc", outcome.retries, outcome.err, { sourceEntryIds: selected.map((e) => e.raw.id), replacesEntryId });
    failToast(userId, "arc", outcome.err);
    cb?.onStateChange(userId, chatId);
    return null;
  }
  clearLastFailure(userId, chatId);

  const result = outcome.value;
  if (replacement) replacementSources.set(result, replacement);
  const firstIdxs = selected.map((c) => c.meta.firstMsgIdx).filter((n): n is number => typeof n === "number");
  const lastIdxs = selected.map((c) => c.meta.lastMsgIdx).filter((n): n is number => typeof n === "number");
  const firstIdx = firstIdxs.length ? Math.min(...firstIdxs) : 0;
  const lastIdx = lastIdxs.length ? Math.max(...lastIdxs) : firstIdx;

  if (profile.showMemoryPreviews) {
    const draft = makeGroupPreview("arc", selected, result, firstIdx, lastIdx, replacesEntryId);
    pushPreview(userId, chatId, draft);
    cb?.onStateChange(userId, chatId);
    return null;
  }
  try {
    const entryId = await commitArc(chatId, userId, selected, result, firstIdx, lastIdx, replacesEntryId, automation);
    nyaaToast(userId, "arc_success", automation);
    return entryId;
  } catch (err) {
    warn(`commitArc failed: ${describeError(err)}`);
    recordFailure(userId, chatId, "arc", 0, err, { sourceEntryIds: selected.map((e) => e.raw.id), replacesEntryId }, "save");
    failToast(userId, "arc", err);
    cb?.onStateChange(userId, chatId);
    return null;
  }
}

export async function commitArc(
  chatId: string,
  userId: string,
  selected: LMBEntry[],
  result: SummarizationResult,
  firstIdx: number,
  lastIdx: number,
  replacesEntryId?: string,
  automation = false,
): Promise<string> {
  return withCommitMutex(userId, chatId, async () => {
  const freshEntries = await listTimelineEntries(chatId, userId, true);
  await assertReplacementActive(freshEntries, replacesEntryId, chatId, userId, result);
  const entriesForCoverage = replacesEntryId
    ? freshEntries.filter((e) => e.raw.id !== replacesEntryId)
    : freshEntries;
  const freshCoverage = await buildCoverage(chatId, userId, entriesForCoverage);
  const stillActive = new Set(freshCoverage.activeEntries.filter((e) => e.meta.tier === 1).map((e) => e.raw.id));
  const filtered = selected.filter((c) => stillActive.has(c.raw.id));
  if (filtered.length === 0) {
    throw new Error(tr("backend.pipeline.commitArc.allSourceChaptersWereAlreadyBoundBy"));
  }
  if (filtered.length < selected.length) {
    throw changedSources();
  }
  const freshById = new Map(freshEntries.map((e) => [e.raw.id, e]));
  if (selected.some((e) => entrySource(e) !== entrySource(freshById.get(e.raw.id)!))) throw changedSources();
  selected = selected.map((e) => freshById.get(e.raw.id)!);
  const liveFirst = selected.flatMap((e) => e.meta.firstMsgIdx === undefined ? [] : [e.meta.firstMsgIdx]);
  const liveLast = selected.flatMap((e) => e.meta.lastMsgIdx === undefined ? [] : [e.meta.lastMsgIdx]);
  firstIdx = liveFirst.length ? Math.min(...liveFirst) : 0;
  lastIdx = liveLast.length ? Math.max(...liveLast) : firstIdx;
  assertContiguousBinding(freshCoverage.activeEntries, selected);
  const book = await ensureBookForChat(chatId, userId);
  // On regenerate, keep the replaced arc's scene number (see commitChapter).
  const replacedArc = replacesEntryId ? freshEntries.find((e) => e.raw.id === replacesEntryId) : undefined;
  const sceneNumber = typeof replacedArc?.meta.sceneNumber === "number"
    ? replacedArc.meta.sceneNumber
    : await nextSceneNumber(chatId, 2, userId);
  const msgIds = selected.flatMap((c) => c.meta.msgIds);
  const sourceChapterEntryIds = selected.map((c) => c.raw.id);
  const isRootArc = selected.length > 0 && selected.every((c) => c.meta.isRoot);
  const rootOrigin = isRootArc ? selected.find((c) => c.meta.rootOrigin)?.meta.rootOrigin : undefined;
  if (!isRootArc && selected.some((c) => c.meta.isRoot)) {
    const own = selected.filter((c) => !c.meta.isRoot);
    const fs = own.map((c) => c.meta.firstMsgIdx).filter((n): n is number => typeof n === "number");
    const ls = own.map((c) => c.meta.lastMsgIdx).filter((n): n is number => typeof n === "number");
    if (fs.length) firstIdx = Math.min(...fs);
    else if (firstIdx < 0) firstIdx = 0;
    if (ls.length) lastIdx = Math.max(...ls);
    else if (lastIdx < firstIdx) lastIdx = firstIdx;
  }
  const arcTitle = isRootArc
    ? (result.title?.trim() || tr("backend.pipeline.arcTitle.inheritedArc"))
    : deriveTitle(result, firstIdx + 1, lastIdx + 1);
  const meta: LMBEntryMeta = {
    tier: 2,
    chatId,
    msgIds,
    sourceChapterEntryIds,
    firstMsgIdx: firstIdx,
    lastMsgIdx: lastIdx,
    tokenCountInput: selected.reduce((a, c) => a + c.meta.tokenCountOutput, 0),
    tokenCountOutput: result.usageCompletionTokens || approximateTokensFromChars(result.content.length),
    model: result.model,
    connectionId: result.connectionId,
    createdAt: Date.now(),
    title: arcTitle,
    shortComment: result.shortComment,
    presetKey: result.presetKey,
    sceneNumber,
    rawOutput: result.rawOutput,
    ...(isRootArc ? { isRoot: true, rootOrigin } : {}),
  };
  const baseComment = meta.title ?? tr("backend.pipeline.baseComment.arcMsgs", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 });
  const comment = tr("backend.pipeline.comment.arc", { choice: (isRootArc) ? "yes" : "no", sceneNumber: sceneNumber, baseComment: baseComment });
  const arcOpener = buildArcHeader(sceneNumber, sourceChapterEntryIds.length, msgIds.length);
  const finalArcContent = `${arcOpener}\n\n${result.content}`;
  const arcEntry = await createChapterEntry(book.id, meta, finalArcContent, comment, userId, result.keywords ?? [], false, replacedArc);
  const failedSupersedes: string[] = [];
  for (const ch of selected) {
    try {
      await patchEntryMeta(ch, { supersededByEntryId: arcEntry.id }, userId);
    } catch (err) {
      failedSupersedes.push(ch.raw.id);
      warn(`failed to mark chapter ${ch.raw.id} superseded by arc ${arcEntry.id}: ${describeError(err)}`);
    }
  }
  if (failedSupersedes.length > 0) {
    cb?.onToast(
      userId,
      "warn",
      tr("backend.pipeline.commitArc.theArcSavedButChapterCouldnT", { length: failedSupersedes.length }),
      automation,
    );
  }
  void recordDiagnostic(userId, { event: "commit", chatId, entryId: arcEntry.id, replacesEntryId, outcome: "success", entries: diagnosticEntries([{ raw: arcEntry, meta }]) });
  invalidateBookCache(userId, chatId);
  publishArcCreated(userId, {
    chatId,
    arcEntryId: arcEntry.id,
    bookId: book.id,
    sourceChapterEntryIds: selected.map((c) => c.raw.id),
    sourceMessageIds: msgIds,
    summaryText: finalArcContent,
    model: result.model,
    title: meta.title,
  });
  cb?.onStateChange(userId, chatId);
  return arcEntry.id;
  });
}

export function createVolumeFromArcs(chatId: string, ids: string[], profile: LMBProfile, settings: LMBSettings, userId: string, opts: { replacesEntryId?: string } = {}): Promise<string | null> {
  return createHigherFromEntries(3, chatId, ids, profile, settings, userId, opts);
}

export async function createHigherFromEntries(
  tier: HigherTier,
  chatId: string,
  arcEntryIds: string[],
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  opts: { replacesEntryId?: string; automation?: boolean } = {},
): Promise<string | null> {
  const kind = TIER_KINDS[tier - 1]!;
  if (!setBusy(userId, chatId, kind, tr("backend.pipeline.createHigherFromEntries.memoriaIsBindingA", { kind: kind }))) return null;
  try {
    const entries = await listTimelineEntries(chatId, userId, true);
    const entriesForSelection = opts.replacesEntryId
      ? entries.filter((e) => e.raw.id !== opts.replacesEntryId)
      : entries;
    const coverage = await buildCoverage(chatId, userId, entriesForSelection);
    const wanted = new Set(arcEntryIds);
    const arcs = coverage.activeEntries
      .filter((e) => e.meta.tier === tier - 1 && wanted.has(e.raw.id))
      .sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0));
    if (arcs.length !== wanted.size) throw changedSources();
    if (arcs.length === 0) return null;
    assertContiguousBinding(coverage.activeEntries, arcs);
    return await runVolume(chatId, profile, settings, userId, arcs, opts.replacesEntryId, tier, opts.automation);
  } finally {
    clearBusy(userId, chatId, kind);
  }
}

async function runVolume(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  selected: LMBEntry[],
  replacesEntryId?: string,
  tier: HigherTier = 3,
  automation = false,
): Promise<string | null> {
  const replacement = await captureReplacement(chatId, userId, replacesEntryId, selected.map((e) => e.raw.id));
  const kind = TIER_KINDS[tier - 1]!;
  const config = profile.higherTiers[tier];
  if (tier > 3) profile = { ...profile, volumeTargetUnit: config.targetUnit, volumeTargetPercent: config.targetPercent, volumeTargetTokens: config.targetTokens };
  nyaaToast(userId, "volume_fire", automation);
  void recordDiagnostic(userId, { event: "context", chatId, mode: TIER_KINDS[tier - 1]!, replacesEntryId, flags: { automation, regeneration: !!replacesEntryId }, numbers: { selected: selected.length }, entries: diagnosticEntries(selected) });
  const totalTurns = selected.reduce((acc, a) => acc + a.meta.msgIds.length, 0);
  const provisionalSceneNumber = await nextSceneNumber(chatId, tier, userId);
  const opener = tierHeader(tier, provisionalSceneNumber, selected.length, totalTurns);
  const outcome = await runWithRetry(profile.retryCount + 1, async () => {
    const controller = new AbortController();
    registerAborter(userId, chatId, kind, controller);
    try {
      return await summarizeVolume(
        profile, settings.customPresets, chatId, selected, userId, opener,
        {
          externalSignal: controller.signal,
          onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, kind, chars, thinking),
          onDelta: (deltaKind, delta) => appendStreamText(userId, chatId, kind, deltaKind, delta),
        }, tier,
      );
    } finally {
      aborters.delete(busyKey(userId, chatId, kind));
    }
  }, (n, err) => {
    void recordDiagnostic(userId, { event: "retry", chatId, mode: TIER_KINDS[tier - 1]!, outcome: "failed", reason: diagnosticErrorReason(err), numbers: { attempt: n } });
    warn(`volume attempt ${n} failed: ${describeError(err)}`);
    nyaaToast(userId, "retry", automation);
  });

  if (!outcome.ok) {
    if (outcome.err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.pipeline.runVolume.memoriaSetsThePenDown"));
      cb?.onStateChange(userId, chatId);
      return null;
    }
    recordFailure(userId, chatId, kind, outcome.retries, outcome.err, { sourceEntryIds: selected.map((e) => e.raw.id), replacesEntryId });
    failToast(userId, kind, outcome.err);
    cb?.onStateChange(userId, chatId);
    return null;
  }
  clearLastFailure(userId, chatId);

  const result = outcome.value;
  if (replacement) replacementSources.set(result, replacement);
  const firstIdxs = selected.map((a) => a.meta.firstMsgIdx).filter((n): n is number => typeof n === "number");
  const lastIdxs = selected.map((a) => a.meta.lastMsgIdx).filter((n): n is number => typeof n === "number");
  const firstIdx = firstIdxs.length ? Math.min(...firstIdxs) : 0;
  const lastIdx = lastIdxs.length ? Math.max(...lastIdxs) : firstIdx;

  if (profile.showMemoryPreviews) {
    const draft = makeGroupPreview(kind as Exclude<SummaryKind, "chapter">, selected, result, firstIdx, lastIdx, replacesEntryId);
    pushPreview(userId, chatId, draft);
    cb?.onStateChange(userId, chatId);
    return null;
  }
  try {
    const entryId = await commitVolume(chatId, userId, selected, result, firstIdx, lastIdx, replacesEntryId, tier);
    nyaaToast(userId, "volume_success", automation);
    return entryId;
  } catch (err) {
    warn(`commitVolume failed: ${describeError(err)}`);
    recordFailure(userId, chatId, kind, 0, err, { sourceEntryIds: selected.map((e) => e.raw.id), replacesEntryId }, "save");
    failToast(userId, kind, err);
    cb?.onStateChange(userId, chatId);
    return null;
  }
}

export async function commitVolume(
  chatId: string,
  userId: string,
  selected: LMBEntry[],
  result: SummarizationResult,
  firstIdx: number,
  lastIdx: number,
  replacesEntryId?: string,
  tier: HigherTier = 3,
): Promise<string> {
  return withCommitMutex(userId, chatId, async () => {
  const freshEntries = await listTimelineEntries(chatId, userId, true);
  await assertReplacementActive(freshEntries, replacesEntryId, chatId, userId, result);
  const entriesForCoverage = replacesEntryId
    ? freshEntries.filter((e) => e.raw.id !== replacesEntryId)
    : freshEntries;
  const freshCoverage = await buildCoverage(chatId, userId, entriesForCoverage);
  const stillActive = new Set(freshCoverage.activeEntries.filter((e) => e.meta.tier === tier - 1).map((e) => e.raw.id));
  const filtered = selected.filter((a) => stillActive.has(a.raw.id));
  if (filtered.length === 0) {
    throw new Error(tr("backend.pipeline.commitVolume.allSourceArcsWereAlreadyBoundBy"));
  }
  if (filtered.length < selected.length) {
    throw changedSources();
  }
  const freshById = new Map(freshEntries.map((e) => [e.raw.id, e]));
  if (selected.some((e) => entrySource(e) !== entrySource(freshById.get(e.raw.id)!))) throw changedSources();
  selected = selected.map((e) => freshById.get(e.raw.id)!);
  const liveFirst = selected.flatMap((e) => e.meta.firstMsgIdx === undefined ? [] : [e.meta.firstMsgIdx]);
  const liveLast = selected.flatMap((e) => e.meta.lastMsgIdx === undefined ? [] : [e.meta.lastMsgIdx]);
  firstIdx = liveFirst.length ? Math.min(...liveFirst) : 0;
  lastIdx = liveLast.length ? Math.max(...liveLast) : firstIdx;
  const book = await ensureBookForChat(chatId, userId);
  assertContiguousBinding(freshCoverage.activeEntries, selected);
  // On regenerate, keep the replaced volume's scene number (see commitChapter).
  const replacedVolume = replacesEntryId ? freshEntries.find((e) => e.raw.id === replacesEntryId) : undefined;
  const sceneNumber = typeof replacedVolume?.meta.sceneNumber === "number"
    ? replacedVolume.meta.sceneNumber
    : await nextSceneNumber(chatId, tier, userId);
  const msgIds = selected.flatMap((a) => a.meta.msgIds);
  const sourceArcEntryIds = selected.map((a) => a.raw.id);
  const isRootVolume = selected.length > 0 && selected.every((a) => a.meta.isRoot);
  const rootOrigin = isRootVolume ? selected.find((a) => a.meta.rootOrigin)?.meta.rootOrigin : undefined;
  if (!isRootVolume && selected.some((a) => a.meta.isRoot)) {
    const own = selected.filter((a) => !a.meta.isRoot);
    const fs = own.map((a) => a.meta.firstMsgIdx).filter((n): n is number => typeof n === "number");
    const ls = own.map((a) => a.meta.lastMsgIdx).filter((n): n is number => typeof n === "number");
    if (fs.length) firstIdx = Math.min(...fs);
    else if (firstIdx < 0) firstIdx = 0;
    if (ls.length) lastIdx = Math.max(...ls);
    else if (lastIdx < firstIdx) lastIdx = firstIdx;
  }
  const volumeTitle = isRootVolume
    ? (result.title?.trim() || tr("backend.pipeline.volumeTitle.inheritedVolume"))
    : deriveTitle(result, firstIdx + 1, lastIdx + 1);
  const meta: LMBEntryMeta = {
    tier,
    chatId,
    msgIds,
    sourceChapterEntryIds: sourceArcEntryIds,
    firstMsgIdx: firstIdx,
    lastMsgIdx: lastIdx,
    tokenCountInput: selected.reduce((a, e) => a + approximateTokensFromChars(e.raw.content.length), 0),
    tokenCountOutput: result.usageCompletionTokens || approximateTokensFromChars(result.content.length),
    model: result.model,
    connectionId: result.connectionId,
    createdAt: Date.now(),
    title: volumeTitle,
    shortComment: result.shortComment,
    presetKey: result.presetKey,
    sceneNumber,
    rawOutput: result.rawOutput,
    ...(isRootVolume ? { isRoot: true, rootOrigin } : {}),
  };
  const baseComment = meta.title ?? tr("backend.pipeline.baseComment.volumeMsgs", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 });
  const comment = `${isRootVolume ? "[Root] " : ""}${TIER_NAMES[tier - 1]} #${sceneNumber} - ${baseComment}`;
  const volumeOpener = tierHeader(tier, sceneNumber, sourceArcEntryIds.length, msgIds.length);
  const finalVolumeContent = `${volumeOpener}\n\n${result.content}`;
  const volumeEntry = await createChapterEntry(book.id, meta, finalVolumeContent, comment, userId, result.keywords ?? [], false, replacedVolume);
  const failedSupersedes: string[] = [];
  for (const arc of selected) {
    try {
      await patchEntryMeta(arc, { supersededByEntryId: volumeEntry.id }, userId);
    } catch (err) {
      failedSupersedes.push(arc.raw.id);
      warn(`failed to mark arc ${arc.raw.id} superseded by volume ${volumeEntry.id}: ${describeError(err)}`);
    }
  }
  if (failedSupersedes.length > 0) {
    cb?.onToast(
      userId,
      "warn",
      tr("backend.pipeline.commitVolume.theVolumeSavedButArcCouldnT", { length: failedSupersedes.length }),
    );
  }
  void recordDiagnostic(userId, { event: "commit", chatId, entryId: volumeEntry.id, replacesEntryId, outcome: "success", entries: diagnosticEntries([{ raw: volumeEntry, meta }]) });
  invalidateBookCache(userId, chatId);
  if (tier === 3) publishVolumeCreated(userId, {
    chatId,
    volumeEntryId: volumeEntry.id,
    bookId: book.id,
    sourceArcEntryIds,
    sourceMessageIds: msgIds,
    summaryText: finalVolumeContent,
    model: result.model,
    title: meta.title,
  });
  cb?.onStateChange(userId, chatId);
  return volumeEntry.id;
  });
}
