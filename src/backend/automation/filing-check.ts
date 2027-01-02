import { t as tr } from "../../i18n";
import { runCacheFriendlyWindow } from "./cache-window";
import { maybeRunCodex } from "../codex/run";
import { diagnosticErrorReason, recordDiagnostic, type DiagnosticInput } from "../host/diagnostics";
import { maybeRunPipeline } from "../shelf/drain";
import { shortErrorText } from "../shelf/feedback";
import { describeError, ensureUserFolders, warn } from "../host/runtime";
import { chatPolicy } from "../chat/scope";
import { onSlowCommit } from "../host/commit-lock";
import { reassertChatBinding } from "../host/world-book";

export interface FilingDeps {
  notify(userId: string, tone: "warn" | "error", text: string): void;
  syncEntrySettings(userId: string, chatId: string): Promise<void>;
}

/** One check per chat at a time. A request during a running check repeats it, because the messages may have changed. */
export function createCheckQueue(run: (userId: string, chatId: string) => Promise<boolean>, onQueued: (userId: string, chatId: string) => void) {
  const active = new Map<string, { again: boolean; settles: boolean; done: Promise<void> }>();
  const settled = new Set<string>();
  const keyOf = (userId: string, chatId: string) => JSON.stringify([userId, chatId]);
  return {
    /** `settles` marks the turn as covered, so the next user message does not repeat the check. */
    check(userId: string, chatId: string, settles = true): Promise<void> {
      const key = keyOf(userId, chatId);
      const current = active.get(key);
      if (current) {
        current.again = true;
        current.settles ||= settles;
        onQueued(userId, chatId);
        return current.done;
      }
      const entry = { again: false, settles, done: Promise.resolve() };
      active.set(key, entry);
      entry.done = (async () => {
        try {
          let ok: boolean;
          do {
            entry.again = false;
            ok = await run(userId, chatId);
          } while (entry.again);
          if (ok && entry.settles) settled.add(key);
        } finally {
          active.delete(key);
        }
      })();
      return entry.done;
    },
    /** True when the turn before this message never had a completed check. */
    newTurn: (userId: string, chatId: string): boolean => !settled.delete(keyOf(userId, chatId)),
  };
}

export function createFilingCheck(deps: FilingDeps) {
  const log = (userId: string, chatId: string, outcome: DiagnosticInput["outcome"], extra: Partial<DiagnosticInput> = {}) =>
    void recordDiagnostic(userId, { event: "automation", chatId, outcome, ...extra });
  const fail = (userId: string, chatId: string, step: DiagnosticInput["step"], err: unknown) => {
    warn(`filing check ${step} failed: ${describeError(err)}`);
    log(userId, chatId, "failed", { step, reason: diagnosticErrorReason(err) });
    deps.notify(userId, "error", tr("backend.filingCheck.failed", { error: shortErrorText(err) }));
  };
  onSlowCommit((userId, chatId) => log(userId, chatId, "pending", { step: "lock", reason: "busy" }));

  const queue = createCheckQueue(async (userId, chatId) => {
    const startedAt = Date.now();
    let ok = true;
    const failed = (step: DiagnosticInput["step"]) => (err: unknown) => { ok = false; fail(userId, chatId, step, err); };
    try {
      await ensureUserFolders(userId).catch(failed("folders"));
      const { settings, profile, books } = await chatPolicy(userId, chatId);
      if (!settings.enabled) { log(userId, chatId, "skipped", { reason: "disabled" }); return ok; }
      if (!profile) { log(userId, chatId, "skipped", { reason: "profile" }); return ok; }
      log(userId, chatId, "started", { flags: { books, codex: profile.codexEnabled, cacheFriendly: settings.cacheFriendly,
        extraContext: profile.codexEnabled && profile.codexExtraContext, automation: profile.autoCreate } });
      if (!books) log(userId, chatId, "skipped", { step: "chapters", reason: "scope" });
      else {
        await reassertChatBinding(chatId, userId).catch(failed("binding"));
        await deps.syncEntrySettings(userId, chatId);
        if (settings.cacheFriendly) {
          await runCacheFriendlyWindow(chatId, profile, settings, userId, (tone, text) => deps.notify(userId, tone, text)).catch(failed("cache_window"));
        } else {
          await maybeRunPipeline(chatId, profile, settings, userId, failed).catch(failed("chapters"));
        }
      }
    } catch (err) {
      failed("settings")(err);
    }
    log(userId, chatId, "finished", { numbers: { durationMs: Date.now() - startedAt } });
    return ok;
  }, (userId, chatId) => log(userId, chatId, "pending", { reason: "busy" }));

  return {
    check: queue.check,
    newTurn: queue.newTurn,
    /** Cache Friendly mode runs the Codex inside its own window. */
    async codex(userId: string, chatId: string): Promise<void> {
      try {
        const { settings, profile, books } = await chatPolicy(userId, chatId);
        if (!settings.enabled || !profile?.codexEnabled || (settings.cacheFriendly && books)) return;
        await maybeRunCodex(chatId, profile, settings, userId);
      } catch (err) {
        fail(userId, chatId, "codex", err);
      }
    },
  };
}
