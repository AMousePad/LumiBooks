import { t as tr } from "../../i18n";
import { type SummaryKind, TIER_KINDS, TIER_NAMES } from "../../shared/tiers";
import type { PendingPreview } from "../../shared/wire";
import { recordDiagnostic } from "../host/diagnostics";
import type { SummarizationResult } from "./summarizer";
import type { LMBEntry } from "../types";
import { capMap, chatKey } from "./busy";
import { type ChatMessageDTO, copyReplacement, entrySource, messageSource } from "./sources";

const previewsByChat = new Map<string, PendingPreview[]>();
// Source fingerprints stay backend-only and expire with their in-memory draft.
export const previewSources = new WeakMap<PendingPreview, string[]>();
const PREVIEW_MAP_CAP = 500;

export function getPendingPreviews(userId: string, chatId: string): PendingPreview[] {
  return (previewsByChat.get(chatKey(userId, chatId)) ?? []).slice();
}

export function findPendingPreview(userId: string, chatId: string, draftId: string): PendingPreview | null {
  return (previewsByChat.get(chatKey(userId, chatId)) ?? []).find((p) => p.draftId === draftId) ?? null;
}

export function dropPendingPreview(userId: string, chatId: string, draftId: string): void {
  void recordDiagnostic(userId, { event: "preview", chatId, entryId: draftId, outcome: "removed" });
  const list = previewsByChat.get(chatKey(userId, chatId)) ?? [];
  previewsByChat.set(chatKey(userId, chatId), list.filter((p) => p.draftId !== draftId));
}

export function patchPendingPreview(
  userId: string,
  chatId: string,
  draftId: string,
  patch: { title?: string; content?: string },
): void {
  const key = chatKey(userId, chatId);
  const list = previewsByChat.get(key) ?? [];
  const idx = list.findIndex((p) => p.draftId === draftId);
  if (idx === -1) return;
  const old = list[idx]!;
  list[idx] = {
    ...old,
    title: patch.title !== undefined ? patch.title : old.title,
    content: patch.content !== undefined ? patch.content : old.content,
  };
  const sources = previewSources.get(old);
  if (sources) previewSources.set(list[idx]!, sources);
  copyReplacement(old, list[idx]!);
  previewsByChat.set(key, list);
}

export function pushPreview(userId: string, chatId: string, preview: PendingPreview): void {
  void recordDiagnostic(userId, { event: "preview", chatId, entryId: preview.draftId, replacesEntryId: preview.replacesEntryId, mode: preview.kind, outcome: "created", numbers: { sourceCount: preview.sourceMessageIds.length, first: preview.firstMsgIdx, last: preview.lastMsgIdx } });
  const key = chatKey(userId, chatId);
  const existing = previewsByChat.get(key);
  if (existing) {
    previewsByChat.delete(key);
    existing.push(preview);
    previewsByChat.set(key, existing);
  } else {
    previewsByChat.set(key, [preview]);
  }
  capMap(previewsByChat, PREVIEW_MAP_CAP);
}

export function makePreview(
  kind: "chapter" | "arc",
  chatId: string,
  window: ChatMessageDTO[],
  result: SummarizationResult,
  firstIdx: number,
  lastIdx: number,
  replacesEntryId?: string,
): PendingPreview {
  void chatId;
  const preview: PendingPreview = {
    kind,
    draftId: `draft_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    title: result.title || tr("backend.pipeline.preview.chapterMsgs", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 }),
    content: result.content,
    shortComment: result.shortComment,
    keywords: result.keywords ?? [],
    sourceMessageIds: window.map((m) => m.id),
    model: result.model,
    connectionId: result.connectionId,
    tokenCountInput: result.usagePromptTokens || 0,
    tokenCountOutput: result.usageCompletionTokens || 0,
    firstMsgIdx: firstIdx,
    lastMsgIdx: lastIdx,
    presetKey: result.presetKey,
    replacesEntryId,
  };
  previewSources.set(preview, window.map(messageSource));
  copyReplacement(result, preview);
  return preview;
}

export function makeGroupPreview(
  kind: Exclude<SummaryKind, "chapter">,
  selected: LMBEntry[],
  result: SummarizationResult,
  firstIdx: number,
  lastIdx: number,
  replacesEntryId?: string,
): PendingPreview {
  const preview: PendingPreview = {
    kind,
    draftId: `draft_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    title: result.title || tr("backend.pipeline.preview.msgs", { indexOf: TIER_NAMES[TIER_KINDS.indexOf(kind)], firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1 }),
    content: result.content,
    shortComment: result.shortComment,
    keywords: result.keywords ?? [],
    sourceMessageIds: selected.flatMap((c) => c.meta.msgIds),
    sourceChapterEntryIds: selected.map((c) => c.raw.id),
    model: result.model,
    connectionId: result.connectionId,
    tokenCountInput: result.usagePromptTokens || 0,
    tokenCountOutput: result.usageCompletionTokens || 0,
    firstMsgIdx: firstIdx,
    lastMsgIdx: lastIdx,
    presetKey: result.presetKey,
    replacesEntryId,
  };
  previewSources.set(preview, selected.map(entrySource));
  copyReplacement(result, preview);
  return preview;
}
