import { t as tr } from "../../i18n";
import type { LMBProfile } from "../../shared/profile";
import { describeError, warn } from "../host/runtime";
import { shortErrorText } from "../shelf/feedback";
import { cb } from "./callbacks";
import { renderCodexRecords } from "./prompt";
import type { CodexBundle } from "./schema";
import { syncCodexEntries } from "./sync";

/** Chats whose Codex run must not reach the lorebook until their window commits. */
export const heldSyncs = new Set<string>();

export function recordContents(bundle: CodexBundle): Map<string, string> {
  return new Map(renderCodexRecords(bundle, { includeRelations: true }).map((record) => [record.record, record.content]));
}

/** Sync wrapper for codex mutation paths: a failed entry sync must not fail
 * the run that already persisted its files and cursor, but it must be heard -
 * a silently stale lorebook mirror defeats the whole feature. */
export async function syncEntriesGuarded(chatId: string, userId: string, relationsTableFallback?: boolean): Promise<void> {
  if (heldSyncs.has(`${userId}::${chatId}`)) return;
  try {
    await syncCodexEntries(chatId, userId, relationsTableFallback);
  } catch (err) {
    warn(`codex entry sync failed for ${chatId.slice(0, 8)}: ${describeError(err)}`);
    cb?.onToast(userId, "error", tr("backend.codex.index.syncEntriesGuarded.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
  }
}

/** Chats whose synced entries were verified this session. Lets existing
 * codexes (written before entry sync shipped) materialize their entries on
 * the first generation instead of waiting for the next agent run. */
const entriesEnsured = new Set<string>();
const ENTRIES_ENSURED_CAP = 5000;

export async function ensureCodexEntriesSynced(chatId: string, userId: string, profile: LMBProfile): Promise<void> {
  if (!profile.codexEnabled) return;
  const key = `${userId}::${chatId}`;
  if (entriesEnsured.has(key)) return;
  // Clearing on overflow only costs a cheap re-verify per chat.
  if (entriesEnsured.size >= ENTRIES_ENSURED_CAP) entriesEnsured.clear();
  entriesEnsured.add(key);
  try {
    // Runs even without a codex on file: sync then sweeps entries orphaned by
    // a wipe this process never saw.
    await syncCodexEntries(chatId, userId, profile.codexRelationsTable);
  } catch (err) {
    entriesEnsured.delete(key);
    warn(`codex entry ensure-sync failed for ${chatId.slice(0, 8)}: ${describeError(err)}`);
    cb?.onToast(userId, "error", tr("backend.codex.index.ensureCodexEntriesSynced.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
  }
}
