import { t as tr } from "../../i18n";
import { syncChatEntrySettings } from "../automation/filing";
import { invalidateCodexInjectionCache } from "../codex/cache";
import { notify } from "../host/notify";
import { buildTransfer, importTransfer } from "../chat/migration";
import { pushState } from "../panel/push";
import { send } from "../host/runtime";
import { syncScopeVisibility } from "../chat/scope";
import { clearBusy, getBusy, setBusy } from "../shelf/busy";
import { loadSettings } from "../host/storage";
import { runSummaryTransfer } from "../shelf/transfer";
import type { FrontendMessage, MessageHandlers } from "./types";

async function runMigration(msg: FrontendMessage<"migration_export" | "migration_import">, userId: string): Promise<void> {
  if (getBusy(userId).length) throw new Error(tr("backend.index.messages.waitForTheCurrentTaskToFinish"));
  const label = tr("updates.transferBusy");
  if (!setBusy(userId, msg.chatId, "chapter", label)) return;
  try {
    if (!setBusy(userId, msg.chatId, "codex", label)) return;
    try {
      if (msg.type === "migration_export") {
        const file = await buildTransfer(userId, msg.chatId, msg.all);
        send({ type: "migration_data", filename: "lumibooks-transfer-" + Date.now() + ".json", content: JSON.stringify(file) }, userId);
      } else {
        const result = await importTransfer(userId, msg.chatId, msg.part, msg.raw);
        invalidateCodexInjectionCache(msg.chatId);
        await syncChatEntrySettings(userId, msg.chatId);
        await notify(userId, "success", result);
      }
    } finally { clearBusy(userId, msg.chatId, "codex"); }
  } finally {
    clearBusy(userId, msg.chatId, "chapter");
    await pushState(userId, msg.chatId);
  }
}

async function runSummaryImport(msg: FrontendMessage<"summary_import" | "summary_import_resolve">, userId: string): Promise<void> {
  if (msg.type === "summary_import_resolve" && msg.choice === "cancel") {
    await runSummaryTransfer(userId, msg.chatId, { type: "resolve", id: msg.id, choice: msg.choice });
    return;
  }
  if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
    send({ type: "summary_transfer_status", status: { id: msg.type === "summary_import_resolve" ? msg.id : "busy", chatId: msg.chatId, stage: "error", text: tr("backend.index.messages.waitForTheCurrentTaskToFinish") } }, userId); return;
  }
  if (!setBusy(userId, msg.chatId, "chapter", tr("backend.index.messages.importingSummaries"))) return;
  try {
    const imported = await runSummaryTransfer(userId, msg.chatId, msg.type === "summary_import"
      ? { type: "import", raw: msg.raw }
      : { type: "resolve", id: msg.id, choice: msg.choice, through: msg.through });
    if (imported) {
      const settings = await loadSettings(userId);
      const profile = settings.profiles.find((p) => p.id === settings.activeProfileId);
      if (profile?.hideCoveredMessages) await syncScopeVisibility(userId, msg.chatId);
    }
  } finally { clearBusy(userId, msg.chatId, "chapter"); }
  await pushState(userId, msg.chatId);
}

export const transferHandlers = {
  migration_export: runMigration,

  migration_import: runMigration,

  async summary_export(msg, userId) {
    await runSummaryTransfer(userId, msg.chatId, { type: "export" });
  },

  summary_import: runSummaryImport,

  summary_import_resolve: runSummaryImport,
} satisfies Partial<MessageHandlers>;
