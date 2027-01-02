import { captureDiagnosticSnapshot } from "../../../src/backend/shelf/snapshot";
import { exportDiagnostics } from "../../../src/backend/host/diagnostics";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { DEFAULT_SETTINGS } from "../../../src/shared/settings";
import { makeDefaultProfile } from "../../../src/shared/profile";
import { normalizeEntryMeta } from "../../../src/shared/entry-meta";
import { acceptPreview } from "../../../src/backend/shelf/accept";
import { createArcFromChapters } from "../../../src/backend/shelf/bind";
import { createChapterAuto, createChapterFromRange } from "../../../src/backend/shelf/chapter";
import { dropPendingPreview, getPendingPreviews, patchPendingPreview } from "../../../src/backend/shelf/previews";
import { dryRunChapter } from "../../../src/backend/shelf/dry-run";
import { maybeRunPipeline } from "../../../src/backend/shelf/drain";
import { promoteGhostChapters } from "../../../src/backend/shelf/ghosts";
import { registerPipelineCallbacks } from "../../../src/backend/shelf/feedback";
import { msgSig } from "../../../src/backend/codex/store";
import { buildCoverage } from "../../../src/backend/shelf/coverage";
import { computeCoverageStats, countCompressibleEligible } from "../../../src/backend/rules/window";
import { invalidateBookCache } from "../../../src/backend/host/world-book";
import { saveSettings } from "../../../src/backend/host/storage";
import { skipCourseSeal } from "../../../src/backend/host/lessons";
import { chatPolicy } from "../../../src/backend/chat/scope";

const original = (globalThis as any).spindle;
const chatId = "chapter-regression", userId = "chapter-regression-user", bookId = "chapter-regression-book";
let entries: any[], messages: any[], requests: any[], serial: number;
let profile = makeDefaultProfile("chapter-regression");
const settings = () => ({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id });
function chapter(number: number, start: number, end: number) {
  return {
    id: `chapter-${number}`, world_book_id: bookId, content: `MEMORY_${number}`, comment: `Chapter ${number}`, disabled: false,
    extensions: { lumibooks: normalizeEntryMeta({ tier: 1, chatId, sceneNumber: number,
      msgIds: messages.slice(start, end).map((m) => m.id), firstMsgIdx: start, lastMsgIdx: end - 1 }) },
  };
}
beforeEach(async () => {
  entries = []; requests = []; serial = 0;
  messages = Array.from({ length: 100 }, (_, i) => ({ id: `m${i + 1}`, role: "user", content: `RAW_MESSAGE_${i + 1}_END`, index_in_chat: i, extra: {} }));
  profile = { ...makeDefaultProfile("chapter-regression"), retryCount: 0, autoCreateArc: false, hideCoveredMessages: false, codexEnabled: false, lagValue: 0, windowValue: 12 };
  const book = { id: bookId, name: "Test", metadata: { lumibooks_chat_id: chatId } };
  const diagnosticDisk = new Map<string, unknown>();
  (globalThis as any).spindle = {
    log: { info() {}, warn() {}, error() {} }, rpcPool: { sync() {} },
    userStorage: { async exists(path: string) { return diagnosticDisk.has(path); }, async read(path: string) { return JSON.stringify(diagnosticDisk.get(path)); }, async setJson(path: string, value: unknown) { diagnosticDisk.set(path, structuredClone(value)); }, async getJson(path: string, opts: any) { return structuredClone(diagnosticDisk.get(path) ?? opts?.fallback); } },
    chat: { async getMessages() { return messages; } },
    chats: { async get() { return { id: chatId, metadata: { lumibooks_book_id: bookId, chat_world_book_ids: [bookId] } }; }, async update() {} },
    connections: { async list() { return [{ id: "conn", model: "test", is_default: true }]; } },
    tokens: { async countText(text: string) { return { total_tokens: Math.ceil(text.length / 4) }; } },
    generate: { async *rawStream(req: any) {
      requests.push(req);
      yield { type: "done", content: JSON.stringify({ title: "Summary", content: "A compressed story.", keywords: [] }) };
    } },
    world_books: { async get() { return book; }, async list() { return { data: [book], total: 1 }; }, entries: {
      async list() { return { data: entries, total: entries.length }; },
      async create(_id: string, value: any) { const row = { ...value, id: `new-${++serial}`, world_book_id: bookId }; entries.push(row); return row; },
      async update(id: string, patch: any) { const row = entries.find((e) => e.id === id); Object.assign(row, patch); return row; },
      async delete(id: string) { entries = entries.filter((e) => e.id !== id); return true; },
    } },
  };
  registerPipelineCallbacks({ onBusyChange() {}, onStateChange() {}, onToast() {}, onStreamText() {} });
  invalidateBookCache(userId, chatId);
  await saveSettings(userId, settings());
  await skipCourseSeal(userId, "codex");
});
afterEach(async () => {
  for (const preview of getPendingPreviews(userId, chatId)) dropPendingPreview(userId, chatId, preview.draftId);
  await exportDiagnostics(userId);
});
afterAll(() => { (globalThis as any).spindle = original; });

for (const callback of ["onBusyChange", "onStateChange", "onToast"] as const) {
  test(`failed ${callback} delivery cannot strand or retry a chapter`, async () => {
    const p = await import("../../../src/backend/shelf/busy");
    let deliveries = 0;
    registerPipelineCallbacks({
      onBusyChange() {}, onStateChange() {}, onToast() {}, onStreamText() {},
      [callback]() { deliveries++; throw new Error("frontend disconnected"); },
    });
    try {
      expect(await createChapterAuto(chatId, profile, settings(), userId)).toBeTruthy();
      expect(deliveries).toBeGreaterThan(0);
      expect(p.getBusy(userId)).toHaveLength(0);
      expect(requests).toHaveLength(1);
      expect(entries).toHaveLength(1);
      expect(await createChapterAuto(chatId, profile, settings(), userId)).toBeTruthy();
      expect(requests).toHaveLength(2);
      expect(entries).toHaveLength(2);
    } finally {
      registerPipelineCallbacks({ onBusyChange() {}, onStateChange() {}, onToast() {}, onStreamText() {} });
      p.clearBusy(userId, chatId, "chapter");
    }
  });
}

