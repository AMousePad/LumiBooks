import { t as tr } from "../../i18n";
import { captureDiagnosticSnapshot } from "../shelf/snapshot";
import { clearDiagnostics, exportDiagnostics } from "../host/diagnostics";
import { resumeActiveSummaryBinding } from "../events/chat";
import { notify } from "../host/notify";
import { pushState, sentStates } from "../panel/push";
import { addShown, forgetShown } from "../panel/shown";
import { listLmbEntries } from "../host/world-book";
import { loadPromptBreakdown } from "../shelf/prompt-breakdown";
import { send } from "../host/runtime";
import { abortBusy, setStreamWatcher } from "../shelf/busy";
import type { FrontendMessage, MessageHandlers } from "./types";

async function sendFullState(msg: FrontendMessage<"ready" | "refresh">, userId: string): Promise<void> {
  send({ type: "state_loading" }, userId);
  if (msg.type === "ready") forgetShown(userId);
  if (msg.type === "ready" || !msg.have || sentStates.get(userId)?.rev !== msg.have) sentStates.delete(userId);
  await pushState(userId, msg.chatId);
  await resumeActiveSummaryBinding(userId, msg.chatId);
  await pushState(userId, msg.chatId);
}

export const panelHandlers = {
  async prompt_breakdown(msg, userId) {
    send({ type: "prompt_breakdown", requestId: msg.requestId, chatId: msg.chatId, result: await loadPromptBreakdown(msg, userId) }, userId);
  },

  async diagnostics_export(msg, userId) {
    if (msg.chatId) await captureDiagnosticSnapshot(userId, msg.chatId);
    const content = await exportDiagnostics(userId);
    send({ type: "diagnostics_export_data", filename: "lumibooks-diagnostics.json", content }, userId);
  },

  async diagnostics_clear(msg, userId) {
    await clearDiagnostics(userId);
    await notify(userId, "success", tr("backend.index.messages.savedDiagnosticsCleared"));
  },

  ready: sendFullState,

  refresh: sendFullState,

  async load(msg, userId) {
    if (addShown(userId, msg.chatId, msg)) await pushState(userId, msg.chatId);
  },

  async shelf_search(msg, userId) {
    const query = msg.query.toLowerCase();
    const entries = await listLmbEntries(msg.chatId, userId);
    const entryIds = entries.filter((e) => (e.raw.content || "").toLowerCase().includes(query)).map((e) => e.raw.id);
    send({ type: "shelf_matches", requestId: msg.requestId, entryIds }, userId);
  },

  async abort_busy(msg, userId) {
    const aborted = abortBusy(userId, msg.chatId, msg.kind);
    if (!aborted) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsNotInTheMiddleOf"));
    }
  },

  async watch_stream(msg, userId) {
    setStreamWatcher(userId, msg.chatId, msg.kind, msg.on);
  },
} satisfies Partial<MessageHandlers>;
