import { t as tr } from "../../i18n";
import { buildCoverage } from "./coverage";
import { unhideCoveredMessages } from "./visibility";
import { deleteEntry, invalidateBookCache, listLmbEntries, patchEntryMeta, releaseEntry, updateEntry } from "../host/world-book";
import { type LMBEntry } from "../types";
import { withCommitMutex } from "../host/commit-lock";
import { describeError, warn } from "../host/runtime";

export async function editSummaryEntry(chatId: string, entryId: string, patch: Parameters<typeof updateEntry>[1], userId: string): Promise<void> {
  return withCommitMutex(userId, chatId, async () => {
    const entries = await listLmbEntries(chatId, userId, true);
    if (!entries.some((entry) => entry.raw.id === entryId)) throw new Error(tr("backend.shelfActions.editSummaryEntry.thisSummaryIsNoLongerAvailableTo"));
    await updateEntry(entryId, patch, userId);
    invalidateBookCache(userId, chatId);
  });
}

export async function clearSummaryShelf(chatId: string, userId: string): Promise<number> {
  return withCommitMutex(userId, chatId, async () => {
    const entries = await listLmbEntries(chatId, userId, true);
    const failures: unknown[] = [];
    let removed = 0;
    for (const entry of entries) {
      try { await deleteEntry(entry.raw.id, userId); removed++; }
      catch (err) { failures.push(err); }
    }
    invalidateBookCache(userId, chatId);
    if (failures.length) throw new AggregateError(failures, tr("backend.shelfActions.clearSummaryShelf.removedSummariesButCouldNotBeDeleted", { removed: removed, length: failures.length }));
    return removed;
  });
}

export async function removeSummaryEntry(chatId: string, entryId: string, userId: string, release = false): Promise<LMBEntry | null> {
  return withCommitMutex(userId, chatId, async () => {
    const entries = await listLmbEntries(chatId, userId, true);
    const entry = entries.find((e) => e.raw.id === entryId);
    if (!entry) return null;
    if (release && entry.meta.ghost) throw new Error(tr("backend.shelfActions.removeSummaryEntry.aGhostChapterMustBeShelvedBefore"));
    const before = await buildCoverage(chatId, userId, entries);
    const parents = entries.filter((e) => e.meta.tier > entry.meta.tier && e.meta.sourceChapterEntryIds?.includes(entryId));
    try {
      // Preserve the path to lower summaries before removing an intermediate
      // node. Keep the old edge until deletion succeeds: a failed delete must
      // not make the intermediate summary active alongside its parent.
      for (const parent of parents) {
        const patch = {
          sourceChapterEntryIds: [...new Set([...(parent.meta.sourceChapterEntryIds ?? []), ...(entry.meta.sourceChapterEntryIds ?? [])])],
          msgIds: [...new Set([...parent.meta.msgIds, ...entry.meta.msgIds])],
        };
        await patchEntryMeta(parent, patch, userId);
        parent.meta = { ...parent.meta, ...patch };
      }
      if (release) await releaseEntry(entry, userId);
      else await deleteEntry(entryId, userId);
      for (const parent of parents) {
        await patchEntryMeta(parent, { sourceChapterEntryIds: parent.meta.sourceChapterEntryIds!.filter((id) => id !== entryId) }, userId)
          .catch((err) => warn(`removed summary reference cleanup failed: ${describeError(err)}`));
      }
      for (const source of entries) {
        if (source.meta.supersededByEntryId !== entryId) continue;
        const parent = parents.find((p) => !p.raw.disabled);
        await patchEntryMeta(source, { supersededByEntryId: parent?.raw.id ?? null }, userId)
          .catch((err) => warn(`removed summary backlink cleanup failed: ${describeError(err)}`));
      }
    } finally { invalidateBookCache(userId, chatId); }
    const after = await buildCoverage(chatId, userId);
    const uncovered = [...before.coveredBy.keys()].filter((id) => !after.coveredBy.has(id));
    await unhideCoveredMessages(chatId, uncovered, userId);
    return entry;
  });
}
