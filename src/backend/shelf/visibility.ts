import { readMessages } from "../host/messages";
import { t as tr } from "../../i18n";
import { listLmbEntries } from "../host/world-book";
import type { CoverageMap } from "../rules/coverage";
import { isHidden, type ChatMessageDTO, isExcluded } from "../rules/messages";
import { withCommitMutex } from "../host/commit-lock";
import { buildCoverage } from "./coverage";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export async function syncHiddenForCoveredMessages(
  chatId: string,
  messages: ChatMessageDTO[],
  coverage: CoverageMap,
  userId: string,
  desiredHidden: boolean,
): Promise<void> {
  void userId;
  const toFlip: string[] = [];
  for (const m of messages) {
    if (isExcluded(m)) continue;
    const isCovered = coverage.coveredBy.has(m.id);
    if (!isCovered) continue;
    const currentlyHidden = isHidden(m);
    if (desiredHidden && !currentlyHidden) toFlip.push(m.id);
    else if (!desiredHidden && currentlyHidden) toFlip.push(m.id);
  }
  await setHidden(chatId, toFlip, desiredHidden);
}

async function setHidden(chatId: string, ids: string[], hidden: boolean): Promise<void> {
  const failures: unknown[] = [];
  const CHUNK = 500;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    try {
      await spindle.chat.setMessagesHidden(chatId, slice, hidden);
      // Verify the final id independently. A successful bulk call does not
      // report which messages actually changed on the host.
      const last = slice.at(-1)!;
      if (typeof spindle.chat.isMessageHidden === "function" && await spindle.chat.isMessageHidden(chatId, last) !== hidden) {
        await spindle.chat.setMessageHidden(chatId, last, hidden);
      }
    } catch {
      for (const id of slice) {
        try { await spindle.chat.setMessageHidden(chatId, id, hidden); }
        catch (err) { failures.push(err); }
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, tr("backend.coverage.setHidden.couldNotUpdateVisibilityForMessagesRun", { length: failures.length }));
}

export function pickOrphanedHiddenIds(messages: ChatMessageDTO[], coverage: CoverageMap): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (isExcluded(m)) continue;
    const currentlyHidden = isHidden(m);
    if (!currentlyHidden) continue;
    if (coverage.coveredBy.has(m.id)) continue;
    out.push(m.id);
  }
  return out;
}

export async function unhideCoveredMessages(
  chatId: string,
  msgIds: string[],
  userId: string,
): Promise<void> {
  void userId;
  await setHidden(chatId, msgIds, false);
}

export async function resyncVisibility(
  chatId: string,
  userId: string,
  desiredHiddenForCovered: boolean,
): Promise<{ unhidden: number; hidden: number }> {
  return withCommitMutex(userId, chatId, async () => {
  const messages = await readMessages(chatId);
  const entries = await listLmbEntries(chatId, userId, true);
  const coverage = await buildCoverage(chatId, userId, entries);
  const orphanedHidden = pickOrphanedHiddenIds(messages, coverage);
  let hiddenBefore = 0;
  let unhiddenAfter = 0;
  if (orphanedHidden.length > 0) {
    await unhideCoveredMessages(chatId, orphanedHidden, userId);
    unhiddenAfter = orphanedHidden.length;
  }
  for (const m of messages) {
    if (isExcluded(m)) continue;
    if (!coverage.coveredBy.has(m.id)) continue;
    const currentlyHidden = isHidden(m);
    if (currentlyHidden !== desiredHiddenForCovered) hiddenBefore++;
  }
  if (hiddenBefore > 0) {
    await syncHiddenForCoveredMessages(chatId, messages, coverage, userId, desiredHiddenForCovered);
  }
  return { unhidden: unhiddenAfter + (desiredHiddenForCovered ? 0 : hiddenBefore), hidden: desiredHiddenForCovered ? hiddenBefore : 0 };
  });
}
