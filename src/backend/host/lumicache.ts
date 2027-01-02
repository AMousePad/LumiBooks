import { describeError } from "./runtime";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const LUMICACHE_STATUS = "lumicache.status";

const checkedAccounts = new Set<string>();

// Retry during initial discovery or explicit enablement. Routine refreshes read once.
export async function lumiCacheAvailable(refreshUser?: string): Promise<boolean> {
  const retry = !refreshUser || !checkedAccounts.has(refreshUser);
  if (refreshUser) checkedAccounts.add(refreshUser);
  for (let attempt = 0; ; attempt++) {
    try {
      await spindle.rpcPool.read(LUMICACHE_STATUS);
      return true;
    } catch (err) {
      if (!describeError(err).includes('Shared RPC endpoint "lumicache.status" is not registered')) throw err;
      if (!retry || attempt === 3) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}
