import { type LMBProfile, makeDefaultProfile } from "./profile";

/** Hand-run actions that can change the sent prompt, so the mode asks first. */
export const CACHE_BREAKING_ACTIONS: ReadonlySet<string> = new Set([
  "set_scope", "promote_ghost", "migration_import", "create_chapter", "create_chapter_range", "create_all_chapters", "create_arc", "create_arc_from", "create_all_arcs",
  "create_higher_from", "create_higher_auto", "create_volume_from", "retry_last_failure", "delete_entry", "release_entry",
  "regenerate_entry", "update_entry", "rebase_root", "rebuild_root", "detach_root",
  "codex_update_now", "codex_reset", "codex_rebuild", "codex_tidy", "codex_repair_references", "codex_rebuild_files",
  "codex_refresh", "codex_restore", "codex_undo", "codex_adopt", "summary_import",
]);

const CACHE_FRIENDLY_FORCED_KEYS = [
  "autoCreate", "autoCreateChapter", "showMemoryPreviews", "codexManualOnly", "codexExtraContext",
  "codexRelationsTable", "codexActivationMode", "codexInjectionPosition", "codexWindowUnit", "codexWindowValue",
  "codexLagUnit", "codexLagValue",
] as const satisfies readonly (keyof LMBProfile)[];

/** Every load and save passes here, so forced values cannot drift while the mode is on. */
export function applyCacheFriendly(profile: LMBProfile): LMBProfile {
  return {
    ...profile,
    autoCreate: true,
    autoCreateChapter: true,
    showMemoryPreviews: false,
    codexManualOnly: false,
    codexExtraContext: true,
    codexRelationsTable: false,
    codexActivationMode: "always",
    codexInjectionPosition: "lorebook",
    codexWindowUnit: profile.windowUnit,
    codexWindowValue: profile.windowValue,
    codexLagUnit: profile.lagUnit,
    codexLagValue: profile.lagValue,
  };
}

export function enterCacheFriendly(profile: LMBProfile): LMBProfile {
  const cacheFriendlySnapshot = Object.fromEntries(CACHE_FRIENDLY_FORCED_KEYS.map((key) => [key, profile[key]])) as Partial<LMBProfile>;
  return applyCacheFriendly({ ...profile, cacheFriendlySnapshot });
}

/** A profile created during the mode has no snapshot and falls back to defaults. */
export function leaveCacheFriendly(profile: LMBProfile): LMBProfile {
  const { cacheFriendlySnapshot, ...rest } = profile;
  const source: Partial<LMBProfile> = cacheFriendlySnapshot ?? makeDefaultProfile(profile.id, profile.name);
  // Older snapshots also hold codexEnabled, which the user now controls.
  return { ...rest, ...Object.fromEntries(CACHE_FRIENDLY_FORCED_KEYS.map((key) => [key, source[key]])) as Partial<LMBProfile> };
}
