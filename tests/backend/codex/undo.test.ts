import { afterAll, expect, test } from "bun:test";

const CHAT = "chat-1";
const U = "u";
const store = new Map<string, unknown>();

const globalWithSpindle = globalThis as typeof globalThis & { spindle?: unknown };
const previousSpindle = globalWithSpindle.spindle;

globalWithSpindle.spindle = {
  log: { info() {}, warn() {}, error() {} },
  userStorage: {
    async exists(p: string): Promise<boolean> { return store.has(p); },
    async getJson<T>(p: string, o?: { fallback?: T }): Promise<T> {
      if (!store.has(p)) {
        if (o && "fallback" in o) return o.fallback as T;
        throw new Error(`missing ${p}`);
      }
      return structuredClone(store.get(p)) as T;
    },
    async setJson(p: string, v: unknown): Promise<void> { store.set(p, structuredClone(v)); },
    async delete(p: string): Promise<void> { store.delete(p); },
    async list(): Promise<string[]> { return [...store.keys()]; },
    async mkdir(): Promise<void> {},
    async read(p: string): Promise<string> {
      if (!store.has(p)) throw new Error(`missing ${p}`);
      return JSON.stringify(store.get(p));
    },
    async write(p: string, data: string): Promise<void> { store.set(p, JSON.parse(data)); },
  },
};

const { applyCodexBackup, parseCodexBackup, readCodexUndo, snapshotCodexForUndo } = await import("../../../src/backend/codex/backup");
const { clearCodexStaleFlags, emptyCursor, loadCursor, saveCursor } = await import("../../../src/backend/codex/store");

afterAll(() => {
  if (previousSpindle === undefined) delete globalWithSpindle.spindle;
  else globalWithSpindle.spindle = previousSpindle;
});

/** A codex that has consumed 40 messages, snapshotted, then advanced to 80. */
async function seedAndAdvance(): Promise<void> {
  store.clear();
  store.set(`codex/${CHAT}/world.json`, { entries: [{ id: "w1", topic: "Before", facts: ["old"] }] });
  await saveCursor(CHAT, {
    ...emptyCursor(),
    lastMsgId: "m40",
    consumedSigs: [{ id: "m40", sig: "s40" }],
    runs: 5,
    relationsTableMode: false,
  }, U);
  await snapshotCodexForUndo(CHAT, U, "tidy");
  store.set(`codex/${CHAT}/world.json`, { entries: [{ id: "w1", topic: "After", facts: ["new"] }] });
  await saveCursor(CHAT, {
    ...(await loadCursor(CHAT, U)),
    lastMsgId: "m80",
    consumedSigs: [{ id: "m80", sig: "s80" }],
    runs: 6,
  }, U);
}

test("undo rolls back the files and the consumed-message marks together", async () => {
  await seedAndAdvance();
  const snap = await readCodexUndo(CHAT, U);
  expect(snap?.cursor).toBeDefined();

  const parsed = parseCodexBackup(snap, false);
  if ("error" in parsed) throw new Error(parsed.error);
  await applyCodexBackup(CHAT, U, parsed, snap!.cursor);

  expect((store.get(`codex/${CHAT}/world.json`) as any).entries[0].topic).toBe("Before");
  // Without the cursor the files would roll back while the marks stayed at
  // m80, so the undone turns would never be indexed again.
  const after = await loadCursor(CHAT, U);
  expect(after.lastMsgId).toBe("m40");
  expect(after.runs).toBe(5);
});

test("a same-chat restore recovers indexing alongside the files", async () => {
  await seedAndAdvance();
  const snap = await readCodexUndo(CHAT, U);
  const parsed = parseCodexBackup(snap, false);
  if ("error" in parsed) throw new Error(parsed.error);

  await applyCodexBackup(CHAT, U, parsed);

  // Same-chat imports retain the coverage recorded with these files.
  const after = await loadCursor(CHAT, U);
  expect(after.lastMsgId).toBe("m40");
  expect(after.runs).toBe(5);
});

for (const mode of ["foreign", "legacy"] as const) {
  test(`${mode} backup preserves the destination indexing`, async () => {
    await seedAndAdvance();
    const snap = (await readCodexUndo(CHAT, U))!;
    if (mode === "foreign") snap.chatId = "another-chat";
    else delete snap.cursor;
    const parsed = parseCodexBackup(snap, false);
    if ("error" in parsed) throw new Error(parsed.error);
    await applyCodexBackup(CHAT, U, parsed);
    expect((await loadCursor(CHAT, U)).lastMsgId).toBe("m80");
  });
}

test("clearing stale flags preserves text and indexing and re-arms frozen tracking", async () => {
  await seedAndAdvance();
  await saveCursor(CHAT, { ...(await loadCursor(CHAT, U)), fileStates: { timeline: "frozen" },
    frozenAtRuns: { timeline: 1 }, refreshPending: ["world"] }, U);
  const before = JSON.stringify(store.get(`codex/${CHAT}/world.json`));
  await clearCodexStaleFlags(CHAT, U);
  const after = await loadCursor(CHAT, U);
  expect(after.refreshPending).toEqual([]);
  expect(after.frozenAtRuns.timeline).toBe(after.runs);
  expect(after.lastMsgId).toBe("m80");
  expect(JSON.stringify(store.get(`codex/${CHAT}/world.json`))).toBe(before);
});
