import { afterAll, beforeEach, expect, test } from "bun:test";
import { resolveTidyTarget } from "../../../src/shared/codex-tidy";
import { DEFAULT_SETTINGS } from "../../../src/shared/settings";
import { makeDefaultProfile } from "../../../src/shared/profile";
import { runCodexTidy } from "../../../src/backend/codex/upkeep";
import { registerCodexCallbacks } from "../../../src/backend/codex/callbacks";
import { emptyCursor } from "../../../src/backend/codex/store";
import { saveSettings } from "../../../src/backend/host/storage";
import { abortBusy, getBusy } from "../../../src/backend/shelf/busy";
import { registerPipelineCallbacks } from "../../../src/backend/shelf/feedback";
import { fakeBatch } from "../../helpers/fake-batch";

const original = (globalThis as any).spindle;
const chat = "tidy-test", user = "tidy-user";
const data = new Map<string, any>();
let calls = 0, toasts: Array<{ tone: string; text: string }> = [], prompts: string[] = [], entries: any[] = [];
let reply: (call: number) => any;
let profile = makeDefaultProfile("tidy", "Test");
const world = (size: number) => ({ entries: [{ topic: "Weather", facts: ["x".repeat(size)] }] });

beforeEach(async () => {
  calls = 0; toasts = []; prompts = []; entries = []; data.clear();
  profile = { ...makeDefaultProfile("tidy", "Test"), codexUseTools: false, codexThorough: true };
  data.set(`codex/${chat}/cursor.json`, { ...emptyCursor(), lastMsgId: "m40", runs: 5, consumedSigs: [{ id: "m40", sig: "old" }], fileStates: { knowledge: "frozen" } });
  data.set(`codex/${chat}/world.json`, world(1000));
  data.set(`codex/${chat}/knowledge.json`, { items: [{ fact: "Keep this secret.", knownBy: ["Alice"] }] });
  const book = { id: "codex-book", metadata: { lumibooks_codex_chat_id: chat } };
  (globalThis as any).spindle = {
    batch: fakeBatch,
    log: { info() {}, warn() {}, error() {} },
    userStorage: {
      async exists(p: string) { return data.has(p); },
      async read(p: string) { if (!data.has(p)) throw new Error("missing"); return JSON.stringify(data.get(p)); },
      async getJson(p: string, opts: any) { return structuredClone(data.get(p) ?? opts?.fallback); },
      async setJson(p: string, value: any) { data.set(p, structuredClone(value)); },
      async delete(p: string) { data.delete(p); },
      async list() { return [...data.keys()]; },
    },
    tokens: { async countText(text: string) { return { total_tokens: text.length, approximate: false }; } },
    connections: { async list() { return [{ id: "conn", model: "test", is_default: true }]; } },
    chats: { async get() { return { id: chat, metadata: { lumibooks_codex_book_id: book.id, chat_world_book_ids: [book.id] } }; } },
    world_books: { async get() { return book; }, async list() { return { data: [book], total: 1 }; }, entries: {
      async list() { return { data: entries, total: entries.length }; },
      async create(_id: string, value: any) { const row = { ...value, id: String(entries.length) }; entries.push(row); return row; },
      async update(id: string, value: any) { const row = entries.find((e) => e.id === id); Object.assign(row, value); return row; },
      async delete(id: string) { entries = entries.filter((e) => e.id !== id); },
    } },
    generate: { async *quietStream(req: any) {
      calls++; prompts.push(JSON.stringify(req.messages));
      const body = reply(calls);
      if (profile.codexUseTools && typeof body !== "string") {
        yield { type: "done", content: "", tool_calls: [
          ...(body.writes ?? []).map((args: any, i: number) => ({ call_id: `w${i}`, name: "codex_write", args })),
          ...(body.skip ? [{ call_id: "skip", name: "codex_skip", args: { files: body.skip } }] : []),
          ...(body.done ? [{ call_id: "done", name: "codex_done", args: {} }] : []),
        ] };
        return;
      }
      yield { type: "done", content: typeof body === "string" ? body : JSON.stringify(body), usage: { completion_tokens: 24000 } };
    } },
  };
  registerCodexCallbacks({ onToast(_u, tone, text) { toasts.push({ tone, text }); }, onStateChange() {} });
  registerPipelineCallbacks({ onBusyChange() {}, onStateChange() {}, onToast() {}, onStreamText() {} });
  await saveSettings(user, { ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id });
});
afterAll(() => { (globalThis as any).spindle = original; });

