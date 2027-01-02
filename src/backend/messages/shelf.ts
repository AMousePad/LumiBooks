import { readMessages } from "../host/messages";
import { isHidden } from "../rules/messages";
import { t as tr } from "../../i18n";
import { HIGHER_TIERS, type HigherTier, type SummaryTier, TIER_KINDS } from "../../shared/tiers";
import { summaryRuns } from "../rules/binding";
import { refreshCodexExclusions } from "../codex/store";
import { buildCoverage } from "../shelf/coverage";
import { countCompressibleEligible, selectedChapterRuns } from "../rules/window";
import { resyncVisibility, syncHiddenForCoveredMessages, unhideCoveredMessages } from "../shelf/visibility";
import { notify } from "../host/notify";
import { pushState } from "../panel/push";
import { detachRoot, rebaseRoot, rebuildRoot } from "../chat/rebase";
import { describeError, send, warn } from "../host/runtime";
import { chatPolicy } from "../chat/scope";
import { clearSummaryShelf, editSummaryEntry, removeSummaryEntry } from "../shelf/actions";
import { acceptPreview } from "../shelf/accept";
import { createArcFromChapters, createHigherFromEntries, createVolumeFromArcs } from "../shelf/bind";
import { getBusy } from "../shelf/busy";
import { createChapterAuto, createChapterFromRange } from "../shelf/chapter";
import { drainArcBacklog, drainChapterBacklog, drainGhostBacklog, drainHigherBacklog, maybeRunArcCheck, resumeSummaryBinding } from "../shelf/drain";
import { dryRunArc, dryRunChapter, dryRunVolume } from "../shelf/dry-run";
import { clearLastFailure, getLastFailure } from "../shelf/failures";
import { shortErrorText } from "../shelf/feedback";
import { extraContextActive, promoteGhostChapters, recordFreedGhostNumber } from "../shelf/ghosts";
import { dropPendingPreview, patchPendingPreview } from "../shelf/previews";
import { loadSettings } from "../host/storage";
import { ensureBookForChat, invalidateBookCache, listLmbEntries } from "../host/world-book";
import type { FrontendMessage, MessageHandlers } from "./types";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

/** Delete every LumiBooks-managed entry for a chat (roots and ghosts
 * included) and let its hidden messages back into the prompt. */
async function wipeBooksEntries(chatId: string, userId: string): Promise<number> {
  try {
    return await clearSummaryShelf(chatId, userId);
  } finally {
    // A partially cleared shelf still needs its newly uncovered messages back.
    await resyncVisibility(chatId, userId, (await chatPolicy(userId, chatId)).hideCovered);
  }
}

async function collectActiveChapterIds(chatId: string, userId: string): Promise<string[]> {
  const entries = await listLmbEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries);
  return summaryRuns(coverage.activeEntries, 1)[0]?.entries.map((e) => e.raw.id) ?? [];
}

