import { t as tr } from "../../i18n";
import type { LMBProfile } from "../../shared/profile";
import type { LMBSettings } from "../../shared/settings";
import { buildCoverage } from "../shelf/coverage";
import { type ChatMessage, isExcluded } from "../rules/messages";
import { forkCodexPending, forkShelfPending } from "../chat/fork";
import { publishCodexWiped } from "../host/hooks";
import { describeError, warn } from "../host/runtime";
import { abortBusy, appendStreamText, clearBusy, getBusy, registerAborter, setBusy, updateProgressNumbers } from "../shelf/busy";
import { drainChapterBacklog, maybeRunArcCheck } from "../shelf/drain";
import { shortErrorText } from "../shelf/feedback";
import { loadSettings } from "../host/storage";
import { AbortedSummarizerError } from "../shelf/summarizer";
import { listLmbEntries } from "../host/world-book";
import { CodexContextError, runCodexAgent } from "./agent";
import { snapshotCodexForUndo } from "./backup";
import { invalidateCodexInjectionCache, publishCodexPool } from "./cache";
import { cb, CONTEXT_ERROR_RE, reportCodexFailure } from "./callbacks";
import { activatedLoreText, activeStoryContext, effectiveLoreLimitTokens, nextSummaryBatch, storySoFarText } from "./context";
import { advanceRecordStats } from "./limits";
import { ensureCodexEntriesSynced, heldSyncs, recordContents, syncEntriesGuarded } from "./mirror";
import { needsReplayReview, type PlannedRun, planRun } from "./plan";
import { buildCodexReconcileMessage, buildCodexSummaryCatchupMessage, buildCodexUltraMessage, type CodexPromptCtx, type CodexRunNotes, frozenCodexFiles, makeCodexPromptCtx } from "./prompt";
import { CODEX_FILE_KEYS, type CodexBundle, type CodexFileKey, emptyCodexFile } from "./schema";
import { type CodexCursor, codexPresence, emptyCursor, loadCodex, loadCursor, msgSig, saveCodexFile, saveCursor, withCursorLock } from "./store";
import { wipeCodexEntries } from "./sync";
import { measureCodexFullness } from "./tokens";
import { takeWindow, windowReached } from "./window";

/** Replacement agent user message for catch-up passes. */
type CatchupTextBuilder = (
  ctx: CodexPromptCtx,
  bundle: CodexBundle,
  notes: CodexRunNotes,
  chunkLabel: string,
  lore: string | null,
) => string;

