import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import { approximateTokensFromChars } from "../../shared/numbers";
import { type SummaryTier } from "../../shared/tiers";
import { buildCoverage } from "./coverage";
import { withCommitMutex } from "../host/commit-lock";
import { requireForkShelf } from "../chat/fork";
import { createChapterEntry, deleteEntry, ensureBookForChat, invalidateBookCache, listLmbEntries } from "../host/world-book";
import { type LMBEntry } from "../types";
import { hashRawMessages, makeFingerprint, parseFingerprint, type SummaryFingerprint, type RawSummaryMessage } from "./matching";

declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const EXPORT_KEY = "lumibooks_summary";
export function summaryLorebook(entries: LMBEntry[], name: string, fingerprint?: SummaryFingerprint, coverage?: Map<string, number[]>) {
  return { name, description: tr("backend.summaryBackup.summaryLorebook.lumiBooksSummariesImportThroughBooksToRestore"),
    ...(fingerprint ? { extensions: { [EXPORT_KEY]: fingerprint } } : {}),
    entries: Object.fromEntries(entries.filter((e) => !e.meta.ghost).map((e, i) => [i, {
      uid: i, key: e.raw.key ?? [], keysecondary: [], content: e.raw.content,
      comment: e.raw.comment || e.meta.title || tr("backend.summaryBackup.summaryLorebook.summary", { i1: i + 1 }), constant: true, disable: false,
      position: 0, order: i, displayIndex: i,
      extensions: { [EXPORT_KEY]: { tier: e.meta.tier, ...(coverage ? { messageIndices: coverage.get(e.raw.id) ?? [] } : {}) } },
    }])) };
}
export async function exportSummaryLorebook(chatId: string, userId: string, progress?: (text: string) => void) {
  const coverage = await buildCoverage(chatId, userId);
  const entries = coverage.activeEntries.slice().sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0));
  if (!entries.length) throw new Error(tr("backend.summaryBackup.exportSummaryLorebook.thereAreNoActiveSummariesToExport"));
  progress?.(tr("backend.summaryBackup.exportSummaryLorebook.fetchingRawChatMessages"));
  const messages = await readMessages(chatId);
  const positions = new Map(messages.map((m, i) => [m.id, i]));
  const byEntry = new Map<string, number[]>();
  for (const e of entries) {
    // Roots from another chat have no local source text to fingerprint.
    const ids = new Set(e.meta.msgIds);
    if ([...ids].some((id) => !positions.has(id))) continue;
    byEntry.set(e.raw.id, [...ids].flatMap((id) => positions.has(id) ? [positions.get(id)!] : []).sort((a, b) => a - b));
  }
  for (const [messageId, entryId] of coverage.coveredBy) {
    const at = positions.get(messageId), indices = byEntry.get(entryId);
    if (at !== undefined && indices) indices.push(at);
  }
  for (const [id, indices] of byEntry) byEntry.set(id, [...new Set(indices)].sort((a, b) => a - b));
  const indices = [...new Set([...byEntry.values()].flat())].sort((a, b) => a - b);
  const hashes = await hashRawMessages(indices.map((i) => messages[i]!), (done) => progress?.(tr("backend.summaryBackup.hashes.hashingRawMessages", { done: done, length: indices.length })));
  const fingerprint = await makeFingerprint(indices.map((index, i) => ({ index, hash: hashes[i]! })));
  return summaryLorebook(entries, tr("backend.summaryBackup.exportSummaryLorebook.lumiBooksSummaries", { slice: chatId.slice(0, 8) }), fingerprint, byEntry);
}
export interface ImportedSummary { content: string; comment: string; keys: string[]; tier: SummaryTier; messageIndices?: number[] }
export function parseSummaryLorebook(raw: unknown): ImportedSummary[] {
  if (!raw || typeof raw !== "object") throw new Error(tr("backend.summaryBackup.parseSummaryLorebook.chooseALorebookJsonFileWithEntries"));
  const entries = (raw as { entries?: unknown }).entries;
  if (!entries || typeof entries !== "object") throw new Error(tr("backend.summaryBackup.parseSummaryLorebook.theLorebookHasNoEntries"));
  const rows = Array.isArray(entries) ? entries : Object.values(entries);
  if (rows.length > 10000) throw new Error(tr("backend.summaryBackup.parseSummaryLorebook.theLorebookHasMoreThan10000"));
  const out: ImportedSummary[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") throw new Error(tr("backend.summaryBackup.parseSummaryLorebook.invalidLorebookEntry"));
    const v = row as Record<string, any>;
    if (v.disable === true || v.disabled === true || v.enabled === false) continue;
    if (typeof v.content !== "string") throw new Error(tr("backend.summaryBackup.parseSummaryLorebook.everyLorebookEntryNeedsTextContent"));
    if (!v.content.trim()) continue;
    const tier = v.extensions?.[EXPORT_KEY]?.tier;
    const messageIndices = v.extensions?.[EXPORT_KEY]?.messageIndices;
    if (messageIndices !== undefined && (!Array.isArray(messageIndices) || messageIndices.length > 1_000_000
        || messageIndices.some((n: unknown) => !Number.isSafeInteger(n) || (n as number) < 0))) throw new Error(tr("backend.summaryBackup.parseSummaryLorebook.invalidSummaryCoverageIndices"));
    const keys = v.key ?? v.keys;
    out.push({ content: v.content, comment: typeof v.comment === "string" ? v.comment : typeof v.name === "string" ? v.name : tr("backend.summaryBackup.parseSummaryLorebook.importedSummary"),
      keys: Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [],
      tier: Number.isInteger(tier) && tier >= 1 && tier <= 7 ? tier : 1,
      ...(messageIndices !== undefined ? { messageIndices: [...new Set<number>(messageIndices)].sort((a, b) => a - b) } : {}) });
  }
  if (!out.length) throw new Error(tr("backend.summaryBackup.parseSummaryLorebook.theLorebookHasNoEnabledSummaries"));
  return out;
}
export async function readSummaryImport(raw: unknown) {
  const rows = parseSummaryLorebook(raw);
  const fingerprint = await parseFingerprint((raw as any).extensions?.[EXPORT_KEY]);
  if (fingerprint) {
    const indices = new Set(fingerprint.messages.map((m) => m.index));
    for (const row of rows) {
      if (!row.messageIndices || row.messageIndices.some((i) => !indices.has(i))) throw new Error(tr("backend.summaryBackup.readSummaryImport.theSummaryCoverageDoesNotMatchIts"));
    }
    // Disabled/deleted summaries should not cause their messages to be linked.
    const used = new Set(rows.flatMap((r) => r.messageIndices!));
    return { rows, fingerprint: await makeFingerprint(fingerprint.messages.filter((m) => used.has(m.index))) };
  }
  return { rows, fingerprint };
}

