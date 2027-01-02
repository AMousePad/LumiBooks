import { approximateTokensFromChars } from "../../shared/numbers";
import { type LMBProfile } from "../../shared/profile";
import { type ChatMessage, sumApproxTokens } from "../rules/messages";

export function nonEmpty(m: ChatMessage): boolean {
  return !!(m.content || "").trim();
}

function sizeOf(messages: ChatMessage[], unit: "messages" | "tokens"): number {
  return unit === "messages" ? messages.length : sumApproxTokens(messages);
}

/** Reserve the most recent `lagValue` worth of messages, return the rest. */
export function trimLag(tail: ChatMessage[], unit: "messages" | "tokens", lagValue: number): ChatMessage[] {
  if (lagValue <= 0) return tail.slice();
  if (unit === "messages") {
    return lagValue >= tail.length ? [] : tail.slice(0, tail.length - lagValue);
  }
  let reserved = 0;
  let cutoff = tail.length;
  for (let i = tail.length - 1; i >= 0; i--) {
    reserved += approximateTokensFromChars((tail[i]!.content || "").length);
    cutoff = i;
    if (reserved >= lagValue) break;
  }
  if (reserved < lagValue) return [];
  return tail.slice(0, cutoff);
}

/** Take from the front until the window fills - whichever bound lands first,
 * the message count or the token breakpoint. A message-count window alone is
 * a footgun on verbose chats (30 long messages can be 80k+ tokens), so the
 * breakpoint co-limits it. Always takes at least one. */
export function takeWindow(
  compressible: ChatMessage[],
  unit: "messages" | "tokens",
  windowValue: number,
  tokenBreakpoint: number,
): ChatMessage[] {
  const budget = unit === "messages" ? Math.max(1000, tokenBreakpoint) : windowValue;
  const maxCount = unit === "messages" ? Math.max(1, windowValue) : compressible.length;
  const out: ChatMessage[] = [];
  let acc = 0;
  for (const m of compressible) {
    out.push(m);
    if (out.length >= maxCount) break;
    acc += approximateTokensFromChars((m.content || "").length);
    if (acc >= budget) break;
  }
  return out;
}

/** Auto-fire condition: the window is "full" at whichever arrives first -
 * the configured window, or the token breakpoint. */
export function windowReached(compressible: ChatMessage[], profile: LMBProfile): boolean {
  if (sizeOf(compressible, profile.codexWindowUnit) >= profile.codexWindowValue) return true;
  if (profile.codexWindowUnit === "messages"
    && sumApproxTokens(compressible) >= Math.max(1000, profile.codexTokenBreakpoint)) return true;
  return false;
}
