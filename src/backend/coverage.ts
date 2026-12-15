import { t as tr } from "../i18n";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import type { LMBProfile } from "../shared";
import type { CoverageStats } from "../types";
import { approximateTokensFromChars } from "../shared";
import { listLmbEntries, type LMBEntry } from "./world-book";
import { withCommitMutex } from "./summary-commit";

export type ChatMessage = Awaited<ReturnType<typeof spindle.chat.getMessages>>[number];
type ChatMessageDTO = ChatMessage;

/** Display old summaries using the same live host indexes as Compose. Message
 * IDs remain authoritative; old releases stored array offsets in these fields. */
export function withLiveMessageRanges(entries: LMBEntry[], messages: ChatMessageDTO[]): LMBEntry[] {
  const indexes = new Map(messages.map((m) => [m.id, m.index_in_chat]));
  return entries.map((entry) => {
    if (entry.meta.isRoot) return entry;
    let first = Infinity, last = -Infinity;
    for (const id of entry.meta.msgIds) {
      const index = indexes.get(id);
      if (index === undefined) continue;
      first = Math.min(first, index);
      last = Math.max(last, index);
    }
    if (!Number.isFinite(first)) return entry;
    return { ...entry, meta: { ...entry.meta, firstMsgIdx: first, lastMsgIdx: last } };
  });
}

export interface CoverageMap {
  coveredBy: Map<string, string>;
  activeEntries: LMBEntry[];
  volumes: LMBEntry[];
  arcs: LMBEntry[];
  chapters: LMBEntry[];
}

export async function buildCoverage(
  chatId: string,
  userId: string,
  preloadedEntries?: LMBEntry[],
  includeGhosts = false,
  selectedEntryIds?: ReadonlySet<string>,
): Promise<CoverageMap> {
  const allEntries = preloadedEntries ?? (await listLmbEntries(chatId, userId));
  // A manual chapter can replace only part of a staged ghost. Even if deleting
  // that ghost fails, none of its old summary may shadow the new chapter or
  // block generation of the remaining raw messages (including in Codex).
  const realCoverage = includeGhosts ? await buildCoverage(chatId, userId, allEntries) : undefined;
  // Ghost chapters are disabled entries (never injected, never hiding), but
  // automatic chapter generation must treat them as covering so their span isn't
  // summarized twice. Callers on the injection/hiding path leave includeGhosts off.
  const entries = allEntries.filter((e) => (!selectedEntryIds || selectedEntryIds.has(e.raw.id))
    && (!e.raw.disabled || (includeGhosts && e.meta.ghost === true
      && !e.meta.msgIds.some((id) => realCoverage!.coveredBy.has(id)))));
  const chapters = entries.filter((e) => e.meta.tier === 1);
  const arcs = entries.filter((e) => e.meta.tier === 2);
  const volumes = entries.filter((e) => e.meta.tier === 3);
  const byId = new Map(allEntries.map((e) => [e.raw.id, e]));
  const superseded = new Set<string>();
  const visitSources = (entry: LMBEntry, seen: Set<string>, fn: (source: LMBEntry) => void): void => {
    for (const id of entry.meta.sourceChapterEntryIds ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const source = byId.get(id);
      if (!source || source.meta.tier >= entry.meta.tier) continue;
      fn(source);
      visitSources(source, seen, fn);
    }
  };
  for (const entry of entries) visitSources(entry, new Set([entry.raw.id]), (source) => superseded.add(source.raw.id));
  const activeEntries = entries.filter((e) => !superseded.has(e.raw.id)).sort((a, b) => b.meta.tier - a.meta.tier);
  const coveredBy = new Map<string, string>();
  for (const entry of activeEntries) {
    const cover = (source: LMBEntry) => {
      for (const id of source.meta.msgIds) if (!coveredBy.has(id)) coveredBy.set(id, entry.raw.id);
    };
    cover(entry);
    visitSources(entry, new Set([entry.raw.id]), cover);
  }
  return { coveredBy, activeEntries, volumes, arcs, chapters };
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
  const lagSatisfied = sizeEligible(messages, profile.lagUnit, profile) >= profile.lagValue;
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

export function sumApproxTokens(messages: ChatMessageDTO[]): number {
  let total = 0;
  for (const m of messages) total += approximateTokensFromChars((m.content || "").length);
  return total;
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
    const currentlyHidden = !!(m.extra && (m.extra as Record<string, unknown>).hidden);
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
    const currentlyHidden = !!(m.extra && (m.extra as Record<string, unknown>).hidden);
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
  const messages = await spindle.chat.getMessages(chatId);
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
    const currentlyHidden = !!(m.extra && (m.extra as Record<string, unknown>).hidden);
    if (currentlyHidden !== desiredHiddenForCovered) hiddenBefore++;
  }
  if (hiddenBefore > 0) {
    await syncHiddenForCoveredMessages(chatId, messages, coverage, userId, desiredHiddenForCovered);
  }
  return { unhidden: unhiddenAfter + (desiredHiddenForCovered ? 0 : hiddenBefore), hidden: desiredHiddenForCovered ? hiddenBefore : 0 };
  });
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
