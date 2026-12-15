import { t as tr } from "../i18n";
import { TIER_KINDS, TIER_NAMES, HIGHER_TIERS, tierHeader, type HigherTier, type SummaryTier, type SummaryKind } from "../shared";
import { assertContiguousBinding, selectBindingBatch, summaryBindingRule, summaryRuns } from "./binding";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import type { LMBProfile, LMBSettings, LMBEntryMeta } from "../shared";
import type { BusyEntry, FailureRecord, PendingPreview } from "../types";
import type { ChatMessage } from "./coverage";
import { approximateTokensFromChars, buildArcHeader, buildChapterHeader, buildVolumeHeader } from "../shared";
import {
  buildCoverage,
  withLiveMessageRanges,
  isExcluded,
  liveEndPosition,
  selectUncoveredChapterWindow,
  syncHiddenForCoveredMessages,
  trimLagFromTail,
  type CoverageMap,
} from "./coverage";
import { createChapterEntry, deleteEntry, ensureBookForChat, invalidateBookCache, listLmbEntries, patchEntryMeta, promoteGhostEntry, type LMBEntry } from "./world-book";
import { msgSig } from "./codex/store";
import { chatScope } from "./scope";
import { loadSettings } from "./storage";
import {
  AbortedSummarizerError,
  FatalSummarizerError,
  assembleArcPrompt,
  assembleChapterPrompt,
  assembleVolumePrompt,
  summarizeArc,
  summarizeChapter,
  summarizeVolume,
  type DryRunAssembly,
  type SummarizationResult,
} from "./summarizer";
import { describeError, warn } from "./runtime";
import { publishChapterCreated, publishArcCreated, publishVolumeCreated } from "./hooks";
import { pickPhrase, type PhraseKind } from "./memoria";
import { ensureForkAdoption, forkShelfPending, requireForkShelf } from "./fork";
import { effectiveProfile, ensureLessons } from "./lessons";
import { withCommitMutex } from "./summary-commit";

import { diagnosticErrorReason, recordDiagnostic, recordSelection, diagnosticEntries } from "./diagnostics";

type ChatMessageDTO = ChatMessage;

const inflight = new Map<string, BusyEntry>();
const busyByUser = new Map<string, BusyEntry[]>();
const aborters = new Map<string, AbortController>();
const progressLastPush = new Map<string, number>();
interface ProgressState { kind: BusyKind; chars: number; thinkingChars: number; userId: string; chatId: string }
const progressState = new Map<string, ProgressState>();
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
const HEARTBEAT_INTERVAL_MS = 1000;
const failureByChat = new Map<string, FailureRecord>();
const previewsByChat = new Map<string, PendingPreview[]>();
// Source fingerprints stay backend-only and expire with their in-memory draft.
const previewSources = new WeakMap<PendingPreview, string[]>();
const replacementSources = new WeakMap<object, string>();
const changedSources = () => Object.assign(new Error(tr("backend.pipeline.changedSources.summarySourcesChangedDiscardThisResultAnd")), { name: "SummarySourcesChangedError" });
const messageSource = (m: ChatMessageDTO) => msgSig(m.role, m.content || "");
const entrySource = (e: LMBEntry) => msgSig("summary", JSON.stringify([e.raw.content, e.meta.tier, e.meta.msgIds, e.meta.sourceChapterEntryIds, e.meta.isRoot]));
const replacementSource = (e: LMBEntry) => msgSig("replacement", JSON.stringify([entrySource(e), e.raw.comment, e.raw.key]));
async function captureReplacement(chatId: string, userId: string, entryId: string | undefined, sourceIds: string[]): Promise<string | undefined> {
  if (!entryId) return;
  const entry = (await listLmbEntries(chatId, userId, true)).find((e) => e.raw.id === entryId);
  if (!entry) throw changedSources();
  const expected = new Set(entry.meta.tier === 1 ? entry.meta.msgIds : entry.meta.sourceChapterEntryIds ?? []);
  if (expected.size !== new Set(sourceIds).size || sourceIds.some((id) => !expected.has(id))) throw changedSources();
  return replacementSource(entry);
}
function copyReplacement(from: object, to: object): void {
  const source = replacementSources.get(from);
  if (source) replacementSources.set(to, source);
}
async function assertReplacementActive(entries: LMBEntry[], replacesEntryId: string | undefined, chatId: string, userId: string, result: SummarizationResult): Promise<void> {
  if (!replacesEntryId) return;
  const coverage = await buildCoverage(chatId, userId, entries);
  // Removing the target before traversing coverage would disconnect its
  // descendants from a higher summary that consumed it during generation.
  const target = coverage.activeEntries.find((e) => e.raw.id === replacesEntryId);
  if (!target || replacementSources.get(result) !== replacementSource(target)) throw changedSources();
}
const committingDrafts = new Set<string>();

const PROGRESS_PUSH_INTERVAL_MS = 250;

/** Scene numbers of swept ghosts, keyed by chat, so the refill of the same
 * span keeps its ordinal instead of jumping to max+1 mid-list. In-memory
 * only: after a restart the refill falls back to nextSceneNumber. */
const freedGhostNumbers = new Map<string, { ids: Set<string>; sceneNumber: number }[]>();
const FREED_NUMBERS_CAP = 20;
const FREED_MAP_CAP = 200;

export function recordFreedGhostNumber(userId: string, chatId: string, msgIds: string[], sceneNumber: number): void {
  const key = chatKey(userId, chatId);
  const list = freedGhostNumbers.get(key) ?? [];
  freedGhostNumbers.delete(key);
  list.push({ ids: new Set(msgIds), sceneNumber });
  freedGhostNumbers.set(key, list.slice(-FREED_NUMBERS_CAP));
  capMap(freedGhostNumbers, FREED_MAP_CAP);
}

function takeFreedGhostNumber(userId: string, chatId: string, windowIds: Set<string>): number | null {
  const key = chatKey(userId, chatId);
  const list = freedGhostNumbers.get(key);
  if (!list) return null;
  const idx = list.findIndex((f) => {
    for (const id of windowIds) if (f.ids.has(id)) return true;
    return false;
  });
  if (idx === -1) return null;
  const n = list[idx]!.sceneNumber;
  list.splice(idx, 1);
  if (list.length === 0) freedGhostNumbers.delete(key);
  return n;
}

const FAILURE_MAP_CAP = 500;
const PREVIEW_MAP_CAP = 500;

