import { listLmbEntries } from "../host/world-book";
import { type CoverageMap, coverageOf } from "../rules/coverage";
import type { LMBEntry } from "../types";

export async function buildCoverage(
  chatId: string,
  userId: string,
  preloadedEntries?: LMBEntry[],
  includeGhosts = false,
  selectedEntryIds?: ReadonlySet<string>,
): Promise<CoverageMap> {
  return coverageOf(preloadedEntries ?? (await listLmbEntries(chatId, userId)), includeGhosts, selectedEntryIds);
}
