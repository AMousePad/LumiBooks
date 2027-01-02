import { HIGHER_TIERS, type HigherTier, type SummaryTier, TIER_KINDS } from "../../shared/tiers";
import { type LMBProfile } from "../../shared/profile";
import { type LMBSettings } from "../../shared/settings";
import { selectBindingBatch, summaryBindingRule } from "../rules/binding";
import { buildCoverage } from "./coverage";
import { diagnosticErrorReason, recordDiagnostic } from "../host/diagnostics";
import { ensureForkAdoption, forkShelfPending } from "../chat/fork";
import { describeError, warn } from "../host/runtime";
import { chatPolicy } from "../chat/scope";
import { createArcFromChapters, createHigherFromEntries } from "./bind";
import { getBusy } from "./busy";
import { createChapterAuto } from "./chapter";
import { getLastFailure } from "./failures";
import { cleanupGhostsAfterModeOff, extraContextActive, promoteGhostChapters, sweepStaleGhosts } from "./ghosts";
import { getPendingPreviews } from "./previews";
import { listTimelineEntries } from "./sources";

const CHAPTER_BACKLOG_CAP = 500;

export async function drainChapterBacklog(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
  ghost = false,
): Promise<number> {
  let made = 0;
  for (let i = 0; i < CHAPTER_BACKLOG_CAP; i++) {
    const created = await createChapterAuto(chatId, profile, settings, userId, automation, ghost).catch((err) => {
      warn(`${ghost ? "ghost " : ""}createChapterAuto failed: ${describeError(err)}`);
      void recordDiagnostic(userId, { event: "automation", chatId, step: "chapters", mode: ghost ? "ghost" : "chapter", outcome: "failed", reason: diagnosticErrorReason(err) });
      return null;
    });
    if (!created) break;
    made++;
  }
  return made;
}

/** Thin alias so ghost drains read clearly at their call sites. */
export function drainGhostBacklog(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
): Promise<number> {
  return drainChapterBacklog(chatId, profile, settings, userId, automation, true);
}

export async function drainArcBacklog(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
): Promise<number> {
  return drainSummaryBacklog(2, chatId, profile, settings, userId, automation);
}

export async function maybeRunPipeline(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  failed: (step: "sweep" | "promotion" | "adoption") => (err: unknown) => void = (step) => (err) => warn(`${step} failed: ${describeError(err)}`),
): Promise<void> {
  const promote = () => promoteGhostChapters(chatId, profile, userId, true).catch(failed("promotion"));
  // Ghost lifecycle maintenance runs ahead of the auto-create gates:
  // promotion completes already-paid summaries and sweep/cleanup drop stale
  // entries, so no toggle combination may strand ghosts - including flipping
  // the extra flag off while other chats still hold them. The off-branch is
  // one entry listing per generation, the same order of cost the injection
  // interceptor already pays every generation.
  if (extraContextActive(profile)) {
    await sweepStaleGhosts(chatId, userId).catch(failed("sweep"));
    await promote();
  } else {
    await cleanupGhostsAfterModeOff(chatId, profile, userId).catch(failed("sweep"));
  }
  const skip = (step: "chapters" | "adoption", reason: "automation_off" | "adoption") =>
    void recordDiagnostic(userId, { event: "automation", chatId, step, outcome: "skipped", reason });
  if (!profile.autoCreate) return skip("chapters", "automation_off");
  await ensureForkAdoption(chatId, userId).catch(failed("adoption"));
  // A self-filed chapter mid-backoff would shadow the shelf inheritance.
  if (await forkShelfPending(chatId, userId).catch((err) => { failed("adoption")(err); return false; })) return skip("adoption", "adoption");
  if (!profile.autoCreateChapter) skip("chapters", "automation_off");
  if (profile.autoCreateChapter) {
    if (extraContextActive(profile)) {
      // Generation runs at the codex lag (ghosts), injection at the chapter lag
      // (promotion). Same chapters, two moments.
      if (await drainGhostBacklog(chatId, profile, settings, userId, true) > 0) await promote();
    } else {
      await drainChapterBacklog(chatId, profile, settings, userId, true);
    }
  }
  await maybeRunArcCheck(chatId, profile, settings, userId, true);
}

export async function maybeRunArcCheck(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
  automation = false,
): Promise<void> {
  if (!profile.autoCreate) return;
  if (profile.autoCreateArc && profile.arcTrigger !== "manual") {
    await drainArcBacklog(chatId, profile, settings, userId, automation);
  }
  for (const tier of HIGHER_TIERS) {
    if (profile.higherTiers[tier].enabled) await drainHigherBacklog(tier, chatId, profile, settings, userId, automation);
  }
}

export async function drainHigherBacklog(tier: HigherTier, chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string, automation = false): Promise<number> {
  return drainSummaryBacklog(tier, chatId, profile, settings, userId, automation);
}

export async function createSummaryAuto(tier: Exclude<SummaryTier, 1>, chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string, automation: boolean, closedOnly = false): Promise<string | null> {
  if (getPendingPreviews(userId, chatId).some((p) => p.kind === TIER_KINDS[tier - 1])) return null;
  const coverage = await buildCoverage(chatId, userId, await listTimelineEntries(chatId, userId));
  const sourceTier = (tier - 1) as SummaryTier;
  const batch = selectBindingBatch(coverage.activeEntries, sourceTier, summaryBindingRule(profile, tier), closedOnly);
  if (!batch.length) return null;
  const ids = batch.map((e) => e.raw.id);
  return tier === 2
    ? createArcFromChapters(chatId, ids, profile, settings, userId, { automation })
    : createHigherFromEntries(tier, chatId, ids, profile, settings, userId, { automation });
}

async function drainSummaryBacklog(tier: Exclude<SummaryTier, 1>, chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string, automation: boolean, closedOnly = false): Promise<number> {
  let made = 0;
  for (let i = 0; i < 100; i++) {
    const created = await createSummaryAuto(tier, chatId, profile, settings, userId, automation, closedOnly);
    if (!created) break;
    made++;
  }
  return made;
}

/** Repair only older segments closed by a higher tier; the open tail keeps its normal cadence. */
export async function repairSummaryTimeline(chatId: string, profile: LMBProfile, settings: LMBSettings, userId: string): Promise<number> {
  let made = 0;
  for (const tier of [2, ...HIGHER_TIERS] as const) {
    const before = getLastFailure(userId, chatId);
    made += await drainSummaryBacklog(tier, chatId, profile, settings, userId, true, true);
    const failure = getLastFailure(userId, chatId);
    if (failure && failure !== before) break;
  }
  return made;
}

const summaryResumes = new Map<string, Promise<void>>();

export function resumeSummaryBinding(chatId: string, userId: string): Promise<void> {
  const key = `${userId}::${chatId}`;
  const running = summaryResumes.get(key);
  if (running) return running;
  const run = (async () => {
    const { settings, profile, books } = await chatPolicy(userId, chatId);
    if (!books || !profile) return;
    await ensureForkAdoption(chatId, userId);
    if (await forkShelfPending(chatId, userId)) return;
    if (getBusy(userId).some((entry) => entry.chatId === chatId)) return;
    const before = getLastFailure(userId, chatId);
    await repairSummaryTimeline(chatId, profile, settings, userId);
    const failure = getLastFailure(userId, chatId);
    if (failure && failure !== before) return;
    await maybeRunArcCheck(chatId, profile, settings, userId, true);
  })().finally(() => summaryResumes.delete(key));
  summaryResumes.set(key, run);
  return run;
}
