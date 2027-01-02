import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import { makeDefaultProfile } from "../src/shared/profile";
import { normalizeEntryMeta } from "../src/shared/entry-meta";
import type { FrontendToBackend } from "../src/shared/wire";

/** Exercise the Compose -> worker -> provider -> SQLite path with real ghosts. */
export async function runGhostScenarios(h: {
  api(path: string, method?: string, body?: unknown): Promise<any>;
  action(payload: FrontendToBackend, predicate?: (state: any) => boolean): Promise<any>;
  send(payload: FrontendToBackend): void;
  response(payload: FrontendToBackend, type: string): Promise<any>;
  until(label: string, read: () => Promise<any>, valid: (value: any) => boolean): Promise<any>;
  pass(name: string): void;
  characterId: string;
  connectionId: string;
  requests: any[];
}) {
  const { api, action, send, response, until, pass, characterId, connectionId, requests } = h;
  for (const preview of [false, true]) {
    const chat = await api("/api/v1/chats", "POST", { character_id: characterId, name: `Manual ghosts ${preview}` });
    const chatId = chat.id;
    const profile = { ...makeDefaultProfile("default", "Ghost integration"), connectionId,
      autoCreate: false, autoCreateChapter: false, autoCreateArc: false, codexEnabled: false,
      codexExtraContext: true, lagValue: 65, codexLagValue: 6, windowValue: 18, previousMemoriesCount: 0, retryCount: 0 };
    await action({ type: "save_settings", chatId, patch: { ...DEFAULT_SETTINGS, profiles: [profile] } });
    const messages: any[] = [];
    for (let i = 0; i < 100; i++) messages.push(await api(`/api/v1/chats/${chatId}/messages`, "POST", {
      name: "User", is_user: true, content: `GHOST_SOURCE_${i}_END`,
    }));
    let state = await action({ type: "create_chapter_range", chatId, messageIds: messages.slice(0, 18).map((m) => m.id) },
      (s) => s.activeChatId === chatId && s.chapters.length === 1 && !s.busy.length);
    for (const [i, start] of [18, 36, 54, 72].entries()) {
      await api(`/api/v1/world-books/${state.bookId}/entries`, "POST", {
        comment: `Staged chapter ${i + 2}`, content: `GHOST_SUMMARY_${i}`, disabled: true,
        extensions: { lumibooks: normalizeEntryMeta({ tier: 1, chatId, ghost: true, sceneNumber: i + 2,
          msgIds: messages.slice(start, start + 18).map((m) => m.id), firstMsgIdx: start, lastMsgIdx: start + 17 }) },
      });
    }
    await action({ type: "save_profile", chatId, profile: { ...profile, codexEnabled: true, showMemoryPreviews: preview } },
      (s) => s.activeChatId === chatId && s.activeProfile.codexEnabled);
    // REST fixture writes do not invalidate the extension's entry cache.
    state = await until("staged ghost fixture visible", () => action({ type: "refresh", chatId }),
      (s) => s.activeChatId === chatId && s.messages.filter((m: any) => m.staged).length === 72);
    assert.equal(state.messages.filter((m: any) => m.covered).length, 18);
    assert(state.messages.filter((m: any) => m.staged).every((m: any) => !m.covered && !m.hidden));
    const start = preview ? 20 : 36;
    const selected = messages.slice(start).map((m) => m.id);
    const beforeRequests = requests.length;
    state = await action({ type: "create_chapter_range", chatId, messageIds: selected },
      (s) => s.activeChatId === chatId && !s.busy.length && (preview ? s.pendingPreviews.length === 1 : s.chapters.some((e: any) => !e.isGhost && e.messageCount === selected.length)));
    if (preview) {
      assert.equal(state.chapters.filter((e: any) => e.isGhost).length, 4);
      const draftId = state.pendingPreviews[0].draftId;
      // Edits are deliberately silent; the frontend owns its local draft.
      send({ type: "edit_preview", chatId, draftId, patch: { content: "Reviewed ghost replacement" } });
      await action({ type: "refresh", chatId }, (s) => s.pendingPreviews.some((p: any) => p.draftId === draftId && p.content === "Reviewed ghost replacement"));
      state = await action({ type: "accept_preview", chatId, draftId },
        (s) => s.activeChatId === chatId && !s.pendingPreviews.length && s.chapters.some((e: any) => !e.isGhost && e.messageCount === selected.length));
    }
    assert.equal(requests.length - beforeRequests, 1);
    const prompt = JSON.stringify(requests.at(-1).messages);
    const markers = [...new Set([...prompt.matchAll(/GHOST_SOURCE_(\d+)_END/g)].map((m) => Number(m[1])))];
    assert.deepEqual(markers, Array.from({ length: 100 - start }, (_, i) => i + start));
    const saved = state.chapters.find((e: any) => !e.isGhost && e.messageCount === selected.length);
    const stored = (await api(`/api/v1/world-books/${state.bookId}/entries?limit=200`)).data.find((e: any) => e.id === saved.entryId);
    assert.deepEqual(stored.extensions.lumibooks.msgIds, selected);
    assert.equal(state.lastFailure, null);
    assert.equal(state.chapters.filter((e: any) => e.isGhost).length, preview ? 0 : 1);
    assert(state.messages.filter((m: any) => selected.includes(m.id)).every((m: any) => m.covered && m.hidden && !m.staged));
    const rows = (await api(`/api/v1/world-books/${state.bookId}/entries?limit=200`)).data;
    assert.equal(rows.filter((e: any) => e.extensions?.lumibooks?.ghost).length, preview ? 0 : 1);
    assert.equal(rows.find((e: any) => e.id === saved.entryId).disabled, false);
    if (preview) {
      assert(state.messages.slice(18, 20).every((m: any) => !m.covered && !m.hidden && !m.staged));
      assert(saved.content.includes("Reviewed ghost replacement"));
    }
    pass(`manual ${selected.length}-message ghost replacement${preview ? " with edited preview and partial overlap" : ""}: exact model input, persisted chapter, retired ghosts and correct hiding`);
  }
  const chatId = (await api("/api/v1/chats", "POST", { character_id: characterId, name: "File chapter ghosts" })).id;
  const profile = { ...makeDefaultProfile("default", "Ghost integration"), connectionId,
    autoCreate: false, autoCreateChapter: false, autoCreateArc: false, codexEnabled: true,
    codexExtraContext: true, lagValue: 65, codexLagValue: 6, windowValue: 18, previousMemoriesCount: 0, retryCount: 0 };
  await action({ type: "save_settings", chatId, patch: { ...DEFAULT_SETTINGS, profiles: [profile] } });
  await action({ type: "lesson_seal_skip", course: "codex", chatId });
  const messages: any[] = [];
  for (let i = 0; i < 100; i++) messages.push(await api(`/api/v1/chats/${chatId}/messages`, "POST", {
    name: "User", is_user: true, content: `FILE_GHOST_SOURCE_${i}_END`,
  }));
  let state = await action({ type: "create_chapter_range", chatId, messageIds: messages.slice(0, 18).map((m) => m.id) },
    (s) => s.activeChatId === chatId && s.chapters.length === 1 && !s.busy.length);
  await api(`/api/v1/world-books/${state.bookId}/entries`, "POST", {
    comment: "Staged chapter 2", content: "GHOST_SUMMARY", disabled: true,
    extensions: { lumibooks: normalizeEntryMeta({ tier: 1, chatId, ghost: true, sceneNumber: 2,
      msgIds: messages.slice(18, 36).map((m) => m.id), firstMsgIdx: 18, lastMsgIdx: 35 }) },
  });
  // Message 35 is the first one inside the lag, so the ghost cannot file yet.
  state = await until("ghost inside the lag visible", () => action({ type: "refresh", chatId }),
    (s) => s.activeChatId === chatId && s.messages.filter((m: any) => m.staged).length === 18);
  assert.equal(state.coverage.lagSatisfied, true);
  assert.equal(state.coverage.windowAvailable, false);
  const before = requests.length;
  const toast = await response({ type: "create_chapter", chatId }, "toast");
  assert.match(toast.text, /ghost chapter/);
  state = await action({ type: "save_profile", chatId, profile: { id: profile.id, lagValue: 64 } }, (s) => s.activeProfile.lagValue === 64);
  assert.equal(state.coverage.lagSatisfied, true);
  assert.equal(state.coverage.windowAvailable, true);
  state = await action({ type: "create_chapter", chatId },
    (s) => s.activeChatId === chatId && !s.busy.length && !s.chapters.some((e: any) => e.isGhost));
  assert.equal(requests.length, before);
  assert.equal(state.chapters.filter((e: any) => !e.isGhost).length, 2);
  assert(state.messages.slice(18, 36).every((m: any) => m.covered && m.hidden && !m.staged));
  pass("File chapter explains a ghost still inside the lag and files it without a model call once it clears");

  await action({ type: "set_scope", chatId, target: "chat", mode: "codex" }, (s) => s.messages.every((m: any) => !m.hidden));
  await action({ type: "set_message_excluded", chatId, messageIds: [messages[3].id], excluded: true }, (s) => s.messages[3].excluded);
  state = await action({ type: "set_message_excluded", chatId, messageIds: [messages[3].id], excluded: false }, (s) => !s.messages[3].excluded);
  assert.equal(state.messages[3].hidden, false);
  const missing = await response({ type: "set_message_excluded", chatId, messageIds: ["gone"], excluded: true }, "toast");
  assert.equal(missing.tone, "error");
  pass("including a message again while Books is paused leaves it visible, and a failed exclusion says so");

  const scopedId = (await api("/api/v1/chats", "POST", { character_id: characterId, name: "Codex by chat scope" })).id;
  const scoped = { ...profile, codexEnabled: false, autoCreate: true, autoCreateChapter: true, lagValue: 4, codexLagValue: 2, windowValue: 6, codexManualOnly: true };
  await action({ type: "save_settings", chatId: scopedId, patch: { profiles: [{ ...scoped, autoCreate: false }] } });
  await action({ type: "set_scope", chatId: scopedId, target: "chat", mode: "both" });
  const scopedMessages: any[] = [];
  const post = async (content: string) => scopedMessages.push(await api(`/api/v1/chats/${scopedId}/messages`, "POST", { name: "User", is_user: true, content }));
  for (let i = 0; i < 9; i++) await post(`SCOPED_${i}`);
  await action({ type: "save_settings", chatId: scopedId, patch: { profiles: [scoped] } });
  await post("SCOPED_LAST");
  state = await until("scoped chat files", () => action({ type: "refresh", chatId: scopedId }), (s) => s.activeChatId === scopedId && !s.busy.length && s.coverage.coveredMessages === 6);
  assert.equal(state.chapters.length, 1);
  pass("a chat that turns the Codex on by scope still files chapters automatically");
}