test("cancelling while chapter sources load prevents generation and leaves filing usable", async () => {
  const { abortBusy, getBusy } = await import("../../../src/backend/shelf/busy");
  const api = (globalThis as any).spindle.chat;
  const read = api.getMessages;
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  api.getMessages = async () => { await paused; return read(); };
  const filing = createChapterAuto(chatId, profile, settings(), userId);
  const cancelled = abortBusy(userId, chatId, "chapter");
  release();
  await filing;
  expect(cancelled).toBe(true);
  expect(requests).toHaveLength(0);
  expect(entries).toHaveLength(0);
  expect(getBusy(userId)).toHaveLength(0);
  api.getMessages = read;
  expect(await createChapterAuto(chatId, profile, settings(), userId)).toBeTruthy();
  expect(requests).toHaveLength(1);
});

test("failed notebook binding cannot save a summary or hide its raw messages", async () => {
  profile.hideCoveredMessages = true;
  const host = (globalThis as any).spindle;
  host.chats.get = async () => ({ id: chatId, metadata: { lumibooks_book_id: bookId } });
  host.chats.update = async () => { throw new Error("binding unavailable"); };
  let hidden = 0;
  host.chat.setMessagesHidden = async (_chat: string, ids: string[]) => { hidden += ids.length; };
  expect(await createChapterAuto(chatId, profile, settings(), userId)).toBeNull();
  expect(entries).toHaveLength(0);
  expect(hidden).toBe(0);
  host.chats.update = async () => {};
  expect(await createChapterAuto(chatId, profile, settings(), userId)).toBeTruthy();
  expect(entries).toHaveLength(1);
  expect(hidden).toBe(12);
});

for (const preview of [false, true]) test(`regeneration preserves edits to its replacement target ${preview ? "during preview" : "during generation"}`, async () => {
  profile.showMemoryPreviews = preview;
  entries = [chapter(1, 0, 12)];
  const edit = () => { entries[0].content = "User-edited summary"; entries[0].extensions.lumibooks.msgIds.push("m99"); };
  if (!preview) {
    const host = (globalThis as any).spindle, generate = host.generate.rawStream;
    host.generate.rawStream = async function* (request: any) { edit(); yield* generate(request); };
  }
  const result = await createChapterFromRange(chatId, messages.slice(0, 12).map((m) => m.id), profile, settings(), userId, { replacesEntryId: "chapter-1" });
  if (preview) {
    const draft = getPendingPreviews(userId, chatId)[0]!;
    edit();
    patchPendingPreview(userId, chatId, draft.draftId, { content: "Edited draft" });
    expect(await acceptPreview(chatId, draft.draftId, profile, userId)).toBeNull();
    expect(getPendingPreviews(userId, chatId)).toHaveLength(1);
  } else expect(result).toBeNull();
  expect(entries).toHaveLength(1);
  expect(entries[0].content).toBe("User-edited summary");
  expect(entries[0].extensions.lumibooks.msgIds).toContain("m99");
});

test("an edit submitted while regeneration is saving remains the final saved text", async () => {
  const { editSummaryEntry } = await import("../../../src/backend/shelf/actions");
  entries = [chapter(1, 0, 12)];
  let entered!: () => void, release!: () => void, first = true;
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const api = (globalThis as any).spindle.world_books.entries, update = api.update;
  api.update = async (...args: any[]) => {
    if (first) { first = false; entered(); await paused; }
    return update(...args);
  };
  const regeneration = createChapterFromRange(chatId, messages.slice(0, 12).map((m) => m.id), profile, settings(), userId, { replacesEntryId: "chapter-1" });
  await writing;
  const editing = editSummaryEntry(chatId, "chapter-1", { content: "My latest edit" }, userId);
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  await Promise.all([regeneration, editing]);
  expect(entries).toHaveLength(1);
  expect(entries[0].content).toBe("My latest edit");
});

for (const change of ["deleted", "excluded"] as const) test(`chapter regeneration refuses sources already ${change} before it starts`, async () => {
  entries = [chapter(1, 0, 12)];
  const before = structuredClone(entries);
  const ids = entries[0].extensions.lumibooks.msgIds.slice();
  if (change === "deleted") messages = messages.filter((m) => m.id !== ids[0]);
  else messages[0].metadata = { lmb_excluded: true };
  await expect(createChapterFromRange(chatId, ids, profile, settings(), userId, { replacesEntryId: "chapter-1" })).rejects.toThrow("Summary sources changed");
  expect(entries).toEqual(before);
  expect(requests).toHaveLength(0);
});

