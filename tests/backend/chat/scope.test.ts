import { expect, test } from "bun:test";
import { DEFAULT_SETTINGS, memoryScope, normalizeSettings } from "../../../src/shared/settings";
import { relocateCursor } from "../../../src/backend/chat/migration";
import { emptyCursor } from "../../../src/backend/codex/store";

test("chat overrides character, character overrides profile, account off wins", () => {
  const settings = normalizeSettings({ ...DEFAULT_SETTINGS, scopes: { "chat:a": "codex", "character:z": "books", "chat:c": "off" } });
  expect(memoryScope(settings, "a", "z")).toEqual({ books: false, codex: true });
  expect(memoryScope(settings, "b", "z")).toEqual({ books: true, codex: false });
  expect(memoryScope(settings, "c", "z")).toEqual({ books: false, codex: false });
  expect(memoryScope({ ...settings, enabled: false }, "a", "z")).toEqual({ books: false, codex: false });
});

test("migration remaps all cursor boundaries without changing signature text", () => {
  const cursor = { ...emptyCursor(), prefixMsgId: "a", lastMsgId: "b", reconcileUntilMsgId: "b", consumedSigs: [{ id: "b", sig: "hash" }] };
  expect(relocateCursor(cursor, ["a", "b"], [{ id: "1" }, { id: "2" }] as any)).toMatchObject({
    prefixMsgId: "1", lastMsgId: "2", reconcileUntilMsgId: "2", consumedSigs: [{ id: "2", sig: "hash" }],
  });
  expect(() => relocateCursor(cursor, ["a"], [{ id: "1" }] as any)).toThrow("do not match");
});
