import { applyCacheFriendly } from "./cache-friendly";
import { CODEX_FILE_KEYS } from "./codex-files";
import type { LMBProfile } from "./profile";
import { HIGHER_TIERS } from "./tiers";

export const CONTEXT_RELIEF_THRESHOLD = 0.9;
const CONTEXT_RELIEF_LAG = 0.7;
const CONTEXT_RELIEF_TARGET = 0.67;
const shrink = (value: number, factor: number, floor = 0) => value <= floor ? value : Math.max(floor, Math.round(value * factor));

export function applyContextRelief(profile: LMBProfile): LMBProfile {
  const lag = (value: number) => shrink(value, CONTEXT_RELIEF_LAG);
  const percent = (value: number, floor: number) => shrink(value, CONTEXT_RELIEF_TARGET, floor);
  const tokens = (value: number) => shrink(value, CONTEXT_RELIEF_TARGET, 50);
  const relieved: LMBProfile = {
    ...profile,
    contextReliefApplied: true,
    lagValue: lag(profile.lagValue),
    arcLagChapters: lag(profile.arcLagChapters),
    arcLagTokens: lag(profile.arcLagTokens),
    chapterTargetPercent: percent(profile.chapterTargetPercent, 2),
    chapterTargetTokens: tokens(profile.chapterTargetTokens),
    arcTargetPercent: percent(profile.arcTargetPercent, 5),
    arcTargetTokens: tokens(profile.arcTargetTokens),
    volumeTargetPercent: percent(profile.volumeTargetPercent, 5),
    volumeTargetTokens: tokens(profile.volumeTargetTokens),
    higherTiers: Object.fromEntries(HIGHER_TIERS.map((tier) => {
      const value = profile.higherTiers[tier];
      return [tier, { ...value, lag: lag(value.lag), targetPercent: percent(value.targetPercent, 5), targetTokens: tokens(value.targetTokens) }];
    })) as LMBProfile["higherTiers"],
    codexTokenLimits: Object.fromEntries(CODEX_FILE_KEYS.map((key) => [key, shrink(profile.codexTokenLimits[key], CONTEXT_RELIEF_TARGET)])) as LMBProfile["codexTokenLimits"],
  };
  return profile.cacheFriendlySnapshot ? applyCacheFriendly(relieved) : relieved;
}
