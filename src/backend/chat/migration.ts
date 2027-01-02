import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import { normalizeProfile } from "../../shared/profile";
import { normalizeSettings, STORAGE_VERSION, type LMBSettings } from "../../shared/settings";
import { type LessonsState } from "../../shared/lessons";
import { loadSettings, saveSettings } from "../host/storage";
import { ensureLessons, restoreLessons } from "../host/lessons";
import { buildCoverage } from "../shelf/coverage";
import { type ChatMessage } from "../rules/messages";
import { listAllBooks, listLmbEntries } from "../host/world-book";
import { exportSummaryLorebook, readSummaryImport, saveImportedSummaries } from "../shelf/backup";
import { hashRawMessages, makeFingerprint } from "../shelf/matching";
import { buildCodexBackup, parseCodexBackup, type CodexBackup } from "../codex/backup";
import { codexHasAnyDataFile, codexPresence, deleteCodex, listCodexChatIds, saveCodexFile, saveCursor, withCursorLock, type CodexCursor } from "../codex/store";
import { syncCodexEntries } from "../codex/sync";
import { syncScopeVisibility } from "./scope";
import { requireForkShelf, forkCodexPending } from "./fork";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

interface TransferChat {
  id: string;
  name: string;
  ids: string[];
  hash: string;
  summaries?: unknown;
  codex?: CodexBackup;
}

interface TransferFile {
  kind: "lumibooks.transfer";
  version: 1;
  settings: LMBSettings;
  lessons: LessonsState;
  chats: TransferChat[];
}

async function historyHash(messages: ChatMessage[]) {
  const hashes = await hashRawMessages(messages);
  return (await makeFingerprint(hashes.map((hash, index) => ({ hash, index })))).contentHash;
}

// Only public, validated data formats cross installations. Never import storage paths.
export async function buildTransfer(userId: string, chatId: string, all: boolean): Promise<TransferFile> {
  const settings = await loadSettings(userId);
  const lessons = await ensureLessons(userId);
  const ids = new Set([chatId]);
  if (all) {
    for (const id of await listCodexChatIds(userId, false, true)) ids.add(id);
    for (const book of await listAllBooks(userId)) {
      const id = book.metadata?.["lumibooks_chat_id"];
      if (typeof id === "string") ids.add(id);
    }
  }
  const chats: TransferChat[] = [];
  for (const id of ids) {
    const chat = await spindle.chats.get(id, userId);
    if (!chat) continue;
    const entries = await listLmbEntries(id, userId, true);
    const hasBooks = (await buildCoverage(id, userId, entries)).activeEntries.length > 0;
    const hasCodex = await codexHasAnyDataFile(id, userId);
    if (!hasBooks && !hasCodex) continue;
    const messages = await readMessages(id);
    chats.push({ id, name: chat.name || id, ids: messages.map(m => m.id), hash: await historyHash(messages),
      summaries: hasBooks ? await exportSummaryLorebook(id, userId) : undefined,
      codex: hasCodex ? await buildCodexBackup(id, userId) : undefined });
  }
  return { kind: "lumibooks.transfer", version: 1, settings, lessons, chats };
}

export function relocateCursor(cursor: CodexCursor, source: string[], messages: ChatMessage[]): CodexCursor {
  const map = new Map(source.map((id, i) => [id, messages[i]?.id]));
  const move = (id: string | null) => {
    if (id === null) return null;
    const target = map.get(id);
    if (!target) throw new Error(tr("updates.wrongHistory"));
    return target;
  };
  return { ...cursor, lastMsgId: move(cursor.lastMsgId), prefixMsgId: move(cursor.prefixMsgId),
    reconcileUntilMsgId: move(cursor.reconcileUntilMsgId), rootOrigin: null,
    consumedSigs: cursor.consumedSigs.filter(s => !s.excluded || map.has(s.id)).map(s => ({ ...s, id: move(s.id)! })) };
}