for (const importFirst of [true, false]) test(`import and preview acceptance cannot both cover a window (${importFirst ? "import" : "preview"} saves first)`, async () => {
  const { saveImportedSummaries } = await import("../../../src/backend/shelf/backup");
  profile.showMemoryPreviews = true;
  await createChapterAuto(chatId, profile, settings(), userId);
  const draft = getPendingPreviews(userId, chatId)[0]!;
  const api = (globalThis as any).spindle.world_books.entries;
  const create = api.create;
  let release!: () => void, entered!: () => void, first = true;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  api.create = async (...args: any[]) => {
    if (first) { first = false; entered(); await paused; }
    return create(...args);
  };
  const importSummary = () => saveImportedSummaries(chatId, userId,
    [{ tier: 1, content: "Imported story", comment: "Imported", keys: [] }],
    { messages: structuredClone(messages), indices: [Array.from({ length: 12 }, (_, i) => i)] });
  const preview = () => acceptPreview(chatId, draft.draftId, profile, userId);
  const firstSave = (importFirst ? importSummary : preview)();
  await writing;
  const results = Promise.allSettled([firstSave, (importFirst ? preview : importSummary)()]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  const [winner, loser] = await results;
  expect(winner.status).toBe("fulfilled");
  expect(entries).toHaveLength(1);
  if (importFirst) expect(loser).toEqual({ status: "fulfilled", value: null });
  else expect(loser.status).toBe("rejected");
  expect((await buildCoverage(chatId, userId)).coveredBy.size).toBe(12);
});

for (const manual of [false, true]) test(`${manual ? "File chapter" : "automation"} fills an older uncovered gap before the newer tail`, async () => {
  entries = [chapter(71, 0, 69), chapter(72, 75, 87)];
  profile.lagValue = 12;
  // Six missed messages cannot grow to the configured window of twelve.
  const coverage = await buildCoverage(chatId, userId);
  expect(computeCoverageStats(messages, coverage, profile).windowAvailable).toBe(true);
  expect(countCompressibleEligible(messages, coverage, profile)).toBe(7);
  const dry = await dryRunChapter(chatId, profile, settings(), userId);
  const id = await createChapterAuto(chatId, profile, settings(), userId, false, false, manual);
  expect(id).toBeTruthy();
  const prompt = requests[0].messages[1].content;
  expect(dry.messages[1]!.content).toBe(prompt);
  for (let n = 70; n <= 75; n++) expect(prompt).toContain(`RAW_MESSAGE_${n}_END`);
  expect(prompt).not.toContain("RAW_MESSAGE_88_END");
  expect(prompt).not.toContain("MEMORY_72");
  const saved = entries.find((e) => e.id === id).extensions.lumibooks;
  expect(saved.msgIds).toEqual(messages.slice(69, 75).map((m) => m.id));
  // The newer open tail still waits for a full window in automation.
  expect(await createChapterAuto(chatId, profile, settings(), userId)).toBeNull();
});

test("automation recovers holes left by manual selections while respecting exclusions and changed cadence", async () => {
  const selected = ["m2", "m4", "m6"];
  expect(await createChapterFromRange(chatId, selected, profile, settings(), userId)).toBeTruthy();
  messages[2].metadata = { lmb_excluded: true };
  profile.windowValue = 20;
  profile.lagValue = 95;
  requests = [];
  const first = await createChapterAuto(chatId, profile, settings(), userId);
  expect(entries.find((e) => e.id === first).extensions.lumibooks.msgIds).toEqual(["m1"]);
  // The second eligible hole is still before the lag boundary; its covered
  // right neighbour sits inside the lag. File chapter may file the short span.
  const second = await createChapterAuto(chatId, profile, settings(), userId, false, false, true);
  expect(entries.find((e) => e.id === second).extensions.lumibooks.msgIds).toEqual(["m5"]);
  expect(await createChapterAuto(chatId, profile, settings(), userId)).toBeNull();
  for (const req of requests) {
    expect(req.messages[1].content).not.toContain("RAW_MESSAGE_3_END");
    expect(req.messages[1].content).not.toContain("RAW_MESSAGE_7_END");
  }
});

test("ghost filing retains gap recovery and uses its own generation lag", async () => {
  entries = [chapter(1, 0, 12), chapter(2, 24, 36)];
  entries[1].disabled = true;
  entries[1].extensions.lumibooks.ghost = true;
  profile.codexEnabled = true;
  profile.codexExtraContext = true;
  profile.codexLagValue = 64;
  profile.lagValue = 90;
  await saveSettings(userId, settings());
  const id = await createChapterAuto(chatId, profile, settings(), userId, true, true);
  expect(id).toBeTruthy();
  const saved = entries.find((e) => e.id === id);
  expect(saved.extensions.lumibooks.msgIds).toEqual(messages.slice(12, 24).map((m) => m.id));
  expect(saved.extensions.lumibooks.ghost).toBe(true);
  expect(saved.disabled).toBe(true);
  expect(requests[0].messages[1].content).not.toContain("MEMORY_2");
});

test("arc binding orders old offset ranges by live sources and saves host message numbers", async () => {
  messages = messages.slice(5);
  entries = [chapter(71, 38, 50), chapter(72, 50, 62)];
  // A fork had corrected chapter 71; chapter 72 still has an old array offset.
  Object.assign(entries[0].extensions.lumibooks, { firstMsgIdx: 43, lastMsgIdx: 54 });
  const id = await createArcFromChapters(chatId, ["chapter-72", "chapter-71"], profile, settings(), userId);
  expect(id).toBeTruthy();
  const saved = entries.find((e) => e.id === id).extensions.lumibooks;
  expect([saved.firstMsgIdx, saved.lastMsgIdx]).toEqual([43, 66]);
  expect(saved.sourceChapterEntryIds).toEqual(["chapter-71", "chapter-72"]);
});

for (const mode of ["auto", "manual", "preview"] as const) test(`${mode} filing uses host message numbers after five earlier deletions`, async () => {
  messages = messages.slice(5);
  entries = [chapter(71, 0, 50)];
  Object.assign(entries[0].extensions.lumibooks, { firstMsgIdx: 5, lastMsgIdx: 54 });
  profile.showMemoryPreviews = mode === "preview";
  const ids = messages.slice(50, 62).map((m) => m.id);
  let id = mode === "auto"
    ? await createChapterAuto(chatId, profile, settings(), userId)
    : await createChapterFromRange(chatId, ids, profile, settings(), userId);
  if (mode === "preview") {
    const draft = getPendingPreviews(userId, chatId)[0]!;
    expect([draft.firstMsgIdx, draft.lastMsgIdx]).toEqual([55, 66]);
    id = await acceptPreview(chatId, draft.draftId, profile, userId);
  }
  expect(id).toBeTruthy();
  const saved = entries.find((e) => e.id === id).extensions.lumibooks;
  expect(saved.msgIds).toEqual(ids);
  expect([saved.firstMsgIdx, saved.lastMsgIdx]).toEqual([55, 66]);
  for (let n = 56; n <= 67; n++) expect(requests[0].messages[1].content).toContain(`RAW_MESSAGE_${n}_END`);
});

test("regenerating chapter 67 includes only preceding memories and preserves its source IDs and ordinal", async () => {
  entries = [chapter(64, 0, 12), chapter(65, 12, 24), chapter(66, 24, 36), chapter(67, 36, 48), chapter(68, 48, 60)];
  const ids = entries[3].extensions.lumibooks.msgIds;
  profile.previousMemoriesCount = 3;
  const id = await createChapterFromRange(chatId, ids, profile, settings(), userId, { replacesEntryId: "chapter-67" });
  expect(id).toBeTruthy();
  const prompt = requests[0].messages[1].content;
  for (const n of [64, 65, 66]) expect(prompt).toContain(`MEMORY_${n}`);
  for (const n of [67, 68]) expect(prompt).not.toContain(`MEMORY_${n}`);
  for (let n = 37; n <= 48; n++) expect(prompt).toContain(`RAW_MESSAGE_${n}_END`);
  const saved = entries.find((e) => e.id === id).extensions.lumibooks;
  expect(saved.msgIds).toEqual(ids);
  expect(saved.sceneNumber).toBe(67);
  expect(id).toBe("chapter-67");
  expect(entries).toHaveLength(5);
});


test("diagnostics trace actual selection, previous context and saved coverage without story text", async () => {
  entries = [chapter(71, 0, 55)];
  const id = await createChapterAuto(chatId, profile, settings(), userId);
  expect(id).toBeTruthy();
  await captureDiagnosticSnapshot(userId, chatId);
  const output = await exportDiagnostics(userId);
  for (const secret of ["RAW_MESSAGE_", "MEMORY_", "A compressed story.", chatId, userId, bookId, "chapter-71"]) expect(output).not.toContain(secret);
  const events = JSON.parse(output).events;
  const selection = events.find((e: any) => e.event === "selection");
  expect(selection.messages.filter((m: any) => m.selected).map((m: any) => m.index)).toEqual(Array.from({ length: 12 }, (_, i) => i + 55));
  const context = events.find((e: any) => e.event === "context");
  const committed = events.find((e: any) => e.event === "commit");
  expect(committed.entries[0].messages).toEqual(context.messages.map((m: any) => m.id));
  expect(context.entries).toHaveLength(1);
  expect(events.some((e: any) => e.event === "request")).toBe(true);
  expect(events.at(-1).event).toBe("snapshot");
});

test("diagnostic storage failure cannot prevent a chapter from being generated and committed", async () => {
  const storage = (globalThis as any).spindle.userStorage;
  const save = storage.setJson;
  storage.setJson = async (path: string, value: unknown) => {
    if (path === "diagnostics.json") throw new Error("PRIVATE_SERVER_ERROR");
    return save(path, value);
  };
  const id = await createChapterAuto(chatId, profile, settings(), userId);
  expect(id).toBeTruthy();
  const exported = await exportDiagnostics(userId);
  expect(JSON.parse(exported).writeFailuresThisSession).toBeGreaterThan(0);
  expect(exported).not.toContain("PRIVATE_SERVER_ERROR");
  expect(entries.find((e) => e.id === id).extensions.lumibooks.msgIds).toHaveLength(12);
});

for (const preview of [false, true]) for (const change of ["delete", "exclude", "cover", "edit"] as const) {
  test(`chapter ${preview ? "preview" : "in-flight result"} refuses changed source: ${change}`, async () => {
    profile.showMemoryPreviews = preview;
    const ids = messages.slice(0, 12).map((m) => m.id);
    const mutate = () => {
      if (change === "delete") messages = messages.filter((m) => m.id !== "m1");
      if (change === "exclude") messages = messages.map((m) => m.id === "m1" ? { ...m, metadata: { lmb_excluded: true } } : m);
      if (change === "cover") entries.push(chapter(99, 0, 1));
      if (change === "edit") messages = messages.map((m) => m.id === "m1" ? { ...m, content: "New story" } : m);
    };
    if (!preview) {
      const generate = (globalThis as any).spindle.generate.rawStream;
      (globalThis as any).spindle.generate.rawStream = async function* (req: any) {
        for await (const event of generate(req)) { if (event.type === "done") mutate(); yield event; }
      };
    }
    const id = await createChapterFromRange(chatId, ids, profile, settings(), userId);
    if (preview) {
      const draft = getPendingPreviews(userId, chatId).at(-1)!;
      mutate();
      expect(await acceptPreview(chatId, draft.draftId, profile, userId)).toBeNull();
      expect(getPendingPreviews(userId, chatId).some((p) => p.draftId === draft.draftId)).toBe(true);
    } else expect(id).toBeNull();
    expect(entries.filter((e) => e.id.startsWith("new-"))).toHaveLength(0);
  });
}

test("edited previews still save after unrelated chat changes without losing source indexes", async () => {
  profile.showMemoryPreviews = true;
  const ids = messages.slice(5, 17).map((m) => m.id);
  await createChapterFromRange(chatId, ids, profile, settings(), userId);
  const draft = getPendingPreviews(userId, chatId).at(-1)!;
  patchPendingPreview(userId, chatId, draft.draftId, { title: "Edited title", content: "User-edited summary" });
  messages = messages.slice(5);
  messages.push({ ...messages.at(-1), id: "new-message", content: "A later turn", index_in_chat: 100 });
  const id = await acceptPreview(chatId, draft.draftId, profile, userId);
  expect(id).toBeTruthy();
  const saved = entries.find((e) => e.id === id);
  expect(saved.content).toContain("User-edited summary");
  expect(saved.extensions.lumibooks.msgIds).toEqual(ids);
  expect(saved.extensions.lumibooks.firstMsgIdx).toBe(5);
  expect(saved.extensions.lumibooks.lastMsgIdx).toBe(16);
});

function ghost(number: number, start: number, end: number) {
  const entry = chapter(number, start, end);
  entry.disabled = true;
  Object.assign(entry.extensions.lumibooks!, { ghost: true, msgSigs: messages.slice(start, end).map((m) => msgSig(m.role, m.content)) });
  return entry;
}

// The reported 80/82/64-message selections contained 70/72/54 messages
// already staged as ghosts, plus ten genuinely uncovered messages.
for (const start of [20, 18, 36]) for (const preview of [false, true]) {
  test(`manual selection of ${100 - start} messages replaces overlapping ghosts${preview ? " through an edited preview" : ""}`, async () => {
    entries = [chapter(1, 0, 18), ...[18, 36, 54, 72].map((s, i) => ghost(i + 2, s, s + 18))];
    profile.codexEnabled = true; profile.codexExtraContext = true;
    profile.lagValue = 65; profile.codexLagValue = 6; profile.windowValue = 18;
    profile.showMemoryPreviews = preview;
    await saveSettings(userId, settings());
    const ids = messages.slice(start).map((m) => m.id), before = structuredClone(entries);
    let created = await createChapterFromRange(chatId, ids, profile, settings(), userId);
    if (preview) {
      expect(entries).toEqual(before);
      const draft = getPendingPreviews(userId, chatId)[0]!;
      patchPendingPreview(userId, chatId, draft.draftId, { content: "Reviewed chapter" });
      created = await acceptPreview(chatId, draft.draftId, profile, userId);
    }
    expect(created).toBeTruthy();
    expect(requests).toHaveLength(1);
    const saved = entries.find((e) => e.id === created);
    expect(saved.extensions.lumibooks.msgIds).toEqual(ids);
    expect(saved.extensions.lumibooks.ghost).not.toBe(true);
    expect(entries.filter((e) => e.extensions.lumibooks.ghost).map((e) => e.id)).toEqual(start === 36 ? ["chapter-2"] : []);
    if (start === 20) {
      // The unselected two-message fragment of the first ghost is still raw
      // and must be refilled, rather than silently inheriting its old summary.
      profile.showMemoryPreviews = false;
      const refill = await createChapterAuto(chatId, profile, settings(), userId, true, true);
      expect(entries.find((e) => e.id === refill).extensions.lumibooks.msgIds).toEqual(["m19", "m20"]);
    }
  });
}

test("manual all-ghost selection saves, while real coverage is rejected before generation", async () => {
  entries = [ghost(1, 0, 12)];
  profile.codexEnabled = true; profile.codexExtraContext = true;
  await saveSettings(userId, settings());
  const ids = messages.slice(0, 12).map((m) => m.id);
  expect(await createChapterFromRange(chatId, ids, profile, settings(), userId)).toBeTruthy();
  await expect(createChapterFromRange(chatId, ids, profile, settings(), userId)).rejects.toThrow("already filed");
  expect(requests).toHaveLength(1);
});

test("failed manual save preserves ghosts and the original selection for retry", async () => {
  const { getLastFailure } = await import("../../../src/backend/shelf/failures");
  entries = [ghost(1, 0, 12)];
  profile.codexEnabled = true; profile.codexExtraContext = true;
  await saveSettings(userId, settings());
  const host = (globalThis as any).spindle, create = host.world_books.entries.create;
  host.world_books.entries.create = async () => { throw new Error("storage unavailable"); };
  const before = structuredClone(entries), ids = messages.slice(0, 20).map((m) => m.id);
  expect(await createChapterFromRange(chatId, ids, profile, settings(), userId)).toBeNull();
  expect(entries).toEqual(before);
  expect(getLastFailure(userId, chatId)?.phase).toBe("save");
  host.world_books.entries.create = create;
  await createChapterFromRange(chatId, getLastFailure(userId, chatId)!.sourceMessageIds!, profile, settings(), userId);
  expect(entries).toHaveLength(1);
  expect(entries[0].extensions.lumibooks.msgIds).toEqual(ids);
  expect(getLastFailure(userId, chatId)).toBeNull();
});

test("failed ghost deletion cannot duplicate Codex context or block a partial ghost refill", async () => {
  entries = [ghost(1, 0, 12)];
  profile.codexEnabled = true; profile.codexExtraContext = true;
  await saveSettings(userId, settings());
  (globalThis as any).spindle.world_books.entries.delete = async () => { throw new Error("delete unavailable"); };
  const ids = messages.slice(6, 18).map((m) => m.id);
  const created = await createChapterFromRange(chatId, ids, profile, settings(), userId);
  expect(created).toBeTruthy();
  const coverage = await buildCoverage(chatId, userId, undefined, true);
  expect(coverage.activeEntries.map((e) => e.raw.id)).toEqual([created!]);
  expect(coverage.coveredBy.has("m1")).toBe(false);
  const refill = await createChapterAuto(chatId, profile, settings(), userId, true, true);
  expect(entries.find((e) => e.id === refill).extensions.lumibooks.msgIds).toEqual(messages.slice(0, 6).map((m) => m.id));
});

// Exhaust every nonempty selection from two two-message ghosts and two raw
// messages. Include noncontiguous selections, host index gaps, previews, and
// persistent cleanup failures; then drain every remaining message automatically.
for (let mask = 1; mask < 64; mask++) for (const preview of [false, true]) for (const failedCleanup of [false, true]) {
  test(`ghost overlap matrix ${mask}/63, preview=${preview}, deleteFailure=${failedCleanup}`, async () => {
    messages = messages.slice(0, 6).map((m, i) => ({ ...m, index_in_chat: [4, 6, 8, 13, 20, 21][i] }));
    const rawBefore = structuredClone(messages);
    entries = [ghost(1, 0, 2), ghost(2, 2, 4)];
    profile.codexEnabled = true; profile.codexExtraContext = true;
    profile.codexLagValue = 0; profile.windowValue = 1; profile.previousMemoriesCount = 0;
    profile.showMemoryPreviews = preview; profile.hideCoveredMessages = true;
    await saveSettings(userId, settings());
    const host = (globalThis as any).spindle;
    host.chat.setMessagesHidden = async (_chat: string, ids: string[], hidden: boolean) => {
      for (const m of messages) if (ids.includes(m.id)) m.extra.hidden = hidden;
    };
    if (failedCleanup) host.world_books.entries.delete = async () => { throw new Error("persistent cleanup fault"); };
    const selected = messages.filter((_, i) => mask & (1 << i)), ids = selected.map((m) => m.id);
    let created = await createChapterFromRange(chatId, ids.toReversed(), profile, settings(), userId);
    if (preview) {
      expect(entries).toHaveLength(2);
      created = await acceptPreview(chatId, getPendingPreviews(userId, chatId)[0]!.draftId, profile, userId);
    }
    expect(created).toBeTruthy();
    expect(entries.find((e) => e.id === created).extensions.lumibooks.msgIds).toEqual(ids);
    expect(requests[0].messages.map((m: any) => m.content).join("\n").match(/RAW_MESSAGE_\d+_END/g)).toEqual(selected.map((m) => m.content));
    expect(messages.filter((m) => m.extra.hidden).map((m) => m.id)).toEqual(ids);
    expect([...(await buildCoverage(chatId, userId)).coveredBy.keys()]).toEqual(ids);
    for (let i = 0; i < messages.length; i++) {
      if (!await createChapterAuto(chatId, profile, settings(), userId, true, true)) break;
    }
    const coverage = await buildCoverage(chatId, userId, undefined, true);
    const allSources = coverage.activeEntries.flatMap((e) => e.meta.msgIds);
    expect(allSources.toSorted()).toEqual(messages.map((m) => m.id).toSorted());
    expect(new Set(allSources).size).toBe(allSources.length);
    expect(messages.map(({ extra, ...m }) => m)).toEqual(rawBefore.map(({ extra, ...m }) => m));
    expect(messages.filter((m) => m.extra.hidden).map((m) => m.id)).toEqual(ids);
    for (const e of entries.filter((e) => e.id.startsWith("new-"))) {
      const sources = messages.filter((m) => e.extensions.lumibooks.msgIds.includes(m.id));
      expect(e.extensions.lumibooks.firstMsgIdx).toBe(sources[0].index_in_chat);
      expect(e.extensions.lumibooks.lastMsgIdx).toBe(sources.at(-1)!.index_in_chat);
    }
  });
}

for (const first of [0, 1]) test(`competing overlapping ghost previews commit only selection ${first + 1}`, async () => {
  entries = [ghost(1, 0, 18)];
  profile.codexEnabled = true; profile.codexExtraContext = true; profile.showMemoryPreviews = true;
  await saveSettings(userId, settings());
  const selections = [messages.slice(0, 12), messages.slice(6, 18)].map((ms) => ms.map((m) => m.id));
  for (const ids of selections) await createChapterFromRange(chatId, ids, profile, settings(), userId);
  const drafts = getPendingPreviews(userId, chatId);
  expect(drafts).toHaveLength(2);
  const outcomes = await Promise.all([first, 1 - first].map((i) => acceptPreview(chatId, drafts[i]!.draftId, profile, userId)));
  expect(outcomes[0]).toBeTruthy(); expect(outcomes[1]).toBeNull();
  expect(entries).toHaveLength(1);
  expect(entries[0].extensions.lumibooks.msgIds).toEqual(selections[first]);
  expect(getPendingPreviews(userId, chatId).map((p) => p.draftId)).toEqual([drafts[1 - first]!.draftId]);
});

for (const first of ["manual", "promotion"] as const) test(`${first} wins an actual commit-lock race with ghost promotion`, async () => {
  entries = [ghost(1, 0, 12)];
  profile.codexEnabled = true; profile.codexExtraContext = true;
  await saveSettings(userId, settings());
  const api = (globalThis as any).spindle.world_books.entries;
  const method = first === "manual" ? "create" : "update", originalWrite = api[method];
  let release!: () => void, entered!: () => void;
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { release = resolve; });
  api[method] = async (...args: any[]) => { entered(); await paused; return originalWrite(...args); };
  const ids = messages.slice(0, 20).map((m) => m.id);
  const manual = () => createChapterFromRange(chatId, ids, profile, settings(), userId);
  const promotion = () => promoteGhostChapters(chatId, profile, userId);
  const winner = first === "manual" ? manual() : promotion();
  await writing;
  const loser = first === "manual" ? promotion() : manual();
  try {
    await Bun.sleep(0);
    expect(entries).toHaveLength(1);
    expect(entries[0].disabled).toBe(true);
  } finally { release(); }
  const [won, lost] = await Promise.all([winner, loser]);
  expect(won).toBeTruthy(); expect(lost).toBe(first === "manual" ? 0 : null);
  expect(entries).toHaveLength(1);
  expect(entries[0].disabled).toBe(false);
  expect(entries[0].extensions.lumibooks.msgIds).toEqual(first === "manual" ? ids : messages.slice(0, 12).map((m) => m.id));
});

