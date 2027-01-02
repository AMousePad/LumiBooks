import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import type { SpindleAPI } from "lumiverse-spindle-types";
import { normalizeBreakdown, type PromptBreakdownRequest, type PromptBreakdownResult } from "../../shared/prompt-breakdown";

// Contract from the pending Lumiverse Spindle API PR; replace when SDK typings ship.
type GenerateAPI = SpindleAPI["generate"] & {
  getBreakdown(messageId: string, userId?: string): Promise<Record<string, unknown> | null>;
};
declare const spindle: SpindleAPI;

export async function loadPromptBreakdown(request: PromptBreakdownRequest, userId: string): Promise<PromptBreakdownResult> {
  const generate = spindle.generate as GenerateAPI;
  if (typeof generate.getBreakdown !== "function") {
    throw new Error(tr("backend.promptBreakdown.loadPromptBreakdown.thePromptPanelRequiresALumiverseUpdate"));
  }
  if (request.mode === "auto") {
    const recent = (await readMessages(request.chatId, { tail: 15 })).slice(-15).reverse();
    for (const message of recent) {
      const saved = await generate.getBreakdown(message.id, userId);
      if (!saved) continue;
      const d = normalizeBreakdown(saved as unknown as Record<string, unknown>, typeof saved.chatHistoryTokens === "number" ? saved.chatHistoryTokens : 0);
      if (d) return { d, source: "fire" };
    }
  }
  const preview = await generate.dryRun({ chatId: request.chatId }, userId) as Awaited<ReturnType<GenerateAPI["dryRun"]>> & {
    chatHistoryTokens?: number;
    contextClipStats?: { maxContext: number };
  };
  const d = normalizeBreakdown({
    entries: preview.tokenCount?.breakdown ?? [],
    totalTokens: preview.tokenCount?.total_tokens,
    maxContext: preview.contextClipStats?.maxContext ?? 0,
    model: preview.model,
  }, preview.chatHistoryTokens ?? 0);
  if (!d || d.entries.length === 0) throw new Error(tr("backend.promptBreakdown.loadPromptBreakdown.dryRunReturnedNoBreakdown"));
  return { d, source: "dry" };
}
