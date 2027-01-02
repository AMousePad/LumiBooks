import { t as tr } from "../../i18n";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import type { LMBSettings } from "../../shared/settings";
import { SETTINGS_PATH, STORAGE_VERSION, diskVersionFor, normalizeSettings } from "../../shared/settings";
import { publishForAccount } from "./hooks";
import { describeError, warn } from "./runtime";

const warnedNewerForUser = new Set<string>();
const writeLocks = new Map<string, Promise<unknown>>();

/** All writes flow through this module, so the TTL only bounds external edits. */
const SETTINGS_CACHE_TTL_MS = 2000;
const settingsCache = new Map<string, { at: number; data: LMBSettings }>();

const publishedCacheMode = new Map<string, string>();

/** Endpoint names only allow lowercase, and user IDs can have capitals. LumiCache encodes the same way. */
export const cacheModeEndpoint = (userId: string): string =>
  `cache_mode.${Array.from(new TextEncoder().encode(userId), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/** LumiCache reads this to judge the user's history, and treats a change here as a planned prompt change. */
function publishCacheMode(userId: string, data: LMBSettings): void {
  const codexEnabled = data.profiles.find((profile) => profile.id === data.activeProfileId)?.codexEnabled !== false;
  const mode = { cacheFriendly: data.cacheFriendly, codexEnabled };
  const published = JSON.stringify(mode);
  if (publishedCacheMode.get(userId) === published) return;
  try {
    if (publishForAccount(userId, cacheModeEndpoint(userId), mode)) publishedCacheMode.set(userId, published);
  } catch (err) {
    warn(`cache mode publish failed: ${describeError(err)}`);
  }
}

function cacheSettings(userId: string, data: LMBSettings): void {
  settingsCache.set(userId, { at: Date.now(), data });
  publishCacheMode(userId, data);
}

function withSettingsLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(userId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  writeLocks.set(userId, next.catch(() => {}));
  return next;
}

/** Dedups the first burst of concurrent loads while the one-time write runs. */
const migrationInflight = new Map<string, Promise<LMBSettings>>();

/** One-time default flips for older settings files (v4: thorough + extra
 * context on; v5: codex window 30 -> 20; v6: codex tool calls off; v7: the
 * legacy codexDirectivesOverride becomes a custom "codex" preset). The caller
 * already holds the settings lock, including when loading triggers migration. */
function migrateSettings(userId: string, raw: Partial<LMBSettings>, fromVersion: number): Promise<LMBSettings> {
  const running = migrationInflight.get(userId);
  if (running) return running;
  const p = (async () => {
    const migratedPresets: LMBSettings["customPresets"] = [];
    const flipped: Partial<LMBSettings> = {
      ...raw,
      profiles: (Array.isArray(raw.profiles) ? raw.profiles : []).map((prof) => {
        const next = { ...prof };
        if (fromVersion < 4) {
          next.codexThorough = true;
          next.codexExtraContext = true;
        }
        if (fromVersion < 5
          && (next.codexWindowUnit === "messages" || next.codexWindowUnit === undefined)
          && next.codexWindowValue === 30) {
          next.codexWindowValue = 20;
        }
        if (fromVersion < 6) {
          next.codexUseTools = false;
        }
        if (fromVersion < 7) {
          const legacy = (next as Record<string, unknown>)["codexDirectivesOverride"];
          if (typeof legacy === "string" && legacy.trim()) {
            const key = `codex_migrated_${typeof next.id === "string" ? next.id : migratedPresets.length}`;
            migratedPresets.push({
              key,
              displayName: tr("backend.storage.flipped.directives", { hasName: typeof next.name === "string" && next.name.trim() ? "yes" : "no", name: typeof next.name === "string" ? next.name : "" }),
              prompt: legacy,
              category: "codex",
              createdAt: Date.now(),
            });
            next.codexPresetKey = key;
          }
          delete (next as Record<string, unknown>)["codexDirectivesOverride"];
        }
        return next;
      }),
      customPresets: [...(Array.isArray(raw.customPresets) ? raw.customPresets : []), ...migratedPresets],
    };
    const normalized = normalizeSettings(flipped);
    try {
      await spindle.userStorage.setJson(SETTINGS_PATH, normalized, { indent: 2, userId });
      warn(`settings migrated v${fromVersion} -> v${STORAGE_VERSION}`);
    } catch (err) {
      // The flip still applies in memory; the old on-disk version means the
      // next uncached load retries this write.
      warn(`settings v${STORAGE_VERSION} migration write failed, will retry: ${describeError(err)}`);
    }
    cacheSettings(userId, normalized);
    return normalized;
  })().finally(() => migrationInflight.delete(userId));
  migrationInflight.set(userId, p);
  return p;
}

export async function loadSettings(userId: string): Promise<LMBSettings> {
  const cached = settingsCache.get(userId);
  if (cached && Date.now() - cached.at < SETTINGS_CACHE_TTL_MS) {
    publishCacheMode(userId, cached.data);
    return cached.data;
  }
  return withSettingsLock(userId, () => loadSettingsUnlocked(userId));
}

/** Disk reads can migrate and write. Serialize them with saves so an older
 * read or migration cannot overwrite a newly saved profile or logs opt-out. */
async function loadSettingsUnlocked(userId: string): Promise<LMBSettings> {
  const cached = settingsCache.get(userId);
  if (cached && Date.now() - cached.at < SETTINGS_CACHE_TTL_MS) {
    publishCacheMode(userId, cached.data);
    return cached.data;
  }
  // Transport faults propagate: a locked mutation reading defaults here would
  // persist them over the user's file. Corrupt JSON is deterministic and
  // falls back to defaults so the next save can recover the install.
  const exists = await spindle.userStorage.exists(SETTINGS_PATH, userId);
  let raw: Partial<LMBSettings> | null = null;
  if (exists) {
    const text = await spindle.userStorage.read(SETTINGS_PATH, userId);
    try {
      raw = JSON.parse(text) as Partial<LMBSettings>;
    } catch (err) {
      warn(`settings.json is corrupt, using defaults until the next save: ${describeError(err)}`);
      raw = null;
    }
  }
  const diskVersion = diskVersionFor(raw);
  if (diskVersion > STORAGE_VERSION && !warnedNewerForUser.has(userId)) {
    warnedNewerForUser.add(userId);
    warn(`settings on disk are v${diskVersion}, this build understands v${STORAGE_VERSION}`);
  }
  // An older readable file gets its one-time flips applied and re-stamped.
  // Absent and corrupt files skip this: defaults already carry the current
  // version, and a corrupt file stays inspectable on disk until the next
  // real save.
  if (raw && diskVersion < STORAGE_VERSION) {
    return migrateSettings(userId, raw, diskVersion);
  }
  const normalized = normalizeSettings(raw);
  cacheSettings(userId, normalized);
  return normalized;
}

export async function saveSettings(userId: string, next: LMBSettings): Promise<LMBSettings> {
  return withSettingsLock(userId, async () => {
    const normalized = normalizeSettings(next);
    await spindle.userStorage.setJson(SETTINGS_PATH, normalized, { indent: 2, userId });
    cacheSettings(userId, normalized);
    return normalized;
  });
}

export async function patchSettings(userId: string, patch: Partial<LMBSettings>): Promise<LMBSettings> {
  return withSettingsLock(userId, async () => {
    const current = await loadSettingsUnlocked(userId);
    const next = { ...current, ...patch };
    const normalized = normalizeSettings(next);
    await spindle.userStorage.setJson(SETTINGS_PATH, normalized, { indent: 2, userId });
    cacheSettings(userId, normalized);
    return normalized;
  });
}

export async function mutateSettings(
  userId: string,
  fn: (current: LMBSettings) => LMBSettings | Promise<LMBSettings>,
): Promise<LMBSettings> {
  return withSettingsLock(userId, async () => {
    const current = await loadSettingsUnlocked(userId);
    const next = await fn(current);
    const normalized = normalizeSettings(next);
    await spindle.userStorage.setJson(SETTINGS_PATH, normalized, { indent: 2, userId });
    cacheSettings(userId, normalized);
    return normalized;
  });
}