test("turning off Extra Context while a preview waits still files the original selection", async () => {
  const { cleanupGhostsAfterModeOff } = await import("../../../src/backend/shelf/ghosts");
  entries = [ghost(1, 0, 12)];
  profile.codexEnabled = true; profile.codexExtraContext = true; profile.showMemoryPreviews = true; profile.lagValue = 100;
  await saveSettings(userId, settings());
  const ids = messages.slice(0, 20).map((m) => m.id);
  await createChapterFromRange(chatId, ids, profile, settings(), userId);
  const draft = getPendingPreviews(userId, chatId)[0]!;
  profile.codexExtraContext = false;
  await saveSettings(userId, settings());
  await cleanupGhostsAfterModeOff(chatId, profile, userId);
  expect(entries).toHaveLength(0);
  expect(await acceptPreview(chatId, draft.draftId, profile, userId)).toBeTruthy();
  expect(entries[0].extensions.lumibooks.msgIds).toEqual(ids);
});

for (const change of ["edit", "promote"] as const) for (const preview of [false, true]) {
  test(`manual ghost replacement still refuses ${change} ${preview ? "before preview acceptance" : "during generation"}`, async () => {
    entries = [ghost(1, 0, 12)];
    profile.codexEnabled = true; profile.codexExtraContext = true; profile.showMemoryPreviews = preview;
    await saveSettings(userId, settings());
    const mutate = async () => {
      if (change === "edit") messages[0] = { ...messages[0], content: "Changed source" };
      else expect(await promoteGhostChapters(chatId, profile, userId)).toBe(1);
    };
    if (!preview) {
      const generate = (globalThis as any).spindle.generate.rawStream;
      (globalThis as any).spindle.generate.rawStream = async function* (req: any) { await mutate(); yield* generate(req); };
    }
    expect(await createChapterFromRange(chatId, messages.slice(0, 20).map((m) => m.id), profile, settings(), userId)).toBeNull();
    if (preview) {
      await mutate();
      const draft = getPendingPreviews(userId, chatId)[0]!;
      expect(await acceptPreview(chatId, draft.draftId, profile, userId)).toBeNull();
      expect(getPendingPreviews(userId, chatId)).toHaveLength(1);
    }
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe("chapter-1");
  });
}

