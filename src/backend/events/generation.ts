import { t as tr } from "../../i18n";
import { activateRpc } from "../accounts";
import { filing, syncChatEntrySettings } from "../automation/filing";
import { contextIsFull, type ContextStats, releaseContextRelief, relieveContext, rememberContextStats, takeContextStats } from "../chat/context-relief";
import { diagnosticErrorReason, recordDiagnostic } from "../host/diagnostics";
import { notify } from "../host/notify";
import { pushState } from "../panel/push";
import { describeError, warn } from "../host/runtime";
import { shortErrorText } from "../shelf/feedback";
import { loadSettings } from "../host/storage";
import { scheduleStatusRefresh } from "./chat";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const onHostEvent = spindle.on as unknown as (event: string, handler: (payload: unknown) => void) => void;

async function updateContextRelief(userId: string, chatId: string, stats: ContextStats | undefined, promptTokens: number | undefined): Promise<void> {
  try {
    if (!(await loadSettings(userId)).enabled) return;
    await releaseContextRelief(userId, stats?.maxContext);
    if (!contextIsFull(stats, promptTokens)) return;
    if (!await relieveContext(userId, (text) => void notify(userId, "warn", text), stats?.maxContext ?? null)) return;
    await syncChatEntrySettings(userId, chatId);
    await pushState(userId, chatId);
  } catch (err) {
    warn(`context relief failed: ${describeError(err)}`);
    void recordDiagnostic(userId, { event: "automation", chatId, step: "relief", outcome: "failed", reason: diagnosticErrorReason(err) });
    void notify(userId, "error", tr("backend.contextRelief.failed", { error: shortErrorText(err) }));
  }
}

export function registerGenerationEvents(): void {
  spindle.on("GENERATION_STARTED", (payload: unknown, user?: string) => {
    activateRpc(user);
    const chatId = (payload as { chatId?: string } | null)?.chatId;
    if (user && chatId) void recordDiagnostic(user, { event: "generation", chatId, outcome: "started" });
  });

  onHostEvent("GENERATION_IN_PROGRESS", (payload) => {
    const p = payload as { generationId?: string; contextClipStats?: ContextStats };
    rememberContextStats(p?.generationId, p?.contextClipStats);
  });

  spindle.on("GENERATION_STOPPED", (payload: { generationId?: string; chatId?: string }, userId?: string) => {
    activateRpc(userId);
    takeContextStats(payload?.generationId);
    if (!userId || !payload?.chatId) return;
    void recordDiagnostic(userId, { event: "generation", chatId: payload.chatId, outcome: "stopped" });
    void filing.check(userId, payload.chatId);
  });

  spindle.on("GENERATION_ENDED", async (payload: unknown, userId?: string) => {
    activateRpc(userId);
    const p = payload as { chatId?: string; error?: string; generationId?: string; messageId?: string; usage?: { prompt_tokens?: number } };
    const contextStats = takeContextStats(p?.generationId);
    if (!p?.chatId || !userId) return;
    void recordDiagnostic(userId, { event: "generation", chatId: p.chatId, outcome: p.error ? "failed" : "finished", flags: { saved: !!p.messageId } });
    if (!p.error) await updateContextRelief(userId, p.chatId, contextStats, p.usage?.prompt_tokens);
    scheduleStatusRefresh(userId, p.chatId);
    await filing.check(userId, p.chatId);
    if (!p.error) await filing.codex(userId, p.chatId);
  });
}
