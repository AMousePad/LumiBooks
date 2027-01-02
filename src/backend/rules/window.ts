import { approximateTokensFromChars } from "../../shared/numbers";
import type { LMBProfile } from "../../shared/profile";
import type { CoverageStats } from "../../shared/wire";
import type { LMBEntry } from "../types";
import type { CoverageMap } from "./coverage";
import { type ChatMessageDTO, isEligibleForCount, isExcluded, sizeEligible } from "./messages";

export function computeCoverageStats(
  messages: ChatMessageDTO[],
  coverage: CoverageMap,
  profile: LMBProfile,
): CoverageStats {
  const totalMessages = messages.length;
  let coveredMessages = 0;
  let approxUncoveredTokens = 0;
  for (const m of messages) {
    if (coverage.coveredBy.has(m.id)) {
      coveredMessages++;
    } else {
      approxUncoveredTokens += approximateTokensFromChars((m.content || "").length);
    }
  }
  const uncoveredMessages = totalMessages - coveredMessages;
  const lagSatisfied = countCompressibleEligible(messages, coverage, profile) > 0;
  const windowAvailable = selectUncoveredChapterWindow(messages, coverage, profile).length > 0;

  return {
    totalMessages,
    coveredMessages,
    uncoveredMessages,
    approxUncoveredTokens,
    lagSatisfied,
    windowAvailable,
  };
}

export function countCompressibleEligible(
  messages: ChatMessageDTO[],
  coverage: CoverageMap,
  profile: LMBProfile,
): number {
  const compressible = trimLagFromTail(messages, profile).filter((m) => !coverage.coveredBy.has(m.id));
  return sizeEligible(compressible, profile.windowUnit, profile);
}

/** Ghosts due for filing. Once lag + window is reached, a ghost holding those messages files whole, even into the lag. */
export function ghostsToFile(entries: LMBEntry[], messages: ChatMessageDTO[], real: CoverageMap, profile: LMBProfile): LMBEntry[] {
  const pastLag = new Set(trimLagFromTail(messages, profile).map((m) => m.id));
  const live = new Set(messages.map((m) => m.id));
  const coveredBy = new Map(real.coveredBy);
  const due: LMBEntry[] = [];
  const pending = entries.filter((e) => e.meta.tier === 1 && e.meta.ghost === true && e.raw.disabled
    && e.meta.msgIds.length > 0 && e.meta.msgIds.every((id) => live.has(id)));
  const free = (e: LMBEntry) => !due.includes(e) && !e.meta.msgIds.some((id) => coveredBy.has(id));
  const take = (e: LMBEntry) => {
    due.push(e);
    for (const id of e.meta.msgIds) coveredBy.set(id, e.raw.id);
  };
  for (const e of pending) if (free(e) && e.meta.msgIds.every((id) => pastLag.has(id))) take(e);
  for (;;) {
    const window = new Set(selectUncoveredChapterWindow(messages, { ...real, coveredBy }, profile).map((m) => m.id));
    const next = pending.find((e) => free(e) && e.meta.msgIds.some((id) => window.has(id)));
    if (!next) return due;
    take(next);
  }
}

export function trimLagFromTail(uncoveredTail: ChatMessageDTO[], profile: LMBProfile): ChatMessageDTO[] {
  if (uncoveredTail.length === 0) return [];
  if (profile.lagValue <= 0) return uncoveredTail.slice();
  if (profile.lagUnit === "messages") {
    let counted = 0;
    let cutoffIdx = uncoveredTail.length;
    for (let i = uncoveredTail.length - 1; i >= 0; i--) {
      if (isEligibleForCount(uncoveredTail[i]!, profile)) {
        counted++;
        if (counted >= profile.lagValue) {
          cutoffIdx = i;
          break;
        }
      }
    }
    if (counted < profile.lagValue) return [];
    return uncoveredTail.slice(0, cutoffIdx);
  }
  let lagged = 0;
  let cutoffIdx = 0;
  for (let i = uncoveredTail.length - 1; i >= 0; i--) {
    if (isEligibleForCount(uncoveredTail[i]!, profile)) {
      lagged += approximateTokensFromChars((uncoveredTail[i]!.content || "").length);
    }
    cutoffIdx = i;
    if (lagged >= profile.lagValue) break;
  }
  if (lagged < profile.lagValue) return [];
  return uncoveredTail.slice(0, cutoffIdx);
}

