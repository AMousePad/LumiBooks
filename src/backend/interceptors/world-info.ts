import { CODEX_ENTRY_EXTENSION_KEY, EXTENSION_KEY } from "../../shared/entry-meta";
import { activateRpc } from "../accounts";
import { codexActivationCuts, readEntryMeta } from "../codex/sync";
import { effectiveProfile, ensureLessons } from "../host/lessons";
import { warnOnNewCodexCuts } from "../codex/cut-notice";
import { describeError, warn } from "../host/runtime";
import { chatScope } from "../chat/scope";
import { loadSettings } from "../host/storage";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

/** Host kills the world-info handler at 10s and discards the whole vote. */
const CODEX_GATE_TIMEOUT_MS = 9000;

export function registerWorldInfo(): void {
  spindle.registerWorldInfoInterceptor(async (ctx) => {
    const lmbIds: string[] = [];
    const disabledIds: string[] = [];
    const codexIds: string[] = [];
    for (const entry of ctx.entries) {
      const ext = entry.extensions as Record<string, unknown> | undefined;
      if (!ext) continue;
      if (ext[EXTENSION_KEY]) {
        lmbIds.push(entry.id);
        disabledIds.push(entry.id);
      }
      else if (ext[CODEX_ENTRY_EXTENSION_KEY]) {
        if (readEntryMeta(entry)?.retired) disabledIds.push(entry.id);
        else codexIds.push(entry.id);
      }
    }
    if (codexIds.length > 0) {
      const userId = ctx.userId;
      activateRpc(userId);
      if (userId) {
        let gateTimer: ReturnType<typeof setTimeout> | undefined;
        const gate = (async (): Promise<{ off: boolean; cut: string[] }> => {
          const settings = await loadSettings(userId);
          const rawProfile = settings.profiles.find((p) => p.id === settings.activeProfileId) ?? null;
          const scope = await chatScope(userId, ctx.chatId, settings);
          const profile = rawProfile ? effectiveProfile({ ...rawProfile, codexEnabled: scope.codex }, await ensureLessons(userId)) : null;
          if (!settings.enabled || !profile || !profile.codexEnabled) return { off: true, cut: [] };
          return { off: false, cut: codexActivationCuts(ctx.entries, ctx.messages, (ctx as { activationSettings?: { globalScanDepth: number | null } }).activationSettings?.globalScanDepth ?? null, profile) };
        })();
        gate.catch(() => {});
        const deadline = new Promise<"timeout">((resolve) => {
          gateTimer = setTimeout(() => resolve("timeout"), CODEX_GATE_TIMEOUT_MS);
        });
        try {
          const off = await Promise.race([gate, deadline]);
          if (off === "timeout") {
            warn("world-info codex gate timed out, leaving codex entries active this turn");
          } else if (off.off) {
            disabledIds.push(...codexIds);
          } else {
            disabledIds.push(...off.cut);
            if (off.cut.length) {
              const cutIds = new Set(off.cut);
              const records = ctx.entries.flatMap(entry => {
                const meta = cutIds.has(entry.id) ? readEntryMeta(entry) : null;
                return meta ? [meta.record] : [];
              });
              warnOnNewCodexCuts(userId, ctx.chatId, records);
            }
          }
        } catch (err) {
          warn(`world-info codex gate failed, leaving codex entries active: ${describeError(err)}`);
        } finally {
          if (gateTimer) clearTimeout(gateTimer);
        }
      }
    }
    if (disabledIds.length === 0) return undefined;
    const contracts = (spindle as unknown as {
      contracts?: Readonly<Record<string, number>>;
    }).contracts;
    return {
      disabled: disabledIds,
      ...(lmbIds.length > 0 && (contracts?.["worldInfoActivationCapture"] ?? 0) >= 1
        ? { captured: lmbIds }
        : {}),
    };
  }, 90);
}
