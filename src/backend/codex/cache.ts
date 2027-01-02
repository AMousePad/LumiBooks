import type { LMBProfile } from "../../shared/profile";
import { type CodexChangeReason, publishCodexSnapshot, publishCodexUpdated, publishCodexWiped } from "../host/hooks";
import { describeError, warn } from "../host/runtime";
import { findCodexBookForChat, listAllEntries } from "../host/world-book";
import { renderCodexForInjection } from "./prompt";
import { bundleIsEmpty, CODEX_FILE_KEYS, type CodexFileKey, type CodexFileValue, emptyCodexFile } from "./schema";
import { codexPresence, loadCodex, loadCursor } from "./store";
import { readEntryMeta } from "./sync";
import { type CodexTokenCounts, countCodexText, measureCodexTokens } from "./tokens";

/** Injection text cache: rendering means ~10 storage reads per generation,
 * paid inside the host's interceptor time budget. Codex files only change
 * through paths in this process (agent runs, hand-saves, resets), all of
 * which invalidate; the TTL is a backstop. */
const INJECTION_CACHE_TTL_MS = 60_000;
const INJECTION_CACHE_CAP = 200;
const injectionTextCache = new Map<string, { at: number; text: string | null }>();
const fileTokensCache = new Map<string, { at: number; userId: string; activationMode: LMBProfile["codexActivationMode"]; counts: CodexTokenCounts }>();
const tokenCountEpochs = new Map<string, number>();

/** Model changes do not change Codex prose, but they do change its token cost. */
export function invalidateCodexTokenCounts(userId: string): void {
  tokenCountEpochs.set(userId, (tokenCountEpochs.get(userId) ?? 0) + 1);
  for (const [chatId, cached] of fileTokensCache) {
    if (cached.userId === userId) fileTokensCache.delete(chatId);
  }
}

/** Bumped on every codex mutation. The frontend compares it against the
 * revision its cached file contents came from and refetches on a mismatch,
 * so a run finishing updates the Codex tab without pushing the whole codex. */
const codexRevisions = new Map<string, number>();

export function getCodexRevision(chatId: string): number {
  return codexRevisions.get(chatId) ?? 0;
}

export function invalidateCodexInjectionCache(chatId?: string, contentChanged = true): void {
  if (chatId) {
    injectionTextCache.delete(chatId);
    fileTokensCache.delete(chatId);
    if (contentChanged) codexRevisions.set(chatId, (codexRevisions.get(chatId) ?? 0) + 1);
    while (codexRevisions.size > INJECTION_CACHE_CAP) {
      const oldest = codexRevisions.keys().next().value as string | undefined;
      if (oldest === undefined || oldest === chatId) break;
      codexRevisions.delete(oldest);
    }
  } else {
    injectionTextCache.clear();
    fileTokensCache.clear();
  }
}

/** Saved content and actual constant lorebook cost, using the story tokenizer. */
export async function getCodexTokenCounts(chatId: string, userId: string, profile: LMBProfile): Promise<CodexTokenCounts> {
  const epoch = tokenCountEpochs.get(userId) ?? 0;
  const cached = fileTokensCache.get(chatId);
  if (cached && cached.userId === userId && cached.activationMode === profile.codexActivationMode && Date.now() - cached.at < INJECTION_CACHE_TTL_MS) return cached.counts;
  let counts: CodexTokenCounts = { files: {}, constant: 0, approximate: false };
  if ((await codexPresence(chatId, userId)) === "present") {
    const cursor = await loadCursor(chatId, userId);
    const { bundle, problems } = await loadCodex(chatId, userId, { relationsTable: cursor.relationsTableMode ?? profile.codexRelationsTable });
    counts = await measureCodexTokens(bundle, userId, cursor.fileStates, (profile.codexActivationMode === "always"));
    if (profile.codexActivationMode === "vector_only") counts.constant = 0;
    const bookId = await findCodexBookForChat(chatId, userId);
    if (bookId) {
      counts.constant = 0;
      for (const entry of await listAllEntries(bookId, userId)) {
        if (readEntryMeta(entry)?.chatId !== chatId || entry.disabled || !entry.constant) continue;
        const count = await countCodexText(entry.content, userId);
        counts.constant += count.tokens;
        counts.approximate ||= count.approximate;
      }
    }
    counts.approximate ||= problems.length > 0;
  }
  // An in-flight count from the previous model must not repopulate the cache.
  if (epoch === (tokenCountEpochs.get(userId) ?? 0)) {
    fileTokensCache.set(chatId, { at: Date.now(), userId, activationMode: profile.codexActivationMode, counts });
  }
  while (fileTokensCache.size > INJECTION_CACHE_CAP) {
    const oldest = fileTokensCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    fileTokensCache.delete(oldest);
  }
  return counts;
}

