import { t as tr } from "../../i18n";
import { approximateTokensFromChars } from "../../shared/numbers";
import type { BusyEntry } from "../../shared/wire";
import { recordDiagnostic } from "../host/diagnostics";
import { type BusyKind, cb } from "./feedback";

const inflight = new Map<string, BusyEntry>();
const busyByUser = new Map<string, BusyEntry[]>();
export const aborters = new Map<string, AbortController>();
interface ProgressState { kind: BusyKind; chars: number; thinkingChars: number; userId: string; chatId: string }
const progressState = new Map<string, ProgressState>();
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
const HEARTBEAT_INTERVAL_MS = 1000;

export function capMap<K, V>(map: Map<K, V>, cap: number): void {
  while (map.size > cap) {
    const oldest = map.keys().next().value as K | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function busyKey(userId: string, chatId: string, kind: BusyKind): string {
  return `${userId}::${chatId}::${kind}`;
}

export function chatKey(userId: string, chatId: string): string {
  return `${userId}::${chatId}`;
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
  progressState.delete(key);
  // The frontend owns the watcher's lifetime; an empty buffer sends nothing.
  if (streamWatchers.has(key) && streamBufs.has(key)) pushStreamText(userId, chatId, kind, false);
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

/** `start` counts the characters already trimmed from the front, `sent` the ones viewers have. */
interface StreamPart { text: string; start: number; sent: number }
interface StreamBuf { content: StreamPart; thinking: StreamPart }
const streamBufs = new Map<string, StreamBuf>();
/** Busy keys a frontend is currently watching. */
const streamWatchers = new Set<string>();
const streamLastPush = new Map<string, number>();
const STREAM_PUSH_INTERVAL_MS = 350;
const STREAM_MAP_CAP = 50;
/** Per-part cap; the viewer is a window, not an archive. */
const STREAM_BUF_CAP = 200_000;
/** Trimming in steps keeps a long run from copying the whole buffer on every token. */
const STREAM_TRIM_STEP = 20_000;

const emptyPart = (): StreamPart => ({ text: "", start: 0, sent: 0 });

function appendPart(part: StreamPart, delta: string): void {
  part.text += delta;
  if (part.text.length <= STREAM_BUF_CAP + STREAM_TRIM_STEP) return;
  const drop = part.text.length - STREAM_BUF_CAP;
  part.text = part.text.slice(drop);
  part.start += drop;
}

/** Viewer delivery must never abort generation or trigger a model retry. */
function pushStreamText(userId: string, chatId: string, kind: BusyKind, running: boolean, restart = false): void {
  const { content, thinking } = streamBufs.get(busyKey(userId, chatId, kind)) ?? { content: emptyPart(), thinking: emptyPart() };
  const reset = restart || content.sent < content.start || thinking.sent < thinking.start;
  const take = (part: StreamPart): { at: number; text: string } => {
    const at = reset ? part.start : part.sent;
    part.sent = part.start + part.text.length;
    return { at, text: part.text.slice(at - part.start) };
  };
  const c = take(content), t = take(thinking);
  cb?.onStreamText(userId, chatId, kind, { content: c.text, thinking: t.text, at: { content: c.at, thinking: t.at }, reset, running });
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
  const buf = streamBufs.get(key) ?? { content: emptyPart(), thinking: emptyPart() };
  appendPart(deltaKind === "text" ? buf.content : buf.thinking, delta);
  streamBufs.set(key, buf);
  if (!streamWatchers.has(key)) return;
  const now = Date.now();
  if (now - (streamLastPush.get(key) ?? 0) < STREAM_PUSH_INTERVAL_MS) return;
  streamLastPush.set(key, now);
  pushStreamText(userId, chatId, kind, true);
}

export function setStreamWatcher(userId: string, chatId: string, kind: BusyKind, on: boolean): void {
  const key = busyKey(userId, chatId, kind);
  if (!on) {
    streamWatchers.delete(key);
    return;
  }
  streamWatchers.add(key);
  pushStreamText(userId, chatId, kind, inflight.has(key), true);
}

/** The heartbeat shows these once a second. */
export function updateProgressNumbers(userId: string, chatId: string, kind: BusyKind, chars: number, thinkingChars: number): void {
  const ps = progressState.get(busyKey(userId, chatId, kind));
  if (!ps) return;
  ps.chars = chars;
  ps.thinkingChars = thinkingChars;
}

export function getBusy(userId: string): BusyEntry[] {
  return (busyByUser.get(userId) ?? []).slice();
}