async function runChunk(
  chatId: string,
  userId: string,
  profile: LMBProfile,
  plan: PlannedRun,
  chunk: ChatMessage[],
  automation: boolean,
  externalSignal: AbortSignal,
  progress: { chars: number; thinking: number },
  buildUserText?: CatchupTextBuilder,
  wantLore = false,
): Promise<void> {
  // Files on disk were written under the PREVIOUS run's relations mode. On a
  // toggle, loading with the new mode would reject exactly the files the
  // migration run has to read, silently erasing them.
  const prevMode = plan.cursor.relationsTableMode;
  const diskMode = prevMode ?? profile.codexRelationsTable;
  const { bundle, problems } = await loadCodex(chatId, userId, { relationsTable: diskMode });
  const frozenFiles = frozenCodexFiles(plan.cursor.fileStates);
  const notes: CodexRunNotes = {
    reconcile: plan.reconcile,
    migrateToTable: prevMode === false && profile.codexRelationsTable,
    migrateToInline: prevMode === true && !profile.codexRelationsTable,
    loadProblems: problems.map((p) => `${p.file}.json`),
  };
  const settings = await loadSettings(userId);
  const promptCtx = makeCodexPromptCtx(profile, settings.customPresets, frozenFiles);
  promptCtx.fullness = await measureCodexFullness(bundle, userId, plan.cursor.fileStates, profile.codexTokenLimits);
  const contentsBefore = recordContents(bundle);
  // A frozen file the migration must rewrite would deadlock the gates below
  // with a generic error every run; fail actionably instead.
  if (notes.migrateToTable || notes.migrateToInline) {
    const blocked = (["characters", "locations", "things", "relations"] as const).filter((k) => frozenFiles.has(k));
    if (blocked.length) {
      throw new Error(tr("backend.codex.index.runChunk.theRelationsFormatChangedUnfreezeSoMemoria", { join: blocked.map((k) => `${k}.json`).join(", ") }));
    }
  }

  const posById = new Map(plan.messages.map((m, i) => [m.id, i] as const));
  const firstIdx = posById.get(chunk[0]!.id) ?? -1;
  const lastIdx = posById.get(chunk[chunk.length - 1]!.id) ?? -1;
  const chunkLabel = tr("backend.codex.index.chunkLabel.messagesOf", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1, length: plan.messages.length });
  const lore = !buildUserText || wantLore ? await activatedLoreText(chatId, userId, effectiveLoreLimitTokens(profile)) : null;
  const storySoFar = buildUserText ? null : await storySoFarText(chatId, userId, profile, firstIdx, posById);

  // Queued chunks share one stream buffer for the whole drain: a visible
  // divider keeps their rounds apart in the viewer.
  appendStreamText(userId, chatId, "codex", "text", `${progress.chars > 0 ? "\n\n" : ""}━━━ ${chunkLabel} ━━━\n`);

  const result = await runCodexAgent({
    chatId,
    userId,
    profile,
    promptCtx,
    bundle,
    // The unfiltered positional slice keeps transcript header numbers aligned
    // with the label even when empty messages sit inside the range (the
    // renderer skips empties but still counts their positions).
    chunk: plan.messages.slice(firstIdx, lastIdx + 1),
    chunkLabel,
    chunkFirstIndex: firstIdx,
    notes,
    lore,
    storySoFar,
    // A full timeline is asked to shrink, which the append-only gate would reject.
    timelineAppendOnly: !notes.reconcile && !promptCtx.fullness.some((item) => item.file === "timeline"),
    ...(buildUserText ? { userTextOverride: buildUserText(promptCtx, bundle, notes, chunkLabel, lore) } : {}),
    progressBase: progress,
    externalSignal,
    onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, "codex", chars, thinking),
    onDelta: (kind, delta) => appendStreamText(userId, chatId, "codex", kind, delta),
  });

  if (notes.migrateToInline) {
    // The agent cannot write relations.json in inline mode, so the stale
    // table would fail every future load and raise a bogus REPAIR note.
    const lockedIds = new Set(
      (["characters", "locations", "things"] as const)
        .flatMap((k) => bundle[k].entities.filter((e) => e.locked === true).map((e) => e.id)),
    );
    const stuck = bundle.relations.relations.filter((r) =>
      (r.type === "pair" ? [r.a, r.b] : r.members).every((m) => lockedIds.has(m)),
    ).length;
    if (stuck > 0) {
      cb?.onToast(userId, "warn", tr("backend.codex.index.runChunk.relationBetweenLockedEntriesCouldNotBe", { stuck: stuck }));
    }
    await saveCodexFile(chatId, "relations", { relations: [] }, userId).catch((err) =>
      warn(`codex: failed to clear relations.json after inline migration: ${describeError(err)}`),
    );
  }

  // Consume the full positional range so skipped empty messages don't linger.
  for (let i = plan.startPos; i <= lastIdx; i++) {
    const m = plan.messages[i]!;
    plan.cursor.consumedSigs.push({ id: m.id, sig: msgSig(m.role, m.content || ""), excluded: isExcluded(m) });
  }
  plan.cursor.lastMsgId = plan.messages[lastIdx]!.id;
  const reconcileUntilPos = plan.cursor.reconcileUntilMsgId
    ? plan.messages.findIndex((m) => m.id === plan.cursor.reconcileUntilMsgId)
    : -1;
  // Clear only when the boundary is provably passed. A vanished boundary id
  // (pos -1 with an id set) keeps the flag: planRun re-anchors it next pass.
  if (!plan.cursor.reconcileUntilMsgId || (reconcileUntilPos !== -1 && lastIdx >= reconcileUntilPos)) {
    plan.cursor.pendingReconcile = false;
    plan.cursor.reconcileUntilMsgId = null;
  }
  invalidateCodexInjectionCache(chatId);
  const saved = await loadCodex(chatId, userId, { relationsTable: profile.codexRelationsTable });
  if (saved.problems.length === 0) {
    plan.cursor.recordStats = advanceRecordStats(plan.cursor.recordStats, contentsBefore, recordContents(saved.bundle), plan.cursor.runs + 1);
  }
  // File switches are user-owned and can flip mid-chunk: re-read them at save time.
  await withCursorLock(chatId, userId, async () => {
    const liveCursor = await loadCursor(chatId, userId).catch((err) => {
      warn(`codex: live cursor re-read failed before save: ${describeError(err)}`);
      return null;
    });
    if (liveCursor) {
      plan.cursor.fileStates = liveCursor.fileStates;
      plan.cursor.frozenAtRuns = liveCursor.frozenAtRuns;
      const liveExclusions = new Map(liveCursor.consumedSigs.map(rec => [rec.id, rec.excluded]));
      for (const rec of plan.cursor.consumedSigs) {
        if (liveExclusions.has(rec.id)) rec.excluded = liveExclusions.get(rec.id);
      }
    }
    plan.cursor.relationsTableMode = profile.codexRelationsTable;
    plan.cursor.lastRunAt = Date.now();
    plan.cursor.lastRunStats = {
      rounds: result.rounds,
      promptTokens: result.usagePromptTokens,
      completionTokens: result.usageCompletionTokens,
      model: result.model,
      ...(result.doneNote ? { note: result.doneNote } : {}),
    };
    plan.cursor.runs += 1;
    await saveCursor(chatId, plan.cursor, userId);
  });
  await publishCodexPool(chatId, userId, profile, result.changedFiles, "run");
  await syncEntriesGuarded(chatId, userId, profile.codexRelationsTable);

  if (result.changedFiles.length > 0) {
    cb?.onToast(userId, "success", tr("backend.codex.index.runChunk.memoriaUpdatedTheCodexFile", { length: result.changedFiles.length }), automation);
  }
  cb?.onStateChange(userId, chatId);
}

