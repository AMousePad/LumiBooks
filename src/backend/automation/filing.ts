import { t as tr } from "../../i18n";
import { ensureChatEntrySettings } from "../shelf/entry-settings";
import { createFilingCheck } from "./filing-check";
import { notify } from "../host/notify";
import { describeError, warn } from "../host/runtime";
import { shortErrorText } from "../shelf/feedback";

export const filing = createFilingCheck({
  notify: (userId, tone, text) => void notify(userId, tone, text),
  syncEntrySettings: syncChatEntrySettings,
});


export async function syncChatEntrySettings(userId: string, chatId: string | null | undefined): Promise<void> {
  if (!chatId) return;
  try {
    const { summaryFailed, codexError } = await ensureChatEntrySettings(userId, chatId);
    if (summaryFailed) await notify(userId, "warn", tr("backend.entrySettings.summaryFailed", { failed: summaryFailed }));
    if (codexError) {
      warn(`Codex settings sync failed for ${chatId}: ${codexError}`);
      await notify(userId, "warn", tr("backend.entrySettings.codexFailed", { error: codexError }));
    }
  } catch (err) {
    warn(`entry settings sync failed for ${chatId}: ${describeError(err)}`);
    await notify(userId, "error", tr("backend.entrySettings.failed", { error: shortErrorText(err) }));
  }
}
