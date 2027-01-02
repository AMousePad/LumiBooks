import { readMessages } from "../host/messages";
import { type HigherTier, type SummaryTier, TIER_KINDS } from "../../shared/tiers";
import { type LMBProfile } from "../../shared/profile";
import { buildCoverage } from "./coverage";
import { isExcluded } from "../rules/messages";
import type { SummarizationResult } from "./summarizer";
import { listLmbEntries } from "../host/world-book";
import { commitArc, commitVolume } from "./bind";
import { commitChapter } from "./chapter";
import { clearLastFailure, recordFailure } from "./failures";
import { cb, failToast, nyaaToast } from "./feedback";
import { dropPendingPreview, findPendingPreview, previewSources } from "./previews";
import { changedSources, copyReplacement, entrySource, listTimelineEntries, messageSource } from "./sources";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const committingDrafts = new Set<string>();

export async function acceptPreview(
  chatId: string,
  draftId: string,
  profile: LMBProfile,
  userId: string,
): Promise<string | null> {
  const preview = findPendingPreview(userId, chatId, draftId);
  if (!preview) return null;
  const guardKey = `${userId}::${chatId}::${draftId}`;
  if (committingDrafts.has(guardKey)) return null;
  committingDrafts.add(guardKey);
  try {
    if (preview.kind === "chapter") {
      const messages = await readMessages(chatId);
      const acceptEntries = preview.replacesEntryId
        ? (await listLmbEntries(chatId, userId, true)).filter((e) => e.raw.id !== preview.replacesEntryId)
        : await listLmbEntries(chatId, userId, true);
      const coverage = await buildCoverage(chatId, userId, acceptEntries);
      const intent = new Set(preview.sourceMessageIds);
      const window = messages.filter((m) => intent.has(m.id) && !coverage.coveredBy.has(m.id) && !isExcluded(m));
      const sources = previewSources.get(preview);
      if (window.length !== preview.sourceMessageIds.length || !sources || window.some((m, i) => m.id !== preview.sourceMessageIds[i] || messageSource(m) !== sources[i])) {
        cb?.onToast(userId, "warn", changedSources().message);
        cb?.onStateChange(userId, chatId);
        return null;
      }
      const firstIdx = window[0]!.index_in_chat;
      const lastIdx = window[window.length - 1]!.index_in_chat;
      const fakeResult: SummarizationResult = {
        rawOutput: preview.content,
        title: preview.title,
        opener: "",
        content: preview.content,
        keywords: preview.keywords ?? [],
        shortComment: preview.shortComment,
        usagePromptTokens: preview.tokenCountInput,
        usageCompletionTokens: preview.tokenCountOutput,
        model: preview.model,
        connectionId: preview.connectionId,
        presetKey: preview.presetKey,
      };
      copyReplacement(preview, fakeResult);
      try {
        const entryId = await commitChapter(
          chatId, profile, userId, window, fakeResult,
          firstIdx, lastIdx, messages, true, preview.replacesEntryId,
        );
        dropPendingPreview(userId, chatId, draftId);
        clearLastFailure(userId, chatId);
        nyaaToast(userId, "success", false);
        cb?.onStateChange(userId, chatId);
        return entryId;
      } catch (err) {
        recordFailure(userId, chatId, "chapter", 0, err, { sourceMessageIds: preview.sourceMessageIds, replacesEntryId: preview.replacesEntryId }, "save");
        failToast(userId, "chapter", err);
        cb?.onStateChange(userId, chatId);
        return null;
      }
    }
    const targetTier = (TIER_KINDS.indexOf(preview.kind) + 1) as SummaryTier;
    const isVolume = targetTier >= 3;
    const entries = await listTimelineEntries(chatId, userId, true);
    const groupSelectionEntries = preview.replacesEntryId
      ? entries.filter((e) => e.raw.id !== preview.replacesEntryId)
      : entries;
    const coverage = await buildCoverage(chatId, userId, groupSelectionEntries);
    const wanted = new Set(preview.sourceChapterEntryIds ?? []);
    const sourceTier = targetTier - 1;
    const activeById = new Map(coverage.activeEntries.filter((e) => e.meta.tier === sourceTier).map((e) => [e.raw.id, e]));
    const selected = [...wanted].flatMap((id) => activeById.has(id) ? [activeById.get(id)!] : []);
    const sources = previewSources.get(preview);
    if (selected.length !== wanted.size || !sources || selected.some((e, i) => entrySource(e) !== sources[i])) {
      cb?.onToast(userId, "warn", changedSources().message);
      cb?.onStateChange(userId, chatId);
      return null;
    }
    const fakeResult: SummarizationResult = {
      rawOutput: preview.content,
      title: preview.title,
      opener: "",
      content: preview.content,
      keywords: preview.keywords ?? [],
      shortComment: preview.shortComment,
      usagePromptTokens: preview.tokenCountInput,
      usageCompletionTokens: preview.tokenCountOutput,
      model: preview.model,
      connectionId: preview.connectionId,
      presetKey: preview.presetKey,
    };
    copyReplacement(preview, fakeResult);
    try {
      const entryId = isVolume
        ? await commitVolume(
            chatId, userId, selected, fakeResult,
            preview.firstMsgIdx ?? 0, preview.lastMsgIdx ?? 0, preview.replacesEntryId, targetTier as HigherTier,
          )
        : await commitArc(
            chatId, userId, selected, fakeResult,
            preview.firstMsgIdx ?? 0, preview.lastMsgIdx ?? 0, preview.replacesEntryId,
          );
      dropPendingPreview(userId, chatId, draftId);
      clearLastFailure(userId, chatId);
      nyaaToast(userId, isVolume ? "volume_success" : "arc_success", false);
      cb?.onStateChange(userId, chatId);
      return entryId;
    } catch (err) {
      recordFailure(userId, chatId, preview.kind, 0, err, {
        sourceEntryIds: selected.map((e) => e.raw.id), replacesEntryId: preview.replacesEntryId,
      }, "save");
      failToast(userId, preview.kind, err);
      cb?.onStateChange(userId, chatId);
      return null;
    }
  } finally {
    committingDrafts.delete(guardKey);
  }
}
