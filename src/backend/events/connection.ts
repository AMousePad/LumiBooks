import { invalidateCodexTokenCounts } from "../codex/cache";
import { pushState } from "../panel/push";
import { invalidateRegexCache } from "../host/regex";
import { describeError, warn } from "../host/runtime";
import { mutateSettings } from "../host/storage";
import { invalidateConnectionsCache } from "../shelf/summarizer";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export async function forgetRegexScripts(userId: string, ids: Set<string>): Promise<void> {
  if (!ids.size) return;
  const keep = (id: string) => !ids.has(id);
  await mutateSettings(userId, cur => ({ ...cur, profiles: cur.profiles.map(p => ({
    ...p, regexOutgoingScriptIds: p.regexOutgoingScriptIds.filter(keep),
    regexIncomingScriptIds: p.regexIncomingScriptIds.filter(keep),
  })) }));
  await pushState(userId);
}

export function registerConnectionEvents(): void {
  spindle.on("REGEX_SCRIPT_CHANGED", (_payload: unknown, hostUserId?: string) => {
    if (hostUserId) invalidateRegexCache(hostUserId);
  });

  spindle.on("REGEX_SCRIPT_DELETED", async (payload: unknown, hostUserId?: string) => {
    if (!hostUserId) return;
    invalidateRegexCache(hostUserId);
    const id = (payload as { id?: unknown })?.id;
    if (typeof id === "string") await forgetRegexScripts(hostUserId, new Set([id]))
      .catch(err => warn("Regex cleanup failed " + describeError(err)));
  });

  spindle.on("CONNECTION_PROFILE_LOADED", (_payload: unknown, hostUserId?: string) => {
    if (hostUserId) {
      invalidateConnectionsCache(hostUserId);
      invalidateCodexTokenCounts(hostUserId);
    }
  });

  spindle.on("MAIN_API_CHANGED", (_payload: unknown, hostUserId?: string) => {
    if (hostUserId) {
      invalidateConnectionsCache(hostUserId);
      invalidateCodexTokenCounts(hostUserId);
    }
  });
}
