import type { MessageRows } from "../../shared/wire";

const ROWS: readonly MessageRows[] = ["none", "open", "all"];

/** What a panel has opened beyond the overview. It only grows, so two open panels never take rows from each other. */
export interface Shown { messages: MessageRows; entries: ReadonlySet<string> }
export const NOTHING_SHOWN: Shown = { messages: "none", entries: new Set() };

const shown = new Map<string, Shown & { chatId: string }>();

export function shownFor(userId: string, chatId: string | null): Shown {
  const current = shown.get(userId);
  return current && current.chatId === chatId ? current : NOTHING_SHOWN;
}

export function forgetShown(userId: string): void {
  shown.delete(userId);
}

/** Returns false when everything asked for was already being sent. */
export function addShown(userId: string, chatId: string, want: { messages?: unknown; entries?: unknown }): boolean {
  const before = shownFor(userId, chatId);
  const messages = ROWS[Math.max(ROWS.indexOf(before.messages), ROWS.indexOf(want.messages as MessageRows))]!;
  const ids = Array.isArray(want.entries) ? want.entries.filter((id): id is string => typeof id === "string") : [];
  const entries = new Set([...before.entries, ...ids]);
  if (messages === before.messages && entries.size === before.entries.size) return false;
  shown.set(userId, { chatId, messages, entries });
  return true;
}
