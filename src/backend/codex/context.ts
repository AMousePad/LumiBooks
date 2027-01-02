import type { WorldBookEntryDTO } from "lumiverse-spindle-types";
import { approximateTokensFromChars } from "../../shared/numbers";
import { CODEX_ENTRY_EXTENSION_KEY, EXTENSION_KEY } from "../../shared/entry-meta";
import { type LMBProfile } from "../../shared/profile";
import { buildCoverage } from "../shelf/coverage";
import { type ChatMessage, isExcluded } from "../rules/messages";
import { liveEndPosition } from "../rules/window";
import { renderTranscript } from "../shelf/summarizer";
import { findBookForChat, listAllEntries, listLmbEntries } from "../host/world-book";
import { type LMBEntry } from "../types";
import { codexMaxInputTokens } from "./agent";
import type { PlannedRun } from "./plan";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

/** The lore reference budget in tokens: a share of the codex max input, or
 * the profile's flat cap (0 = no limit). */
export function effectiveLoreLimitTokens(profile: LMBProfile): number {
  if (profile.codexLoreLimitUnit === "tokens") return profile.codexLoreLimitTokens;
  return Math.max(1, Math.floor((codexMaxInputTokens(profile) * profile.codexLoreLimitPercent) / 100));
}

/**
 * Non-LumiBooks activated lore for the agent's canon reference: character
 * books, world info, persona books - everything the host activated except
 * our own summary entries. getActivated returns metadata only, so contents
 * are resolved through each foreign book's entry list, then packed in the
 * host's own activation order. The default sends everything the host
 * activated (it already curated the set by relevance); a profile limit
 * (limitTokens > 0) skips whole entries past the budget, dropping the
 * activation-order tail rather than cutting an entry mid-fact.
 */
export async function activatedLoreText(chatId: string, userId: string, limitTokens: number): Promise<string | null> {
  const activated = await spindle.world_books.getActivated(chatId, userId).catch(() => null);
  if (!activated || activated.length === 0) return null;
  const ourBookId = await findBookForChat(chatId, userId).catch(() => null);

  const bookIds = new Set<string>();
  for (const a of activated) {
    if (a.bookId && a.bookId !== ourBookId) bookIds.add(a.bookId);
  }
  if (bookIds.size === 0) return null;
  const entryById = new Map<string, WorldBookEntryDTO>();
  for (const bookId of bookIds) {
    for (const entry of await listAllEntries(bookId, userId).catch(() => [])) {
      entryById.set(entry.id, entry);
    }
  }

  const capChars = limitTokens > 0 ? limitTokens * 4 : Number.POSITIVE_INFINITY;
  const parts: string[] = [];
  let used = 0;
  let skipped = false;
  for (const a of activated) {
    if (!a.bookId || a.bookId === ourBookId) continue;
    const entry = entryById.get(a.id);
    if (!entry) continue;
    const ext = (entry.extensions || {}) as Record<string, unknown>;
    if (ext[EXTENSION_KEY]) continue;
    // Our own codex mirror activating back into the agent's canon reference
    // would be a feedback loop, not lore.
    if (ext[CODEX_ENTRY_EXTENSION_KEY]) continue;
    const content = (entry.content || "").trim();
    if (!content) continue;
    const label = (entry.comment || "").trim();
    const block = label ? `[${label}]\n${content}` : content;
    // Skip over-budget blocks instead of stopping: one oversized entry must
    // not shadow every smaller entry behind it.
    if (used + block.length > capChars) {
      skipped = true;
      continue;
    }
    parts.push(block);
    used += block.length;
  }
  if (skipped) parts.push(LORE_OMITTED_MARKER);
  // The marker is pushed before the empty check so an all-oversized set still
  // signals that canon existed rather than vanishing silently.
  if (parts.length === 0) return null;
  return parts.join("\n\n");
}

export const LORE_OMITTED_MARKER = "[...more lore omitted for size...]";

/**
 * Extra-context mode: recent chapter summaries (ghost or promoted) covering
 * the span behind the chunk, mirroring the previous-memories block the
 * chapter summarizer gets. Ghost chapters exist precisely so this context
 * reaches all the way up to the codex cursor instead of stopping at the
 * injection lag.
 */
export async function storySoFarText(
  chatId: string,
  userId: string,
  profile: LMBProfile,
  chunkFirstIdx: number,
  posById: Map<string, number>,
): Promise<string | null> {
  if (!profile.codexExtraContext || profile.codexStorySoFarCount <= 0) return null;
  const entries = await listLmbEntries(chatId, userId).catch(() => []);
  // chunkFirstIdx is a live position, so compare each chapter's LIVE end, not
  // its stored meta index which goes stale after deletions - otherwise a
  // future chapter could leak into this behind-the-window context block.
  const prior = entries
    .filter(
      (e) =>
        e.meta.tier === 1
        && !e.meta.isRoot
        && liveEndPosition(e.meta.msgIds, e.meta.lastMsgIdx, posById) < chunkFirstIdx,
    )
    .sort((a, b) => (a.meta.firstMsgIdx ?? 0) - (b.meta.firstMsgIdx ?? 0))
    .slice(-profile.codexStorySoFarCount);
  if (prior.length === 0) return null;
  return prior.map((c) => c.raw.content || "").filter(Boolean).join("\n\n");
}

