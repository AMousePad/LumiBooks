import { t as tr } from "../../i18n";
import { resyncVisibility } from "../shelf/visibility";
import { notify } from "../host/notify";
import { pushState } from "../panel/push";
import { describeError, warn } from "../host/runtime";
import { chatPolicy } from "../chat/scope";
import { findCachedChatIdForBook, findChatIdForBook, invalidateAllBookCacheEntriesForBook, invalidateBookCache } from "../host/world-book";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

async function handleExternalEntryDeletion(userId: string, bookId: string, isBookDeletion: boolean): Promise<void> {
  const chatId = isBookDeletion
    ? findCachedChatIdForBook(userId, bookId)
    : await findChatIdForBook(userId, bookId).catch(() => null);
  if (isBookDeletion) invalidateAllBookCacheEntriesForBook(userId, bookId);
  if (!chatId) return;
  if (!isBookDeletion) invalidateBookCache(userId, chatId);
  try {
    const { unhidden } = await resyncVisibility(chatId, userId, (await chatPolicy(userId, chatId)).hideCovered);
    if (unhidden > 0) {
      await notify(userId, "info", tr("backend.index.handleExternalEntryDeletion.memoriaUnhidMessageAfterAnExternalLorebook", { unhidden: unhidden }));
    }
  } catch (err) {
    warn(`external deletion resync failed: ${describeError(err)}`);
  }
  await pushState(userId, chatId);
}

export function registerLorebookEvents(): void {
  spindle.on("WORLD_BOOK_ENTRY_DELETED", async (payload: unknown, hostUserId?: string) => {
    if (!hostUserId) return;
    const p = payload as { worldBookId?: string };
    if (!p?.worldBookId) return;
    await handleExternalEntryDeletion(hostUserId, p.worldBookId, false);
  });

  spindle.on("WORLD_BOOK_DELETED", async (payload: unknown, hostUserId?: string) => {
    if (!hostUserId) return;
    const p = payload as { id?: string };
    if (!p?.id) return;
    await handleExternalEntryDeletion(hostUserId, p.id, true);
  });
}
