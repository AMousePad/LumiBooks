import { t as tr } from "../../i18n";
import { mergeProfilePatch } from "../../shared/profile-patch";
import { isExtraCategory, presetKeyFor, presetKeyPatch } from "../../prompts/categories";
import { enterCacheFriendly, leaveCacheFriendly } from "../../shared/cache-friendly";
import { makeDefaultProfile, normalizeCustomPreset, normalizeProfile } from "../../shared/profile";
import { SCOPE_MODES, type ScopeMode } from "../../shared/settings";
import { syncChatEntrySettings } from "../automation/filing";
import { lumiCacheAvailable } from "../host/lumicache";
import { forgetRegexScripts } from "../events/connection";
import { notify } from "../host/notify";
import { codexGated, ensureLessons, skipCourseSeal } from "../host/lessons";
import { profileSaveAcks, pushState } from "../panel/push";
import { parseStmbPresetExport } from "../../prompts/presets";
import { listRegexScriptsPage, missingScriptIds } from "../host/regex";
import { describeError, send, warn } from "../host/runtime";
import { chatPolicy, syncScopeVisibility } from "../chat/scope";
import { getBusy } from "../shelf/busy";
import { shortErrorText } from "../shelf/feedback";
import { cleanupGhostsAfterModeOff, extraContextActive } from "../shelf/ghosts";
import { loadSettings, mutateSettings, patchSettings } from "../host/storage";
import { applySummaryActivation, followChatName } from "../host/world-book";
import type { MessageHandlers } from "./types";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

/** Shared by the profile handlers: when the resulting active profile lacks
 * effective extra mode, pending ghosts in this chat must not strand. */
async function cleanupGhostsIfModeOff(userId: string, chatId: string, context: string): Promise<void> {
  const { profile } = await chatPolicy(userId, chatId);
  if (!profile || extraContextActive(profile)) return;
  await cleanupGhostsAfterModeOff(chatId, profile, userId).catch((err) => {
    warn(`${context} ghost cleanup failed: ${describeError(err)}`);
    return notify(userId, "error", tr("backend.filingCheck.failed", { error: shortErrorText(err) }));
  });
}