test("lorebook edits survive model updates, profile changes, and stable row renames", async () => {
  const { syncCodexEntries } = await import("../../../src/backend/codex/sync");
  data.set(`codex/${chat}/world.json`, { entries: [{ rid: "r1", topic: "Weather", facts: ["Snow"] }] });
  await syncCodexEntries(chat, user);
  const weather = entries.find(e => e.extensions.lumibooks_codex.file === "world");
  weather.content = "User correction: clear skies";
  weather.key = ["winter weather"];
  weather.keysecondary = ["mountain"];
  weather.selective = true;
  weather.extensions.other = { keep: true };
  data.set(`codex/${chat}/world.json`, { entries: [{ rid: "r1", topic: "Mountain weather", facts: ["Rain"] }] });
  profile.codexInjectionDepth = 7;
  profile.codexInjectionPosition = "depth";
  await saveSettings(user, { ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id });
  await syncCodexEntries(chat, user);
  expect(weather.content).toBe("User correction: clear skies");
  expect(weather.key).toEqual(["winter weather"]);
  expect(weather.keysecondary).toEqual(["mountain"]);
  expect(weather.selective).toBe(true);
  expect(weather.extensions.other).toEqual({ keep: true });
  expect(weather.depth).toBe(7);
  expect(weather.comment).toContain("Mountain weather");
  expect(entries.filter(e => e.extensions.lumibooks_codex.file === "world")).toHaveLength(1);
  await syncCodexEntries(chat, user);
  expect(weather.content).toBe("User correction: clear skies");
});

test("vector-only removes every keyword and constant path, including edited and orphaned records", async () => {
  const { syncCodexEntries } = await import("../../../src/backend/codex/sync");
  data.set(`codex/${chat}/timeline.json`, { events: [{ when: "now", event: "A snowfall" }] });
  await syncCodexEntries(chat, user);
  const weather = entries.find(e => e.extensions.lumibooks_codex.file === "world");
  weather.content = "User-owned weather";
  weather.constant = true;
  weather.key = ["everyone"];
  await syncCodexEntries(chat, user);
  data.set(`codex/${chat}/world.json`, { entries: [] });
  profile.codexActivationMode = "vector_only";
  await saveSettings(user, { ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id });
  await syncCodexEntries(chat, user);
  expect(entries.every(e => !e.constant && e.vectorized && e.key.length === 0 && e.keysecondary.length === 0)).toBe(true);
  expect(entries.find(e => e.content === "User-owned weather")?.disabled).toBe(true);
  const { readCodexLorebookEdits } = await import("../../../src/backend/codex/sync");
  expect(await readCodexLorebookEdits(chat, user)).not.toContain("User-owned weather");
  data.set(`codex/${chat}/world.json`, world(150));
  await syncCodexEntries(chat, user);
  expect(entries.find(e => e.content === "User-owned weather")?.disabled).toBe(false);
  expect(await readCodexLorebookEdits(chat, user)).toContain("User-owned weather");
});

test("deleting a synced lorebook record does not recreate it on subsequent updates", async () => {
  const { syncCodexEntries } = await import("../../../src/backend/codex/sync");
  await syncCodexEntries(chat, user);
  entries = entries.filter(e => e.extensions.lumibooks_codex.file !== "world");
  await syncCodexEntries(chat, user);
  await syncCodexEntries(chat, user);
  expect(entries.some(e => e.extensions.lumibooks_codex.file === "world")).toBe(false);
  data.set(`codex/${chat}/world.json`, { entries: [] });
  await syncCodexEntries(chat, user);
  data.set(`codex/${chat}/world.json`, { entries: [{ topic: "A new record", facts: ["A new fact"] }] });
  await syncCodexEntries(chat, user);
  expect(entries.some(e => e.content.includes("A new fact"))).toBe(true);
});