/** Rendered codex block for prompt injection, or null when there is nothing to say. */
export async function buildCodexInjectionText(
  chatId: string,
  userId: string,
  profile: LMBProfile,
): Promise<string | null> {
  if (!profile.codexEnabled) return null;
  const cached = injectionTextCache.get(chatId);
  if (cached && Date.now() - cached.at < INJECTION_CACHE_TTL_MS) return cached.text;
  let exists: boolean;
  try {
    exists = (await codexPresence(chatId, userId)) === "present";
  } catch (err) {
    warn(`codex injection text skipped, storage fault: ${describeError(err)}`);
    return null;
  }
  let text: string | null = null;
  if (exists) {
    // Validate with the mode the files were written under, not the profile's
    // current mode - between a toggle and the migration run they differ.
    const cursor = await loadCursor(chatId, userId);
    const diskMode = cursor.relationsTableMode ?? profile.codexRelationsTable;
    const { bundle } = await loadCodex(chatId, userId, { relationsTable: diskMode });
    // Files the user switched off (noInject or frozen) are blanked before
    // rendering so their sections vanish from the prompt.
    for (const key of CODEX_FILE_KEYS) {
      const st = cursor.fileStates[key];
      if (st === "noInject" || st === "frozen") {
        (bundle as Record<CodexFileKey, CodexFileValue>)[key] = emptyCodexFile(key);
      }
    }
    text = bundleIsEmpty(bundle) ? null : renderCodexForInjection(bundle) || null;
  }
  if (injectionTextCache.has(chatId)) injectionTextCache.delete(chatId);
  injectionTextCache.set(chatId, { at: Date.now(), text });
  while (injectionTextCache.size > INJECTION_CACHE_CAP) {
    const oldest = injectionTextCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    injectionTextCache.delete(oldest);
  }
  return text;
}

/** Publish the current codex to the shared RPC pool so other extensions can
 * read it (`lumi_books.codex.<chatId>` and `.rendered`). */
export async function publishCodexPool(
  chatId: string,
  userId: string,
  profile: LMBProfile,
  changedFiles: string[],
  reason: CodexChangeReason,
): Promise<void> {
  try {
    let presence: "present" | "absent";
    try {
      presence = await codexPresence(chatId, userId);
    } catch (err) {
      warn(`codex pool publish skipped, storage fault: ${describeError(err)}`);
      return;
    }
    if (presence === "absent") {
      publishCodexWiped(chatId, userId);
      return;
    }
    const cursor = await loadCursor(chatId, userId);
    const diskMode = cursor.relationsTableMode ?? profile.codexRelationsTable;
    const { bundle } = await loadCodex(chatId, userId, { relationsTable: diskMode });
    const rendered = await buildCodexInjectionText(chatId, userId, profile);
    publishCodexSnapshot(userId, chatId, {
      chatId,
      userId,
      files: bundle as unknown as Record<string, unknown>,
      fileStates: cursor.fileStates,
      runs: cursor.runs,
      updatedAt: Date.now(),
    }, rendered);
    publishCodexUpdated({ chatId, userId, changedFiles, reason });
  } catch (err) {
    warn(`codex pool publish failed: ${describeError(err)}`);
  }
}
