import { expect, test } from "bun:test";
import { createPushQueue } from "../../../src/backend/panel/push-queue";

test("a slow build never finishes after a newer one, and waiting requests share a build", async () => {
  const log: string[] = [];
  const push = createPushQueue(async (_user, chatId) => {
    log.push(`start ${chatId}`);
    await Bun.sleep(chatId === "a" ? 40 : 1);
    log.push(`end ${chatId}`);
  }, 2);
  const first = push("u", "a");
  await Bun.sleep(15);
  const second = push("u", "b"), third = push("u", "c");
  await Promise.all([first, second, third]);
  expect(log).toEqual(["start a", "end a", "start c", "end c"]);
  await push("u", "d");
  expect(log.at(-1)).toBe("end d");
});