for (const change of ["edit", "exclude"] as const) for (const failedCleanup of [false, true]) {
  test(`ghost promotion rejects ${change} even when cleanup ${failedCleanup ? "fails" : "has not run"}`, async () => {
    entries = [ghost(1, 0, 12)];
    profile.codexEnabled = true; profile.codexExtraContext = true; profile.autoCreate = false;
    await saveSettings(userId, settings());
    if (change === "edit") messages[0].content = "Edited after staging";
    else messages[0].metadata = { lmb_excluded: true };
    if (failedCleanup) {
      (globalThis as any).spindle.world_books.entries.delete = async () => { throw new Error("storage fault"); };
      await maybeRunPipeline(chatId, profile, settings(), userId);
    } else expect(await promoteGhostChapters(chatId, profile, userId)).toBe(0);
    expect(entries.every((e) => e.disabled && e.extensions.lumibooks.ghost)).toBe(true);
    invalidateBookCache(userId, chatId);
    expect((await buildCoverage(chatId, userId)).coveredBy.size).toBe(0);
  });
}

test("overlapping staged chapters cannot both promote into active coverage", async () => {
  entries = [ghost(1, 0, 12), ghost(2, 6, 18)];
  expect(await promoteGhostChapters(chatId, profile, userId)).toBe(1);
  const coverage = await buildCoverage(chatId, userId);
  expect(coverage.activeEntries).toHaveLength(1);
  expect(coverage.coveredBy.size).toBe(12);
  expect(coverage.coveredBy.has("m13")).toBe(false);
});

