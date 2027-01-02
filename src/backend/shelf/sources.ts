import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import type { SummaryTier } from "../../shared/tiers";
import { msgSig } from "../codex/store";
import { buildCoverage } from "./coverage";
import { type ChatMessage } from "../rules/messages";
import { withLiveMessageRanges } from "../rules/coverage";
import type { SummarizationResult } from "./summarizer";
import { listLmbEntries } from "../host/world-book";
import { type LMBEntry } from "../types";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export type ChatMessageDTO = ChatMessage;
export const replacementSources = new WeakMap<object, string>();
export const changedSources = () => Object.assign(new Error(tr("backend.pipeline.changedSources.summarySourcesChangedDiscardThisResultAnd")), { name: "SummarySourcesChangedError" });
export const messageSource = (m: ChatMessageDTO) => msgSig(m.role, m.content || "");
export const entrySource = (e: LMBEntry) => msgSig("summary", JSON.stringify([e.raw.content, e.meta.tier, e.meta.msgIds, e.meta.sourceChapterEntryIds, e.meta.isRoot]));
const replacementSource = (e: LMBEntry) => msgSig("replacement", JSON.stringify([entrySource(e), e.raw.comment, e.raw.key]));
export async function captureReplacement(chatId: string, userId: string, entryId: string | undefined, sourceIds: string[]): Promise<string | undefined> {
  if (!entryId) return;
  const entry = (await listLmbEntries(chatId, userId, true)).find((e) => e.raw.id === entryId);
  if (!entry) throw changedSources();
  const expected = new Set(entry.meta.tier === 1 ? entry.meta.msgIds : entry.meta.sourceChapterEntryIds ?? []);
  if (expected.size !== new Set(sourceIds).size || sourceIds.some((id) => !expected.has(id))) throw changedSources();
  return replacementSource(entry);
}
export function copyReplacement(from: object, to: object): void {
  const source = replacementSources.get(from);
  if (source) replacementSources.set(to, source);
}
export async function assertReplacementActive(entries: LMBEntry[], replacesEntryId: string | undefined, chatId: string, userId: string, result: SummarizationResult): Promise<void> {
  if (!replacesEntryId) return;
  const coverage = await buildCoverage(chatId, userId, entries);
  // Removing the target before traversing coverage would disconnect its
  // descendants from a higher summary that consumed it during generation.
  const target = coverage.activeEntries.find((e) => e.raw.id === replacesEntryId);
  if (!target || replacementSources.get(result) !== replacementSource(target)) throw changedSources();
}

/** Binding uses live ranges too, so old offset-based entries and newly filed
 * host-indexed entries stay in story order without rewriting existing books. */
export async function listTimelineEntries(chatId: string, userId: string, fresh = false): Promise<LMBEntry[]> {
  const [entries, messages] = await Promise.all([
    listLmbEntries(chatId, userId, fresh), readMessages(chatId),
  ]);
  return withLiveMessageRanges(entries, messages);
}

export async function nextSceneNumber(chatId: string, tier: SummaryTier, userId: string): Promise<number> {
  const entries = await listLmbEntries(chatId, userId).catch(() => [] as LMBEntry[]);
  let max = 0;
  for (const e of entries) {
    if (e.meta.tier !== tier) continue;
    if (e.meta.isRoot) continue;
    const n = e.meta.sceneNumber;
    if (typeof n === "number" && n > max) max = n;
  }
  return max + 1;
}

export function deriveTitle(result: SummarizationResult, firstMsg: number, lastMsg: number): string {
  if (result.title && result.title.trim()) return tr("backend.pipeline.deriveTitle.msgs", { trim: result.title.trim(), firstMsg: firstMsg, lastMsg: lastMsg });
  const firstLine = (result.content.split(/\n+/, 1)[0] || "").trim();
  const firstSentence = firstLine.split(/(?<=[.!?])\s/, 1)[0] || firstLine;
  const trimmed = firstSentence.slice(0, 60).trim();
  if (trimmed) return tr("backend.pipeline.deriveTitle.msgs2", { trimmed: trimmed, choice: (trimmed.length === 60) ? "yes" : "no", firstMsg: firstMsg, lastMsg: lastMsg });
  return tr("backend.pipeline.deriveTitle.compressedMsgs", { firstMsg: firstMsg, lastMsg: lastMsg });
}