export async function importTransfer(userId: string, chatId: string, part: "settings" | "chat", raw: unknown) {
  const file = raw as Partial<TransferFile> | null;
  const invalid = () => new Error(tr("updates.badArchive"));
  if (file?.kind !== "lumibooks.transfer" || file.version !== 1) throw invalid();
  if (part === "settings") {
    const { settings, lessons } = file;
    if (!settings || settings.version !== STORAGE_VERSION || !Array.isArray(settings.profiles) || !settings.profiles.length
      || !Array.isArray(settings.customPresets) || !lessons?.books || !lessons.codex || lessons.version !== 1) throw invalid();
    if (!settings.profiles.every(p => normalizeProfile(p)) || !settings.profiles.some(p => p.id === settings.activeProfileId)
      || !["done", "todo", "in_progress"].includes(lessons.books.status)
      || !["done", "todo", "in_progress"].includes(lessons.codex.status)) throw invalid();
    const normalized = normalizeSettings(settings);
    if (normalized.profiles.length !== settings.profiles.length || normalized.customPresets.length !== settings.customPresets.length) throw invalid();
    const previous = await loadSettings(userId);
    await saveSettings(userId, normalized);
    try { await restoreLessons(userId, lessons); }
    catch (err) { await saveSettings(userId, previous); throw err; }
    await syncScopeVisibility(userId, chatId);
    return tr("updates.prefsDone");
  }
  const c = file.chats?.[0];
  if (!c || !Array.isArray(c.ids) || c.ids.some(id => typeof id !== "string") || new Set(c.ids).size !== c.ids.length) throw invalid();
  if (!c.summaries && !c.codex) throw invalid();
  if (!await spindle.chats.get(chatId, userId)) throw invalid();
  const messages = await readMessages(chatId);
  if (messages.length !== c.ids.length || await historyHash(messages) !== c.hash) throw new Error(tr("updates.wrongHistory"));
  await requireForkShelf(chatId, userId);
  if (await forkCodexPending(chatId, userId)) throw new Error(tr("backend.index.messages.waitForTheCurrentTaskToFinish"));
  const settings = await loadSettings(userId);
  const profile = settings.profiles.find(p => p.id === settings.activeProfileId)!;
  const books = c.summaries && !(await listLmbEntries(chatId, userId, true)).length ? await readSummaryImport(c.summaries) : null;
  const codex = c.codex && !(await codexHasAnyDataFile(chatId, userId)) && await codexPresence(chatId, userId) === "absent"
    ? parseCodexBackup(c.codex, profile.codexRelationsTable) : null;
  if (codex && "error" in codex) throw new Error(codex.error);
  if (!books && !codex) throw new Error(tr("updates.exists"));
  if (books && !books.fingerprint) throw invalid();
  const cursor = codex?.cursor && relocateCursor(codex.cursor, c.ids, messages);
  if (codex && (!cursor || c.codex?.chatId !== c.id)) throw invalid();
  const current = await readMessages(chatId);
  if (current.length !== messages.length || current.some((m, i) => m.id !== messages[i]!.id
    || m.role !== messages[i]!.role || m.content !== messages[i]!.content)) throw new Error(tr("updates.wrongHistory"));
  let count = 0;
  try {
    if (books) {
      count = await saveImportedSummaries(chatId, userId, books.rows, { messages, indices: books.rows.map(r => r.messageIndices ?? []) });
      await syncScopeVisibility(userId, chatId);
    }
    if (codex && cursor) {
      await withCursorLock(chatId, userId, async () => {
        // Fork adoption and edits can arrive while hashing or filing Books.
        if (await codexHasAnyDataFile(chatId, userId) || await codexPresence(chatId, userId) !== "absent") {
          throw new Error(tr("updates.exists"));
        }
        try {
          for (const { key, value } of codex.values) await saveCodexFile(chatId, key, value, userId);
          await saveCursor(chatId, { ...cursor, fileStates: codex.fileStates, relationsTableMode: codex.relationsTableMode }, userId);
        } catch (err) { await deleteCodex(chatId, userId); throw err; }
      });
      await syncCodexEntries(chatId, userId, codex.relationsTableMode ?? profile.codexRelationsTable);
    }
  } catch (err) {
    throw new Error(tr("updates.partial") + " " + (err instanceof Error ? err.message : String(err)));
  }
  return tr("updates.transferred", { count, codex: codex?.values.length ?? 0 });
}