test("unchanged staged chapters promote only after their whole window clears the lag", async () => {
  entries = [ghost(1, 0, 12)];
  profile.lagValue = 90;
  expect(await promoteGhostChapters(chatId, profile, userId)).toBe(0);
  expect(entries[0].disabled).toBe(true);
  profile.lagValue = 88;
  expect(await promoteGhostChapters(chatId, profile, userId)).toBe(1);
  expect(entries[0].disabled).toBe(false);
  expect(entries[0].extensions.lumibooks.ghost).not.toBe(true);
  expect((await buildCoverage(chatId, userId)).coveredBy.size).toBe(12);
});

test("regeneration updates one entry without depending on a separate deletion", async () => {
  const original = chapter(67, 0, 12);
  original.extensions = { ...original.extensions, unrelated: { keep: true } } as any;
  entries = [original];
  let deletions = 0;
  (globalThis as any).spindle.world_books.entries.delete = async () => { deletions++; throw new Error("delete failed"); };
  const id = await createChapterFromRange(chatId, original.extensions.lumibooks!.msgIds, profile, settings(), userId, { replacesEntryId: original.id });
  expect(id).toBe(original.id);
  expect(deletions).toBe(0);
  expect(entries).toHaveLength(1);
  expect(entries[0].content).toContain("A compressed story.");
  expect(entries[0].extensions.unrelated).toEqual({ keep: true });
});