test("LumiAgent can read and fix the Codex through validated lorebook fields", async () => {
  const { syncCodexEntries } = await import("../../../src/backend/codex/sync");
  const { handleLumiAgentCodex } = await import("../../../src/backend/lumiagent/bridge");
  const host = (globalThis as any).spindle;
  const create = host.world_books.entries.create;
  host.world_books.entries.create = async (bookId: string, value: any) => { const entry = await create(bookId, value); entry.world_book_id = bookId; return entry; };
  host.world_books.entries.get = async (id: string) => entries.find(e => e.id === id) ?? null;
  await syncCodexEntries(chat, user);
  const itemId = entries[0].id;
  const request = { userId: user, surfaceId: "lumi_books.codex", itemId, field: "key" };
  expect(await handleLumiAgentCodex({ ...request, op: "write_field", value: ["specific term"] }, () => {})).toEqual({ ok: true });
  expect((await handleLumiAgentCodex({ ...request, op: "read_item" }, () => {}) as any).value).toEqual(["specific term"]);
  await expect(handleLumiAgentCodex({ ...request, op: "write_field", value: "bad keywords" }, () => {})).rejects.toThrow("string array");
  await expect(handleLumiAgentCodex({ ...request, op: "write_field", field: "extensions", value: {} }, () => {})).rejects.toThrow("Unknown Codex field");
  await handleLumiAgentCodex({ ...request, op: "write_field", field: "reset_overrides", value: true }, () => {});
  expect(entries[0].key).not.toEqual(["specific term"]);
  host.chats.get = async () => null;
  await expect(handleLumiAgentCodex({ ...request, op: "read_item" }, () => {})).rejects.toThrow("not found");
});

test("recall modes survive record edits and preserve IDs, keywords and disabled files", async () => {
  const { syncCodexEntries } = await import("../../../src/backend/codex/sync");
  const ids = new Map<string, string>();
  for (const mode of ["keywords", "vector", "always", "vector", "keywords"] as const) {
    profile.codexActivationMode = mode;
    await saveSettings(user, { ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id });
    await syncCodexEntries(chat, user);
    for (const entry of entries) {
      const record = entry.extensions.lumibooks_codex.record;
      if (ids.has(record)) expect(entry.id).toBe(ids.get(record));
      else ids.set(record, entry.id);
      expect(entry.constant).toBe(mode === "always");
      expect(entry.vectorized).toBe(mode === "vector");
    }
    const weather = entries.find((e) => e.content.includes("Weather"));
    expect(weather.key).toContain("Weather");
    expect(weather.disabled).toBe(false);
    expect(entries.find((e) => e.content.includes("Keep this secret."))?.disabled).toBe(true);
    data.set(`codex/${chat}/world.json`, world(mode.length * 100));
    await syncCodexEntries(chat, user);
    expect(entries.find((e) => e.id === weather.id)?.vectorized).toBe(mode === "vector");
  }
});

test("a corrupt chat fails alone and does not block syncing another chat", async () => {
  const { syncCodexChatSettings } = await import("../../../src/backend/codex/sync");
  data.set("codex/broken/cursor.json", emptyCursor());
  data.set("codex/broken/world.json", { entries: [{ topic: "invalid", facts: [] }] });
  profile.codexActivationMode = "always";
  await saveSettings(user, { ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id });
  await expect(syncCodexChatSettings("broken", user)).rejects.toThrow("world.json");
  await syncCodexChatSettings(chat, user);
  expect(entries.some((e) => e.constant && e.content.includes("Weather"))).toBe(true);
});

test("deleted chats retire quietly, preserve recovery data, and stay out of continuity choices", async () => {
  const { syncCodexChatSettings } = await import("../../../src/backend/codex/sync");
  const { listCodexChatIds } = await import("../../../src/backend/codex/store");
  const host = (globalThis as any).spindle;
  const get = host.chats.get;
  data.set("codex/deleted/cursor.json", emptyCursor());
  data.set("codex/deleted/world.json", world(500));
  const saved = structuredClone(data.get("codex/deleted/world.json"));
  host.chats.get = async (id: string, userId: string) => {
    expect(userId).toBe(user);
    return id === "deleted" ? null : get();
  };
  const read = host.userStorage.read;
  host.userStorage.read = async (path: string) => {
    expect(path.startsWith("codex/deleted/")).toBe(false);
    return read(path);
  };
  for (let i = 0; i < 2; i++) {
    await syncCodexChatSettings("deleted", user);
    await syncCodexChatSettings(chat, user);
  }
  expect(data.has("codex/deleted/orphaned.json")).toBe(true);
  expect(data.get("codex/deleted/world.json")).toEqual(saved);
  expect(data.has("codex/deleted/cursor.json")).toBe(true);
  expect(await listCodexChatIds(user)).toEqual([chat]);
  expect(await listCodexChatIds(user, true)).toContain("deleted");
  expect(entries.some((e) => e.content.includes("Weather"))).toBe(true);
});

