import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import { buildArcHeader, buildChapterHeader, type HigherTier, type SummaryTier, TIER_NAMES, tierHeader } from "../../shared/tiers";
import { type LMBProfile } from "../../shared/profile";
import { type LMBSettings } from "../../shared/settings";
import { summaryRuns } from "../rules/binding";
import { buildCoverage } from "./coverage";
import { selectUncoveredChapterWindow } from "../rules/window";
import { assembleArcPrompt, assembleChapterPrompt, assembleVolumePrompt, type DryRunAssembly } from "./summarizer";
import { listLmbEntries } from "../host/world-book";
import { selectPreviousChapters } from "./chapter";
import { extraContextActive } from "./ghosts";
import { listTimelineEntries, nextSceneNumber } from "./sources";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export async function dryRunChapter(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
): Promise<DryRunAssembly> {
  const messages = await readMessages(chatId);
  if (!messages || messages.length === 0) throw new Error(tr("backend.pipeline.dryRunChapter.chatHasNoMessages"));
  const entries = await listLmbEntries(chatId, userId);
  // Same coverage the real manual path sees, ghosts included in extra mode.
  const coverage = await buildCoverage(chatId, userId, entries, extraContextActive(profile));
  const window = selectUncoveredChapterWindow(messages, coverage, profile, true);
  if (window.length === 0) {
    throw new Error(tr("backend.pipeline.dryRunChapter.noWindowAvailableLowerTheLagOr"));
  }
  const previousMemories = selectPreviousChapters(coverage, messages, window, profile.previousMemoriesCount);
  const provisionalSceneNumber = await nextSceneNumber(chatId, 1, userId);
  const opener = buildChapterHeader(provisionalSceneNumber, window.length);
  return assembleChapterPrompt(profile, settings.customPresets, chatId, window, previousMemories, userId, opener);
}

export async function dryRunArc(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
): Promise<DryRunAssembly> {
  const entries = await listTimelineEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries);
  const chapters = summaryRuns(coverage.activeEntries, 1)[0]?.entries ?? [];
  if (chapters.length === 0) throw new Error(tr("backend.pipeline.dryRunArc.noChaptersToBindYet"));
  const totalTurns = chapters.reduce((acc, c) => acc + c.meta.msgIds.length, 0);
  const provisionalSceneNumber = await nextSceneNumber(chatId, 2, userId);
  const opener = buildArcHeader(provisionalSceneNumber, chapters.length, totalTurns);
  return assembleArcPrompt(profile, settings.customPresets, chatId, chapters, userId, opener);
}

export async function dryRunVolume(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  tier: HigherTier = 3,
): Promise<DryRunAssembly> {
  const entries = await listTimelineEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries);
  const arcs = summaryRuns(coverage.activeEntries, (tier - 1) as SummaryTier)[0]?.entries ?? [];
  if (arcs.length === 0) throw new Error(tier === 3 ? tr("backend.pipeline.dryRunVolume.noArcsToPressYet") : tr("backend.pipeline.dryRunVolume.noSources", { name: TIER_NAMES[tier - 2] }));
  const totalTurns = arcs.reduce((acc, a) => acc + a.meta.msgIds.length, 0);
  const provisionalSceneNumber = await nextSceneNumber(chatId, tier, userId);
  const opener = tierHeader(tier, provisionalSceneNumber, arcs.length, totalTurns);
  if (tier > 3) {
    const config = profile.higherTiers[tier];
    profile = { ...profile, volumeTargetUnit: config.targetUnit, volumeTargetPercent: config.targetPercent, volumeTargetTokens: config.targetTokens };
  }
  return assembleVolumePrompt(profile, settings.customPresets, chatId, arcs, userId, opener, tier);
}
