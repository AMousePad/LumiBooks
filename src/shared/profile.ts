import { type ActivationMode, normalizeActivationMode } from "./activation";
import { t as tr } from "../i18n";
import { type CodexTemplateKey, isCodexTemplateKey } from "../prompts/codex/registry";
import { type CodexFileKey, type CodexWriteMode, defaultCodexTokenLimits, normalizeCodexTokenLimits } from "./codex-files";
import { clampInt, numOrNull } from "./numbers";
import { type CompressionTargetUnit, type CompressionUnit, defaultHigherTiers, type HigherTier, type HigherTierSettings, normalizeHigherTiers, type SummaryKind, TIER_KINDS } from "./tiers";

export type ArcTriggerMode = "chapters" | "tokens" | "manual";

export interface SamplerSet {
  temperature: number | null;
  top_p: number | null;
  top_k: number | null;
  max_tokens: number | null;
  max_input_tokens: number | null;
  frequency_penalty: number | null;
  presence_penalty: number | null;
}

export interface LMBProfile {
  id: string;
  name: string;
  lagUnit: CompressionUnit;
  lagValue: number;
  windowUnit: CompressionUnit;
  windowValue: number;
  chapterTargetUnit: CompressionTargetUnit;
  chapterTargetPercent: number;
  chapterTargetTokens: number;
  arcTargetUnit: CompressionTargetUnit;
  arcTargetPercent: number;
  arcTargetTokens: number;
  volumeTargetUnit: CompressionTargetUnit;
  volumeTargetPercent: number;
  volumeTargetTokens: number;
  arcTrigger: ArcTriggerMode;
  arcAfterChapters: number;
  arcAfterTokens: number;
  arcLagChapters: number;
  arcLagTokens: number;
  chapterPresetKey: string;
  arcPresetKey: string;
  volumePresetKey: string;
  /** Unset higher categories keep using the Volume preset. */
  higherTierPresetKeys: Partial<Record<ExtraPresetCategory, string>>;
  promptRoles: Partial<Record<PresetCategory, PromptRole>>;
  previousMemoriesCount: number;
  regexOutgoingScriptIds: string[];
  regexIncomingScriptIds: string[];
  connectionId: string | null;
  samplers: SamplerSet;
  autoCreate: boolean;
  autoCreateChapter: boolean;
  autoCreateArc: boolean;
  higherTiers: Record<HigherTier, HigherTierSettings>;
  hideCoveredMessages: boolean;
  showMemoryPreviews: boolean;
  retryCount: number;
  shortCommentRulesOverride: string | null;
  memoriaPersonaOverride: string | null;
  ttftTimeoutSecs: number;
  codexRoundTimeoutSecs: number;
  codexEnabled: boolean;
  /** Codex only runs when you ask it to: no automatic pass after a generation. */
  codexManualOnly: boolean;
  codexLagUnit: CompressionUnit;
  codexLagValue: number;
  codexWindowUnit: CompressionUnit;
  codexWindowValue: number;
  /** Message-unit windows also fire at this many tokens, whichever first. */
  codexTokenBreakpoint: number;
  /** How the activated-lore canon reference is budgeted: a share of the codex
   * max input, or a flat token cap. */
  codexLoreLimitUnit: CompressionTargetUnit;
  /** Percent of the codex max input the lore reference may use. */
  codexLoreLimitPercent: number;
  /** Flat token cap for the lore reference; 0 = no limit. */
  codexLoreLimitTokens: number;
  /** Chapter summaries extra-context mode hands the agent as story-so-far. */
  codexStorySoFarCount: number;
  codexRelationsTable: boolean;
  codexActivationMode: ActivationMode | "vector_only";
  codexInjectionPosition: "lorebook" | "lorebook_after" | "depth" | "after_history";
  codexInjectionDepth: number;
  codexThorough: boolean;
  codexConnectionId: string | null;
  codexExtraContext: boolean;
  /** Sampler overrides for codex agent calls; null fields fall back to
   * CODEX_SAMPLER_DEFAULTS on the wire, mirroring `samplers`. */
  codexSamplers: SamplerSet;
  /** Structured tool calls for the codex agent, opt-in. Off (the default)
   * uses strict JSON output, which every provider route can carry. */
  codexUseTools: boolean;
  /** How the agent is ASKED to deliver an update. Every record must be written
   * or skipped before it may finish either way; this only sets whether the
   * prompt asks for one record per reply or the whole update at once. */
  codexWriteMode: CodexWriteMode;
  /** The codex prompt preset, mirroring chapterPresetKey: built-in or custom
   * "codex" category preset. The preset carries the directives text plus any
   * per-template overrides, so switching it swaps the whole prompt set. */
  codexPresetKey: string;
  /** Per-category token cap on injected Codex entries; 0 means no limit. */
  codexTokenLimits: Record<CodexFileKey, number>;
  /** Context relief lowers a profile once, then this keeps it from compounding. */
  contextReliefApplied: boolean;
  /** Max context when relief applied; a different max context clears the flag. */
  contextReliefMaxContext: number | null;
  /** Values Cache Friendly mode replaced, restored when it turns off. */
  cacheFriendlySnapshot?: Partial<LMBProfile>;
}