async function drain(
  chatId: string,
  userId: string,
  profile: LMBProfile,
  lagValue: number,
  requireWindow: boolean,
  automation: boolean,
  undo = true,
): Promise<number | null> {
  // Null means another run holds the busy flag, distinct from "nothing to do".
  if (!setBusy(userId, chatId, "codex", tr("backend.codex.index.drain.memoriaIsUpdatingTheCodex"))) return null;
  // One controller for the whole drain: aborting cancels the current chunk
  // and stops the loop, instead of racing a per-chunk controller swap.
  const controller = new AbortController();
  registerAborter(userId, chatId, "codex", controller);
  try {
    let runs = 0;
    // One cumulative progress counter for the whole drain, mirroring the
    // stream buffer's lifetime: without it the busy label reset to zero at
    // every queued chunk and sat frozen through silent tool-only rounds.
    const progress = { chars: 0, thinking: 0 };
    // A concurrent editor must not restart a paid drain indefinitely.
    const DRAIN_PASS_CAP = 500;
    let prevStartPos = -1;
    for (let pass = 0; pass < DRAIN_PASS_CAP; pass++) {
      if (controller.signal.aborted) throw new AbortedSummarizerError();
      const plan = await planRun(chatId, userId, profile.codexLagUnit, lagValue);
      if (plan.compressible.length === 0) break;
      // Every file frozen means there is nothing the agent could write: a
      // pass would burn a full-context call on a guaranteed no-op.
      if (CODEX_FILE_KEYS.every((k) => plan.cursor.fileStates[k] === "frozen")) break;
      if (requireWindow && !windowReached(plan.compressible, profile)) break;
      if (automation && needsReplayReview(plan, profile)) break;
      if (plan.startPos <= prevStartPos) {
        warn(`codex drain stalled at message ${plan.startPos + 1} for ${chatId.slice(0, 8)} after ${runs} pass${runs === 1 ? "" : "es"}, stopping`);
        break;
      }
      prevStartPos = plan.startPos;
      // Idle and paused turns must not replace the user's last Undo.
      if (undo && runs === 0) await snapshotCodexForUndo(chatId, userId, automation ? tr("backend.codex.index.maybeRunCodex.automaticUpdate") : "update");
      const chunk = takeWindow(plan.compressible, profile.codexWindowUnit, profile.codexWindowValue, profile.codexTokenBreakpoint);
      await runChunk(chatId, userId, profile, plan, chunk, automation, controller.signal, progress);
      runs++;
    }
    return runs;
  } finally {
    clearBusy(userId, chatId, "codex");
  }
}

