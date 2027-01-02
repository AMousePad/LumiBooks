import { afterEach, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { bumpCacheEpoch, publishChapterCreated, publishCodexSnapshot, publishCodexWiped, registerHookEndpoints } from "../../../src/backend/host/hooks";
import { cacheModeEndpoint, loadSettings } from "../../../src/backend/host/storage";

const original = (globalThis as any).spindle;
afterEach(() => { (globalThis as any).spindle = original; });

test("deferred publications, repeat activation and cleanup stay in the original account", async () => {
  const account = new AsyncLocalStorage<string>();
  const published = new Map<string, any>();
  (globalThis as any).spindle = {
    rpcPool: { sync(name: string, value: unknown) { published.set(account.getStore() + "/" + name, value); } },
    userStorage: { async exists() { return false; } },
  };
  const a = "hooks-a", b = "hooks-b";
  await loadSettings(a);
  bumpCacheEpoch("test", a);
  expect(published.size).toBe(0);
  for (const id of [a, b]) account.run(id, () => registerHookEndpoints(id));
  expect(published.size).toBe(8);
  await account.run(b, async () => {
    await loadSettings(a);
    bumpCacheEpoch("test", a);
    publishChapterCreated(a, { chatId: "test", chapterEntryId: "ch", bookId: "book", sourceMessageIds: [], summaryText: "one", model: "test" });
    for (const id of [a, b]) publishCodexSnapshot(id, "test", { chatId: "test", userId: id, files: {}, fileStates: {}, runs: 1, updatedAt: 1 }, id);
    publishCodexWiped("test", a);
  });
  account.run(a, () => registerHookEndpoints(a));
  expect(published.get(a + "/" + cacheModeEndpoint(a))).toHaveProperty("cacheFriendly");
  expect(published.get(a + "/cache_epoch.test")).toHaveProperty("epoch");
  expect(published.has(b + "/cache_epoch.test")).toBe(false);
  expect(published.get(a + "/lumi_books.latest_chapter")).toMatchObject({ userId: a, summaryText: "one" });
  expect(published.get(b + "/lumi_books.latest_chapter")).toBeNull();
  expect(published.get(a + "/lumi_books.codex.test")).toBeNull();
  expect(published.get(b + "/lumi_books.codex.test.rendered")).toBe(b);
  expect(published.get(a + "/lumi_books.codex_updated")).toMatchObject({ reason: "wipe", userId: a });
  expect(published.get(b + "/lumi_books.codex_updated")).toBeNull();
});
