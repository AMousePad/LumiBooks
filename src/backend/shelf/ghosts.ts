import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import type { LMBProfile } from "../../shared/profile";
import { buildCoverage } from "./coverage";
import { ghostsToFile } from "../rules/window";
import { isExcluded } from "../rules/messages";
import { syncHiddenForCoveredMessages } from "./visibility";
import { diagnosticErrorReason, recordDiagnostic } from "../host/diagnostics";
import { requireForkShelf } from "../chat/fork";
import { publishChapterCreated } from "../host/hooks";
import { describeError, warn } from "../host/runtime";
import { withCommitMutex } from "../host/commit-lock";
import { deleteEntry, invalidateBookCache, listLmbEntries, promoteGhostEntry } from "../host/world-book";
import { type LMBEntry } from "../types";
import { capMap, chatKey } from "./busy";
import { cb, failToast } from "./feedback";
import { type ChatMessageDTO, messageSource } from "./sources";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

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

export function takeFreedGhostNumber(userId: string, chatId: string, windowIds: Set<string>): number | null {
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

/**
 * Extra-context mode is only in effect while the codex itself is enabled:
 * ghosts exist to feed the codex agent, so a disabled codex must not keep
 * paying for ghost generation the user can't see or use.
 */
export function extraContextActive(profile: LMBProfile): boolean {
  return profile.codexEnabled && profile.codexExtraContext;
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
  const messages = await readMessages(chatId);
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
 * Extra-context mode: activate every ghost chapter that is due. Promotion is
 * pure metadata - the summary was written at generation time and is reused as-is.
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
  const messages = await readMessages(chatId);
  const byId = new Map(messages.map((m) => [m.id, m]));
  const realCoverage = await buildCoverage(chatId, userId, entries);
  const due = new Set(ghostsToFile(ghosts.filter((g) => !ghostSourcesChanged(g, byId)), messages, realCoverage, profile));

  const promoted: LMBEntry[] = [];
  let failure: unknown = null;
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
    if (!due.has(g) && onlyEntryId === undefined) continue;
    try {
      await promoteGhostEntry(g, userId);
      for (const id of g.meta.msgIds) realCoverage.coveredBy.set(id, g.raw.id);
      void recordDiagnostic(userId, { event: "ghost", chatId, entryId: g.raw.id, outcome: "success", numbers: { lag: profile.lagValue, sourceCount: g.meta.msgIds.length } });
      promoted.push(g);
    } catch (err) {
      failure ??= err;
      warn(`ghost promotion failed for ${g.raw.id}: ${describeError(err)}`);
      void recordDiagnostic(userId, { event: "ghost", chatId, entryId: g.raw.id, outcome: "failed", reason: diagnosticErrorReason(err) });
    }
  }
  if (failure) failToast(userId, "chapter", failure);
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

/** True when filing is due for messages a ghost already summarized. */
export async function hasPromotableGhost(chatId: string, profile: LMBProfile, userId: string): Promise<boolean> {
  const entries = await listLmbEntries(chatId, userId, true);
  if (!entries.some((e) => e.meta.ghost === true)) return false;
  return ghostsToFile(entries, await readMessages(chatId), await buildCoverage(chatId, userId, entries), profile).length > 0;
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
  await sweepStaleGhosts(chatId, userId);
  await promoteGhostChapters(chatId, profile, userId, true);
  // The delete pass shares the commit mutex with promotion and refetches
  // inside it: a concurrent cleanup could otherwise promote a ghost between
  // this scan and the delete, and we'd destroy an enabled, announced chapter.
  await withCommitMutex(userId, chatId, async () => {
    const current = await listLmbEntries(chatId, userId, true);
    // A due ghost that failed to file is a finished summary, so the next pass tries it again.
    const due = new Set(ghostsToFile(current, await readMessages(chatId), await buildCoverage(chatId, userId, current), profile));
    const remaining = current.filter((e) => e.meta.tier === 1 && e.meta.ghost === true && e.raw.disabled && !due.has(e));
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