/** Read everything past the lag now, holding the lorebook for the window's commit. */
export async function drainCodexForCacheWindow(chatId: string, userId: string, profile: LMBProfile): Promise<void> {
  const key = `${userId}::${chatId}`;
  heldSyncs.add(key);
  try {
    await drain(chatId, userId, profile, profile.codexLagValue, false, true);
  } finally {
    heldSyncs.delete(key);
  }
}

export function reportCodexWindowFailure(userId: string, chatId: string, err: unknown): void {
  if (err instanceof AbortedSummarizerError) {
    cb?.onToast(userId, "info", tr("backend.codex.index.maybeRunCodex.memoriaClosesTheCodexForNow"));
    return;
  }
  reportCodexFailure(userId, chatId, "update", err);
}

/** Auto trigger: runs after each generation when enough backlog has built up. */
export async function maybeRunCodex(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
): Promise<void> {
  if (!settings.enabled || !profile.codexEnabled) return;
  // A fork drain before inheritance settles would forfeit the ancestor's codex.
  if (await forkCodexPending(chatId, userId).catch(() => false)) return;
  // Entry sync stays on the generation cadence even in manual mode: it is what
  // sweeps entries orphaned by a wipe this process never saw.
  await ensureCodexEntriesSynced(chatId, userId, profile);
  if (profile.codexManualOnly) return;
  try {
    await drain(chatId, userId, profile, profile.codexLagValue, true, true);
  } catch (err) {
    if (err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.codex.index.maybeRunCodex.memoriaClosesTheCodexForNow"));
      return;
    }
    warn(`codex auto run failed: ${describeError(err)}`);
    reportCodexFailure(userId, chatId, "update", err);
  }
}

export type CodexUpdateMode = "slow" | "fast" | "ultra";

/** Manual trigger: consumes everything up to the tail, ignoring lag and window. */
export async function runCodexNow(
  chatId: string,
  profile: LMBProfile,
  userId: string,
  mode: CodexUpdateMode = "slow",
  settings: LMBSettings | null = null,
  /** A rebuild took its snapshot before the wipe, and another one here would save the emptied Codex. */
  undo = true,
): Promise<void> {
  if (getBusy(userId).some((b) => b.kind === "codex" && b.chatId === chatId)) {
    cb?.onToast(userId, "warn", tr("backend.codex.index.runCodexNow.memoriaIsAlreadyUpdatingTheCodex"));
    return;
  }
  if (await forkCodexPending(chatId, userId).catch(() => false)) {
    cb?.onToast(userId, "info", tr("backend.codex.index.runCodexNow.memoriaIsStillCarryingTheCodexInto"));
    return;
  }
  await ensureCodexEntriesSynced(chatId, userId, profile);
  try {
    const runs = mode === "slow"
      ? await drain(chatId, userId, profile, 0, false, false, undo)
      : await catchupCodex(chatId, profile, settings, userId, mode, undo);
    if (runs === 0) {
      const cursor = await loadCursor(chatId, userId).catch(() => null);
      if (cursor && CODEX_FILE_KEYS.every((k) => cursor.fileStates[k] === "frozen")) {
        cb?.onToast(userId, "info", tr("backend.codex.index.runCodexNow.everyCodexRecordIsFrozenUnfreezeOne"));
        return;
      }
      // Nothing consumable can still hide a pending reconcile: the deleted
      // tail left no unread turns, so sweep the codex against the story now.
      const swept = await maybeReconcileSweep(chatId, profile, userId, undo);
      if (!swept) cb?.onToast(userId, "info", tr("backend.codex.index.runCodexNow.theCodexIsAlreadyCaughtUp"));
    }
  } catch (err) {
    if (err instanceof AbortedSummarizerError) {
      cb?.onToast(userId, "info", tr("backend.codex.index.runCodexNow.memoriaClosesTheCodexForNow"));
      return;
    }
    warn(`codex manual run failed: ${describeError(err)}`);
    reportCodexFailure(userId, chatId, "update", err);
    if (mode !== "slow" && !(err instanceof CodexContextError) && CONTEXT_ERROR_RE.test(describeError(err))) {
      cb?.onToast(userId, "warn", tr("backend.codex.index.runCodexNow.fastCatchUpNeedsTheCodexModel"));
    }
  }
}