export async function retryLastFailure(
  chatId: string,
  userId: string,
  profile: Parameters<typeof createChapterAuto>[1],
  settings: Parameters<typeof createChapterAuto>[2],
): Promise<void> {
  const last = getLastFailure(userId, chatId);
  if (last?.kind === "chapter" && last.sourceMessageIds) {
    await createChapterFromRange(chatId, last.sourceMessageIds, profile, settings, userId, { replacesEntryId: last.replacesEntryId });
    await maybeRunArcCheck(chatId, profile, settings, userId);
    return;
  }
  if (last && TIER_KINDS.indexOf(last.kind) >= 2) {
    const tier = (TIER_KINDS.indexOf(last.kind) + 1) as HigherTier;
    const coverage = await buildCoverage(chatId, userId);
    const ids = last.sourceEntryIds ?? summaryRuns(coverage.activeEntries, (tier - 1) as SummaryTier)[0]?.entries.map((e) => e.raw.id) ?? [];
    if (ids.length) await createHigherFromEntries(tier, chatId, ids, profile, settings, userId, { replacesEntryId: last.replacesEntryId });
    return;
  }
  if (last?.kind === "arc") {
    const ids = last.sourceEntryIds ?? await collectActiveChapterIds(chatId, userId);
    if (ids.length === 0) {
      clearLastFailure(userId, chatId);
      const msg = tr("backend.index.msg.memoriaHasNoChaptersLeftToRetry");
      await notify(userId, "warn", msg);
      return;
    }
    await createArcFromChapters(chatId, ids, profile, settings, userId, { replacesEntryId: last.replacesEntryId });
    return;
  }
  if (extraContextActive(profile)) {
    // A failed generation in extra mode was a ghost run: retrying through the
    // real-chapter path would gate on the injection lag and silently no-op.
    const made = await drainGhostBacklog(chatId, profile, settings, userId);
    if (made === 0) {
      await notify(userId, "info", tr("backend.index.retryLastFailure.nothingToRetryYetMemoriaWillCatch"));
    }
  } else {
    await createChapterAuto(chatId, profile, settings, userId);
  }
  await maybeRunArcCheck(chatId, profile, settings, userId);
}

async function createHigher(msg: FrontendMessage<"create_higher_from" | "create_higher_auto">, userId: string): Promise<void> {
  if (!HIGHER_TIERS.includes(msg.tier)) return;
  const cur = await loadSettings(userId);
  const { profile } = await chatPolicy(userId, msg.chatId, cur);
  if (!profile) return;
  if (msg.type === "create_higher_from") await createHigherFromEntries(msg.tier, msg.chatId, msg.entryIds, profile, cur, userId);
  else await drainHigherBacklog(msg.tier, msg.chatId, profile, cur, userId);
  await maybeRunArcCheck(msg.chatId, profile, cur, userId);
  await pushState(userId, msg.chatId);
}

async function removeEntry(msg: FrontendMessage<"delete_entry" | "release_entry">, userId: string): Promise<void> {
  const release = msg.type === "release_entry";
  const entry = await removeSummaryEntry(msg.chatId, msg.entryId, userId, release);
  if (!entry) {
    await notify(userId, "warn", tr("backend.index.messages.memoriaCanTFindThatEntry"));
    return;
  }
  if (entry.meta.ghost && typeof entry.meta.sceneNumber === "number") {
    recordFreedGhostNumber(userId, msg.chatId, entry.meta.msgIds, entry.meta.sceneNumber);
  }
  if (release) await notify(userId, "success", tr("backend.index.messages.memoriaReleasedTheEntryToYourLorebook"));
  await pushState(userId, msg.chatId);
}