/** Live positional span of an entry's covered messages. */
function liveSpan(e: LMBEntry, posById: Map<string, number>): { start: number; end: number } {
  let start = Number.MAX_SAFE_INTEGER;
  let end = -1;
  for (const id of e.meta.msgIds) {
    const p = posById.get(id);
    if (p === undefined) continue;
    if (p < start) start = p;
    if (p > end) end = p;
  }
  return { start, end };
}

function entryBlock(e: LMBEntry): string {
  const head = (e.raw.comment || "").trim();
  const text = (e.raw.content || "").trim();
  return head ? `[${head}]\n${text}` : text;
}

interface SummaryBatch {
  endIdx: number;
  blocks: string[];
}

/** Next fast-mode batch of chapter summaries (raw gaps spliced in), packed
 * to one pass's token budget; null once no summarized span lies ahead. */
export function nextSummaryBatch(plan: PlannedRun, chapters: LMBEntry[], profile: LMBProfile): SummaryBatch | null {
  const posById = new Map(plan.messages.map((m, i) => [m.id, i] as const));
  const spans = chapters
    .map((e) => ({ e, ...liveSpan(e, posById) }))
    .filter((s) => s.end >= plan.startPos && s.start !== Number.MAX_SAFE_INTEGER)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (spans.length === 0) return null;

  const budget = Math.max(4000, profile.codexTokenBreakpoint);
  const blocks: string[] = [];
  let used = 0;
  let pos = plan.startPos;
  let endIdx = -1;
  for (const s of spans) {
    if (s.end < pos) continue;
    if (s.start > pos) {
      let gapEnd = s.start - 1;
      // A gap opening the batch splits at the budget instead of shipping unbounded.
      if (blocks.length === 0) {
        let acc = 0;
        for (let i = pos; i < s.start; i++) {
          acc += approximateTokensFromChars((plan.messages[i]!.content || "").length);
          if (acc >= budget && i < s.start - 1) {
            gapEnd = i;
            break;
          }
        }
      }
      const gapText = renderTranscript(plan.messages.slice(pos, gapEnd + 1), true, pos);
      if (gapText.trim()) {
        const gapTokens = approximateTokensFromChars(gapText.length);
        if (blocks.length > 0 && used + gapTokens > budget) break;
        blocks.push(`RAW TURNS (no chapter covers messages ${pos + 1}-${gapEnd + 1} of ${plan.messages.length}):\n${gapText}`);
        used += gapTokens;
      }
      // The gap consumes with this batch, not the final raw pass.
      pos = gapEnd + 1;
      endIdx = Math.max(endIdx, gapEnd);
      if (gapEnd < s.start - 1) break;
      if (used >= budget) break;
    }
    const block = entryBlock(s.e);
    const tokens = approximateTokensFromChars(block.length);
    if (blocks.length > 0 && used + tokens > budget) break;
    blocks.push(block);
    used += tokens;
    pos = Math.max(pos, s.end + 1);
    endIdx = Math.max(endIdx, s.end);
    if (used >= budget) break;
  }
  if (endIdx < plan.startPos || blocks.length === 0) return null;
  return { endIdx, blocks };
}

/** The story as its filed summaries (ghosts included, raw gaps spliced in,
 * oldest first) plus the raw uncovered tail - the ultra input shape. */
export async function activeStoryContext(
  chatId: string,
  userId: string,
  messages: ChatMessage[],
): Promise<{ books: string[]; tailTranscript: string | null }> {
  const entries = await listLmbEntries(chatId, userId);
  const coverage = await buildCoverage(chatId, userId, entries, true);
  const posById = new Map(messages.map((m, i) => [m.id, i] as const));
  // Entries with no live span (roots, dead chapters) sort by their stored
  // index; roots carry negative indexes so pre-history leads.
  const items = coverage.activeEntries
    .map((e) => {
      const s = liveSpan(e, posById);
      return { pos: s.start !== Number.MAX_SAFE_INTEGER ? s.start : (e.meta.firstMsgIdx ?? 0), text: entryBlock(e) };
    })
    .filter((b) => b.text);
  // Tail starts after the LAST covered message; keying on the first
  // uncovered one would let one excluded message force a whole-chat raw dump.
  let lastCovered = -1;
  for (let i = 0; i < messages.length; i++) {
    if (coverage.coveredBy.has(messages[i]!.id)) lastCovered = i;
  }
  const tailStart = lastCovered + 1;
  // Uncovered spans behind the tail (deleted or never-filed chapters)
  // ride along as raw turns; excluded-only runs stay out.
  let runStart = -1;
  let runHasContent = false;
  const flushRun = (endIdx: number): void => {
    if (runStart !== -1 && runHasContent) {
      const text = renderTranscript(messages.slice(runStart, endIdx + 1), true, runStart);
      if (text.trim()) {
        items.push({ pos: runStart, text: `RAW TURNS (no summary covers messages ${runStart + 1}-${endIdx + 1}):\n${text}` });
      }
    }
    runStart = -1;
    runHasContent = false;
  };
  for (let i = 0; i < tailStart; i++) {
    const m = messages[i]!;
    if (coverage.coveredBy.has(m.id)) {
      flushRun(i - 1);
      continue;
    }
    if (runStart === -1) runStart = i;
    if ((m.content || "").trim() && !isExcluded(m)) runHasContent = true;
  }
  flushRun(tailStart - 1);
  const books = items.sort((a, b) => a.pos - b.pos).map((b) => b.text);
  const tailText = tailStart < messages.length
    ? renderTranscript(messages.slice(tailStart), true, tailStart)
    : "";
  return { books, tailTranscript: tailText.trim() ? tailText : null };
}