function capMap<K, V>(map: Map<K, V>, cap: number): void {
  while (map.size > cap) {
    const oldest = map.keys().next().value as K | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
type BusyKind = BusyEntry["kind"];

function busyKey(userId: string, chatId: string, kind: BusyKind): string {
  return `${userId}::${chatId}::${kind}`;
}

function chatKey(userId: string, chatId: string): string {
  return `${userId}::${chatId}`;
}

export interface StreamSnapshot {
  content: string;
  thinking: string;
  running: boolean;
}

export interface PipelineCallbacks {
  onBusyChange(userId: string, entries: BusyEntry[]): void;
  onToast(userId: string, tone: "success" | "info" | "warn" | "error", text: string, automation?: boolean): void;
  onStateChange(userId: string, chatId: string): void;
  onStreamText(userId: string, chatId: string, kind: BusyKind, snap: StreamSnapshot): void;
}

let cb: PipelineCallbacks | null = null;
export function registerPipelineCallbacks(c: PipelineCallbacks): void {
  // Frontend delivery is observational. A disconnected viewer must not strand
  // a busy operation, turn a saved result into a failure, or trigger a retry.
  function delivery<A extends unknown[]>(name: string, send: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      try { send(...args); }
      catch (err) { warn(`${name} delivery failed: ${describeError(err)}`); }
    };
  }
  cb = {
    onBusyChange: delivery(tr("backend.pipeline.registerPipelineCallbacks.busyStatus"), c.onBusyChange.bind(c)),
    onToast: delivery("toast", c.onToast.bind(c)),
    onStateChange: delivery("state", c.onStateChange.bind(c)),
    onStreamText: delivery(tr("backend.pipeline.registerPipelineCallbacks.streamViewer"), c.onStreamText.bind(c)),
  };
}

/** Viewer delivery must never abort generation or trigger a model retry. */
function pushStreamText(userId: string, chatId: string, kind: BusyKind, snap: StreamSnapshot): void {
  cb?.onStreamText(userId, chatId, kind, snap);
}

export function setBusy(userId: string, chatId: string, kind: BusyKind, label: string): boolean {
  const key = busyKey(userId, chatId, kind);
  if (inflight.has(key)) {
    void recordDiagnostic(userId, { event: "operation", chatId, mode: kind, outcome: "skipped", reason: "busy" });
    return false;
  }
  void recordDiagnostic(userId, { event: "operation", chatId, mode: kind, outcome: "started" });
  const entry: BusyEntry = { kind, chatId, label, startedAt: Date.now() };
  inflight.set(key, entry);
  // Cancellation is available while sources and settings are still loading.
  // The generation controller inherits this pending cancellation below.
  aborters.set(key, new AbortController());
  progressState.set(key, { kind, chars: 0, thinkingChars: 0, userId, chatId });
  streamBufs.delete(key);
  streamLastPush.delete(key);
  capMap(streamBufs, STREAM_MAP_CAP);
  while (streamWatchers.size > STREAM_MAP_CAP) {
    const oldest = streamWatchers.values().next().value as string | undefined;
    if (oldest === undefined) break;
    streamWatchers.delete(oldest);
  }
  const list = busyByUser.get(userId) ?? [];
  list.push(entry);
  busyByUser.set(userId, list);
  cb?.onBusyChange(userId, list.slice());
  ensureHeartbeat();
  return true;
}

export function clearBusy(userId: string, chatId: string, kind: BusyKind): void {
  const key = busyKey(userId, chatId, kind);
  void recordDiagnostic(userId, { event: "operation", chatId, mode: kind, outcome: "finished", numbers: { durationMs: Date.now() - (inflight.get(key)?.startedAt ?? Date.now()) } });
  inflight.delete(key);
  aborters.delete(key);
  progressLastPush.delete(key);
  progressState.delete(key);
  // The frontend owns the watcher's lifetime; an empty buffer sends nothing.
  if (streamWatchers.has(key)) {
    const buf = streamBufs.get(key);
    if (buf) pushStreamText(userId, chatId, kind, { content: buf.content, thinking: buf.thinking, running: false });
  }
  streamLastPush.delete(key);
  const fresh: BusyEntry[] = [];
  for (const k of inflight.keys()) {
    if (!k.startsWith(`${userId}::`)) continue;
    const found = inflight.get(k);
    if (found) fresh.push(found);
  }
  busyByUser.set(userId, fresh);
  cb?.onBusyChange(userId, fresh.slice());
}

export function registerAborter(userId: string, chatId: string, kind: BusyKind, controller: AbortController): void {
  const key = busyKey(userId, chatId, kind);
  if (aborters.get(key)?.signal.aborted) controller.abort();
  aborters.set(key, controller);
}

export function abortBusy(userId: string, chatId: string, kind: BusyKind): boolean {
  const controller = aborters.get(busyKey(userId, chatId, kind));
  if (!controller) return false;
  controller.abort();
  return true;
}

function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m${rem.toString().padStart(2, "0")}s`;
}

const BUSY_PHRASES: Record<BusyKind, { idle: string; writing: string }> = {
  chapter: { idle: tr("backend.pipeline.busyPhrases.memoriaIsFilingAChapter"), writing: tr("backend.pipeline.busyPhrases.memoriaIsWritingAChapter") },
  arc: { idle: tr("backend.pipeline.busyPhrases.memoriaIsBindingAnArc"), writing: tr("backend.pipeline.busyPhrases.memoriaIsBindingAnArc") },
  volume: { idle: tr("backend.pipeline.busyPhrases.memoriaIsPressingAVolume"), writing: tr("backend.pipeline.busyPhrases.memoriaIsPressingAVolume") },
  series: { idle: tr("backend.pipeline.busyPhrases.memoriaIsBindingASeries"), writing: tr("backend.pipeline.busyPhrases.memoriaIsBindingASeries") },
  saga: { idle: tr("backend.pipeline.busyPhrases.memoriaIsBindingASaga"), writing: tr("backend.pipeline.busyPhrases.memoriaIsBindingASaga") },
  library: { idle: tr("backend.pipeline.busyPhrases.memoriaIsBindingALibrary"), writing: tr("backend.pipeline.busyPhrases.memoriaIsBindingALibrary") },
  universe: { idle: tr("backend.pipeline.busyPhrases.memoriaIsBindingAUniverse"), writing: tr("backend.pipeline.busyPhrases.memoriaIsBindingAUniverse") },
  codex: { idle: tr("backend.pipeline.busyPhrases.memoriaIsUpdatingTheCodex"), writing: tr("backend.pipeline.busyPhrases.memoriaIsUpdatingTheCodex") },
};

/** Plain words first, telemetry in the parenthetical - the label is read by
 * users, not developers. */
function formatBusyLabel(state: ProgressState, elapsedMs: number): string {
  const { idle, writing } = BUSY_PHRASES[state.kind];
  const tokens = approximateTokensFromChars(state.chars);
  const thinkTokens = approximateTokensFromChars(state.thinkingChars);
  const t = formatElapsed(elapsedMs);
  if (tokens === 0 && thinkTokens === 0) return `${idle} (${t})`;
  if (tokens === 0 && thinkTokens > 0) return tr("backend.pipeline.formatBusyLabel.memoriaIsThinkingT", { thinkTokens: thinkTokens, t: t });
  if (thinkTokens > 0) return tr("backend.pipeline.formatBusyLabel.tWrittenTThought", { writing: writing, tokens: tokens, thinkTokens: thinkTokens, t: t });
  return `${writing} (~${tokens}t, ${t})`;
}

function ensureHeartbeat(): void {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    if (progressState.size === 0) {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      return;
    }
    const touched = new Set<string>();
    for (const [key, ps] of progressState) {
      const entry = inflight.get(key);
      if (!entry) continue;
      const elapsed = Date.now() - entry.startedAt;
      entry.label = formatBusyLabel(ps, elapsed);
      touched.add(ps.userId);
    }
    for (const userId of touched) {
      const list = busyByUser.get(userId) ?? [];
      cb?.onBusyChange(userId, list.slice());
    }
  }, HEARTBEAT_INTERVAL_MS);
}

/* ------------------------------------------------------- live stream feed */

interface StreamBuf { content: string; thinking: string }
const streamBufs = new Map<string, StreamBuf>();
/** Busy keys a frontend is currently watching. */
const streamWatchers = new Set<string>();
const streamLastPush = new Map<string, number>();
const STREAM_PUSH_INTERVAL_MS = 350;
const STREAM_MAP_CAP = 50;
/** Per-part cap; the viewer is a window, not an archive. */
const STREAM_BUF_CAP = 200_000;

function capStreamPart(s: string): string {
  if (s.length <= STREAM_BUF_CAP) return s;
  return tr("backend.pipeline.capStreamPart.earlierOutputTrimmed", { slice: s.slice(-STREAM_BUF_CAP) });
}

export function appendStreamText(
  userId: string,
  chatId: string,
  kind: BusyKind,
  deltaKind: "text" | "thinking",
  delta: string,
): void {
  const key = busyKey(userId, chatId, kind);
  if (!inflight.has(key)) return;
  const buf = streamBufs.get(key) ?? { content: "", thinking: "" };
  if (deltaKind === "text") buf.content = capStreamPart(buf.content + delta);
  else buf.thinking = capStreamPart(buf.thinking + delta);
  streamBufs.set(key, buf);
  if (!streamWatchers.has(key)) return;
  const now = Date.now();
  if (now - (streamLastPush.get(key) ?? 0) < STREAM_PUSH_INTERVAL_MS) return;
  streamLastPush.set(key, now);
  pushStreamText(userId, chatId, kind, { content: buf.content, thinking: buf.thinking, running: true });
}

export function setStreamWatcher(userId: string, chatId: string, kind: BusyKind, on: boolean): void {
  const key = busyKey(userId, chatId, kind);
  if (!on) {
    streamWatchers.delete(key);
    return;
  }
  streamWatchers.add(key);
  const buf = streamBufs.get(key);
  pushStreamText(userId, chatId, kind, {
    content: buf?.content ?? "",
    thinking: buf?.thinking ?? "",
    running: inflight.has(key),
  });
}

export function updateProgressNumbers(userId: string, chatId: string, kind: BusyKind, chars: number, thinkingChars: number): void {
  const key = busyKey(userId, chatId, kind);
  const ps = progressState.get(key);
  if (!ps) return;
  ps.chars = chars;
  ps.thinkingChars = thinkingChars;
  const entry = inflight.get(key);
  if (!entry) return;
  const now = Date.now();
  const last = progressLastPush.get(key) ?? 0;
  if (now - last < PROGRESS_PUSH_INTERVAL_MS) return;
  progressLastPush.set(key, now);
  entry.label = formatBusyLabel(ps, now - entry.startedAt);
  const list = busyByUser.get(userId) ?? [];
  cb?.onBusyChange(userId, list.slice());
}

export function getBusy(userId: string): BusyEntry[] {
  return (busyByUser.get(userId) ?? []).slice();
}

export function getLastFailure(userId: string, chatId: string): FailureRecord | null {
  return failureByChat.get(chatKey(userId, chatId)) ?? null;
}

export function clearLastFailure(userId: string, chatId: string): void {
  failureByChat.delete(chatKey(userId, chatId));
}

export function getPendingPreviews(userId: string, chatId: string): PendingPreview[] {
  return (previewsByChat.get(chatKey(userId, chatId)) ?? []).slice();
}

export function findPendingPreview(userId: string, chatId: string, draftId: string): PendingPreview | null {
  return (previewsByChat.get(chatKey(userId, chatId)) ?? []).find((p) => p.draftId === draftId) ?? null;
}

export function dropPendingPreview(userId: string, chatId: string, draftId: string): void {
  void recordDiagnostic(userId, { event: "preview", chatId, entryId: draftId, outcome: "removed" });
  const list = previewsByChat.get(chatKey(userId, chatId)) ?? [];
  previewsByChat.set(chatKey(userId, chatId), list.filter((p) => p.draftId !== draftId));
}

export function patchPendingPreview(
  userId: string,
  chatId: string,
  draftId: string,
  patch: { title?: string; content?: string },
): void {
  const key = chatKey(userId, chatId);
  const list = previewsByChat.get(key) ?? [];
  const idx = list.findIndex((p) => p.draftId === draftId);
  if (idx === -1) return;
  const old = list[idx]!;
  list[idx] = {
    ...old,
    title: patch.title !== undefined ? patch.title : old.title,
    content: patch.content !== undefined ? patch.content : old.content,
  };
  const sources = previewSources.get(old);
  if (sources) previewSources.set(list[idx]!, sources);
  copyReplacement(old, list[idx]!);
  previewsByChat.set(key, list);
}

function pushPreview(userId: string, chatId: string, preview: PendingPreview): void {
  void recordDiagnostic(userId, { event: "preview", chatId, entryId: preview.draftId, replacesEntryId: preview.replacesEntryId, mode: preview.kind, outcome: "created", numbers: { sourceCount: preview.sourceMessageIds.length, first: preview.firstMsgIdx, last: preview.lastMsgIdx } });
  const key = chatKey(userId, chatId);
  const existing = previewsByChat.get(key);
  if (existing) {
    previewsByChat.delete(key);
    existing.push(preview);
    previewsByChat.set(key, existing);
  } else {
    previewsByChat.set(key, [preview]);
  }
  capMap(previewsByChat, PREVIEW_MAP_CAP);
}

async function runWithRetry<T>(
  attempts: number,
  fn: () => Promise<T>,
  onRetry: (attemptNum: number, err: unknown) => void,
): Promise<{ ok: true; value: T } | { ok: false; err: unknown; retries: number }> {
  let lastErr: unknown = null;
  const tries = Math.max(1, attempts);
  for (let i = 0; i < tries; i++) {
    try {
      const v = await fn();
      return { ok: true, value: v };
    } catch (err) {
      lastErr = err;
      if (err instanceof FatalSummarizerError || err instanceof AbortedSummarizerError) {
        return { ok: false, err, retries: i };
      }
      if (i < tries - 1) onRetry(i + 1, err);
    }
  }
  return { ok: false, err: lastErr, retries: tries - 1 };
}

function recordFailure(userId: string, chatId: string, kind: FailureRecord["kind"], retries: number, err: unknown,
  selection?: Pick<FailureRecord, "sourceEntryIds" | "sourceMessageIds" | "replacesEntryId">,
  phase: FailureRecord["phase"] = "generation"): void {
  void recordDiagnostic(userId, { event: "failure", chatId, mode: kind, outcome: "failed", reason: diagnosticErrorReason(err), numbers: { attempt: retries }, replacesEntryId: selection?.replacesEntryId });
  const key = chatKey(userId, chatId);
  if (failureByChat.has(key)) failureByChat.delete(key);
  failureByChat.set(key, {
    kind,
    message: describeError(err),
    retriedTimes: retries,
    phase,
    at: Date.now(),
    ...selection,
  });
  capMap(failureByChat, FAILURE_MAP_CAP);
}

function nyaaToast(userId: string, kind: PhraseKind, automation: boolean): void {
  if (!cb) return;
  const tone = kind === "retry" ? "warn"
    : kind === "success" || kind === "arc_success" || kind === "volume_success" ? "success"
    : "info";
  cb.onToast(userId, tone, pickPhrase(kind), automation);
}

export function shortErrorText(err: unknown): string {
  const raw = describeError(err).replace(/\s+/g, " ").trim();
  const firstSentence = raw.split(/(?<=[.!?])\s/, 1)[0] || raw;
  const cleaned = firstSentence.replace(/;/g, ",");
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
}

function failToast(userId: string, kind: BusyKind, err: unknown): void {
  const noun = kind === "arc" ? tr("backend.pipeline.noun.bindTheArc") : kind === "volume" ? tr("backend.pipeline.noun.pressTheVolume") : tr("backend.pipeline.noun.fileTheChapter");
  cb?.onToast(userId, "error", tr("backend.pipeline.failToast.memoriaCouldnT", { noun: noun, shortErrorText: shortErrorText(err) }));
}

/**
 * Extra-context mode is only in effect while the codex itself is enabled:
 * ghosts exist to feed the codex agent, so a disabled codex must not keep
 * paying for ghost generation the user can't see or use.
 */
export function extraContextActive(profile: LMBProfile): boolean {
  return profile.codexEnabled && profile.codexExtraContext;
}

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
  if (!setBusy(userId, chatId, "chapter", tr("backend.pipeline.createChapterAuto.memoriaIsFilingAChapter"))) return null;
  try {
    await requireForkShelf(chatId, userId);
    // The caller's profile snapshot can be from before a mode toggle; a
    // drain loop must stop minting ghosts the moment the live mode is off.
    if (ghost) {
      const live = await loadSettings(userId);
      const liveProfile = live.profiles.find((p) => p.id === live.activeProfileId);
      if (!liveProfile || !extraContextActive(liveProfile)) return null;
    }
    const messages = await spindle.chat.getMessages(chatId);
    if (!messages || messages.length === 0) return null;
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
    const messages = await spindle.chat.getMessages(chatId);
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
function selectPreviousChapters(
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

async function commitChapter(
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
    const live = await loadSettings(userId);
    const liveProfile = live.profiles.find((p) => p.id === live.activeProfileId);
    if (!liveProfile || !extraContextActive(liveProfile)) {
      throw new Error(tr("backend.pipeline.commitChapter.extraContextModeWasTurnedOffWhile"));
    }
  }
  const liveMessages = await spindle.chat.getMessages(chatId);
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
  const settings = await loadSettings(userId);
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

/** Binding uses live ranges too, so old offset-based entries and newly filed
 * host-indexed entries stay in story order without rewriting existing books. */
async function listTimelineEntries(chatId: string, userId: string, fresh = false): Promise<LMBEntry[]> {
  const [entries, messages] = await Promise.all([
    listLmbEntries(chatId, userId, fresh), spindle.chat.getMessages(chatId),
  ]);
  return withLiveMessageRanges(entries, messages);
}

export async function createArcAuto(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
): Promise<string | null> {
  return createSummaryAuto(2, chatId, profile, settings, userId, automation);
}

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

async function commitArc(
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
    nyaaToast(userId, "retry", false);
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
    nyaaToast(userId, "volume_success", false);
    return entryId;
  } catch (err) {
    warn(`commitVolume failed: ${describeError(err)}`);
    recordFailure(userId, chatId, kind, 0, err, { sourceEntryIds: selected.map((e) => e.raw.id), replacesEntryId }, "save");
    failToast(userId, kind, err);
    cb?.onStateChange(userId, chatId);
    return null;
  }
}

async function commitVolume(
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

export async function acceptPreview(
  chatId: string,
  draftId: string,
  profile: LMBProfile,
  userId: string,
): Promise<string | null> {
  const preview = findPendingPreview(userId, chatId, draftId);
  if (!preview) return null;
  const guardKey = `${userId}::${chatId}::${draftId}`;
  if (committingDrafts.has(guardKey)) return null;
  committingDrafts.add(guardKey);
  try {
    if (preview.kind === "chapter") {
      const messages = await spindle.chat.getMessages(chatId);
      const acceptEntries = preview.replacesEntryId
        ? (await listLmbEntries(chatId, userId, true)).filter((e) => e.raw.id !== preview.replacesEntryId)
        : await listLmbEntries(chatId, userId, true);
      const coverage = await buildCoverage(chatId, userId, acceptEntries);
      const intent = new Set(preview.sourceMessageIds);
      const window = messages.filter((m) => intent.has(m.id) && !coverage.coveredBy.has(m.id) && !isExcluded(m));
      const sources = previewSources.get(preview);
      if (window.length !== preview.sourceMessageIds.length || !sources || window.some((m, i) => m.id !== preview.sourceMessageIds[i] || messageSource(m) !== sources[i])) {
        cb?.onToast(userId, "warn", changedSources().message);
        cb?.onStateChange(userId, chatId);
        return null;
      }
      const firstIdx = window[0]!.index_in_chat;
      const lastIdx = window[window.length - 1]!.index_in_chat;
      const fakeResult: SummarizationResult = {
        rawOutput: preview.content,
        title: preview.title,
        opener: "",
        content: preview.content,
        keywords: preview.keywords ?? [],
        shortComment: preview.shortComment,
        usagePromptTokens: preview.tokenCountInput,
        usageCompletionTokens: preview.tokenCountOutput,
        model: preview.model,
        connectionId: preview.connectionId,
        presetKey: preview.presetKey,
      };
      copyReplacement(preview, fakeResult);
      try {
        const entryId = await commitChapter(
          chatId, profile, userId, window, fakeResult,
          firstIdx, lastIdx, messages, true, preview.replacesEntryId,
        );
        dropPendingPreview(userId, chatId, draftId);
        clearLastFailure(userId, chatId);
        nyaaToast(userId, "success", false);
        cb?.onStateChange(userId, chatId);
        return entryId;
      } catch (err) {
        recordFailure(userId, chatId, "chapter", 0, err, { sourceMessageIds: preview.sourceMessageIds, replacesEntryId: preview.replacesEntryId }, "save");
        failToast(userId, "chapter", err);
        cb?.onStateChange(userId, chatId);
        return null;
      }
    }
    const targetTier = (TIER_KINDS.indexOf(preview.kind) + 1) as SummaryTier;
    const isVolume = targetTier >= 3;
    const entries = await listTimelineEntries(chatId, userId, true);
    const groupSelectionEntries = preview.replacesEntryId
      ? entries.filter((e) => e.raw.id !== preview.replacesEntryId)
      : entries;
    const coverage = await buildCoverage(chatId, userId, groupSelectionEntries);
    const wanted = new Set(preview.sourceChapterEntryIds ?? []);
    const sourceTier = targetTier - 1;
    const activeById = new Map(coverage.activeEntries.filter((e) => e.meta.tier === sourceTier).map((e) => [e.raw.id, e]));
    const selected = [...wanted].flatMap((id) => activeById.has(id) ? [activeById.get(id)!] : []);
    const sources = previewSources.get(preview);
    if (selected.length !== wanted.size || !sources || selected.some((e, i) => entrySource(e) !== sources[i])) {
      cb?.onToast(userId, "warn", changedSources().message);
      cb?.onStateChange(userId, chatId);
      return null;
    }
    const fakeResult: SummarizationResult = {
      rawOutput: preview.content,
      title: preview.title,
      opener: "",
      content: preview.content,
      keywords: preview.keywords ?? [],
      shortComment: preview.shortComment,
      usagePromptTokens: preview.tokenCountInput,
      usageCompletionTokens: preview.tokenCountOutput,
      model: preview.model,
      connectionId: preview.connectionId,
      presetKey: preview.presetKey,
    };
    copyReplacement(preview, fakeResult);
    try {
      const entryId = isVolume
        ? await commitVolume(
            chatId, userId, selected, fakeResult,
            preview.firstMsgIdx ?? 0, preview.lastMsgIdx ?? 0, preview.replacesEntryId, targetTier as HigherTier,
          )
        : await commitArc(
            chatId, userId, selected, fakeResult,
            preview.firstMsgIdx ?? 0, preview.lastMsgIdx ?? 0, preview.replacesEntryId,
          );
      dropPendingPreview(userId, chatId, draftId);
      clearLastFailure(userId, chatId);
      nyaaToast(userId, isVolume ? "volume_success" : "arc_success", false);
      cb?.onStateChange(userId, chatId);
      return entryId;
    } catch (err) {
      recordFailure(userId, chatId, preview.kind, 0, err, {
        sourceEntryIds: selected.map((e) => e.raw.id), replacesEntryId: preview.replacesEntryId,
      }, "save");
      failToast(userId, preview.kind, err);
      cb?.onStateChange(userId, chatId);
      return null;
    }
  } finally {
    committingDrafts.delete(guardKey);
  }
}

const CHAPTER_BACKLOG_CAP = 500;

export async function drainChapterBacklog(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
  ghost = false,
): Promise<number> {
  let made = 0;
  for (let i = 0; i < CHAPTER_BACKLOG_CAP; i++) {
    const created = await createChapterAuto(chatId, profile, settings, userId, automation, ghost).catch((err) => {
      warn(`${ghost ? "ghost " : ""}createChapterAuto failed: ${describeError(err)}`);
      return null;
    });
    if (!created) break;
    made++;
  }
  return made;
}

/** Thin alias so ghost drains read clearly at their call sites. */
export function drainGhostBacklog(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
): Promise<number> {
  return drainChapterBacklog(chatId, profile, settings, userId, automation, true);
}

export async function dryRunChapter(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
): Promise<DryRunAssembly> {
  const messages = await spindle.chat.getMessages(chatId);
  if (!messages || messages.length === 0) throw new Error(tr("backend.pipeline.dryRunChapter.chatHasNoMessages"));
  const entries = await listLmbEntries(chatId, userId);
  // Same coverage the real manual path sees, ghosts included in extra mode.
  const coverage = await buildCoverage(chatId, userId, entries, extraContextActive(profile));
  const window = selectUncoveredChapterWindow(messages, coverage, profile, true);
  if (window.length === 0) {
    throw new Error(tr("backend.pipeline.dryRunChapter.noWindowAvailableLowerTheLagOr"));
  }
  const previousMemories = selectPreviousChapters(coverage, messages, window, profile.previousMemoriesCount);
  const provisionalSceneNumber = await nextSceneNumber(chatId, 1, userId);
  const opener = buildChapterHeader(provisionalSceneNumber, window.length);
  return assembleChapterPrompt(profile, settings.customPresets, chatId, window, previousMemories, userId, opener);
}

export async function dryRunArc(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
): Promise<DryRunAssembly> {
  const entries = await listTimelineEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries);
  const chapters = summaryRuns(coverage.activeEntries, 1)[0]?.entries ?? [];
  if (chapters.length === 0) throw new Error(tr("backend.pipeline.dryRunArc.noChaptersToBindYet"));
  const totalTurns = chapters.reduce((acc, c) => acc + c.meta.msgIds.length, 0);
  const provisionalSceneNumber = await nextSceneNumber(chatId, 2, userId);
  const opener = buildArcHeader(provisionalSceneNumber, chapters.length, totalTurns);
  return assembleArcPrompt(profile, settings.customPresets, chatId, chapters, userId, opener);
}

export async function dryRunVolume(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  tier: HigherTier = 3,
): Promise<DryRunAssembly> {
  const entries = await listTimelineEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries);
  const arcs = summaryRuns(coverage.activeEntries, (tier - 1) as SummaryTier)[0]?.entries ?? [];
  if (arcs.length === 0) throw new Error(tier === 3 ? tr("backend.pipeline.dryRunVolume.noArcsToPressYet") : tr("backend.pipeline.dryRunVolume.noSources", { name: TIER_NAMES[tier - 2] }));
  const totalTurns = arcs.reduce((acc, a) => acc + a.meta.msgIds.length, 0);
  const provisionalSceneNumber = await nextSceneNumber(chatId, tier, userId);
  const opener = tierHeader(tier, provisionalSceneNumber, arcs.length, totalTurns);
  if (tier > 3) {
    const config = profile.higherTiers[tier];
    profile = { ...profile, volumeTargetUnit: config.targetUnit, volumeTargetPercent: config.targetPercent, volumeTargetTokens: config.targetTokens };
  }
  return assembleVolumePrompt(profile, settings.customPresets, chatId, arcs, userId, opener, tier);
}

export async function drainArcBacklog(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
): Promise<number> {
  return drainSummaryBacklog(2, chatId, profile, settings, userId, automation);
}

/**
 * Extra-context mode: drop ghost chapters whose source messages were edited,
 * regenerated, or deleted since summarization. Ghosts are invisible, so
 * dropping and re-summarizing them is free of injection flicker.
 */
export async function sweepStaleGhosts(chatId: string, userId: string): Promise<number> {
  return withCommitMutex(userId, chatId, async () => {
  const entries = await listLmbEntries(chatId, userId, true);
  const ghosts = entries.filter((e) => e.meta.tier === 1 && e.meta.ghost === true && e.raw.disabled);
  if (ghosts.length === 0) return 0;
  const messages = await spindle.chat.getMessages(chatId);
  const byId = new Map(messages.map((m) => [m.id, m] as const));
  let dropped = 0;
  for (const g of ghosts) {
    if (!ghostSourcesChanged(g, byId)) continue;
    try {
      await deleteEntry(g.raw.id, userId);
      void recordDiagnostic(userId, { event: "ghost", chatId, entryId: g.raw.id, outcome: "removed", reason: "stale" });
      if (typeof g.meta.sceneNumber === "number") {
        recordFreedGhostNumber(userId, chatId, g.meta.msgIds, g.meta.sceneNumber);
      }
      dropped++;
    } catch (err) {
      warn(`ghost sweep: failed to delete stale ghost ${g.raw.id}: ${describeError(err)}`);
    }
  }
  if (dropped > 0) {
    invalidateBookCache(userId, chatId);
    // Ghosts are visible in the Books tab, so a deletion-only pass must push
    // state or the UI keeps showing dead entries.
    cb?.onStateChange(userId, chatId);
  }
  return dropped;
  });
}

function ghostSourcesChanged(ghost: LMBEntry, messages: Map<string, ChatMessageDTO>): boolean {
  const sigs = ghost.meta.msgSigs;
  const haveSigs = sigs?.length === ghost.meta.msgIds.length;
  return ghost.meta.msgIds.some((id, i) => {
    const message = messages.get(id);
    return !message || isExcluded(message) || (haveSigs && messageSource(message) !== sigs![i]);
  });
}

/**
 * Extra-context mode: activate every ghost chapter whose whole span has aged
 * past the injection lag. Promotion is pure metadata - the summary was
 * written at generation time and is reused as-is.
 */
export async function promoteGhostChapters(
  chatId: string,
  profile: LMBProfile,
  userId: string,
  automation = false,
  onlyEntryId?: string,
): Promise<number> {
  if (onlyEntryId !== undefined) await requireForkShelf(chatId, userId);
  // The overlap check and the flip must not race a concurrent summary commit
  // (accept_preview, manual filing), or a ghost can promote over a span a
  // real chapter just took. The commit paths hold this same mutex.
  return withCommitMutex(userId, chatId, async () => {
  const entries = await listLmbEntries(chatId, userId, true);
  const ghosts = entries
    .filter((e) => (onlyEntryId === undefined || e.raw.id === onlyEntryId) && e.meta.tier === 1 && e.meta.ghost === true && e.raw.disabled)
    .sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0));
  if (ghosts.length === 0) return 0;
  const messages = await spindle.chat.getMessages(chatId);
  const byId = new Map(messages.map((m) => [m.id, m]));
  const realCoverage = await buildCoverage(chatId, userId, entries);
  const posById = new Map(messages.map((m, i) => [m.id, i] as const));
  // "Past the injection lag" is a per-ghost property. Deriving eligibility
  // from the contiguous uncovered tail would strand any ghost that a later
  // real chapter landed behind.
  const pastLagBoundary = trimLagFromTail(messages, profile).length;

  const promoted: LMBEntry[] = [];
  let zombies = 0;
  for (const g of ghosts) {
    if (g.meta.msgIds.length === 0) continue;
    // Recheck sources here even if the preceding sweep failed. Also remove
    // ghosts overlapped by real coverage, including one just promoted above.
    const stale = ghostSourcesChanged(g, byId);
    if (stale || g.meta.msgIds.some((id) => realCoverage.coveredBy.has(id))) {
      if (onlyEntryId !== undefined) return 0;
      try {
        await deleteEntry(g.raw.id, userId);
        void recordDiagnostic(userId, { event: "ghost", chatId, entryId: g.raw.id, outcome: "removed", reason: stale ? "stale" : "coverage_changed" });
        // Free its ordinal like the sweep path, so if that real coverage is
        // later released a refill over the same span keeps this number.
        if (typeof g.meta.sceneNumber === "number") {
          recordFreedGhostNumber(userId, chatId, g.meta.msgIds, g.meta.sceneNumber);
        }
        zombies++;
      } catch (err) {
        warn(`ghost promotion: failed to delete invalid ghost ${g.raw.id}: ${describeError(err)}`);
      }
      continue;
    }
    const pastLag = g.meta.msgIds.every((id) => {
      const p = posById.get(id);
      return typeof p === "number" && p < pastLagBoundary;
    });
    if (!pastLag && (onlyEntryId === undefined || !g.meta.msgIds.every(id => posById.has(id)))) continue;
    try {
      await promoteGhostEntry(g, userId);
      for (const id of g.meta.msgIds) realCoverage.coveredBy.set(id, g.raw.id);
      void recordDiagnostic(userId, { event: "ghost", chatId, entryId: g.raw.id, outcome: "success", numbers: { lag: profile.lagValue, sourceCount: g.meta.msgIds.length } });
      promoted.push(g);
    } catch (err) {
      warn(`ghost promotion failed for ${g.raw.id}: ${describeError(err)}`);
    }
  }
  if (zombies > 0) {
    invalidateBookCache(userId, chatId);
    if (promoted.length === 0) cb?.onStateChange(userId, chatId);
  }
  if (promoted.length === 0) return 0;
  invalidateBookCache(userId, chatId);

  if (profile.hideCoveredMessages) {
    const coveredBy = new Map<string, string>();
    for (const g of promoted) {
      for (const id of g.meta.msgIds) coveredBy.set(id, g.raw.id);
    }
    await syncHiddenForCoveredMessages(
      chatId,
      messages,
      { coveredBy, activeEntries: [], volumes: [], arcs: [], chapters: [] },
      userId,
      true,
    ).catch((err) => warn(`ghost promotion hide failed: ${describeError(err)}`));
  }
  for (const g of promoted) {
    publishChapterCreated(userId, {
      chatId,
      chapterEntryId: g.raw.id,
      bookId: g.raw.world_book_id,
      sourceMessageIds: g.meta.msgIds,
      summaryText: g.raw.content || "",
      model: g.meta.model,
      title: g.meta.title,
    });
  }
  cb?.onToast(
    userId,
    "success",
    tr("backend.pipeline.promoteGhostChapters.memoriaShelvedGhostChapter", { length: promoted.length }),
    automation,
  );
  cb?.onStateChange(userId, chatId);
  return promoted.length;
  });
}

/** True when a ghost's whole span has aged past the injection lag. */
export async function hasPromotableGhost(chatId: string, profile: LMBProfile, userId: string): Promise<boolean> {
  const entries = await listLmbEntries(chatId, userId, true);
  const ghosts = entries.filter((e) => e.meta.tier === 1 && e.meta.ghost === true && e.raw.disabled && e.meta.msgIds.length > 0);
  if (ghosts.length === 0) return false;
  const messages = await spindle.chat.getMessages(chatId);
  const pastLag = new Set(trimLagFromTail(messages, profile).map((m) => m.id));
  return ghosts.some((g) => g.meta.msgIds.every((id) => pastLag.has(id)));
}

/**
 * When extra-context mode is switched off with ghosts pending: promote what
 * already earned it, delete the rest. Leaving them would double-summarize
 * their spans (real-chapter coverage ignores ghosts) and strand the entries
 * as permanent disabled leftovers.
 */
export async function cleanupGhostsAfterModeOff(
  chatId: string,
  profile: LMBProfile,
  userId: string,
): Promise<void> {
  const entries = await listLmbEntries(chatId, userId);
  if (!entries.some((e) => e.meta.tier === 1 && e.meta.ghost === true)) return;
  await sweepStaleGhosts(chatId, userId).catch((err) =>
    warn(`mode-off ghost sweep failed: ${describeError(err)}`),
  );
  await promoteGhostChapters(chatId, profile, userId, true).catch((err) =>
    warn(`mode-off ghost promotion failed: ${describeError(err)}`),
  );
  // The delete pass shares the commit mutex with promotion and refetches
  // inside it: a concurrent cleanup could otherwise promote a ghost between
  // this scan and the delete, and we'd destroy an enabled, announced chapter.
  await withCommitMutex(userId, chatId, async () => {
    const remaining = (await listLmbEntries(chatId, userId)).filter(
      (e) => e.meta.tier === 1 && e.meta.ghost === true && e.raw.disabled,
    );
    for (const g of remaining) {
      await deleteEntry(g.raw.id, userId).catch((err) =>
        warn(`mode-off ghost cleanup failed for ${g.raw.id}: ${describeError(err)}`),
      );
    }
    if (remaining.length > 0) {
      invalidateBookCache(userId, chatId);
      cb?.onStateChange(userId, chatId);
    }
  });
}

export async function maybeRunPipeline(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
): Promise<void> {
  // Ghost lifecycle maintenance runs ahead of the auto-create gates:
  // promotion completes already-paid summaries and sweep/cleanup drop stale
  // entries, so no toggle combination may strand ghosts - including flipping
  // the extra flag off while other chats still hold them. The off-branch is
  // one entry listing per generation, the same order of cost the injection
  // interceptor already pays every generation.
  if (extraContextActive(profile)) {
    await sweepStaleGhosts(chatId, userId).catch((err) => warn(`ghost sweep failed: ${describeError(err)}`));
    await promoteGhostChapters(chatId, profile, userId, true).catch((err) => warn(`ghost promotion failed: ${describeError(err)}`));
  } else {
    await cleanupGhostsAfterModeOff(chatId, profile, userId).catch((err) =>
      warn(`ghost cleanup failed: ${describeError(err)}`),
    );
  }
  if (!profile.autoCreate) return;
  await ensureForkAdoption(chatId, userId).catch(() => {});
  // A self-filed chapter mid-backoff would shadow the shelf inheritance.
  if (await forkShelfPending(chatId, userId).catch(() => false)) return;
  if (profile.autoCreateChapter) {
    if (extraContextActive(profile)) {
      // Generation runs at the codex lag (ghosts), injection at the chapter lag
      // (promotion). Same chapters, two moments.
      await drainGhostBacklog(chatId, profile, settings, userId, true);
    } else {
      await drainChapterBacklog(chatId, profile, settings, userId, true);
    }
  }
  await maybeRunArcCheck(chatId, profile, settings, userId, true);
}

export async function maybeRunArcCheck(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
): Promise<void> {
  if (!profile.autoCreate) return;
  if (profile.autoCreateArc && profile.arcTrigger !== "manual") {
    await drainArcBacklog(chatId, profile, settings, userId, automation);
  }
  for (const tier of HIGHER_TIERS) {
    if (profile.higherTiers[tier].enabled) await drainHigherBacklog(tier, chatId, profile, settings, userId, automation);
  }
}

async function nextSceneNumber(chatId: string, tier: SummaryTier, userId: string): Promise<number> {
  const entries = await listLmbEntries(chatId, userId).catch(() => [] as LMBEntry[]);
  let max = 0;
  for (const e of entries) {
    if (e.meta.tier !== tier) continue;
    if (e.meta.isRoot) continue;
    const n = e.meta.sceneNumber;
    if (typeof n === "number" && n > max) max = n;
  }
  return max + 1;
}

function deriveTitle(result: SummarizationResult, firstMsg: number, lastMsg: number): string {
  if (result.title && result.title.trim()) return tr("backend.pipeline.deriveTitle.msgs", { trim: result.title.trim(), firstMsg: firstMsg, lastMsg: lastMsg });
  const firstLine = (result.content.split(/\n+/, 1)[0] || "").trim();
  const firstSentence = firstLine.split(/(?<=[.!?])\s/, 1)[0] || firstLine;
  const trimmed = firstSentence.slice(0, 60).trim();
  if (trimmed) return tr("backend.pipeline.deriveTitle.msgs2", { trimmed: trimmed, choice: (trimmed.length === 60) ? "yes" : "no", firstMsg: firstMsg, lastMsg: lastMsg });
  return tr("backend.pipeline.deriveTitle.compressedMsgs", { firstMsg: firstMsg, lastMsg: lastMsg });
}

function makePreview(
  kind: "chapter" | "arc",
  chatId: string,
  window: ChatMessageDTO[],
  result: SummarizationResult,
  firstIdx: number,
  lastIdx: number,
  replacesEntryId?: string,
): PendingPreview {
  void chatId;
  const preview: PendingPreview = {
    kind,
    draftId: `draft_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    title: result.title || tr("backend.pipeline.preview.chapterMsgs", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 }),
    content: result.content,
    shortComment: result.shortComment,
    keywords: result.keywords ?? [],
    sourceMessageIds: window.map((m) => m.id),
    model: result.model,
    connectionId: result.connectionId,
    tokenCountInput: result.usagePromptTokens || 0,
    tokenCountOutput: result.usageCompletionTokens || 0,
    firstMsgIdx: firstIdx,
    lastMsgIdx: lastIdx,
    presetKey: result.presetKey,
    replacesEntryId,
  };
  previewSources.set(preview, window.map(messageSource));
  copyReplacement(result, preview);
  return preview;
}

