import { expect, test } from "bun:test";
import { messageRuns, sumRuns } from "../../src/shared/message-runs";
import type { MessageStub } from "../../src/shared/wire";

const row = (coveredByEntryId: string | null, excluded = false) => ({ covered: !!coveredByEntryId, coveredByEntryId, excluded, approxTokens: 10 }) as MessageStub;

test("runs split by entry, exclusion and unfiled messages and keep every message", () => {
  const runs = messageRuns([row("a"), row("a"), row("b"), row("b", true), row(null, true), row(null), row(null)]);
  expect(runs).toEqual([
    { from: 0, count: 2, entryId: "a", excluded: false, tokens: 20 },
    { from: 2, count: 1, entryId: "b", excluded: false, tokens: 10 },
    { from: 3, count: 2, entryId: null, excluded: true, tokens: 20 },
    { from: 5, count: 2, entryId: null, excluded: false, tokens: 20 },
  ]);
  expect(sumRuns(runs)).toEqual({ count: 7, tokens: 70 });
  expect(sumRuns(runs, (run) => run.excluded)).toEqual({ count: 2, tokens: 20 });
});