export type PresetCategory = SummaryKind | "codex";
export type ExtraPresetCategory = Exclude<SummaryKind, "chapter" | "arc" | "volume">;
export type PromptRole = "system" | "assistant" | "user";
export const EXTRA_PRESET_CATEGORIES = ["series", "saga", "library", "universe"] as const;
export const PRESET_CATEGORIES = [...TIER_KINDS, "codex"] as const;

export function promptRoleFor(profile: LMBProfile, category: PresetCategory): PromptRole {
  return profile.promptRoles[category] ?? "system";
}

export interface CustomPreset {
  key: string;
  displayName: string;
  prompt: string;
  category: PresetCategory;
  createdAt: number;
  /** Codex presets only: per-template overrides riding with the directives,
   * so one preset is the complete codex prompt set. Absent key = built-in. */
  templates?: Partial<Record<CodexTemplateKey, string>>;
}

export const DEFAULT_SAMPLERS: SamplerSet = {
  temperature: null,
  top_p: null,
  top_k: null,
  max_tokens: null,
  max_input_tokens: null,
  frequency_penalty: null,
  presence_penalty: null,
};

export const SAMPLER_DEFAULTS: Readonly<Record<keyof SamplerSet, number>> = {
  temperature: 0.4,
  top_p: 1,
  top_k: 0,
  max_tokens: 32000,
  max_input_tokens: 128000,
  frequency_penalty: 0,
  presence_penalty: 0,
};

/** Wire fallbacks for codex agent calls. The codex re-reads the whole codex
 * plus a story chunk per pass and rewrites whole files, so both budgets run
 * far past the summarizer's. */
export const CODEX_SAMPLER_DEFAULTS: Readonly<Record<keyof SamplerSet, number>> = {
  temperature: 0.4,
  top_p: 1,
  top_k: 0,
  max_tokens: 65536,
  max_input_tokens: 500000,
  frequency_penalty: 0,
  presence_penalty: 0,
};

