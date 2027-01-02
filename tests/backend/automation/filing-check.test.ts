import { expect, test } from "bun:test";
import { createCheckQueue } from "../../../src/backend/automation/filing-check";

test("a request during a check repeats it once instead of running beside it", async () => {
  let runs = 0, queued = 0, release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const queue = createCheckQueue(async () => { if (++runs === 1) await gate; return true; }, () => { queued++; });
  const first = queue.check("u", "c"), second = queue.check("u", "c"), third = queue.check("u", "c");
  await queue.check("u", "other");
  expect(runs).toBe(2);
  release();
  await Promise.all([first, second, third]);
  expect({ runs, queued }).toEqual({ runs: 3, queued: 2 });
});

test("a turn needs another check unless a generation end completed one", async () => {
  let ok = true;
  const queue = createCheckQueue(async () => ok, () => {});
  expect(queue.newTurn("u", "c")).toBe(true);
  await queue.check("u", "c", false);
  expect(queue.newTurn("u", "c")).toBe(true);
  await queue.check("u", "c");
  expect(queue.newTurn("u", "c")).toBe(false);
  expect(queue.newTurn("u", "c")).toBe(true);
  ok = false;
  await queue.check("u", "c");
  expect(queue.newTurn("u", "c")).toBe(true);
});

test("a check that throws releases the chat", async () => {
  let fail = true;
  const queue = createCheckQueue(async () => { if (fail) throw new Error("storage"); return true; }, () => {});
  await expect(queue.check("u", "c")).rejects.toThrow("storage");
  fail = false;
  await queue.check("u", "c");
  expect(queue.newTurn("u", "c")).toBe(false);
});
