import { approximateTokensFromChars } from "../../shared/numbers";
import type { LMBProfile } from "../../shared/profile";
import type { ChatGetMessagesResultDTO } from "lumiverse-spindle-types";

export type ChatMessage = ChatGetMessagesResultDTO<{ light: true; includeExtra: false }>;
export type ChatMessageDTO = ChatMessage;

/** Messages delivered by events carry the flag in `extra`. */
export function isHidden(m: { hidden?: boolean; extra?: Record<string, unknown> }): boolean {
  return !!(m.hidden ?? m.extra?.hidden);
}

export function isExcluded(m: ChatMessageDTO): boolean {
  const md = (m as { metadata?: Record<string, unknown> }).metadata;
  return !!(md && md["lmb_excluded"] === true);
}

export function isEligibleForCount(m: ChatMessageDTO, _profile: LMBProfile): boolean {
  void _profile;
  if (isExcluded(m)) return false;
  const role = (m as { role?: string }).role;
  if (role === "system" || (m as { is_system?: boolean }).is_system) return false;
  return true;
}

function countEligible(messages: ChatMessageDTO[], profile: LMBProfile): number {
  let n = 0;
  for (const m of messages) if (isEligibleForCount(m, profile)) n++;
  return n;
}

function sumEligibleTokens(messages: ChatMessageDTO[], profile: LMBProfile): number {
  let n = 0;
  for (const m of messages) {
    if (!isEligibleForCount(m, profile)) continue;
    n += approximateTokensFromChars((m.content || "").length);
  }
  return n;
}

/** The one home for eligibility-weighted size, so window math can't drift
 * between coverage stats and ghost window selection. */
export function sizeEligible(
  messages: ChatMessageDTO[],
  unit: "messages" | "tokens",
  profile: LMBProfile,
): number {
  return unit === "tokens" ? sumEligibleTokens(messages, profile) : countEligible(messages, profile);
}

export function sumApproxTokens(messages: ChatMessageDTO[]): number {
  let total = 0;
  for (const m of messages) total += approximateTokensFromChars((m.content || "").length);
  return total;
}
