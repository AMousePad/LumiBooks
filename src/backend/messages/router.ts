import { t as tr } from "../../i18n";
import { CACHE_BREAKING_ACTIONS } from "../../shared/cache-friendly";
import type { FrontendToBackend } from "../../shared/wire";
import { activateRpc } from "../accounts";
import { recordFrontendAction, recordUiDiagnostics } from "../host/diagnostics";
import { bumpCacheEpoch } from "../host/hooks";
import { notify } from "../host/notify";
import { debug, describeError, ensureUserFolders, error, send } from "../host/runtime";
import { chatScope } from "../chat/scope";
import { loadSettings } from "../host/storage";
import { getSummaryTransfer } from "../shelf/transfer";
import { codexHandlers } from "./codex";
import { lessonHandlers } from "./lessons";
import { panelHandlers } from "./panel";
import { settingsHandlers } from "./settings";
import { shelfHandlers } from "./shelf";
import { transferHandlers } from "./transfer";
import type { MessageHandlers } from "./types";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const handlers: MessageHandlers = { ...panelHandlers, ...lessonHandlers, ...codexHandlers, ...transferHandlers, ...settingsHandlers, ...shelfHandlers };

export function registerMessages(): void {
  spindle.onFrontendMessage(async (raw, userId) => {
    if (!userId) return;
    activateRpc(userId);
    if ((raw as {type?: string} | null)?.type === "lv_host_check") return;
    const msg = raw as FrontendToBackend;
    if (msg.type === "ui_diagnostics") {
      await recordUiDiagnostics(userId, msg.rows);
      return;
    }

    try {
      await ensureUserFolders(userId);
      recordFrontendAction(userId, msg, "started");
      // A stale panel or another tab may still offer an action after a scope change.
      const booksAction = /^(create_(chapter|arc|all_|higher|volume)|promote_ghost|rebuild_books|regenerate_entry|accept_preview|resync_hidden|retry_last_failure)/.test(msg.type);
      const codexAction = /^codex_(update_now|rebuild|tidy|refresh)/.test(msg.type);
      if ((booksAction || codexAction) && "chatId" in msg && msg.chatId) {
        const settings = await loadSettings(userId);
        const scope = await chatScope(userId, msg.chatId, settings);
        if (!(booksAction ? scope.books : scope.codex)) {
          await notify(userId, "warn", tr("updates.paused"));
          return;
        }
      }
      const handler = Object.hasOwn(handlers, msg.type) ? handlers[msg.type] as (message: FrontendToBackend, user: string) => Promise<void> : null;
      if (handler) await handler(msg, userId);
      else debug(userId, `unknown frontend msg type`, (msg as { type?: string }).type);
      if (CACHE_BREAKING_ACTIONS.has(msg.type) && "chatId" in msg && msg.chatId && (await loadSettings(userId)).cacheFriendly) bumpCacheEpoch(msg.chatId, userId);
      recordFrontendAction(userId, msg, "finished");
    } catch (err) {
      recordFrontendAction(userId, msg, "failed");
      const description = describeError(err);
      if (msg.type === "prompt_breakdown") {
        send({ type: "prompt_breakdown", requestId: msg.requestId, chatId: msg.chatId, error: description }, userId);
        return;
      }
      error(`frontend handler failed: ${description}`);
      if (msg.type === "summary_import" || msg.type === "summary_export" || msg.type === "summary_import_resolve") {
        send({ type: "summary_transfer_status", status: { id: getSummaryTransfer(userId, msg.chatId)?.id ?? "local", chatId: msg.chatId, stage: "error", text: description } }, userId);
        return;
      }
      send({ type: msg.type === "ready" || msg.type === "refresh" ? "state_error" : "error", text: description }, userId);
    }
  });
}