const CATCHUP_PASS_CAP = 200;

/** Fast/ultra catch-up: books first (automation on), then summary replay
 * batches (fast) or one active-context pass (ultra), raw remainder last. */
async function catchupCodex(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings | null,
  userId: string,
  mode: "fast" | "ultra",
  undo: boolean,
): Promise<number | null> {
  if (!setBusy(userId, chatId, "codex", tr("backend.codex.index.catchupCodex.memoriaIsCatchingUpTheCodex", { choice: (mode === "ultra") ? "yes" : "no" }))) {
    cb?.onToast(userId, "warn", tr("backend.codex.index.catchupCodex.memoriaIsAlreadyWorkingOnTheCodex"));
    return null;
  }
  const controller = new AbortController();
  registerAborter(userId, chatId, "codex", controller);
  try {
    // Aborting the codex row also stops the books phase.
    controller.signal.addEventListener("abort", () => {
      abortBusy(userId, chatId, "chapter");
      abortBusy(userId, chatId, "arc");
    }, { once: true });
    // Preview-mode profiles skip the books phase (chapters would stall as
    // pending previews); unsettled fork shelves hold it too.
    const shelfPending = await forkShelfPending(chatId, userId).catch(() => false);
    if (settings && profile.autoCreate && !profile.showMemoryPreviews && !shelfPending) {
      if (profile.autoCreateChapter) await drainChapterBacklog(chatId, profile, settings, userId, true);
      await maybeRunArcCheck(chatId, profile, settings, userId, true);
    }
    if (controller.signal.aborted) throw new AbortedSummarizerError();
    const progress = { chars: 0, thinking: 0 };
    let runs = 0;
    const saveUndo = async () => { if (undo && runs === 0) await snapshotCodexForUndo(chatId, userId, "update"); };

    if (mode === "fast") {
      const entries = await listLmbEntries(chatId, userId);
      const coverage = await buildCoverage(chatId, userId, entries, true);
      let prevStart = -1;
      for (let pass = 0; pass < CATCHUP_PASS_CAP; pass++) {
        if (controller.signal.aborted) throw new AbortedSummarizerError();
        const plan = await planRun(chatId, userId, profile.codexLagUnit, 0);
        if (plan.compressible.length === 0) break;
        if (CODEX_FILE_KEYS.every((k) => plan.cursor.fileStates[k] === "frozen")) break;
        if (plan.startPos <= prevStart) {
          warn(`codex fast catch-up stalled at message ${plan.startPos + 1} for ${chatId.slice(0, 8)}, stopping`);
          break;
        }
        prevStart = plan.startPos;
        const batch = nextSummaryBatch(plan, coverage.chapters, profile);
        if (!batch) break;
        await saveUndo();
        await runChunk(
          chatId, userId, profile, plan,
          plan.messages.slice(plan.startPos, batch.endIdx + 1),
          false, controller.signal, progress,
          (ctx, bundle, notes, label) => buildCodexSummaryCatchupMessage(ctx, bundle, batch.blocks, label, notes),
        );
        runs++;
      }
    }

    // The final (or only) pass: everything left in one go.
    const plan = await planRun(chatId, userId, profile.codexLagUnit, 0);
    if (plan.compressible.length === 0) return runs;
    if (CODEX_FILE_KEYS.every((k) => plan.cursor.fileStates[k] === "frozen")) return runs;
    await saveUndo();
    if (mode === "ultra") {
      const { books, tailTranscript } = await activeStoryContext(chatId, userId, plan.messages);
      await runChunk(
        chatId, userId, profile, plan,
        plan.messages.slice(plan.startPos),
        false, controller.signal, progress,
        (ctx, bundle, notes, label, lore) => buildCodexUltraMessage(ctx, bundle, books, tailTranscript, label, notes, lore),
        true,
      );
    } else {
      await runChunk(chatId, userId, profile, plan, plan.compressible, false, controller.signal, progress);
    }
    return runs + 1;
  } finally {
    clearBusy(userId, chatId, "codex");
  }
}

