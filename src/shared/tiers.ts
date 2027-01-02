import { t as tr } from "../i18n";
import { clampInt } from "./numbers";

export type CompressionUnit = "messages" | "tokens";
export type CompressionTargetUnit = "percent" | "tokens";
export type SummaryTier = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type HigherTier = 3 | 4 | 5 | 6 | 7;
export type SummaryKind = "chapter" | "arc" | "volume" | "series" | "saga" | "library" | "universe";
export const TIER_KINDS = ["chapter", "arc", "volume", "series", "saga", "library", "universe"] as const;
// Fixed English names are part of the model prompt format. UI labels are separate.
export const MODEL_TIER_NAMES = ["Chapter", "Arc", "Volume", "Series", "Saga", "Library", "Universe"] as const;
export const TIER_NAMES = [tr("shared.tierNames.chapter"), tr("shared.tierNames.arc"), tr("shared.tierNames.volume"), tr("shared.tierNames.series"), tr("shared.tierNames.saga"), tr("shared.tierNames.library"), tr("shared.tierNames.universe")] as const;
export const HIGHER_TIERS = [3, 4, 5, 6, 7] as const;
export interface HigherTierSettings {
  enabled: boolean;
  unit: "entries" | "tokens";
  batch: number;
  lag: number;
  targetUnit: CompressionTargetUnit;
  targetPercent: number;
  targetTokens: number;
}
export function defaultHigherTiers(): Record<HigherTier, HigherTierSettings> {
  return Object.fromEntries(HIGHER_TIERS.map((tier) => [tier, {
    enabled: false, unit: "entries", batch: 6, lag: 2,
    targetUnit: "percent", targetPercent: 25, targetTokens: 3000,
  }])) as Record<HigherTier, HigherTierSettings>;
}
export function normalizeHigherTiers(raw: unknown): Record<HigherTier, HigherTierSettings> {
  const out = defaultHigherTiers();
  const values = raw && typeof raw === "object" ? raw as Record<number, Partial<HigherTierSettings>> : {};
  for (const tier of HIGHER_TIERS) {
    const v = values[tier];
    if (!v || typeof v !== "object") continue;
    out[tier] = { enabled: v.enabled === true, unit: v.unit === "tokens" ? "tokens" : "entries",
      batch: clampInt(v.batch, v.unit === "tokens" ? 100 : 2, v.unit === "tokens" ? 1000000 : 100, out[tier].batch),
      lag: clampInt(v.lag, 0, v.unit === "tokens" ? 1000000 : 100, out[tier].lag),
      targetUnit: v.targetUnit === "tokens" ? "tokens" : "percent",
      targetPercent: clampInt(v.targetPercent, 5, 95, 25), targetTokens: clampInt(v.targetTokens, 50, 1000000, 3000) };
  }
  return out;
}
export function tierHeader(tier: SummaryTier, number: number, sources: number, turns: number): string {
  const sourceName = MODEL_TIER_NAMES[tier - 2]?.toLowerCase() ?? "message";
  const sourceLabel = sources === 1 || sourceName === "series" ? sourceName
    : sourceName === "library" ? "libraries" : `${sourceName}s`;
  return `${MODEL_TIER_NAMES[tier - 1]} ${ordinal(number)} (${sources} ${sourceLabel}, ${turns} turns)`;
}

export function ordinal(n: number): string {
  if (!Number.isFinite(n) || n < 1) return String(n);
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

export function buildChapterHeader(sceneNumber: number, turnCount: number): string {
  return `${ordinal(sceneNumber)} Summary Chapter Containing ${turnCount} Prior Turn${turnCount === 1 ? "" : "s"}`;
}

export function buildArcHeader(sceneNumber: number, chapterCount: number, turnCount: number): string {
  return `${ordinal(sceneNumber)} Summary ARC Containing ${chapterCount} Prior Chapter${chapterCount === 1 ? "" : "s"} and ${turnCount} Prior Turn${turnCount === 1 ? "" : "s"}`;
}

export function buildVolumeHeader(sceneNumber: number, arcCount: number, turnCount: number): string {
  return `${ordinal(sceneNumber)} Summary VOLUME Containing ${arcCount} Prior Arc${arcCount === 1 ? "" : "s"} and ${turnCount} Prior Turn${turnCount === 1 ? "" : "s"}`;
}