export function makeDefaultProfile(id: string, name: string): LMBProfile {
  return {
    id,
    name,
    lagUnit: "messages",
    lagValue: 40,
    windowUnit: "messages",
    windowValue: 20,
    chapterTargetUnit: "percent",
    chapterTargetPercent: 15,
    chapterTargetTokens: 800,
    arcTargetUnit: "percent",
    arcTargetPercent: 20,
    arcTargetTokens: 1500,
    volumeTargetUnit: "percent",
    volumeTargetPercent: 25,
    volumeTargetTokens: 3000,
    arcTrigger: "chapters",
    arcAfterChapters: 6,
    arcAfterTokens: 8000,
    arcLagChapters: 7,
    arcLagTokens: 2000,
    chapterPresetKey: "summary",
    arcPresetKey: "arc_default",
    volumePresetKey: "volume_default",
    higherTierPresetKeys: {},
    promptRoles: {},
    previousMemoriesCount: 7,
    regexOutgoingScriptIds: [],
    regexIncomingScriptIds: [],
    connectionId: null,
    samplers: { ...DEFAULT_SAMPLERS },
    autoCreate: true,
    autoCreateChapter: true,
    autoCreateArc: true,
    higherTiers: defaultHigherTiers(),
    hideCoveredMessages: true,
    showMemoryPreviews: false,
    retryCount: 3,
    shortCommentRulesOverride: null,
    memoriaPersonaOverride: null,
    ttftTimeoutSecs: 60,
    codexRoundTimeoutSecs: 0,
    codexEnabled: true,
    codexManualOnly: false,
    codexLagUnit: "messages",
    codexLagValue: 6,
    codexWindowUnit: "messages",
    codexWindowValue: 20,
    codexTokenBreakpoint: 100000,
    codexLoreLimitUnit: "percent",
    codexLoreLimitPercent: 25,
    codexLoreLimitTokens: 25000,
    codexStorySoFarCount: 5,
    codexRelationsTable: true,
    codexActivationMode: "keywords",
    codexInjectionPosition: "lorebook",
    codexInjectionDepth: 4,
    codexThorough: true,
    codexConnectionId: null,
    codexExtraContext: true,
    codexSamplers: { ...DEFAULT_SAMPLERS },
    codexUseTools: false,
    codexWriteMode: "batch",
    codexPresetKey: "codex_default",
    codexTokenLimits: defaultCodexTokenLimits(),
    contextReliefApplied: false,
    contextReliefMaxContext: null,
  };
}

