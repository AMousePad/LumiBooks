import { t as tr } from "../../i18n";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import type { CodexBundle, CodexFileKey, CodexFileValue, ValidateOptions } from "./schema";
import { CODEX_FILE_KEYS, assignMissingRids, emptyBundle, emptyCodexFile, validateCodexFile } from "./schema";
import { describeError, warn } from "../host/runtime";
import type { CodexRecordStat } from "./limits";

const CODEX_DIR = "codex" as const;

/** Rolling window of consumed-message signatures kept for divergence detection.
 * Edits or deletions older than this window go unnoticed - acceptable, since a
 * snapshot codex heals on the next pass anyway. */
const SIG_CAP = 500;

export interface ConsumedSig {
  id: string;
  sig: string;
  /** Excluded turns may be removed without invalidating later indexed story. */
  excluded?: boolean;
}

export interface CodexRunStats {
  rounds: number;
  promptTokens: number;
  completionTokens: number;
  model: string;
  note?: string;
}

/** Per-file lifecycle: "on" injects and updates, "noInject" keeps updating
 * but stays out of the prompt, "frozen" neither injects nor updates. */
export type CodexFileState = "on" | "noInject" | "frozen";

export interface CodexCursor {
  version: 1;
  /** Explicit deletion overrides preservation of hand-edited lorebook orphans. */
  discardedRecords?: string[];
  /** Id of the last consumed chat message, null before the first run. */
  lastMsgId: string | null;
  consumedSigs: ConsumedSig[];
  /** Per-file inject/update switches; absent key = "on". */
  fileStates: Record<string, CodexFileState>;
  /** cursor.runs at the moment a file was frozen: any run after that makes
   * the frozen file stale, which flags it for a catch-up on re-enable. */
  frozenAtRuns: Record<string, number>;
  /** Files re-enabled after missing runs, awaiting a one-pass refresh. */
  refreshPending: string[];
  /** Id of the last consumed message that has aged out of the consumedSigs
   * window (SIG_CAP), or null before any trimming. Floors a rewind so a
   * divergence at the window's oldest tracked sig can't reset consumption to
   * message zero and re-pay the whole backlog. */
  prefixMsgId: string | null;
  /** Set when divergence was detected, cleared once the rewound span is fully re-consumed. */
  pendingReconcile: boolean;
  /** End of the rewound span: reconcile notes keep firing until the cursor
   * passes this message, so multi-chunk rewinds stay flagged past chunk one. */
  reconcileUntilMsgId: string | null;
  /** Relations-table mode the files on disk were last written under. Load-time
   * validation must use THIS mode, not the profile's, or a toggle would reject
   * the very files the migration run needs to read. */
  relationsTableMode: boolean | null;
  /** Chat this codex was carried over from, mirroring the shelf's root origin. */
  rootOrigin: string | null;
  /** Per-record update history, used to choose what a token limit cuts. */
  recordStats: Record<string, CodexRecordStat>;
  /** File switches Cache Friendly mode replaced; a missing key means "on". */
  cacheSavedStates?: Record<string, CodexFileState>;
  lastRunAt: number | null;
  lastRunStats: CodexRunStats | null;
  runs: number;
  updatedAt: number;
}

export function emptyCursor(): CodexCursor {
  return {
    version: 1,
    lastMsgId: null,
    consumedSigs: [],
    fileStates: {},
    frozenAtRuns: {},
    refreshPending: [],
    prefixMsgId: null,
    pendingReconcile: false,
    reconcileUntilMsgId: null,
    relationsTableMode: null,
    rootOrigin: null,
    recordStats: {},
    lastRunAt: null,
    lastRunStats: null,
    runs: 0,
    updatedAt: 0,
  };
}

function normalizeRunStats(raw: unknown): CodexRunStats | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Partial<CodexRunStats>;
  if (typeof v.rounds !== "number" || typeof v.model !== "string") return null;
  return {
    rounds: v.rounds,
    promptTokens: typeof v.promptTokens === "number" ? v.promptTokens : 0,
    completionTokens: typeof v.completionTokens === "number" ? v.completionTokens : 0,
    model: v.model,
    ...(typeof v.note === "string" && v.note.trim() ? { note: v.note.trim() } : {}),
  };
}