function makeGroupPreview(
  kind: Exclude<SummaryKind, "chapter">,
  selected: LMBEntry[],
  result: SummarizationResult,
  firstIdx: number,
  lastIdx: number,
  replacesEntryId?: string,
): PendingPreview {
  const preview: PendingPreview = {
    kind,
    draftId: `draft_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    title: result.title || tr("backend.pipeline.preview.msgs", { indexOf: TIER_NAMES[TIER_KINDS.indexOf(kind)], firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 }),
    content: result.content,
    shortComment: result.shortComment,
    keywords: result.keywords ?? [],
    sourceMessageIds: selected.flatMap((c) => c.meta.msgIds),
    sourceChapterEntryIds: selected.map((c) => c.raw.id),
    model: result.model,
    connectionId: result.connectionId,
    tokenCountInput: result.usagePromptTokens || 0,
    tokenCountOutput: result.usageCompletionTokens || 0,
    firstMsgIdx: firstIdx,
    lastMsgIdx: lastIdx,
    presetKey: result.presetKey,
    replacesEntryId,
  };
  previewSources.set(preview, selected.map(entrySource));
  copyReplacement(result, preview);
  return preview;
}

export async function drainHigherBacklog(tier: HigherTier, chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string, automation = false): Promise<number> {
  return drainSummaryBacklog(tier, chatId, profile, settings, userId, automation);
}

async function createSummaryAuto(tier: Exclude<SummaryTier, 1>, chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string, automation: boolean, closedOnly = false): Promise<string | null> {
  if (getPendingPreviews(userId, chatId).some((p) => p.kind === TIER_KINDS[tier - 1])) return null;
  const coverage = await buildCoverage(chatId, userId, await listTimelineEntries(chatId, userId));
  const sourceTier = (tier - 1) as SummaryTier;
  const batch = selectBindingBatch(coverage.activeEntries, sourceTier, summaryBindingRule(profile, tier), closedOnly);
  if (!batch.length) return null;
  const ids = batch.map((e) => e.raw.id);
  return tier === 2
    ? createArcFromChapters(chatId, ids, profile, settings, userId, { automation })
    : createHigherFromEntries(tier, chatId, ids, profile, settings, userId, { automation });
}

async function drainSummaryBacklog(tier: Exclude<SummaryTier, 1>, chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string, automation: boolean, closedOnly = false): Promise<number> {
  let made = 0;
  for (let i = 0; i < 100; i++) {
    const created = await createSummaryAuto(tier, chatId, profile, settings, userId, automation, closedOnly);
    if (!created) break;
    made++;
  }
  return made;
}

/** Repair only older segments closed by a higher tier; the open tail keeps its normal cadence. */
export async function repairSummaryTimeline(chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string): Promise<number> {
  let made = 0;
  for (const tier of [2, ...HIGHER_TIERS] as const) {
    const before = getLastFailure(userId, chatId);
    made += await drainSummaryBacklog(tier, chatId, profile, settings, userId, true, true);
    const failure = getLastFailure(userId, chatId);
    if (failure && failure !== before) break;
  }
  return made;
}

const summaryResumes = new Map<string, Promise<void>>();

export function resumeSummaryBinding(chatId: string, userId: string): Promise<void> {
  const key = `${userId}::${chatId}`;
  const running = summaryResumes.get(key);
  if (running) return running;
  const run = (async () => {
    const settings = await loadSettings(userId);
    if (!(await chatScope(userId, chatId, settings)).books) return;
    const rawProfile = settings.profiles.find((p) => p.id === settings.activeProfileId);
    if (!rawProfile) return;
    const profile = effectiveProfile(rawProfile, await ensureLessons(userId));
    await ensureForkAdoption(chatId, userId);
    if (await forkShelfPending(chatId, userId)) return;
    if (getBusy(userId).some((entry) => entry.chatId === chatId)) return;
    const before = getLastFailure(userId, chatId);
    await repairSummaryTimeline(chatId, profile, settings, userId);
    const failure = getLastFailure(userId, chatId);
    if (failure && failure !== before) return;
    await maybeRunArcCheck(chatId, profile, settings, userId, true);
  })().finally(() => summaryResumes.delete(key));
  summaryResumes.set(key, run);
  return run;
}