/** Deleted-tail cleanup: a pending reconcile with nothing consumable gets an
 * ultra-shaped sweep that corrects the codex against the surviving story.
 * The rewound cursor persists and the reconcile flag clears on success. */
async function maybeReconcileSweep(chatId: string, profile: LMBProfile, userId: string, undo: boolean): Promise<boolean> {
  const plan = await planRun(chatId, userId, profile.codexLagUnit, 0);
  if (plan.compressible.length > 0 || !plan.reconcile) return false;
  if ((await codexPresence(chatId, userId)) !== "present") return false;
  // A pending relations-format migration belongs to a real chunk run.
  if (plan.cursor.relationsTableMode !== null && plan.cursor.relationsTableMode !== profile.codexRelationsTable) return false;
  // Every file frozen: the sweep could not write a single correction.
  if (CODEX_FILE_KEYS.every((k) => plan.cursor.fileStates[k] === "frozen")) return false;
  if (!setBusy(userId, chatId, "codex", tr("backend.codex.index.maybeReconcileSweep.memoriaIsReconcilingTheCodexWithThe"))) return false;
  const controller = new AbortController();
  registerAborter(userId, chatId, "codex", controller);
  try {
    if (undo) await snapshotCodexForUndo(chatId, userId, "update");
    const diskMode = plan.cursor.relationsTableMode ?? profile.codexRelationsTable;
    const { bundle, problems } = await loadCodex(chatId, userId, { relationsTable: diskMode });
    const { books, tailTranscript } = await activeStoryContext(chatId, userId, plan.messages);
    const lore = await activatedLoreText(chatId, userId, effectiveLoreLimitTokens(profile));
    const frozen = frozenCodexFiles(plan.cursor.fileStates);
    const notes: CodexRunNotes = {
      reconcile: true,
      migrateToTable: false,
      migrateToInline: false,
      loadProblems: problems.map((p) => `${p.file}.json`),
    };
    const sweepSettings = await loadSettings(userId);
    const promptCtx = makeCodexPromptCtx(profile, sweepSettings.customPresets, frozen);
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
      userTextOverride: buildCodexReconcileMessage(promptCtx, bundle, books, tailTranscript, notes, lore),
      skipVerify: true,
      externalSignal: controller.signal,
      onProgress: (chars, thinking) => updateProgressNumbers(userId, chatId, "codex", chars, thinking),
      onDelta: (kind, delta) => appendStreamText(userId, chatId, "codex", kind, delta),
    });
    invalidateCodexInjectionCache(chatId);
    await withCursorLock(chatId, userId, async () => {
      const liveCursor = await loadCursor(chatId, userId).catch((err) => {
        warn(`codex: live cursor re-read failed before sweep save: ${describeError(err)}`);
        return null;
      });
      if (liveCursor) {
        plan.cursor.fileStates = liveCursor.fileStates;
        plan.cursor.frozenAtRuns = liveCursor.frozenAtRuns;
        plan.cursor.refreshPending = liveCursor.refreshPending;
      }
      plan.cursor.pendingReconcile = false;
      plan.cursor.reconcileUntilMsgId = null;
      plan.cursor.lastRunAt = Date.now();
      plan.cursor.lastRunStats = {
        rounds: result.rounds,
        promptTokens: result.usagePromptTokens,
        completionTokens: result.usageCompletionTokens,
        model: result.model,
        ...(result.doneNote ? { note: result.doneNote } : {}),
      };
      plan.cursor.runs += 1;
      await saveCursor(chatId, plan.cursor, userId);
    });
    await publishCodexPool(chatId, userId, profile, result.changedFiles, "run");
    await syncEntriesGuarded(chatId, userId, profile.codexRelationsTable);
    cb?.onToast(userId, "success", result.changedFiles.length > 0
      ? tr("backend.codex.index.maybeReconcileSweep.memoriaReconciledTheCodexWithTheEdited", { length: result.changedFiles.length })
      : tr("backend.codex.index.maybeReconcileSweep.memoriaCheckedTheCodexAgainstTheEdited"));
    cb?.onStateChange(userId, chatId);
    return true;
  } finally {
    clearBusy(userId, chatId, "codex");
  }
}