export function normalizeProfile(raw: unknown): LMBProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Partial<LMBProfile>;
  const id = typeof v.id === "string" && v.id.trim() ? v.id : null;
  if (!id) return null;
  const base = makeDefaultProfile(id, typeof v.name === "string" && v.name.trim() ? v.name : tr("shared.base.untitled"));
  return {
    ...base,
    lagUnit: v.lagUnit === "tokens" ? "tokens" : "messages",
    lagValue: clampInt(v.lagValue, 0, v.lagUnit === "tokens" ? 1000000 : 100000, base.lagValue),
    windowUnit: v.windowUnit === "tokens" ? "tokens" : "messages",
    windowValue: clampInt(v.windowValue, 1, v.windowUnit === "tokens" ? 1000000 : 100000, base.windowValue),
    chapterTargetUnit: v.chapterTargetUnit === "tokens" ? "tokens" : "percent",
    chapterTargetPercent: clampInt(v.chapterTargetPercent, 2, 90, base.chapterTargetPercent),
    chapterTargetTokens: clampInt(v.chapterTargetTokens, 50, 1000000, base.chapterTargetTokens),
    arcTargetUnit: v.arcTargetUnit === "tokens" ? "tokens" : "percent",
    arcTargetPercent: clampInt(v.arcTargetPercent, 5, 95, base.arcTargetPercent),
    arcTargetTokens: clampInt(v.arcTargetTokens, 50, 1000000, base.arcTargetTokens),
    volumeTargetUnit: v.volumeTargetUnit === "tokens" ? "tokens" : "percent",
    volumeTargetPercent: clampInt(v.volumeTargetPercent, 5, 95, base.volumeTargetPercent),
    volumeTargetTokens: clampInt(v.volumeTargetTokens, 50, 1000000, base.volumeTargetTokens),
    arcTrigger: v.arcTrigger === "tokens" || v.arcTrigger === "manual" ? v.arcTrigger : "chapters",
    arcAfterChapters: clampInt(v.arcAfterChapters, 2, 100, base.arcAfterChapters),
    arcAfterTokens: clampInt(v.arcAfterTokens, 500, 200000, base.arcAfterTokens),
    arcLagChapters: clampInt(v.arcLagChapters, 0, 100, base.arcLagChapters),
    arcLagTokens: clampInt(v.arcLagTokens, 0, 200000, base.arcLagTokens),
    chapterPresetKey: typeof v.chapterPresetKey === "string" && v.chapterPresetKey.trim() ? v.chapterPresetKey : base.chapterPresetKey,
    arcPresetKey: typeof v.arcPresetKey === "string" && v.arcPresetKey.trim() ? v.arcPresetKey : base.arcPresetKey,
    volumePresetKey: typeof v.volumePresetKey === "string" && v.volumePresetKey.trim() ? v.volumePresetKey : base.volumePresetKey,
    higherTierPresetKeys: Object.fromEntries(EXTRA_PRESET_CATEGORIES.flatMap((category) => {
      const key = v.higherTierPresetKeys?.[category];
      return typeof key === "string" && key.trim() ? [[category, key]] : [];
    })),
    promptRoles: Object.fromEntries(PRESET_CATEGORIES.flatMap((category) => {
      const role = v.promptRoles?.[category];
      return role === "system" || role === "assistant" || role === "user" ? [[category, role]] : [];
    })),
    previousMemoriesCount: clampInt(v.previousMemoriesCount, 0, 20, base.previousMemoriesCount),
    regexOutgoingScriptIds: Array.isArray(v.regexOutgoingScriptIds)
      ? v.regexOutgoingScriptIds.filter((x): x is string => typeof x === "string")
      : base.regexOutgoingScriptIds,
    regexIncomingScriptIds: Array.isArray(v.regexIncomingScriptIds)
      ? v.regexIncomingScriptIds.filter((x): x is string => typeof x === "string")
      : base.regexIncomingScriptIds,
    connectionId: typeof v.connectionId === "string" && v.connectionId.trim() ? v.connectionId : null,
    samplers: normalizeSamplers(v.samplers),
    autoCreate: typeof v.autoCreate === "boolean" ? v.autoCreate : base.autoCreate,
    autoCreateChapter: typeof v.autoCreateChapter === "boolean" ? v.autoCreateChapter : base.autoCreateChapter,
    higherTiers: normalizeHigherTiers(v.higherTiers),
    autoCreateArc: typeof v.autoCreateArc === "boolean" ? v.autoCreateArc : base.autoCreateArc,
    hideCoveredMessages: typeof v.hideCoveredMessages === "boolean" ? v.hideCoveredMessages : base.hideCoveredMessages,
    showMemoryPreviews: typeof v.showMemoryPreviews === "boolean" ? v.showMemoryPreviews : base.showMemoryPreviews,
    retryCount: clampInt(v.retryCount, 0, 10, base.retryCount),
    shortCommentRulesOverride:
      typeof v.shortCommentRulesOverride === "string" && v.shortCommentRulesOverride.trim() !== ""
        ? v.shortCommentRulesOverride
        : null,
    memoriaPersonaOverride:
      typeof v.memoriaPersonaOverride === "string" && v.memoriaPersonaOverride.trim() !== ""
        ? v.memoriaPersonaOverride
        : null,
    codexRoundTimeoutSecs: clampInt(v.codexRoundTimeoutSecs, 0, 3600, base.codexRoundTimeoutSecs),
    ttftTimeoutSecs: clampInt(v.ttftTimeoutSecs, 10, 600, base.ttftTimeoutSecs),
    codexEnabled: typeof v.codexEnabled === "boolean" ? v.codexEnabled : base.codexEnabled,
    codexManualOnly: typeof v.codexManualOnly === "boolean" ? v.codexManualOnly : base.codexManualOnly,
    codexLagUnit: v.codexLagUnit === "tokens" ? "tokens" : "messages",
    codexLagValue: clampInt(v.codexLagValue, 0, v.codexLagUnit === "tokens" ? 1000000 : 100000, base.codexLagValue),
    codexWindowUnit: v.codexWindowUnit === "tokens" ? "tokens" : "messages",
    codexWindowValue: clampInt(v.codexWindowValue, 1, v.codexWindowUnit === "tokens" ? 1000000 : 100000, base.codexWindowValue),
    codexTokenBreakpoint: clampInt(v.codexTokenBreakpoint, 1000, 1000000, base.codexTokenBreakpoint),
    codexLoreLimitUnit: v.codexLoreLimitUnit === "tokens" ? "tokens" : "percent",
    codexLoreLimitPercent: clampInt(v.codexLoreLimitPercent, 1, 100, base.codexLoreLimitPercent),
    codexLoreLimitTokens: clampInt(v.codexLoreLimitTokens, 0, 1000000, base.codexLoreLimitTokens),
    codexStorySoFarCount: clampInt(v.codexStorySoFarCount, 0, 50, base.codexStorySoFarCount),
    codexActivationMode: v.codexActivationMode === "vector_only" ? "vector_only" : normalizeActivationMode(v.codexActivationMode,
      (v as { codexForceConstant?: boolean }).codexForceConstant === true ? "always" : "keywords"),
    codexInjectionPosition: v.codexInjectionPosition === "lorebook_after" || v.codexInjectionPosition === "depth" || v.codexInjectionPosition === "after_history" ? v.codexInjectionPosition : "lorebook",
    codexInjectionDepth: clampInt(v.codexInjectionDepth, 0, 10000, base.codexInjectionDepth),
    codexRelationsTable: typeof v.codexRelationsTable === "boolean" ? v.codexRelationsTable : base.codexRelationsTable,
    codexThorough: typeof v.codexThorough === "boolean" ? v.codexThorough : base.codexThorough,
    codexConnectionId: typeof v.codexConnectionId === "string" && v.codexConnectionId.trim() ? v.codexConnectionId : null,
    codexExtraContext: typeof v.codexExtraContext === "boolean" ? v.codexExtraContext : base.codexExtraContext,
    codexSamplers: normalizeSamplers(v.codexSamplers),
    codexUseTools: typeof v.codexUseTools === "boolean" ? v.codexUseTools : base.codexUseTools,
    codexWriteMode: v.codexWriteMode === "sequential" ? "sequential" : "batch",
    codexPresetKey: typeof v.codexPresetKey === "string" && v.codexPresetKey.trim() ? v.codexPresetKey : base.codexPresetKey,
    codexTokenLimits: normalizeCodexTokenLimits(v.codexTokenLimits),
    contextReliefApplied: v.contextReliefApplied === true,
    contextReliefMaxContext: typeof v.contextReliefMaxContext === "number" && v.contextReliefMaxContext > 0 ? v.contextReliefMaxContext : null,
    ...(v.cacheFriendlySnapshot && typeof v.cacheFriendlySnapshot === "object" ? { cacheFriendlySnapshot: v.cacheFriendlySnapshot } : {}),
  };
}

