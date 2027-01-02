import { expect, test } from "bun:test";
import { addShown, forgetShown, NOTHING_SHOWN, shownFor } from "../../../src/backend/panel/shown";

test("what a panel opened only grows, follows the chat and is dropped when a panel starts", () => {
  expect(addShown("u", "a", { messages: "open", entries: ["e1"] })).toBe(true);
  expect(addShown("u", "a", { messages: "open", entries: ["e1"] })).toBe(false);
  expect(addShown("u", "a", { messages: "none" })).toBe(false);
  expect(addShown("u", "a", { messages: "all", entries: ["e2", 7] })).toBe(true);
  expect(addShown("u", "a", { messages: "open" })).toBe(false);
  expect(shownFor("u", "a")).toMatchObject({ messages: "all", entries: new Set(["e1", "e2"]) });
  expect(shownFor("u", "b")).toBe(NOTHING_SHOWN);
  expect(shownFor("other", "a")).toBe(NOTHING_SHOWN);
  expect(addShown("u", "b", { entries: ["e3"] })).toBe(true);
  expect(shownFor("u", "b")).toMatchObject({ messages: "none", entries: new Set(["e3"]) });
  forgetShown("u");
  expect(shownFor("u", "b")).toBe(NOTHING_SHOWN);
  expect(addShown("u", "b", { messages: "bogus", entries: "e3" })).toBe(false);
});
