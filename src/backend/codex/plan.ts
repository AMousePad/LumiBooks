import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import type { LMBProfile } from "../../shared/profile";
import { type ChatMessage, isExcluded } from "../rules/messages";
import { loadSettings } from "../host/storage";
import { snapshotCodexForUndo } from "./backup";
import { alignCacheFileStates } from "./cache-states";
import { type CodexCursor, loadCursor, msgSig, refreshCodexExclusions, saveCursor, withCursorLock } from "./store";
import { nonEmpty, takeWindow, trimLag } from "./window";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export interface PlannedRun {
  messages: ChatMessage[];
  cursor: CodexCursor;
  /** Position in `messages` where unconsumed content starts. */
  startPos: number;
  /** Non-empty messages eligible this run, after the lag reserve. */
  compressible: ChatMessage[];
  reconcile: boolean;
  /** True when THIS plan detected divergence and rewound the cursor, so a
   * drain can tell a legitimate backward jump from a stall. */
  rewound: boolean;
}

/**
 * Loads the cursor, detects divergence (edits, regenerations, deletions behind
 * the cursor), rewinds to the divergence point when found, and computes what
 * is consumable. The codex reads everything: hidden and excluded messages
 * included, since exclusion governs compression, not tracking.
 */
export async function planRun(chatId: string, userId: string, lagUnit: "messages" | "tokens", lagValue: number): Promise<PlannedRun> {
  await alignCacheFileStates(chatId, userId, (await loadSettings(userId)).cacheFriendly);
  const messages = await readMessages(chatId);
  const cursor = await refreshCodexExclusions(chatId, userId, messages);
  const byId = new Map(messages.map((m) => [m.id, m] as const));
  const posById = new Map(messages.map((m, i) => [m.id, i] as const));

  const removedExclusions = new Set(cursor.consumedSigs.filter(rec => rec.excluded && !byId.has(rec.id)).map(rec => rec.id));
  if (removedExclusions.size) {
    cursor.consumedSigs = cursor.consumedSigs.filter(rec => !removedExclusions.has(rec.id));
    if (cursor.lastMsgId && removedExclusions.has(cursor.lastMsgId)) {
      cursor.lastMsgId = cursor.consumedSigs.slice().reverse().find(rec => byId.has(rec.id))?.id ?? cursor.prefixMsgId;
    }
  }

  // Kept before the rewind slices consumedSigs: used to resolve startPos to a
  // still-live anchor when the chosen anchor id was itself deleted.
  const consumedBeforeRewind = cursor.consumedSigs;

  let reconcile = cursor.pendingReconcile;
  let divergedAt = -1;
  for (let i = 0; i < cursor.consumedSigs.length; i++) {
    const rec = cursor.consumedSigs[i]!;
    const live = byId.get(rec.id);
    if (!live || msgSig(live.role, live.content || "") !== rec.sig) {
      divergedAt = i;
      break;
    }
  }
  const posOf = (id: string | null): number => (id ? posById.get(id) ?? -1 : -1);
  if (divergedAt >= 0) {
    // The pre-rewind cursor position bounds the reconcile span: chunks keep
    // carrying the reconcile note until consumption passes it again. When the
    // pre-rewind message was itself deleted, fall back to the last surviving
    // consumed message, or the boundary would be lost and chunks 2..n of the
    // rewind would go unflagged. Keep the later of two pending boundaries.
    let boundaryId = cursor.lastMsgId;
    if (boundaryId && !byId.has(boundaryId)) {
      boundaryId = null;
      for (let j = cursor.consumedSigs.length - 1; j >= 0; j--) {
        const id = cursor.consumedSigs[j]!.id;
        if (byId.has(id)) {
          boundaryId = id;
          break;
        }
      }
      // Nothing consumed survived (whole span replaced): anchor to the tip
      // so every re-consumed chunk carries the reconcile note.
      if (!boundaryId && messages.length > 0) {
        boundaryId = messages[messages.length - 1]!.id;
      }
    }
    if (boundaryId && posOf(boundaryId) > posOf(cursor.reconcileUntilMsgId)) {
      cursor.reconcileUntilMsgId = boundaryId;
    }
    cursor.consumedSigs = cursor.consumedSigs.slice(0, divergedAt);
    // Floor the rewind at the window's prefix boundary. consumedSigs[0] is not
    // message zero once the window has slid, so an empty slice means "rewind to
    // just before the window" (prefixMsgId), never "re-consume the whole chat".
    cursor.lastMsgId = cursor.consumedSigs.length
      ? cursor.consumedSigs[cursor.consumedSigs.length - 1]!.id
      : cursor.prefixMsgId;
    cursor.pendingReconcile = true;
    reconcile = true;
  }
  // A stored boundary whose message has since been deleted can never be
  // passed by position. Re-anchor it to the current tip: over-flagging later
  // chunks as reconcile is safe, silently dropping the flag is not.
  if (cursor.pendingReconcile && cursor.reconcileUntilMsgId && !byId.has(cursor.reconcileUntilMsgId)) {
    cursor.reconcileUntilMsgId = messages.length ? messages[messages.length - 1]!.id : null;
  }

  let startPos = 0;
  if (cursor.lastMsgId) {
    const idx = posById.get(cursor.lastMsgId);
    if (idx !== undefined) {
      startPos = idx + 1;
    } else {
      // The rewind anchor was itself deleted (an early swath went with the
      // edge divergence). Resume from the earliest still-live tracked message
      // so we re-do at most the tracked window, not the whole chat.
      let resume = -1;
      for (const rec of consumedBeforeRewind) {
        const p = posById.get(rec.id);
        if (p !== undefined) { resume = p; break; }
      }
      startPos = resume >= 0 ? resume : 0;
    }
  }
  const tail = messages.slice(startPos).filter(nonEmpty);
  const compressible = trimLag(tail, lagUnit, lagValue);
  return { messages, cursor, startPos, compressible, reconcile, rewound: divergedAt >= 0 };
}