test("failed regeneration update leaves the original chapter intact", async () => {
  entries = [chapter(67, 0, 12)];
  const before = structuredClone(entries);
  (globalThis as any).spindle.world_books.entries.update = async () => { throw new Error("update failed"); };
  expect(await createChapterFromRange(chatId, entries[0].extensions.lumibooks.msgIds, profile, settings(), userId, { replacesEntryId: entries[0].id })).toBeNull();
  expect(entries).toEqual(before);
});

test("manual filing checks the final selected ID even when bulk visibility silently skips it", async () => {
  profile.hideCoveredMessages = true;
  const hidden = new Set<string>();
  const host = (globalThis as any).spindle.chat;
  host.setMessagesHidden = async (_chat: string, ids: string[]) => { ids.slice(0, -1).forEach(id => hidden.add(id)); };
  host.isMessageHidden = async (_chat: string, id: string) => hidden.has(id);
  host.setMessageHidden = async (_chat: string, id: string) => hidden.add(id);
  const ids = messages.slice(-5).map(m => m.id);
  await createChapterFromRange(chatId, ids, profile, settings(), userId);
  expect([...hidden]).toEqual(ids);
});

test("targeted promotion bypasses lag only for the selected valid draft", async () => {
  profile.lagValue = 90;
  entries = [ghost(1, 0, 5), ghost(2, 90, 95), ghost(3, 95, 100)];
  messages[99].content = "edited";
  expect(await promoteGhostChapters(chatId, profile, userId, false, "chapter-3")).toBe(0);
  expect(await promoteGhostChapters(chatId, profile, userId, false, "chapter-2")).toBe(1);
  expect(entries.map(e => e.disabled)).toEqual([true, false, true]);
  expect(requests).toHaveLength(0);
});

