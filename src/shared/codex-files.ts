import { clampInt } from "./numbers";

export type CodexFileKey =
  | "characters"
  | "locations"
  | "things"
  | "relations"
  | "timeline"
  | "threads"
  | "world"
  | "knowledge";

export const CODEX_FILE_KEYS: readonly CodexFileKey[] = [
  "characters",
  "locations",
  "things",
  "relations",
  "timeline",
  "threads",
  "world",
  "knowledge",
] as const;
export const CODEX_TOKEN_LIMIT_DEFAULTS: Readonly<Record<CodexFileKey, number>> = {
  // Entity lorebook entries carry their relation text, in either storage mode.
  characters: 20000,
  locations: 20000,
  things: 20000,
  relations: 10000,
  timeline: 10000,
  threads: 10000,
  world: 10000,
  knowledge: 10000,
};

export type CodexWriteMode = "batch" | "sequential";

/** Categories Cache Friendly mode stops generating and injecting. */
export const CACHE_FRIENDLY_FROZEN_FILES: readonly CodexFileKey[] = ["timeline", "threads"];
export const cacheFriendlyFileLocked = (file: CodexFileKey): boolean => CACHE_FRIENDLY_FROZEN_FILES.includes(file) || file === "relations";

export function defaultCodexTokenLimits(): Record<CodexFileKey, number> {
  return { ...CODEX_TOKEN_LIMIT_DEFAULTS };
}

export function normalizeCodexTokenLimits(raw: unknown): Record<CodexFileKey, number> {
  const limits = defaultCodexTokenLimits();
  if (!raw || typeof raw !== "object") return limits;
  for (const key of CODEX_FILE_KEYS) limits[key] = clampInt((raw as Record<string, unknown>)[key], 0, 1000000, limits[key]);
  return limits;
}
