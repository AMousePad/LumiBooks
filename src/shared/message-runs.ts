import type { MessageRun, MessageStub } from "./wire";

/** Neighbouring messages with the same owner, so Home can draw a whole chat without its rows. */
export function messageRuns(messages: readonly MessageStub[]): MessageRun[] {
  const runs: MessageRun[] = [];
  messages.forEach((m, from) => {
    const entryId = m.covered && !m.excluded ? m.coveredByEntryId : null;
    const last = runs.at(-1);
    if (last && last.entryId === entryId && last.excluded === m.excluded) {
      last.count++;
      last.tokens += m.approxTokens;
    } else runs.push({ from, count: 1, entryId, excluded: m.excluded, tokens: m.approxTokens });
  });
  return runs;
}

export function sumRuns(runs: readonly MessageRun[], keep: (run: MessageRun) => boolean = () => true): { count: number; tokens: number } {
  const total = { count: 0, tokens: 0 };
  for (const run of runs) if (keep(run)) { total.count += run.count; total.tokens += run.tokens; }
  return total;
}