test("interrupted arc after reasoning stops repeated paid attempts and leaves chapters intact", async () => {
  profile.retryCount = 3;
  entries = [chapter(1, 0, 10), chapter(2, 10, 20)];
  (globalThis as any).spindle.generate.rawStream = async function* () {
    requests.push("arc");
    yield { type: "reasoning", token: "working" };
    throw new Error("provider disconnected");
  };
  await createArcFromChapters(chatId, entries.map(e => e.id), profile, settings(), userId);
  expect(requests).toHaveLength(1);
  expect((await buildCoverage(chatId, userId)).activeEntries).toHaveLength(2);
});

test("transfer restores coverage to new message IDs, rejects history changes and avoids duplication", async () => {
  const { buildTransfer, importTransfer } = await import("../../../src/backend/chat/migration");
  entries = [chapter(1, 0, 10)];
  const file = await buildTransfer(userId, chatId, false);
  expect(file.chats).toHaveLength(1);
  entries = [];
  invalidateBookCache(userId, chatId);
  messages.forEach(m => { m.id = "new-" + m.id; });
  const first = messages[0].content;
  messages[0].content = "unrelated";
  await expect(importTransfer(userId, chatId, "chat", file)).rejects.toThrow("do not match");
  expect(entries).toHaveLength(0);
  messages[0].content = first;
  await importTransfer(userId, chatId, "chat", file);
  expect(entries[0].extensions.lumibooks.msgIds).toEqual(messages.slice(0, 10).map(m => m.id));
  await expect(importTransfer(userId, chatId, "chat", file)).rejects.toThrow("already has");
  expect(entries).toHaveLength(1);
});

test("a ghost longer than the window files whole as soon as lag plus window is reached", async () => {
  entries = [chapter(1, 0, 14), ghost(2, 14, 54), ghost(3, 54, 72)];
  Object.assign(profile, { codexEnabled: true, codexExtraContext: true, lagValue: 69, windowValue: 18 });
  const real = await buildCoverage(chatId, userId);
  expect(computeCoverageStats(messages, real, profile)).toMatchObject({ lagSatisfied: true, windowAvailable: false });
  expect(await promoteGhostChapters(chatId, profile, userId)).toBe(0);
  profile.lagValue = 68;
  expect(computeCoverageStats(messages, real, profile)).toMatchObject({ lagSatisfied: true, windowAvailable: true });
  expect(await promoteGhostChapters(chatId, profile, userId)).toBe(1);
  expect(entries.map(e => e.disabled)).toEqual([false, false, true]);
  expect(requests).toHaveLength(0);
});

test("a chat scoped to the Codex files chapters when the profile has the Codex off", async () => {
  Object.assign(profile, { codexEnabled: false, codexExtraContext: true, codexLagValue: 6, lagValue: 20 });
  const scoped = { ...settings(), scopes: { [`chat:${chatId}`]: "both" as const } };
  await saveSettings(userId, scoped);
  const policy = await chatPolicy(userId, chatId);
  expect(policy.profile!.codexEnabled).toBe(true);
  await maybeRunPipeline(chatId, policy.profile!, policy.settings, userId);
  expect(entries.filter((e) => !e.disabled)).toHaveLength(6);
  expect((await buildCoverage(chatId, userId)).coveredBy.size).toBe(72);
});

test("automation waits for an unread chapter draft instead of paying for it again", async () => {
  Object.assign(profile, { showMemoryPreviews: true });
  await saveSettings(userId, settings());
  await maybeRunPipeline(chatId, profile, settings(), userId);
  await maybeRunPipeline(chatId, profile, settings(), userId);
  expect(requests).toHaveLength(1);
  expect(getPendingPreviews(userId, chatId)).toHaveLength(1);
});

test("turning Extra Context off keeps a due ghost that could not file and files it next time", async () => {
  Object.assign(profile, { codexEnabled: false, lagValue: 20, autoCreate: false });
  entries = [ghost(1, 0, 12), ghost(2, 84, 96)];
  const toasts: string[] = [];
  registerPipelineCallbacks({ onBusyChange() {}, onStateChange() {}, onToast(_user, tone) { toasts.push(tone); }, onStreamText() {} });
  const host = (globalThis as any).spindle.world_books.entries, update = host.update;
  host.update = async () => { throw new Error("storage offline"); };
  await maybeRunPipeline(chatId, profile, settings(), userId);
  expect(entries.map((e) => e.id)).toEqual(["chapter-1"]);
  expect(toasts).toContain("error");
  host.update = update;
  await maybeRunPipeline(chatId, profile, settings(), userId);
  expect(entries.map((e) => [e.id, e.disabled])).toEqual([["chapter-1", false]]);
  expect(requests).toHaveLength(0);
});