export interface SummaryImportLinks { messages: readonly (RawSummaryMessage & { index_in_chat: number })[]; indices: number[][] }

/** No links means an ordinary lorebook root. Confirmed links use destination
 * IDs and normal tiers so coverage, binding, release and forks behave normally. */
export async function importSummaryLorebook(chatId: string, userId: string, raw: unknown, links?: SummaryImportLinks): Promise<number> {
  const rows = parseSummaryLorebook(raw);
  return saveImportedSummaries(chatId, userId, rows, links);
}

export async function saveImportedSummaries(chatId: string, userId: string, rows: ImportedSummary[], links?: SummaryImportLinks): Promise<number> {
  await requireForkShelf(chatId, userId);
  return withCommitMutex(userId, chatId, () => commitImportedSummaries(chatId, userId, rows, links));
}

async function commitImportedSummaries(chatId: string, userId: string, rows: ImportedSummary[], links?: SummaryImportLinks): Promise<number> {
  if (links) {
    const messages = links.messages;
    if (links.indices.length !== rows.length || links.indices.some((indices) => indices.some((i) => !Number.isInteger(i) || !messages[i]))) throw new Error(tr("backend.summaryBackup.commitImportedSummaries.invalidDestinationCoverage"));
    const claimed = new Set<string>();
    for (const indices of links.indices) {
      for (const index of new Set(indices)) {
        const id = messages[index]!.id;
        if (claimed.has(id)) throw new Error(tr("backend.summaryBackup.commitImportedSummaries.thisImportContainsOverlappingSummaryCoverageResolve"));
        claimed.add(id);
      }
    }
  }
  const existing = await listLmbEntries(chatId, userId, true);
  if (links?.indices.some((indices) => indices.length)) {
    const coverage = await buildCoverage(chatId, userId, existing, true);
    const current = new Map((await readMessages(chatId)).map((m) => [m.id, m]));
    for (const index of new Set(links.indices.flat())) {
      const source = links.messages[index]!, live = current.get(source.id);
      if (coverage.coveredBy.has(source.id)) throw new Error(tr("backend.summaryBackup.commitImportedSummaries.someOfTheseMessagesAlreadyHaveSummaries"));
      if (!live || live.role !== source.role || live.content !== source.content) throw new Error(tr("backend.summaryBackup.commitImportedSummaries.theChatChangedWhilePreparingTheImport"));
    }
    links = { ...links, messages: links.messages.map((m) => current.get(m.id) ?? m) };
  }
  const before = Math.min(0, ...existing.filter((e) => e.meta.isRoot).map((e) => e.meta.firstMsgIdx ?? 0));
  const book = await ensureBookForChat(chatId, userId);
  const created: string[] = [];
  try {
    for (const [i, row] of rows.entries()) {
      const at = before - rows.length + i;
      const indices = links?.indices[i] ?? [];
      const isRoot = indices.length === 0;
      const comment = isRoot ? (row.comment.startsWith("[Root]") ? row.comment : `[Root] ${row.comment}`) : row.comment.replace(/^\[Root\]\s*/, "");
      const entry = await createChapterEntry(book.id, {
        tier: row.tier, chatId, msgIds: indices.map((index) => links!.messages[index]!.id), sourceChapterEntryIds: [], isRoot,
        firstMsgIdx: isRoot ? at : links!.messages[indices[0]!]!.index_in_chat,
        lastMsgIdx: isRoot ? at : links!.messages[indices.at(-1)!]!.index_in_chat, tokenCountInput: 0,
        tokenCountOutput: approximateTokensFromChars(row.content.length),
        model: "", connectionId: "", createdAt: Date.now(), title: row.comment,
      }, row.content, comment, userId, row.keys);
      created.push(entry.id);
    }
  } catch (err) {
    const rollback = await Promise.allSettled(created.map((id) => deleteEntry(id, userId)));
    if (rollback.some((r) => r.status === "rejected")) throw new Error(tr("backend.summaryBackup.commitImportedSummaries.importFailedAndSomeImportedSummariesCould"), { cause: err });
    throw err;
  } finally { invalidateBookCache(userId, chatId); }
  return created.length;
}