function normalizeCodexTemplates(raw: unknown): Partial<Record<CodexTemplateKey, string>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Partial<Record<CodexTemplateKey, string>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isCodexTemplateKey(k) && typeof v === "string" && v.trim()) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizeSamplers(raw: unknown): SamplerSet {
  const v = raw && typeof raw === "object" ? (raw as Partial<SamplerSet>) : {};
  return {
    temperature: numOrNull(v.temperature, 0, 2),
    top_p: numOrNull(v.top_p, 0, 1),
    top_k: numOrNull(v.top_k, 0, 1000),
    max_tokens: numOrNull(v.max_tokens, 1, 1000000),
    max_input_tokens: numOrNull(v.max_input_tokens, 256, 4000000),
    frequency_penalty: numOrNull(v.frequency_penalty, -2, 2),
    presence_penalty: numOrNull(v.presence_penalty, -2, 2),
  };
}

export function normalizeCustomPreset(raw: unknown): CustomPreset | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Partial<CustomPreset>;
  if (typeof v.key !== "string" || !v.key.trim()) return null;
  if (typeof v.prompt !== "string" || !v.prompt.trim()) return null;
  const category: PresetCategory =
    PRESET_CATEGORIES.includes(v.category as PresetCategory) ? v.category! : "chapter";
  const templates = category === "codex" ? normalizeCodexTemplates(v.templates) : undefined;
  return {
    key: v.key,
    displayName: typeof v.displayName === "string" && v.displayName.trim() ? v.displayName : v.key,
    prompt: v.prompt,
    category,
    createdAt: typeof v.createdAt === "number" ? v.createdAt : Date.now(),
    ...(templates ? { templates } : {}),
  };
}