export const settingsHandlers = {
  async set_scope(msg, userId) {
    const chat = await spindle.chats.get(msg.chatId, userId);
    const id = msg.target === "chat" ? chat?.id : chat?.character_id;
    if (!id || (msg.mode && !SCOPE_MODES.includes(msg.mode as ScopeMode))) return;
    if (getBusy(userId).some(b => msg.target === "character" || b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.waitForTheCurrentTaskToFinish"));
      await pushState(userId, msg.chatId);
      return;
    }
    await mutateSettings(userId, cur => {
      const scopes = { ...cur.scopes };
      const key = msg.target + ":" + id;
      if (msg.mode) scopes[key] = msg.mode as ScopeMode;
      else delete scopes[key];
      return { ...cur, scopes };
    });
    await syncScopeVisibility(userId, msg.chatId);
    await pushState(userId, msg.chatId);
  },

  async regex_scripts_page(msg, userId) {
    try {
      const page = await listRegexScriptsPage(userId, msg.offset, msg.query,
        (progress) => send({ type: "regex_scripts_page", requestId: msg.requestId, progress }, userId), msg.refresh);
      send({ type: "regex_scripts_page", requestId: msg.requestId, page }, userId);
      if (msg.refresh || (!msg.offset && !msg.query)) {
        const settings = await loadSettings(userId);
        const selected = settings.profiles.flatMap(p => [...p.regexIncomingScriptIds, ...p.regexOutgoingScriptIds]);
        await missingScriptIds(userId, selected).then(ids => forgetRegexScripts(userId, ids))
          .catch(err => warn("Regex verification failed " + describeError(err)));
      }
    } catch (err) {
      send({ type: "regex_scripts_page", requestId: msg.requestId, error: describeError(err) }, userId);
    }
  },

  async cache_friendly_set(msg, userId) {
    const current = await loadSettings(userId);
    if (msg.enabled === current.cacheFriendly) return;
    // Before the Codex course, the user picks Codex off or skips the course to force it on.
    const gated = msg.enabled && codexGated(await ensureLessons(userId));
    const codexChoice = gated && (msg.codex === "off" || msg.codex === "force") ? msg.codex : null;
    if (msg.enabled) {
      if (gated && !codexChoice) {
        await notify(userId, "warn", tr("backend.cacheFriendly.finishCodexCourse"));
        return;
      }
      if (!(await lumiCacheAvailable())) {
        await notify(userId, "error", tr("backend.cacheFriendly.needsLumiCache"));
        return;
      }
      if (codexChoice === "force") await skipCourseSeal(userId, "codex");
    }
    await mutateSettings(userId, (cur) => msg.enabled
      ? { ...cur, cacheFriendly: true, cacheFriendlySummaryMode: cur.summaryActivationMode, profiles: cur.profiles.map((p) =>
        enterCacheFriendly(codexChoice && p.id === cur.activeProfileId ? { ...p, codexEnabled: codexChoice === "force" } : p)) }
      : { ...cur, cacheFriendly: false, summaryActivationMode: cur.cacheFriendlySummaryMode ?? cur.summaryActivationMode, cacheFriendlySummaryMode: null, profiles: cur.profiles.map(leaveCacheFriendly) });
    await pushState(userId, msg.chatId);
    if (msg.enabled) {
      const after = await loadSettings(userId);
      const codexOn = after.profiles.find((p) => p.id === after.activeProfileId)?.codexEnabled;
      await notify(userId, "info", codexOn ? tr("backend.cacheFriendly.enabledCost") : tr("backend.cacheFriendly.enabledNoCodex"));
    }
    await syncChatEntrySettings(userId, msg.chatId);
    if (msg.chatId) await cleanupGhostsIfModeOff(userId, msg.chatId, "cache-friendly-off");
    await pushState(userId, msg.chatId);
  },

  async save_settings(msg, userId) {
    await patchSettings(userId, msg.patch);
    if ("enabled" in msg.patch && msg.chatId) await syncScopeVisibility(userId, msg.chatId);
    if ("profiles" in msg.patch || "activeProfileId" in msg.patch || "summaryActivationMode" in msg.patch) {
      await syncChatEntrySettings(userId, msg.chatId);
    }
    if (msg.patch.followChatNames && msg.chatId) {
      await followChatName(msg.chatId, userId).catch((err) => notify(userId, "warn", tr("backend.index.messages.followChatNameFailed", { error: shortErrorText(err) })));
    }
    await pushState(userId, msg.chatId);
  },

  async save_profile(msg, userId) {
    const incoming = msg.profile;
    const id = typeof incoming?.id === "string" && incoming.id.trim() ? incoming.id : null;
    if (!id) {
      send({ type: "error", text: tr("backend.index.messages.invalidProfilePayload") }, userId);
      return;
    }
    let prevHide: boolean | null = null;
    let nextHide: boolean | null = null;
    let prevExtra: boolean | null = null;
    let nextExtra: boolean | null = null;
    let activeBefore: string | null = null;
    let missing = false;
    const save = msg.save;
    const ack = () => {
      if (!save) return;
      const sessions = profileSaveAcks.get(userId) ?? new Map<string, number>();
      sessions.set(save.session, Math.max(sessions.get(save.session) ?? 0, save.seq));
      profileSaveAcks.set(userId, sessions);
    };
    try { await mutateSettings(userId, (cur) => {
      activeBefore = cur.activeProfileId;
      const existing = cur.profiles.find((p) => p.id === id);
      if (!existing) {
        missing = true;
        return cur;
      }
      const merged = normalizeProfile({ ...mergeProfilePatch(existing, incoming), id });
      if (!merged) return cur;
      prevHide = existing.hideCoveredMessages;
      nextHide = merged.hideCoveredMessages;
      prevExtra = extraContextActive(existing);
      nextExtra = extraContextActive(merged);
      return { ...cur, profiles: cur.profiles.map((p) => (p.id === id ? merged : p)) };
    }); } finally {
      // Acknowledged even when dropped or failed, so the UI stops overlaying an edit the backend never kept.
      ack();
    }
    if (missing) {
      warn(`save_profile dropped: no profile with id "${id}"`);
      send({ type: "error", text: tr("backend.index.messages.profileNoLongerExists", { id: id }) }, userId);
      return;
    }
    if (
      prevHide !== null
      && nextHide !== null
      && prevHide !== nextHide
      && id === activeBefore
      && msg.chatId
    ) {
      try {
        await syncScopeVisibility(userId, msg.chatId);
      } catch (err) {
        warn(`hideCoveredMessages re-sync failed: ${describeError(err)}`);
      }
    }
    if (id === activeBefore && ["codexActivationMode", "codexInjectionPosition", "codexInjectionDepth", "codexTokenLimits"].some((key) => key in incoming)) {
      await pushState(userId, msg.chatId);
      await syncChatEntrySettings(userId, msg.chatId);
    }
    // The effective-mode off transition (extra toggle OR codex disable)
    // must clean up pending ghosts here too, independent of automation.
    if (prevExtra === true && nextExtra === false && id === activeBefore && msg.chatId) {
      await cleanupGhostsIfModeOff(userId, msg.chatId, "mode-off");
    }
    await pushState(userId, msg.chatId);
  },

  async save_samplers(msg, userId) {
    await mutateSettings(userId, (cur) => {
      const idx = cur.profiles.findIndex((p) => p.id === msg.profileId);
      if (idx === -1) return cur;
      const current = cur.profiles[idx]!;
      const profiles = cur.profiles.slice();
      if (msg.target === "codex") {
        profiles[idx] = { ...current, codexSamplers: { ...current.codexSamplers, ...msg.samplers } };
      } else {
        profiles[idx] = { ...current, samplers: { ...current.samplers, ...msg.samplers } };
      }
      return { ...cur, profiles };
    });
    await pushState(userId, msg.chatId);
  },

  async create_profile(msg, userId) {
    let missing = false;
    await mutateSettings(userId, (cur) => {
      const id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const name = (msg.name || tr("backend.index.next.newProfile")).slice(0, 60);
      const source = msg.copyFromId ? cur.profiles.find((p) => p.id === msg.copyFromId) : makeDefaultProfile(id, name);
      if (!source) { missing = true; return cur; }
      const next = { ...structuredClone(source), id, name };
      return { ...cur, profiles: [...cur.profiles, next], activeProfileId: id };
    });
    if (missing) {
      send({ type: "error", text: tr("backend.index.messages.profileNoLongerExists", { id: msg.copyFromId! }) }, userId);
      return;
    }
    await syncChatEntrySettings(userId, msg.chatId);
    if (msg.chatId) await cleanupGhostsIfModeOff(userId, msg.chatId, "profile-create");
    await pushState(userId, msg.chatId);
  },

  async delete_profile(msg, userId) {
    let warned = false;
    await mutateSettings(userId, (cur) => {
      if (cur.profiles.length <= 1) {
        warned = true;
        return cur;
      }
      const profiles = cur.profiles.filter((p) => p.id !== msg.profileId);
      const activeProfileId = cur.activeProfileId === msg.profileId ? profiles[0]!.id : cur.activeProfileId;
      return { ...cur, profiles, activeProfileId };
    });
    if (warned) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaKeepsAtLeastOneProfile"));
    }
    // Deleting the active profile falls back to another one, which may
    // lack effective extra mode: same ghost cleanup as set_active_profile.
    await syncChatEntrySettings(userId, msg.chatId);
    if (msg.chatId) {
      await cleanupGhostsIfModeOff(userId, msg.chatId, "profile-delete");
    }
    await pushState(userId, msg.chatId);
  },

  async set_active_profile(msg, userId) {
    await mutateSettings(userId, (cur) => {
      if (!cur.profiles.some((p) => p.id === msg.profileId)) return cur;
      return { ...cur, activeProfileId: msg.profileId };
    });
    await syncChatEntrySettings(userId, msg.chatId);
    // Switching to a profile without effective extra mode strands any
    // pending ghosts: they belong to the chat, not the profile.
    if (msg.chatId) {
      await cleanupGhostsIfModeOff(userId, msg.chatId, "profile-switch");
    }
    await pushState(userId, msg.chatId);
  },

  async set_summary_activation(msg, userId) {
    await patchSettings(userId, { summaryActivationMode: msg.mode });
    const { updated, failed } = msg.chatId ? await applySummaryActivation(msg.chatId, userId) : { updated: 0, failed: 0 };
    await notify(userId, failed ? "warn" : "info", failed
      ? tr("backend.index.messages.recallSettingSavedEntryOrBookUpdates", { failed: failed })
      : tr("backend.index.messages.summaryRecallSavedEntriesUpdated", { updated: updated }));
    await pushState(userId, msg.chatId);
  },

  async import_preset(msg, userId) {
    const parsed = parseStmbPresetExport(msg.raw, msg.category);
    if (parsed.length === 0) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaFoundNoUsablePresetsInThat"));
      return;
    }
    await mutateSettings(userId, (cur) => {
      const merged = [...cur.customPresets];
      for (const p of parsed) {
        const existing = merged.findIndex((c) => c.key === p.key && c.category === msg.category);
        const record = { ...p, category: msg.category, createdAt: Date.now() };
        if (existing >= 0) merged[existing] = record;
        else merged.push(record);
      }
      return { ...cur, customPresets: merged };
    });
    await notify(userId, "success", tr("backend.index.messages.memoriaImportedPreset", { length: parsed.length }));
    await pushState(userId, msg.chatId);
  },

  async save_custom_preset(msg, userId) {
    const next = normalizeCustomPreset(msg.preset);
    if (!next) {
      send({ type: "error", text: tr("backend.index.messages.invalidPresetPayload") }, userId);
      return;
    }
    await mutateSettings(userId, (cur) => {
      const idx = cur.customPresets.findIndex((p) => p.key === next.key && p.category === next.category);
      const list = cur.customPresets.slice();
      if (idx >= 0) list[idx] = next; else list.push(next);
      return { ...cur, customPresets: list };
    });
    await pushState(userId, msg.chatId);
  },

  async delete_custom_preset(msg, userId) {
    const fallbackChapter = "summary";
    const fallbackArc = "arc_default";
    const fallbackVolume = "volume_default";
    const fallbackCodex = "codex_default";
    await mutateSettings(userId, (cur) => {
      const list = cur.customPresets.filter((p) => !(p.key === msg.key && p.category === msg.category));
      const profiles = cur.profiles.map((p) => {
        if (msg.category === "chapter" && p.chapterPresetKey === msg.key) {
          return { ...p, chapterPresetKey: fallbackChapter };
        }
        if (msg.category === "arc" && p.arcPresetKey === msg.key) {
          return { ...p, arcPresetKey: fallbackArc };
        }
        if (msg.category === "volume" && p.volumePresetKey === msg.key) {
          return { ...p, volumePresetKey: fallbackVolume };
        }
        if (msg.category === "codex" && p.codexPresetKey === msg.key) {
          return { ...p, codexPresetKey: fallbackCodex };
        }
        if (isExtraCategory(msg.category) && presetKeyFor(p, msg.category) === msg.key) {
          return { ...p, higherTierPresetKeys: { ...p.higherTierPresetKeys, ...presetKeyPatch(msg.category, "").higherTierPresetKeys } };
        }
        return p;
      });
      return { ...cur, customPresets: list, profiles };
    });
    await pushState(userId, msg.chatId);
  },
} satisfies Partial<MessageHandlers>;
