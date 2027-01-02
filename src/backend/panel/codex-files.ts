import { getCodexRevision } from "../codex/cache";
import { readCodexFilesRaw } from "../codex/store";
import { send } from "../host/runtime";
declare const Bun: { hash(text: string): bigint };

interface SentFiles { chatId: string; rev: string; hashes: Map<string, string> }
const sent = new Map<string, SentFiles>();
const BOOT_ID = crypto.randomUUID();
let serial = 0;

/** A panel that no longer holds the last files sent gets all of them again. */
export function confirmCodexFiles(userId: string, have: string | undefined): void {
  if (!have || sent.get(userId)?.rev !== have) sent.delete(userId);
}

/** Sends the files that changed since the last ones this account's panel received. */
export async function sendCodexFiles(userId: string, chatId: string, saved?: { file: string; seq: number }): Promise<void> {
  const files = await readCodexFilesRaw(chatId, userId);
  const last = sent.get(userId);
  const base = last?.chatId === chatId ? last : undefined;
  const hashes = new Map(Object.entries(files).map(([file, text]) => [file, Bun.hash(text).toString(36)]));
  const changed = base ? Object.fromEntries(Object.entries(files).filter(([file]) => base.hashes.get(file) !== hashes.get(file))) : files;
  const rev = `${BOOT_ID}:${++serial}`;
  sent.set(userId, { chatId, rev, hashes });
  send({ type: "codex_files", chatId, files: changed, base: base?.rev, rev, revision: getCodexRevision(chatId), savedFile: saved?.file, savedSeq: saved?.seq }, userId);
}