/**
 * Chapter windows fill from the EARLIEST uncovered gap rather than the
 * contiguous tail, so a hole left by manual selections or deleted summaries gets
 * refilled instead of stranded behind later coverage. A gap bounded by later
 * coverage or an exclusion files at whatever size it has; an open tail
 * waits for a full window unless the user explicitly files a partial chapter.
 */
export function selectUncoveredChapterWindow(
  messages: ChatMessageDTO[],
  coverage: CoverageMap,
  effProfile: LMBProfile,
  allowPartial = false,
): ChatMessageDTO[] {
  const kept = trimLagFromTail(messages, effProfile);
  const closesRun = (m: ChatMessageDTO) => coverage.coveredBy.has(m.id) || isExcluded(m);
  let i = 0;
  while (i < kept.length) {
    while (i < kept.length && closesRun(kept[i]!)) i++;
    if (i >= kept.length) return [];
    const run: ChatMessageDTO[] = [];
    let bounded = false;
    while (i < kept.length) {
      const m = kept[i]!;
      if (closesRun(m)) {
        bounded = true;
        break;
      }
      run.push(m);
      i++;
    }
    // The first reserved message can close the gap without entering its window.
    // Trimming lag must not erase that boundary and strand a short older gap.
    if (i === kept.length && messages[i] && closesRun(messages[i]!)) bounded = true;
    const runSize = sizeEligible(run, effProfile.windowUnit, effProfile);
    if (!allowPartial && !bounded && runSize < effProfile.windowValue) return [];
    // A bounded gap with no eligible content (only excluded or system
    // messages) can never file a real summary: scan past it or a backlog drain
    // would pay an LLM call to summarize nothing, or worse stall on it forever.
    if (runSize === 0) continue;
    const window = selectNextChapterWindow(run, { ...effProfile, lagValue: 0 });
    if (window.length > 0) return window;
  }
  return [];
}

/**
 * An entry's live end position: the highest current index among its source
 * messages, falling back to the stored meta index when none survive. Shared by
 * ghost previous-memories and the codex story-so-far filter so the two behind-
 * the-window boundaries stay in lockstep.
 */
export function liveEndPosition(
  msgIds: string[],
  storedLastMsgIdx: number | undefined,
  posById: Map<string, number>,
): number {
  let end = -1;
  for (const id of msgIds) {
    const p = posById.get(id);
    if (typeof p === "number" && p > end) end = p;
  }
  if (end !== -1) return end;
  return typeof storedLastMsgIdx === "number" ? storedLastMsgIdx : Number.MAX_SAFE_INTEGER;
}

export function selectNextChapterWindow(
  uncoveredTail: ChatMessageDTO[],
  profile: LMBProfile,
): ChatMessageDTO[] {
  const compressible = trimLagFromTail(uncoveredTail, profile);
  if (compressible.length === 0) return [];
  if (profile.windowUnit === "messages") {
    const out: ChatMessageDTO[] = [];
    let counted = 0;
    for (const m of compressible) {
      if (isExcluded(m)) {
        if (out.length > 0) break;
        continue;
      }
      out.push(m);
      if (isEligibleForCount(m, profile)) {
        counted++;
        if (counted >= profile.windowValue) break;
      }
    }
    return out;
  }
  return takeUntilTokens(compressible, profile.windowValue, profile);
}

function takeUntilTokens(messages: ChatMessageDTO[], maxTokens: number, profile: LMBProfile): ChatMessageDTO[] {
  const out: ChatMessageDTO[] = [];
  let acc = 0;
  for (const m of messages) {
    if (isExcluded(m)) {
      if (out.length > 0) break;
      continue;
    }
    out.push(m);
    if (isEligibleForCount(m, profile)) {
      acc += approximateTokensFromChars((m.content || "").length);
    }
    if (acc >= maxTokens) break;
  }
  return out;
}

/** A manual selection is one chapter, except across an explicit exclusion. */
export function selectedChapterRuns(messages: ChatMessageDTO[], ids: readonly string[]): string[][] {
  const selected = new Set(ids);
  const runs: string[][] = [];
  let current: string[] = [];
  for (const message of messages) {
    if (isExcluded(message)) {
      if (current.length) runs.push(current);
      current = [];
    } else if (selected.has(message.id)) current.push(message.id);
  }
  if (current.length) runs.push(current);
  return runs;
}
