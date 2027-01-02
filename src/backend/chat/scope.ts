declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import { readMessages } from "../host/messages";
import { memoryScope, type LMBSettings } from "../../shared/settings";
import { type LMBProfile } from "../../shared/profile";
import { effectiveProfile, ensureLessons } from "../host/lessons";
import { loadSettings } from "../host/storage";
import { buildCoverage } from "../shelf/coverage";
import { syncHiddenForCoveredMessages } from "../shelf/visibility";
import { withCommitMutex } from "../host/commit-lock";

export async function chatScope(userId: string, chatId: string, settings: LMBSettings) {
  const scopes = settings.scopes;
  const lookup = scopes && !scopes["chat:" + chatId] && Object.keys(scopes).some(k => k.startsWith("character:"));
  const characterId = lookup ? (await spindle.chats.get(chatId, userId))?.character_id : null;
  return memoryScope(settings, chatId, characterId);
}

export interface ChatPolicy { settings: LMBSettings; profile: LMBProfile | null; books: boolean; codex: boolean; hideCovered: boolean }

/** What applies to one chat after account settings, chat and character scope, and the Codex lesson. */
export async function chatPolicy(userId: string, chatId: string, settings?: LMBSettings): Promise<ChatPolicy> {
  const current = settings ?? await loadSettings(userId);
  const scope = await chatScope(userId, chatId, current);
  const raw = current.profiles.find((p) => p.id === current.activeProfileId);
  const profile = raw ? effectiveProfile({ ...raw, codexEnabled: scope.codex }, await ensureLessons(userId)) : null;
  return { settings: current, profile, ...scope, hideCovered: scope.books && (profile?.hideCoveredMessages ?? true) };
}

// Only touch covered messages. Other extensions may have hidden unrelated turns.
export async function syncScopeVisibility(userId: string, chatId: string) {
  await withCommitMutex(userId, chatId, async () => {
    const { hideCovered } = await chatPolicy(userId, chatId);
    const coverage = await buildCoverage(chatId, userId);
    if (!coverage.coveredBy.size) return;
    const messages = await readMessages(chatId);
    await syncHiddenForCoveredMessages(chatId, messages, coverage, userId, hideCovered);
  });
}