test("lookup failures keep Codex state active and report the real error", async () => {
  const { syncCodexChatSettings } = await import("../../../src/backend/codex/sync");
  (globalThis as any).spindle.chats.get = async () => { throw new Error("host lookup unavailable"); };
  await expect(syncCodexChatSettings(chat, user)).rejects.toThrow("host lookup unavailable");
  expect(data.has(`codex/${chat}/orphaned.json`)).toBe(false);
  expect(data.has(`codex/${chat}/world.json`)).toBe(true);
});

test("a chat deleted while attaching its book retires its cached binding and can later recover", async () => {
  const { syncCodexEntries, syncCodexChatSettings } = await import("../../../src/backend/codex/sync");
  const { findCodexBookForChat } = await import("../../../src/backend/host/world-book");
  const { listCodexChatIds } = await import("../../../src/backend/codex/store");
  await syncCodexEntries(chat, user);
  const host = (globalThis as any).spindle, get = host.chats.get;
  let lookups = 0;
  host.chats.get = async () => ++lookups === 1 ? get() : null;
  const savedEntries = structuredClone(entries);
  await syncCodexChatSettings(chat, user);
  const beforeLookup = lookups;
  await findCodexBookForChat(chat, user);
  expect(lookups).toBeGreaterThan(beforeLookup);
  expect(await listCodexChatIds(user)).toEqual([]);
  expect(entries).toEqual(savedEntries);
  host.chats.get = get;
  await syncCodexChatSettings(chat, user);
  expect(data.has(`codex/${chat}/orphaned.json`)).toBe(false);
  expect(await listCodexChatIds(user)).toEqual([chat]);
  expect(entries).toEqual(savedEntries);
});

test("failed absence verification does not hide a live chat sync failure", async () => {
  const { syncCodexChatSettings } = await import("../../../src/backend/codex/sync");
  const host = (globalThis as any).spindle, get = host.chats.get;
  let lookups = 0;
  host.chats.get = async () => { if (++lookups > 1) throw new Error("lookup unavailable"); return get(); };
  data.set(`codex/${chat}/world.json`, { entries: [{ topic: "invalid", facts: [] }] });
  await expect(syncCodexChatSettings(chat, user)).rejects.toThrow("world.json");
  expect(data.has(`codex/${chat}/orphaned.json`)).toBe(false);
});

test("category switches refresh injection counts without invalidating cached file contents", async () => {
  const { setCodexFileState } = await import("../../../src/backend/codex/upkeep");
  const { getCodexRevision, getCodexTokenCounts, invalidateCodexInjectionCache } = await import("../../../src/backend/codex/cache");
  profile.codexActivationMode = "always";
  await saveSettings(user, { ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id });
  invalidateCodexInjectionCache(chat);
  const revision = getCodexRevision(chat);
  const content = structuredClone(data.get(`codex/${chat}/world.json`));
  await (await import("../../../src/backend/codex/sync")).syncCodexEntries(chat, user);
  expect((await getCodexTokenCounts(chat, user, profile)).constant).toBeGreaterThan(0);
  await setCodexFileState(chat, user, "world", "noInject");
  expect(getCodexRevision(chat)).toBe(revision);
  expect((await getCodexTokenCounts(chat, user, profile)).constant).toBe(0);
  expect(data.get(`codex/${chat}/world.json`)).toEqual(content);
  expect(entries.find((e) => e.content.includes("Weather"))?.disabled).toBe(true);
});

test("explicit deletion removes even an edited Secret and preserves an undo snapshot", async () => {
  const { syncCodexEntries } = await import("../../../src/backend/codex/sync");
  const { saveCodexEdit } = await import("../../../src/backend/codex/repair");
  await syncCodexEntries(chat, user);
  const secret = entries.find(e => e.extensions.lumibooks_codex.file === "knowledge");
  secret.content = "A lorebook override";
  await syncCodexEntries(chat, user);
  await saveCodexEdit(chat, user, "knowledge", { items: [] }, true);
  await syncCodexEntries(chat, user);
  expect(entries.some(e => e.id === secret.id)).toBe(false);
  expect(data.get("codex-undo/" + chat + ".json")?.files.knowledge).toContain("Keep this secret");
});
