import { AsyncLocalStorage } from "node:async_hooks";
import { invalidateCodexInjectionCache } from "./codex/cache";
import { registerLumiAgentCodex } from "./lumiagent/bridge";
import { registerHookEndpoints } from "./host/hooks";
import { pushState } from "./panel/push";
import { describeError, warn } from "./host/runtime";
import { loadSettings } from "./host/storage";

const rpcAccounts = new Set<string>();
export function activateRpc(account?: string) {
  if (!account || rpcAccounts.has(account)) return;
  registerHookEndpoints(account);
  // The state push can outlive the delegated Codex write.
  registerLumiAgentCodex(AsyncLocalStorage.bind((_userId: string, chatId: string) => {
    invalidateCodexInjectionCache(chatId);
    void pushState(account, chatId);
  }), account);
  rpcAccounts.add(account);
  void loadSettings(account).catch(err => warn(`cache mode initialization failed: ${describeError(err)}`));
}
