import type { LMBEntry } from "../types";
import type { ChatMessageDTO } from "./messages";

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

export function coverageOf(allEntries: LMBEntry[], includeGhosts = false, selectedEntryIds?: ReadonlySet<string>): CoverageMap {
  // A manual chapter can replace only part of a staged ghost. Even if deleting
  // that ghost fails, none of its old summary may shadow the new chapter or
  // block generation of the remaining raw messages (including in Codex).
  const realCoverage = includeGhosts ? coverageOf(allEntries) : undefined;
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