// Avoid replaying multiple old windows into an already-current Codex
// automatically. Count only the indexed span, excluding genuinely new turns.
export function needsReplayReview(plan: PlannedRun, profile: LMBProfile): boolean {
  if (!plan.rewound || !plan.cursor.reconcileUntilMsgId) return false;
  const end = plan.messages.findIndex(m => m.id === plan.cursor.reconcileUntilMsgId);
  const replay = plan.messages.slice(plan.startPos, end + 1).filter(nonEmpty);
  return replay.length > takeWindow(replay, profile.codexWindowUnit, profile.codexWindowValue, profile.codexTokenBreakpoint).length;
}

export function editedHistory(cursor: CodexCursor, messages: ChatMessage[]) {
  if (cursor.pendingReconcile || !cursor.lastMsgId || !cursor.consumedSigs.length) return null;
  const end = messages.findIndex(m => m.id === cursor.lastMsgId);
  const start = end + 1 - cursor.consumedSigs.length;
  if (start < 0) return null;
  const sigs = messages.slice(start, end + 1).map(m => ({ id: m.id, sig: msgSig(m.role, m.content || ""), excluded: isExcluded(m) }));
  if (sigs.some((s, i) => s.id !== cursor.consumedSigs[i]!.id)) return null;
  if (!sigs.some((s, i) => s.sig !== cursor.consumedSigs[i]!.sig)) return null;
  return { sigs, version: msgSig(cursor.lastMsgId, JSON.stringify(sigs)) };
}

/** Explicitly accept cosmetic edits, keeping new turns pending. Never move the
 * cursor forward, skip a missing message, or confirm a different revision. */
export async function acceptHistoryEdits(chatId: string, userId: string, version: string): Promise<void> {
  await withCursorLock(chatId, userId, async () => {
    const cursor = await loadCursor(chatId, userId);
    const edit = editedHistory(cursor, await readMessages(chatId));
    if (!edit || edit.version !== version) throw new Error(tr("updates.changedAgain"));
    await snapshotCodexForUndo(chatId, userId, "accept history edits", true);
    await saveCursor(chatId, { ...cursor, consumedSigs: edit.sigs }, userId);
  });
}
