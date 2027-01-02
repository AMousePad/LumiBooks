import { type ActivationMode, normalizeActivationMode } from "./activation";
import { t as tr } from "../i18n";
import { applyCacheFriendly } from "./cache-friendly";
import { type CustomPreset, type LMBProfile, makeDefaultProfile, normalizeCustomPreset, normalizeProfile } from "./profile";

export const EXTENSION_ID = "lumi_books" as const;
/** v4: codexThorough + codexExtraContext flipped on once; v5: codexWindowValue
 * 30 -> 20 for message windows still on the old default; v6: codexUseTools
 * flipped off once (strict JSON is the default, tool calls are opt-in);
 * v7: codexDirectivesOverride became a custom "codex" preset + codexPresetKey. */
export const STORAGE_VERSION = 7 as const;
export const SETTINGS_PATH = "settings.json" as const;
export const CHAT_STATE_DIR = "chats" as const;

export const SCOPE_MODES = ["both", "books", "codex", "off"] as const;
export type ScopeMode = typeof SCOPE_MODES[number];

function normalizeScopes(raw: unknown): Record<string, ScopeMode> {
  if (!raw || typeof raw !== "object") return {};
  return Object.fromEntries(Object.entries(raw).filter(([k, v]) =>
    /^(chat|character):.+$/.test(k) && SCOPE_MODES.includes(v)));
}

/** Explicit chat choice, character default, then profile. Account off wins. */
export function memoryScope(settings: LMBSettings, chatId: string, characterId?: string | null) {
  const mode = settings.scopes?.["chat:" + chatId] ?? (characterId ? settings.scopes?.["character:" + characterId] : undefined);
  const profile = settings.profiles.find(p => p.id === settings.activeProfileId);
  return {
    books: settings.enabled && mode !== "off" && mode !== "codex",
    codex: settings.enabled && (mode ? mode === "both" || mode === "codex" : !!profile?.codexEnabled),
  };
}

export interface LMBSettings {
  scopes?: Record<string, ScopeMode>;
  version: number;
  enabled: boolean;
  profiles: LMBProfile[];
  activeProfileId: string;
  customPresets: CustomPreset[];
  debugLog: boolean;
  localLogsDisabled: boolean;
  summaryActivationMode: ActivationMode;
  followChatNames: boolean;
  showAutomationToasts: boolean;
  /** "Don't show again" for the tool-calling fallback modal. */
  suppressToolCallingPrompt: boolean;
  /** Permanently lower the active profile when a prompt nears the context limit. */
  contextRelief: boolean;
  cacheFriendly: boolean;
  /** Summary recall mode to restore when Cache Friendly mode turns off. */
  cacheFriendlySummaryMode: ActivationMode | null;
}

export const DEFAULT_SETTINGS: LMBSettings = {
  version: STORAGE_VERSION,
  enabled: true,
  profiles: [makeDefaultProfile("default", tr("shared.defaultSettings.default"))],
  activeProfileId: "default",
  customPresets: [],
  debugLog: false,
  localLogsDisabled: false,
  summaryActivationMode: "always",
  followChatNames: true,
  showAutomationToasts: true,
  suppressToolCallingPrompt: false,
  contextRelief: true,
  cacheFriendly: false,
  cacheFriendlySummaryMode: null,
};

export function diskVersionFor(raw: Partial<LMBSettings> | null | undefined): number {
  const v = raw && typeof raw === "object" ? raw : {};
  return typeof v.version === "number" ? v.version : 1;
}

export function normalizeSettings(raw: Partial<LMBSettings> | null | undefined): LMBSettings {
  const fallback = DEFAULT_SETTINGS;
  const v = raw && typeof raw === "object" ? raw : {};
  const cacheFriendly = v.cacheFriendly === true;
  const profilesRaw = Array.isArray(v.profiles) ? v.profiles : fallback.profiles;
  const profiles = profilesRaw
    .map((p): LMBProfile | null => normalizeProfile(p))
    .filter((p): p is LMBProfile => !!p)
    .map((p) => cacheFriendly ? applyCacheFriendly(p) : p);
  if (profiles.length === 0) {
    const profile = makeDefaultProfile("default", tr("shared.normalizeSettings.default"));
    profiles.push(cacheFriendly ? applyCacheFriendly(profile) : profile);
  }
  const activeProfileId =
    typeof v.activeProfileId === "string" && profiles.some((p) => p.id === v.activeProfileId)
      ? v.activeProfileId
      : profiles[0]!.id;
  const customPresets = Array.isArray(v.customPresets)
    ? v.customPresets.map(normalizeCustomPreset).filter((p): p is CustomPreset => !!p)
    : [];
  return {
    version: STORAGE_VERSION,
    ...(v.scopes ? { scopes: normalizeScopes(v.scopes) } : {}),
    enabled: typeof v.enabled === "boolean" ? v.enabled : fallback.enabled,
    profiles,
    activeProfileId,
    customPresets,
    debugLog: typeof v.debugLog === "boolean" ? v.debugLog : fallback.debugLog,
    localLogsDisabled: typeof v.localLogsDisabled === "boolean" ? v.localLogsDisabled : fallback.localLogsDisabled,
    summaryActivationMode: cacheFriendly ? "always" : normalizeActivationMode(v.summaryActivationMode,
      (v as { forceConstantEntries?: boolean }).forceConstantEntries === false ? "keywords" : "always"),
    followChatNames: v.followChatNames !== false,
    showAutomationToasts: typeof v.showAutomationToasts === "boolean" ? v.showAutomationToasts : fallback.showAutomationToasts,
    suppressToolCallingPrompt: typeof v.suppressToolCallingPrompt === "boolean" ? v.suppressToolCallingPrompt : fallback.suppressToolCallingPrompt,
    contextRelief: v.contextRelief !== false,
    cacheFriendly,
    cacheFriendlySummaryMode: v.cacheFriendlySummaryMode === null || v.cacheFriendlySummaryMode === undefined
      ? null : normalizeActivationMode(v.cacheFriendlySummaryMode, "always"),
  };
}
