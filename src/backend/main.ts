import { warnOnNewCodexCuts } from "./codex/cut-notice";
import { registerCodexCallbacks } from "./codex/callbacks";
import { registerCodexCutWarning } from "./codex/sync";
import { registerChatEvents } from "./events/chat";
import { registerConnectionEvents } from "./events/connection";
import { registerGenerationEvents } from "./events/generation";
import { registerLorebookEvents } from "./events/lorebook";
import { registerForkAnomalyCallback } from "./chat/fork";
import { notify } from "./host/notify";
import { registerInjectionAnomalyCallback } from "./interceptors/injection";
import { registerPrompt } from "./interceptors/prompt";
import { registerWorldInfo } from "./interceptors/world-info";
import { registerLessonsAnomalyCallback } from "./host/lessons";
import { registerMessages } from "./messages/router";
import { pushState } from "./panel/push";
import { info, send } from "./host/runtime";
import { registerPipelineCallbacks } from "./shelf/feedback";
import { loadSettings } from "./host/storage";
import { registerBookAnomalyCallback } from "./host/world-book";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

if (!spindle.host?.capabilities["account-scoped-rpc-pool-v1"]) throw new Error("LumiBooks requires account-scoped Shared RPC. Update Lumiverse.");

registerPipelineCallbacks({
  onBusyChange(userId, entries) {
    send({ type: "busy", entries }, userId);
  },
  onToast(userId, tone, text, automation) {
    void notify(userId, tone, text, automation === true);
  },
  onStateChange(userId, chatId) {
    void pushState(userId, chatId);
  },
  onStreamText(userId, chatId, kind, chunk) {
    send({ type: "stream_text", chatId, kind, ...chunk }, userId);
  },
});

registerCodexCallbacks({
  onToast(userId, tone, text, automation) {
    void notify(userId, tone, text, automation === true);
  },
  onStateChange(userId, chatId) {
    void pushState(userId, chatId);
  },
  onToolsHint(userId, chatId) {
    void (async () => {
      const settings = await loadSettings(userId).catch(() => null);
      if (settings?.suppressToolCallingPrompt) return;
      send({ type: "codex_tools_hint", chatId }, userId);
    })();
  },
});

registerCodexCutWarning(warnOnNewCodexCuts);

registerBookAnomalyCallback((userId, tone, text) => {
  void notify(userId, tone, text);
});

registerInjectionAnomalyCallback((userId, text) => {
  void notify(userId, "error", text);
});

registerLessonsAnomalyCallback((userId, text) => {
  void notify(userId, "error", text);
});

registerForkAnomalyCallback((userId, text) => {
  void notify(userId, "error", text);
});

registerWorldInfo();
registerPrompt();
registerChatEvents();
registerGenerationEvents();
registerLorebookEvents();
registerConnectionEvents();
registerMessages();
info("LumiBooks loaded.");