/** Wipe the codex but carry the user's per-file switches into the fresh
 * cursor, then re-read the whole chat from message zero. */
export async function rebuildCodex(
  chatId: string,
  profile: LMBProfile,
  userId: string,
  mode: CodexUpdateMode = "slow",
  settings: LMBSettings | null = null,
): Promise<void> {
  // The wipe holds the busy flag itself, or a racing drain resurrects the old codex.
  if (!setBusy(userId, chatId, "codex", tr("backend.codex.index.rebuildCodex.memoriaIsClearingTheCodexForA"))) {
    cb?.onToast(userId, "warn", tr("backend.codex.index.rebuildCodex.memoriaIsAlreadyWorkingOnTheCodex"));
    return;
  }
  try {
    // Read and reseed under one lock so a file-state flip can't interleave.
    // An unreadable cursor must abort: falling back to empty would drop the
    // frozen list and wipe files the user locked.
    let cursorFault: unknown = null;
    let frozenKeys = new Set<CodexFileKey>();
    await withCursorLock(chatId, userId, async () => {
      let prev: CodexCursor;
      try {
        prev = await loadCursor(chatId, userId);
      } catch (err) {
        cursorFault = err;
        return;
      }
      // Frozen means "no updates", not "erase": their contents survive the wipe.
      frozenKeys = new Set(CODEX_FILE_KEYS.filter((k) => prev.fileStates[k] === "frozen"));
      // Overwrite in place instead of delete-then-restore, so frozen content
      // never leaves disk and no fault window can destroy it.
      const fresh = emptyCursor();
      fresh.fileStates = prev.fileStates;
      for (const k of frozenKeys) fresh.frozenAtRuns[k] = 0;
      if (frozenKeys.size > 0) fresh.relationsTableMode = prev.relationsTableMode;
      await saveCursor(chatId, fresh, userId);
    });
    if (cursorFault !== null) {
      cb?.onToast(userId, "error", tr("backend.codex.index.rebuildCodex.memoriaCouldnTReadTheCodexCursor", { shortErrorText: shortErrorText(cursorFault) }));
      return;
    }
    const failed: CodexFileKey[] = [];
    for (const key of CODEX_FILE_KEYS) {
      if (frozenKeys.has(key)) continue;
      await saveCodexFile(chatId, key, emptyCodexFile(key), userId).catch(() => failed.push(key));
    }
    invalidateCodexInjectionCache(chatId);
    if (failed.length > 0) {
      cb?.onToast(userId, "error", tr("backend.codex.index.rebuildCodex.memoriaCouldnTClearCodexFileRun", { length: failed.length }));
      return;
    }
    publishCodexWiped(chatId, userId);
    await wipeCodexEntries(chatId, userId).catch((err) => {
      warn(`codex rebuild: entry wipe failed: ${describeError(err)}`);
      cb?.onToast(userId, "error", tr("backend.codex.index.rebuildCodex.memoriaCouldnTClearTheCodexLorebook", { shortErrorText: shortErrorText(err) }));
    });
  } finally {
    clearBusy(userId, chatId, "codex");
  }
  await runCodexNow(chatId, profile, userId, mode, settings, false);
}