function dir(chatId: string): string {
  return `${CODEX_DIR}/${chatId}`;
}

function filePath(chatId: string, key: CodexFileKey): string {
  return `${dir(chatId)}/${key}.json`;
}

function cursorPath(chatId: string): string {
  return `${dir(chatId)}/cursor.json`;
}

export function msgSig(role: string, content: string): string {
  // FNV-1a over role + NUL + content, hex. The \0 separator is load-bearing:
  // changing it invalidates every persisted cursor sig and ghost msgSig.
  let h = 0x811c9dc5;
  const s = `${role}\0${content}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/**
 * A corrupt cursor must fail the run, not masquerade as a fresh one: an
 * emptyCursor fallback would silently rewind consumption to message zero
 * (re-paying the whole backlog) and erase the recorded relations mode.
 */
export async function loadCursor(chatId: string, userId: string): Promise<CodexCursor> {
  const read = await readJsonFileRaw(cursorPath(chatId), userId);
  if (read.state === "unreadable") {
    throw new Error(tr("backend.codex.store.loadCursor.theCodexCursorIsUnreadable", { error: read.error }));
  }
  const raw = read.state === "ok" ? (read.value as Partial<CodexCursor> | null) : null;
  if (!raw || typeof raw !== "object") return emptyCursor();
  return normalizeCursor(raw);
}

function normalizeRecordStats(raw: unknown): Record<string, CodexRecordStat> {
  const out: Record<string, CodexRecordStat> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [record, value] of Object.entries(raw)) {
    const stat = value as Partial<CodexRecordStat> | null;
    if (typeof stat?.updates === "number" && typeof stat.born === "number") out[record] = { updates: stat.updates, born: stat.born };
  }
  return out;
}

export function normalizeCursor(raw: Partial<CodexCursor>): CodexCursor {
  const base = emptyCursor();
  const fileStates: Record<string, CodexFileState> = {};
  if (raw.fileStates && typeof raw.fileStates === "object") {
    for (const [k, v] of Object.entries(raw.fileStates)) {
      if (v === "on" || v === "noInject" || v === "frozen") fileStates[k] = v;
    }
  }
  const frozenAtRuns: Record<string, number> = {};
  if (raw.frozenAtRuns && typeof raw.frozenAtRuns === "object") {
    for (const [k, v] of Object.entries(raw.frozenAtRuns)) {
      if (typeof v === "number" && Number.isFinite(v)) frozenAtRuns[k] = v;
    }
  }
  return {
    version: 1,
    ...(Array.isArray(raw.discardedRecords) && raw.discardedRecords.length
      ? { discardedRecords: [...new Set(raw.discardedRecords.filter((record): record is string => typeof record === "string"))] } : {}),
    lastMsgId: typeof raw.lastMsgId === "string" && raw.lastMsgId ? raw.lastMsgId : null,
    consumedSigs: Array.isArray(raw.consumedSigs)
      ? raw.consumedSigs.filter(
          (x): x is ConsumedSig =>
            !!x && typeof x === "object" && typeof (x as ConsumedSig).id === "string" && typeof (x as ConsumedSig).sig === "string",
        )
      : base.consumedSigs,
    fileStates,
    frozenAtRuns,
    refreshPending: Array.isArray(raw.refreshPending)
      ? [...new Set(raw.refreshPending.filter((x): x is string => typeof x === "string" && (CODEX_FILE_KEYS as readonly string[]).includes(x)))]
      : [],
    prefixMsgId: typeof raw.prefixMsgId === "string" && raw.prefixMsgId ? raw.prefixMsgId : null,
    pendingReconcile: raw.pendingReconcile === true,
    reconcileUntilMsgId: typeof raw.reconcileUntilMsgId === "string" && raw.reconcileUntilMsgId ? raw.reconcileUntilMsgId : null,
    relationsTableMode: typeof raw.relationsTableMode === "boolean" ? raw.relationsTableMode : null,
    rootOrigin: typeof raw.rootOrigin === "string" && raw.rootOrigin ? raw.rootOrigin : null,
    recordStats: normalizeRecordStats(raw.recordStats),
    ...(raw.cacheSavedStates && typeof raw.cacheSavedStates === "object" ? { cacheSavedStates: raw.cacheSavedStates } : {}),
    lastRunAt: typeof raw.lastRunAt === "number" ? raw.lastRunAt : null,
    lastRunStats: normalizeRunStats(raw.lastRunStats),
    runs: typeof raw.runs === "number" && Number.isFinite(raw.runs) ? raw.runs : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
  };
}

/** Leaving frozen after missed runs flags the file for a catch-up pass. */
export function applyCodexFileState(cursor: CodexCursor, file: CodexFileKey, state: CodexFileState): void {
  const prevState = cursor.fileStates[file] ?? "on";
  if (state === "on") delete cursor.fileStates[file];
  else cursor.fileStates[file] = state;
  if (state === "frozen") {
    if (prevState !== "frozen" || typeof cursor.frozenAtRuns[file] !== "number") cursor.frozenAtRuns[file] = cursor.runs;
    cursor.refreshPending = cursor.refreshPending.filter((f) => f !== file);
    return;
  }
  const at = cursor.frozenAtRuns[file];
  if (prevState === "frozen" && typeof at === "number" && cursor.runs > at && !cursor.refreshPending.includes(file)) {
    cursor.refreshPending.push(file);
  }
  delete cursor.frozenAtRuns[file];
}

export async function saveCursor(chatId: string, cursor: CodexCursor, userId: string): Promise<void> {
  // As sigs age out of the window, remember the last one dropped: it becomes
  // the floor a future edge-divergence rewinds to, instead of message zero.
  const overflow = cursor.consumedSigs.length - SIG_CAP;
  const prefixMsgId = overflow > 0 ? cursor.consumedSigs[overflow - 1]!.id : cursor.prefixMsgId;
  const trimmed: CodexCursor = {
    ...cursor,
    prefixMsgId,
    consumedSigs: cursor.consumedSigs.slice(-SIG_CAP),
    updatedAt: Date.now(),
  };
  await spindle.userStorage.setJson(cursorPath(chatId), trimmed, { indent: 0, userId });
}

export async function refreshCodexExclusions(chatId: string, userId: string, messages: readonly { id: string; metadata?: Record<string, unknown> }[]): Promise<CodexCursor> {
  const byId = new Map(messages.map(message => [message.id, message]));
  return withCursorLock(chatId, userId, async () => {
    const cursor = await loadCursor(chatId, userId);
    let changed = false;
    for (const record of cursor.consumedSigs) {
      const live = byId.get(record.id);
      if (!live) continue;
      const excluded = live.metadata?.lmb_excluded === true;
      if ((record.excluded === true) === excluded) continue;
      record.excluded = excluded;
      changed = true;
    }
    if (changed) await saveCursor(chatId, cursor, userId);
    return cursor;
  });
}

export interface LoadedCodex {
  bundle: CodexBundle;
  /** Files that existed on disk but failed validation (kept out of the bundle). */
  problems: { file: CodexFileKey; errors: string[] }[];
}

/**
 * Absent and unreadable are different states: getJson would swallow a parse
 * failure into its fallback, silently presenting a corrupt file as empty and
 * letting the next write bury the old content. Reading raw and parsing here
 * routes corrupt files into problems, which becomes the agent's REPAIR note.
 */
async function readJsonFileRaw(
  path: string,
  userId: string,
): Promise<{ state: "absent" } | { state: "unreadable"; error: string } | { state: "ok"; value: unknown }> {
  // A rejected exists() is a storage fault, not a missing file. Coercing it to
  // "absent" would let a healthy-but-unchecked file be buried under a scaffold,
  // so treat it as unreadable and let callers fail loudly.
  let exists: boolean;
  try {
    exists = await spindle.userStorage.exists(path, userId);
  } catch (err) {
    return { state: "unreadable", error: describeError(err) };
  }
  if (!exists) return { state: "absent" };
  try {
    const text = await spindle.userStorage.read(path, userId);
    return { state: "ok", value: JSON.parse(text) as unknown };
  } catch (err) {
    return { state: "unreadable", error: describeError(err) };
  }
}

function readCodexFileRaw(
  chatId: string,
  key: CodexFileKey,
  userId: string,
): ReturnType<typeof readJsonFileRaw> {
  return readJsonFileRaw(filePath(chatId, key), userId);
}

export async function loadCodex(chatId: string, userId: string, opts: ValidateOptions): Promise<LoadedCodex> {
  const bundle = emptyBundle();
  const problems: LoadedCodex["problems"] = [];
  await Promise.all(
    CODEX_FILE_KEYS.map(async (key) => {
      const read = await readCodexFileRaw(chatId, key, userId);
      if (read.state === "absent") return;
      if (read.state === "unreadable") {
        problems.push({ file: key, errors: [tr("backend.codex.store.loadCodex.unreadableOnDisk", { error: read.error })] });
        warn(`codex: ${key}.json for ${chatId.slice(0, 8)} is unreadable: ${read.error}`);
        return;
      }
      const result = validateCodexFile(key, read.value, opts);
      if (result.ok) {
        // Keyless rows get deterministic rids so patch ops can address them.
        assignMissingRids(key, result.value);
        (bundle as Record<CodexFileKey, CodexFileValue>)[key] = result.value;
      } else {
        problems.push({ file: key, errors: result.errors });
        warn(`codex: ${key}.json for ${chatId.slice(0, 8)} failed validation, treating as empty: ${result.errors.slice(0, 3).join("; ")}`);
      }
    }),
  );
  return { bundle, problems };
}

export async function saveCodexFile(
  chatId: string,
  key: CodexFileKey,
  value: CodexFileValue,
  userId: string,
): Promise<void> {
  await spindle.userStorage.setJson(filePath(chatId, key), value, { indent: 1, userId });
}

export async function codexExists(chatId: string, userId: string): Promise<boolean> {
  return spindle.userStorage.exists(cursorPath(chatId), userId).catch(() => false);
}

/** Throws on storage faults: only a confirmed absence may wipe the mirror. */
export async function codexPresence(chatId: string, userId: string): Promise<"present" | "absent"> {
  const exists = await spindle.userStorage.exists(cursorPath(chatId), userId);
  return exists ? "present" : "absent";
}

export async function codexHasAnyDataFile(chatId: string, userId: string): Promise<boolean> {
  for (const key of CODEX_FILE_KEYS) {
    if (await spindle.userStorage.exists(filePath(chatId, key), userId)) return true;
  }
  return false;
}

const cursorChain = new Map<string, Promise<unknown>>();
export function withCursorLock<T>(chatId: string, userId: string, fn: () => Promise<T>): Promise<T> {
  const key = `${userId}::${chatId}`;
  const prev = cursorChain.get(key) ?? Promise.resolve();
  const tail = prev.then(fn, fn);
  const guarded = tail.catch(() => undefined);
  cursorChain.set(key, guarded);
  guarded.then(() => {
    if (cursorChain.get(key) === guarded) cursorChain.delete(key);
  });
  return tail;
}

/**
 * Returns the files that could not be deleted. The cursor is only removed
 * when every data file went: otherwise a surviving stale file would
 * resurrect as current codex state while the UI reports the codex cleared.
 */
export async function deleteCodex(chatId: string, userId: string): Promise<CodexFileKey[]> {
  const failed: CodexFileKey[] = [];
  for (const key of CODEX_FILE_KEYS) {
    // A rejected exists() means we can't prove the file is gone, so it must
    // count as failed and hold back the cursor deletion below.
    let exists: boolean;
    try {
      exists = await spindle.userStorage.exists(filePath(chatId, key), userId);
    } catch (err) {
      failed.push(key);
      warn(`codex: exists() failed for ${key}.json of ${chatId.slice(0, 8)}: ${describeError(err)}`);
      continue;
    }
    if (!exists) continue;
    try {
      await spindle.userStorage.delete(filePath(chatId, key), userId);
    } catch (err) {
      failed.push(key);
      warn(`codex: failed to delete ${key}.json for ${chatId.slice(0, 8)}: ${describeError(err)}`);
    }
  }
  if (failed.length === 0) {
    await spindle.userStorage.delete(cursorPath(chatId), userId).catch((err) => {
      warn(`codex: failed to delete cursor for ${chatId.slice(0, 8)}: ${describeError(err)}`);
    });
  }
  return failed;
}

/** Both callers hold the destination cursor lock and require no data files.
 * Stage reads first, then roll back newly copied files if a write fails, so a
 * retry cannot mistake a partial copy for the destination's own Codex. */
async function copyCodexToEmptyChat(
  fromChatId: string, toChatId: string, userId: string, commitCursor: () => Promise<void>,
): Promise<boolean> {
  const files: Array<{ key: CodexFileKey; value: unknown }> = [];
  for (const key of CODEX_FILE_KEYS) {
    const read = await readCodexFileRaw(fromChatId, key, userId);
    if (read.state === "unreadable") throw new Error(tr("backend.codex.store.copyCodexToEmptyChat.jsonIsUnreadableOnTheSourceChat", { key: key, error: read.error }));
    if (read.state === "ok") files.push({ key, value: read.value });
  }
  if (!files.length) return false;
  const attempted: CodexFileKey[] = [];
  try {
    for (const { key, value } of files) {
      attempted.push(key);
      await spindle.userStorage.setJson(filePath(toChatId, key), value, { indent: 1, userId });
    }
    await commitCursor();
    return true;
  } catch (err) {
    for (const key of attempted.reverse()) {
      try { await spindle.userStorage.delete(filePath(toChatId, key), userId); }
      catch (rollbackError) { warn(`Codex copy rollback failed for ${toChatId}/${key}: ${describeError(rollbackError)}`); }
    }
    throw err;
  }
}

/** Copy fork records, remap their cursor, and reconcile the abandoned branch. */
export async function inheritCodex(
  fromChatId: string,
  toChatId: string,
  userId: string,
  remapId: (parentMsgId: string) => string | null,
  reconcileUntilId: string | null,
): Promise<boolean> {
  if ((await codexPresence(fromChatId, userId)) !== "present") return false;
  return withCursorLock(toChatId, userId, async () => {
    if (await codexHasAnyDataFile(toChatId, userId)) return false;
    // A cursor holding only pre-run file switches (the user froze categories
    // before the first pass) is not a codex: inheriting must still happen,
    // with the user's switches kept on top of the inherited cursor.
    let preFreeze: CodexCursor | null = null;
    if ((await codexPresence(toChatId, userId)) === "present") {
      const target = await loadCursor(toChatId, userId);
      const untouched = target.runs === 0 && target.consumedSigs.length === 0 && target.lastMsgId === null;
      if (!untouched) return false;
      preFreeze = target;
    }
    const cursor = await loadCursor(fromChatId, userId);
    // Only the contiguous mapped prefix survives: a gap would let divergence
    // detection anchor consumption past messages it never verified.
    const sigs: ConsumedSig[] = [];
    for (const rec of cursor.consumedSigs) {
      const mapped = remapId(rec.id);
      if (!mapped) break;
      sigs.push({ ...rec, id: mapped });
    }
    const mappedLast = cursor.lastMsgId ? remapId(cursor.lastMsgId) : null;
    const mappedPrefix = cursor.prefixMsgId ? remapId(cursor.prefixMsgId) : null;
    const prefixEnd = sigs.length ? sigs[sigs.length - 1]!.id : mappedPrefix;
    const next: CodexCursor = {
      ...cursor,
      consumedSigs: sigs,
      // A later ID may still map after a deleted/edited turn. Advancing to it
      // would skip the hole that truncated the verified consumed prefix.
      lastMsgId: sigs.length < cursor.consumedSigs.length ? prefixEnd : mappedLast ?? prefixEnd,
      prefixMsgId: mappedPrefix,
      pendingReconcile: true,
      reconcileUntilMsgId: reconcileUntilId,
      ...(preFreeze
        ? {
            fileStates: { ...cursor.fileStates, ...preFreeze.fileStates },
            frozenAtRuns: { ...cursor.frozenAtRuns, ...preFreeze.frozenAtRuns },
          }
        : {}),
    };
    return copyCodexToEmptyChat(fromChatId, toChatId, userId, () => saveCursor(toChatId, next, userId));
  });
}

export type AdoptCodexResult = "ok" | "same_chat" | "no_source" | "has_own";

/**
 * Seed this chat's codex from another chat's, for a story continued in a fresh
 * chat. Unlike a fork there is no message lineage, so the files carry over
 * whole while consumption resets to zero: the new chat's own turns have never
 * been read. File switches and the relations-table mode ride along.
 */
export async function adoptCodexFrom(
  fromChatId: string,
  toChatId: string,
  userId: string,
): Promise<AdoptCodexResult> {
  if (fromChatId === toChatId) return "same_chat";
  if ((await codexPresence(fromChatId, userId)) !== "present") return "no_source";
  return withCursorLock(toChatId, userId, async () => {
    if (await codexHasAnyDataFile(toChatId, userId)) return "has_own";
    const source = await loadCursor(fromChatId, userId);
    const next: CodexCursor = {
      ...emptyCursor(),
      fileStates: { ...source.fileStates },
      relationsTableMode: source.relationsTableMode,
      rootOrigin: fromChatId,
      updatedAt: Date.now(),
    };
    const copied = await copyCodexToEmptyChat(fromChatId, toChatId, userId, () => saveCursor(toChatId, next, userId));
    return copied ? "ok" : "no_source";
  });
}

/** Retain orphaned records for forks/recovery, but retire their live binding. */
export async function setCodexOrphaned(chatId: string, userId: string, orphaned: boolean): Promise<void> {
  const path = `${dir(chatId)}/orphaned.json`;
  const exists = await spindle.userStorage.exists(path, userId);
  if (orphaned && !exists) await spindle.userStorage.setJson(path, { version: 1 }, { indent: 0, userId });
  else if (!orphaned && exists) await spindle.userStorage.delete(path, userId);
}

/** Chats that have a codex on disk, for the continuity picker. Profile sync
 * includes orphans so a restored chat can recover its binding automatically. */
export async function listCodexChatIds(userId: string, includeOrphaned = false, strict = false): Promise<string[]> {
  const paths = await spindle.userStorage.list(CODEX_DIR, userId).catch(err => { if (strict) throw err; return [] as string[]; });
  const ids = new Set<string>();
  const orphaned = new Set<string>();
  for (const raw of paths) {
    // The host lists via readdirSync, which separates with a backslash on Windows.
    const p = raw.replace(/\\/g, "/");
    const rest = p.startsWith(`${CODEX_DIR}/`) ? p.slice(CODEX_DIR.length + 1) : p;
    const chatId = rest.split("/")[0];
    if (chatId && chatId !== rest) ids.add(chatId);
    if (rest === `${chatId}/orphaned.json`) orphaned.add(chatId);
  }
  return [...ids].filter((id) => includeOrphaned || !orphaned.has(id));
}

/** Raw file contents for the UI viewer: pretty JSON, empty scaffold when
 * absent. An unreadable file renders as a non-JSON marker so Save (which
 * validates) can't accidentally bury the on-disk content under a scaffold. */
export async function readCodexFilesRaw(chatId: string, userId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await Promise.all(
    CODEX_FILE_KEYS.map(async (key) => {
      const read = await readCodexFileRaw(chatId, key, userId);
      if (read.state === "unreadable") {
        warn(`codex: read ${key}.json failed: ${read.error}`);
        out[key] = tr("backend.codex.store.readCodexFilesRaw.unreadableJsonTheFileExistsButCannot", { key: key, error: read.error });
        return;
      }
      out[key] = JSON.stringify(read.state === "ok" ? read.value : emptyCodexFile(key), null, 2);
    }),
  );
  return out;
}

/** Accept the current records as up to date without rewriting content or coverage. */
export async function clearCodexStaleFlags(chatId: string, userId: string): Promise<void> {
  await withCursorLock(chatId, userId, async () => {
    const cursor = await loadCursor(chatId, userId);
    cursor.refreshPending = [];
    for (const file of CODEX_FILE_KEYS) {
      if (cursor.fileStates[file] === "frozen") cursor.frozenAtRuns[file] = cursor.runs;
      else delete cursor.frozenAtRuns[file];
    }
    await saveCursor(chatId, cursor, userId);
  });
}
