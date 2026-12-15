declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import { memoryScope, type LMBSettings } from "../shared";
import { loadSettings } from "./storage";
import { buildCoverage, syncHiddenForCoveredMessages } from "./coverage";
import { withCommitMutex } from "./summary-commit";

export async function chatScope(userId: string, chatId: string, settings: LMBSettings) {
  const scopes = settings.scopes;
  const lookup = scopes && !scopes["chat:" + chatId] && Object.keys(scopes).some(k => k.startsWith("character:"));
  const characterId = lookup ? (await spindle.chats.get(chatId, userId))?.character_id : null;
  return memoryScope(settings, chatId, characterId);
}

// Only touch covered messages. Other extensions may have hidden unrelated turns.
export async function syncScopeVisibility(userId: string, chatId: string) {
  await withCommitMutex(userId, chatId, async () => {
    const settings = await loadSettings(userId);
    const profile = settings.profiles.find(p => p.id === settings.activeProfileId);
    const scope = await chatScope(userId, chatId, settings);
    const coverage = await buildCoverage(chatId, userId);
    if (!coverage.coveredBy.size) return;
    const messages = await spindle.chat.getMessages(chatId);
    await syncHiddenForCoveredMessages(chatId, messages, coverage, userId, scope.books && !!profile?.hideCoveredMessages);
  });
}