export const shelfHandlers = {
  async create_chapter(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (getBusy(userId).some((b) => b.kind === "chapter" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyFilingAChapter"));
      return;
    }
    // A ghost already past the lag files here instead of waiting for the next reply.
    if (extraContextActive(profile) && await promoteGhostChapters(msg.chatId, profile, userId) > 0) {
      await maybeRunArcCheck(msg.chatId, profile, cur, userId);
      await pushState(userId, msg.chatId);
      return;
    }
    const chapterMessages = await readMessages(msg.chatId);
    // The gate must see the same coverage createChapterAuto will, ghosts
    // included, or the click silently no-ops without the toast below.
    const chapterCoverage = await buildCoverage(msg.chatId, userId, undefined, extraContextActive(profile));
    // A hand-pressed button files whatever sits behind the lag. Only the
    // lag reserve blocks it: the window is an automation cadence.
    if (countCompressibleEligible(chapterMessages, chapterCoverage, profile) === 0) {
      const staged = extraContextActive(profile)
        && countCompressibleEligible(chapterMessages, await buildCoverage(msg.chatId, userId), profile) > 0;
      await notify(userId, "info", staged
        ? tr("backend.pipeline.commitChapter.thoseMessagesAreAlreadyStagedAsA")
        : tr("backend.index.messages.yourStoryNeedsMoreMessagesForMe"));
      return;
    }
    await createChapterAuto(msg.chatId, profile, cur, userId, false, false, true);
    await maybeRunArcCheck(msg.chatId, profile, cur, userId);
    await pushState(userId, msg.chatId);
  },

  async create_chapter_range(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (getBusy(userId).some((b) => b.kind === "chapter" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyFilingAChapter"));
      return;
    }
    const rangeMessages = await readMessages(msg.chatId);
    const runs = selectedChapterRuns(rangeMessages, msg.messageIds);
    for (const run of runs) {
      await createChapterFromRange(msg.chatId, run, profile, cur, userId);
    }
    await maybeRunArcCheck(msg.chatId, profile, cur, userId);
    await pushState(userId, msg.chatId);
  },

  async create_all_chapters(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (getBusy(userId).some((b) => b.kind === "chapter" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyFilingAChapter"));
      return;
    }
    await drainChapterBacklog(msg.chatId, profile, cur, userId);
    await maybeRunArcCheck(msg.chatId, profile, cur, userId);
    await pushState(userId, msg.chatId);
  },

  async create_arc(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (getBusy(userId).some((b) => b.kind === "arc" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBindingAnArc"));
      return;
    }
    const ids = await collectActiveChapterIds(msg.chatId, userId);
    await createArcFromChapters(msg.chatId, ids, profile, cur, userId);
    await pushState(userId, msg.chatId);
  },

  async create_arc_from(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (getBusy(userId).some((b) => b.kind === "arc" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBindingAnArc"));
      return;
    }
    await createArcFromChapters(msg.chatId, msg.chapterEntryIds, profile, cur, userId);
    await pushState(userId, msg.chatId);
  },

  async create_all_arcs(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (getBusy(userId).some((b) => b.kind === "arc" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBindingAnArc"));
      return;
    }
    await drainArcBacklog(msg.chatId, profile, cur, userId);
    await pushState(userId, msg.chatId);
  },

  create_higher_from: createHigher,

  create_higher_auto: createHigher,

  async create_volume_from(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (getBusy(userId).some((b) => b.kind === "volume" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyPressingAVolume"));
      return;
    }
    await createVolumeFromArcs(msg.chatId, msg.arcEntryIds, profile, cur, userId);
    await pushState(userId, msg.chatId);
  },

  async retry_last_failure(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    await retryLastFailure(msg.chatId, userId, profile, cur);
    await pushState(userId, msg.chatId);
  },

  async promote_ghost(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!cur.enabled || !profile || !msg.entryId) return;
    if (!await promoteGhostChapters(msg.chatId, profile, userId, false, msg.entryId)) {
      await notify(userId, "warn", tr("updates.unpromotable"));
    }
    await pushState(userId, msg.chatId);
  },

  delete_entry: removeEntry,

  release_entry: removeEntry,

  async regenerate_entry(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    const entries = await listLmbEntries(msg.chatId, userId);
    const entry = entries.find((e) => e.raw.id === msg.entryId);
    if (!entry) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaCanTFindThatEntryTo"));
      return;
    }
    const tier = entry.meta.tier;
    const busyKind = TIER_KINDS[tier - 1]!;
    if (getBusy(userId).some((b) => b.kind === busyKind && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsAlreadyBusyWithA", { busyKind: busyKind }));
      return;
    }
    if (entry.meta.isRoot && tier === 1) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaCanTRegenerateInheritedChapters"));
      return;
    }
    if (entry.meta.ghost) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaCanTRegenerateAGhostChapter"));
      return;
    }
    const isArc = tier === 2;
    const isVolume = tier >= 3;
    const msgIds = entry.meta.msgIds.slice();
    const sourceIds = Array.isArray(entry.meta.sourceChapterEntryIds)
      ? entry.meta.sourceChapterEntryIds.slice()
      : [];
    if (isVolume && sourceIds.length === 0) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoArcSourcesToRegenerate"));
      return;
    }
    if (isArc && sourceIds.length === 0) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoChapterSourcesToRegenerate"));
      return;
    }
    if (!isArc && !isVolume && msgIds.length === 0) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoMessagesToRegenerateThis"));
      return;
    }
    if (!isArc && !isVolume) {
      const otherEntries = entries.filter((e) => e.raw.id !== msg.entryId);
      const otherCoverage = await buildCoverage(msg.chatId, userId, otherEntries);
      const blockingIds = entry.meta.msgIds.filter((id) => otherCoverage.coveredBy.has(id));
      if (blockingIds.length > 0) {
        const blockerEntryId = otherCoverage.coveredBy.get(blockingIds[0]!);
        const blocker = otherEntries.find((e) => e.raw.id === blockerEntryId);
        const blockerLabel = blocker?.meta.tier === 3 ? tr("backend.index.blockerLabel.aVolume") : blocker?.meta.tier === 2 ? tr("backend.index.blockerLabel.anArc") : tr("backend.index.blockerLabel.anotherEntry");
        await notify(userId, "warn", tr("backend.index.messages.theseMessagesAreBoundIntoReleaseOr", { blockerLabel: blockerLabel }));
        return;
      }
    }
    if (isVolume) {
      await createHigherFromEntries(tier as HigherTier, msg.chatId, sourceIds, profile, cur, userId, { replacesEntryId: msg.entryId });
    } else if (isArc) {
      await createArcFromChapters(msg.chatId, sourceIds, profile, cur, userId, { replacesEntryId: msg.entryId });
    } else {
      await createChapterFromRange(msg.chatId, msgIds, profile, cur, userId, { replacesEntryId: msg.entryId });
    }
    await pushState(userId, msg.chatId);
  },

  async update_entry(msg, userId) {
    await editSummaryEntry(msg.chatId, msg.entryId, msg.patch, userId);
    invalidateBookCache(userId, msg.chatId);
    await pushState(userId, msg.chatId);
  },

  async resync_hidden(msg, userId) {
    const messages = await readMessages(msg.chatId);
    const coverage = await buildCoverage(msg.chatId, userId);
    await syncHiddenForCoveredMessages(msg.chatId, messages, coverage, userId, true);
    await pushState(userId, msg.chatId);
  },

  async dry_run_chapter(msg, userId) {
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    try {
      const result = await dryRunChapter(msg.chatId, profile, cur, userId);
      send({ type: "dry_run_result", kind: "chapter", messages: result.messages, diagnostics: result.diagnostics }, userId);
    } catch (err) {
      const text = describeError(err);
      warn(`dry_run_chapter failed: ${text}`);
      await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
    }
  },

  async dry_run_arc(msg, userId) {
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    try {
      const result = await dryRunArc(msg.chatId, profile, cur, userId);
      send({ type: "dry_run_result", kind: "arc", messages: result.messages, diagnostics: result.diagnostics }, userId);
    } catch (err) {
      const text = describeError(err);
      warn(`dry_run_arc failed: ${text}`);
      await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
    }
  },

  async dry_run_volume(msg, userId) {
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    try {
      const tier = msg.tier ?? 3;
      if (!HIGHER_TIERS.includes(tier)) throw new Error("Invalid summary tier");
      const result = await dryRunVolume(msg.chatId, profile, cur, userId, tier);
      send({ type: "dry_run_result", kind: TIER_KINDS[tier - 1]!, messages: result.messages, diagnostics: result.diagnostics }, userId);
    } catch (err) {
      const text = describeError(err);
      warn(`dry_run_volume failed: ${text}`);
      await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
    }
  },

  async resync_visibility(msg, userId) {
    const { unhidden, hidden } = await resyncVisibility(msg.chatId, userId, (await chatPolicy(userId, msg.chatId)).hideCovered);
    const total = unhidden + hidden;
    const text = total === 0
      ? tr("backend.index.text.memoriaSShelfIsAlreadyAlignedNya")
      : tr("backend.index.text.memoriaResyncedMessageHiddenUnhidden", { total: total, hidden: hidden, unhidden: unhidden });
    await notify(userId, "info", text);
    await pushState(userId, msg.chatId);
  },

  async ensure_book(msg, userId) {
    await ensureBookForChat(msg.chatId, userId);
    await pushState(userId, msg.chatId);
  },

  async accept_preview(msg, userId) {
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    const accepted = await acceptPreview(msg.chatId, msg.draftId, profile, userId);
    if (accepted && cur.enabled) await resumeSummaryBinding(msg.chatId, userId);
    await pushState(userId, msg.chatId);
  },

  async discard_preview(msg, userId) {
    dropPendingPreview(userId, msg.chatId, msg.draftId);
    await pushState(userId, msg.chatId);
  },

  async edit_preview(msg, userId) {
    patchPendingPreview(userId, msg.chatId, msg.draftId, msg.patch);
  },

  async rebase_root(msg, userId) {
    if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
      return;
    }
    const result = await rebaseRoot(msg.chatId, msg.sourceChatId, userId);
    if (!result.ok) {
      const text = result.reason === "has_own"
        ? tr("backend.index.text.thisChatAlreadyHasMemoriesUseRebuild")
        : result.reason === "empty_source"
          ? tr("backend.index.text.thatChatHasNoMemoriesToInherit")
          : result.reason === "busy"
            ? tr("backend.index.text.memoriaIsAlreadyRebasingThisChat")
            : tr("backend.index.text.memoriaCanTRebaseAChatOnto");
      await notify(userId, "warn", text);
    } else {
      await notify(userId, "success", tr("backend.index.messages.memoriaSeededInheritedMemorBeforeTheGreeting", { count: result.count }));
      await resumeSummaryBinding(msg.chatId, userId);
    }
    await pushState(userId, msg.chatId);
  },

  async rebuild_root(msg, userId) {
    if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
      return;
    }
    const result = await rebuildRoot(msg.chatId, msg.sourceChatId, userId);
    if (!result.ok) {
      const text = result.reason === "empty_source"
        ? tr("backend.index.text.thatChatHasNoMemoriesToInherit")
        : result.reason === "busy"
          ? tr("backend.index.text.memoriaIsAlreadyRebuildingThisChat")
          : tr("backend.index.text.memoriaCanTRebuildAChatOnto");
      await notify(userId, "warn", text);
      await pushState(userId, msg.chatId);
      return;
    }
    await notify(userId, "success", tr("backend.index.messages.memoriaRebuiltOntoInheritedMemorAndIs", { count: result.count }));
    await pushState(userId, msg.chatId);
    const cur = await loadSettings(userId);
    const { profile, hideCovered } = await chatPolicy(userId, msg.chatId, cur);
    if (profile) {
      await drainChapterBacklog(msg.chatId, profile, cur, userId).catch((err) => warn(`rebuild re-summarize failed: ${describeError(err)}`));
      await maybeRunArcCheck(msg.chatId, profile, cur, userId).catch(() => {});
      await resyncVisibility(msg.chatId, userId, hideCovered).catch((err) => warn(`rebuild visibility resync failed: ${describeError(err)}`));
      await pushState(userId, msg.chatId);
    }
  },

  async set_message_excluded(msg, userId) {
    const ids = Array.isArray(msg.messageIds) ? msg.messageIds.filter((x): x is string => typeof x === "string") : [];
    if (ids.length === 0) return;
    const messages = await readMessages(msg.chatId);
    const byId = new Map(messages.map((m) => [m.id, m] as const));
    const coveredNow = msg.excluded ? (await buildCoverage(msg.chatId, userId)).coveredBy : null;
    const hideToUnhide: string[] = [];
    let failed = 0;
    for (const id of ids) {
      const m = byId.get(id);
      if (!m) { failed++; continue; }
      const cur = (m as { metadata?: Record<string, unknown> }).metadata;
      const next: Record<string, unknown> = cur && typeof cur === "object" ? { ...cur } : {};
      if (msg.excluded) {
        next["lmb_excluded"] = true;
        const hidden = isHidden(m);
        if (hidden && coveredNow?.has(id)) hideToUnhide.push(id);
      } else {
        delete next["lmb_excluded"];
      }
      await spindle.chat.updateMessage(msg.chatId, id, { metadata: next, skipChunkRebuild: true }).then(() => { m.metadata = next; }).catch((err) => {
        failed++;
        warn(`set_message_excluded: updateMessage failed for ${id}: ${describeError(err)}`);
      });
    }
    await refreshCodexExclusions(msg.chatId, userId, messages);
    if (hideToUnhide.length > 0) {
      await unhideCoveredMessages(msg.chatId, hideToUnhide, userId);
    }
    if (!msg.excluded) {
      if ((await chatPolicy(userId, msg.chatId)).hideCovered) {
        const fresh = await readMessages(msg.chatId);
        const coverage = await buildCoverage(msg.chatId, userId);
        const idSet = new Set(ids);
        const reincluded = fresh.filter((m) => idSet.has(m.id) && coverage.coveredBy.has(m.id));
        if (reincluded.length > 0) {
          await syncHiddenForCoveredMessages(msg.chatId, reincluded, coverage, userId, true);
        }
      }
    }
    const changed = ids.length - failed;
    if (failed) await notify(userId, "error", tr("backend.exclusion.failed", { count: failed }));
    if (changed) await notify(userId, "info", msg.excluded
      ? tr("backend.index.messages.memoriaWillLeaveMessageUntouched", { length: changed })
      : tr("backend.index.messages.memoriaWillCompressMessageAgain", { length: changed }));
    await pushState(userId, msg.chatId);
  },

  async wipe_books(msg, userId) {
    if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
      return;
    }
    const removed = await wipeBooksEntries(msg.chatId, userId);
    await notify(userId, removed > 0 ? "success" : "info",
      removed > 0
        ? tr("backend.index.messages.memoriaClearedEntrFromTheShelf", { removed: removed })
        : tr("backend.index.messages.theShelfIsAlreadyEmpty"));
    await pushState(userId, msg.chatId);
  },

  async rebuild_books(msg, userId) {
    if (getBusy(userId).some((b) => b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsBusyWaitForHerTo"));
      return;
    }
    const cur = await loadSettings(userId);
    const { profile, hideCovered } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    const removed = await wipeBooksEntries(msg.chatId, userId);
    await notify(userId, "info", tr("backend.index.messages.memoriaClearedEntrAndIsReSummarizing", { removed: removed }));
    await pushState(userId, msg.chatId);
    await drainChapterBacklog(msg.chatId, profile, cur, userId).catch((err) => warn(`rebuild books re-summarize failed: ${describeError(err)}`));
    await maybeRunArcCheck(msg.chatId, profile, cur, userId).catch(() => {});
    await resyncVisibility(msg.chatId, userId, hideCovered).catch((err) => notify(userId, "error", tr("backend.filingCheck.failed", { error: shortErrorText(err) })));
    await pushState(userId, msg.chatId);
  },

  async detach_root(msg, userId) {
    const removed = await detachRoot(msg.chatId, userId);
    const text = removed === 0
      ? tr("backend.index.text.thisChatHasNoInheritedMemoriesTo")
      : tr("backend.index.text.memoriaDetachedInheritedMemor", { removed: removed });
    await notify(userId, "info", text);
    await pushState(userId, msg.chatId);
  },
} satisfies Partial<MessageHandlers>;
