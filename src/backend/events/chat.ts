import { t as tr } from "../../i18n";
import { activateRpc } from "../accounts";
import { filing, syncChatEntrySettings } from "../automation/filing";
import { filedMessageChanged } from "../automation/cache-window";
import { codexPresence } from "../codex/store";
import { retireCodexChat } from "../codex/sync";
import { recordDiagnostic } from "../host/diagnostics";
import { forgetChatEntrySettings } from "../shelf/entry-settings";
import { notify } from "../host/notify";
import { pushState } from "../panel/push";
import { describeError, warn } from "../host/runtime";
import { syncScopeVisibility } from "../chat/scope";
import { resumeSummaryBinding } from "../shelf/drain";
import { loadSettings } from "../host/storage";
import { invalidateConnectionsCache } from "../shelf/summarizer";
import { invalidateBookCache } from "../host/world-book";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export async function resumeActiveSummaryBinding(userId: string, chatId?: string | null): Promise<void> {
  const chat = chatId ? await spindle.chats.get(chatId, userId) : await spindle.chats.getActive(userId);
  if (chat) {
    const settings = await loadSettings(userId);
    if (settings.scopes) await syncScopeVisibility(userId, chat.id);
    await resumeSummaryBinding(chat.id, userId);
  }
}

async function warnIfFiledMessageChanged(chatId: string, messageId: string | undefined, userId: string, deleted: boolean): Promise<void> {
  if (!messageId || !(await loadSettings(userId)).cacheFriendly) return;
  if (await filedMessageChanged(chatId, messageId, userId, deleted)) {
    await notify(userId, "warn", tr("backend.cacheFriendly.filedMessageChanged"));
  }
}

// Coalesce edits from other extensions and bulk imports. Refresh even if
// cache-friendly automation has no chapter to file and never pushes state.
const statusTimers = new Map<string, ReturnType<typeof setTimeout>>();
export function scheduleStatusRefresh(userId: string, chatId: string) {
  clearTimeout(statusTimers.get(userId));
  statusTimers.set(userId, setTimeout(() => {
    statusTimers.delete(userId);
    void pushState(userId, chatId);
  }, 750));
}

export function registerChatEvents(): void {
  spindle.on("MESSAGE_SENT", async (payload: unknown, userId?: string) => {
    activateRpc(userId);
    const p = payload as { chatId?: string; message?: { id?: string; is_user?: boolean } };
    if (!p?.chatId) return;
    if (!userId) return;
    void recordDiagnostic(userId, { event: "message", chatId: p.chatId, entryId: p.message?.id, outcome: "created" });
    if (p.message?.is_user && filing.newTurn(userId, p.chatId)) void filing.check(userId, p.chatId, false);
    void syncChatEntrySettings(userId, p.chatId);
    scheduleStatusRefresh(userId, p.chatId);
  });

  spindle.on("CHAT_SWITCHED", async (payload: unknown, userId?: string) => {
    activateRpc(userId);
    const p = payload as { chatId?: string | null };
    if (!userId) return;
    invalidateConnectionsCache(userId);
    await pushState(userId, p?.chatId ?? null);
    await syncChatEntrySettings(userId, p?.chatId);
    await pushState(userId, p?.chatId ?? null);
    await resumeActiveSummaryBinding(userId, p?.chatId).catch((err) => notify(userId, "error", tr("backend.index.messages.summaryRepairFailed", { describeError: describeError(err) })));
    await pushState(userId, p?.chatId ?? null);
  });

  spindle.on("CHAT_DELETED", async (payload: unknown, userId?: string) => {
    const p = payload as { id?: string };
    if (!p?.id) return;
    if (!userId) return;
    forgetChatEntrySettings(userId, p.id);
    try {
      if ((await codexPresence(p.id, userId)) !== "absent") await retireCodexChat(p.id, userId);
    } catch (err) {
      warn(`retiring deleted chat ${p.id} failed: ${describeError(err)}`);
    }
  });

  spindle.on("MESSAGE_DELETED", async (payload: unknown, userId?: string) => {
    const p = payload as { chatId?: string; messageId?: string };
    if (!p?.chatId) return;
    if (!userId) return;
    void recordDiagnostic(userId, { event: "message", chatId: p.chatId, entryId: p.messageId, outcome: "removed" });
    invalidateBookCache(userId, p.chatId);
    await warnIfFiledMessageChanged(p.chatId, p.messageId, userId, true).catch((err) => warn(`filed message check failed: ${describeError(err)}`));
    await pushState(userId, p.chatId);
  });

  spindle.on("MESSAGE_EDITED", async (payload: unknown, userId?: string) => {
    const p = payload as { chatId?: string; message?: { id?: string } };
    if (!p?.chatId) return;
    if (!userId) return;
    scheduleStatusRefresh(userId, p.chatId);
    await warnIfFiledMessageChanged(p.chatId, p.message?.id, userId, false).catch((err) => warn(`filed message check failed: ${describeError(err)}`));
  });
}
