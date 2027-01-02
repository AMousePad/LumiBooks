import assert from "node:assert/strict";
import { makeDefaultProfile } from "../src/shared/profile";
import { emptyCursor, msgSig } from "../src/backend/codex/store";

export async function runCodexFixScenarios(h: {
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
  action: (payload: any, predicate?: (state: any) => boolean) => Promise<any>;
  response: (payload: any, type: string) => Promise<any>;
  until: <T>(label: string, read: () => T | Promise<T>, valid: (value: T) => boolean, timeout?: number) => Promise<T>;
  pass: (name: string) => void;
  fromHost: (path: string) => Promise<any>;
  connectionId: string; characterId: string; extensionId: string;
}) {
  const { api, action, response, until, pass, fromHost, connectionId, characterId, extensionId } = h;
  const chat = await api("/api/v1/chats", "POST", { character_id: characterId, name: "Codex fixes" });
  const chatId = chat.id;
  const state = await action({ type: "refresh", chatId });
  const delivery = { type: "lesson_delivery", id: crypto.randomUUID(), ownerUserId: state.userId,
    message: { type: "lesson_complete", course: "codex", wrong: 0, total: 8, grade: "gilded", signedName: "Test reader", chatId } };
  const first = await response(delivery, "lesson_saved");
  assert.equal(first.lessons.codex.status, "done");
  await (await fromHost("spindle/lifecycle.ts")).restartExtension(extensionId);
  const replay = await response(delivery, "lesson_saved");
  assert.equal(replay.lessons.codex.attempts, first.lessons.codex.attempts);
  assert.equal(replay.lessons.codex.revision, first.lessons.codex.revision);
  pass("tutorial completion crosses the WebSocket, persists across worker restart, and acknowledges replay exactly once");
  const profile = { ...makeDefaultProfile("default", "Fixes"), connectionId, codexEnabled: true, codexManualOnly: true,
    autoCreate: false, autoCreateChapter: false, autoCreateArc: false, codexExtraContext: false, codexLagValue: 0 };
  await action({ type: "save_settings", chatId, patch: { profiles: [profile], activeProfileId: "default" } });
  const messages: any[] = [];
  for (let i = 0; i < 202; i++) messages.push(await api(`/api/v1/chats/${chatId}/messages`, "POST", { name: "User", is_user: true, content: `Indexed turn ${i}` }));
  await response({ type: "codex_restore", chatId, raw: { kind: "lumibooks.codex.backup", version: 1, chatId,
    cursor: { ...emptyCursor(), runs: 10, lastMsgId: messages.at(-1).id, consumedSigs: messages.map(m => ({ id: m.id, sig: msgSig("user", m.content) })) },
    relationsTableMode: true, files: {
      characters: JSON.stringify({ entities: [{ id: "char:alice", name: "Alice", description: "A keeper of stories" }] }),
      relations: JSON.stringify({ relations: [{ type: "pair", a: "char:alice", b: "char:bob", kind: "friend", state: "close" }] }),
      timeline: JSON.stringify({ events: [{ when: "Now", event: "TIMELINE_FIX_MARKER" }] }),
    } } }, "codex_files");
  const repaired = await response({ type: "codex_repair_references", chatId }, "codex_files");
  assert(!JSON.parse(repaired.files.characters).entities.some((e: any) => e.id === "char:bob"));
  assert.equal(JSON.parse(repaired.files.relations).relations.length, 0);
  assert(JSON.parse(repaired.files.timeline).events.some((e: any) => e.event === "TIMELINE_FIX_MARKER"));
  pass("reference repair removes dangling links while keeping deleted entities absent and preserving timeline events");
  const undoBefore = await action({ type: "refresh", chatId });
  assert(undoBefore.codexUndoAt, "Repair must leave an undo snapshot");
  await response({ type: "codex_update_now", chatId, mode: "slow" }, "toast");
  const undoAfter = await action({ type: "refresh", chatId }, (s) => !s.busy.length);
  assert.deepEqual([undoAfter.codexUndoAt, undoAfter.codexUndoReason], [undoBefore.codexUndoAt, undoBefore.codexUndoReason]);
  pass("updating a Codex that is already caught up keeps the last undo snapshot");
  const bookId = (await api(`/api/v1/chats/${chatId}`)).metadata.lumibooks_codex_book_id;
  assert((await api(`/api/v1/world-books/${bookId}`)).name.includes("Synthetic integration character - Codex fixes"));
  pass("created Codex book title includes the actual character and chat names");
  const entries = async () => (await api(`/api/v1/world-books/${bookId}/entries?limit=200`)).data;
  const alice = (await entries()).find((e: any) => e.content.includes("Alice"));
  const manager = await fromHost("spindle/manager.service.ts");
  const permissions = ["characters", "chats", "world_books"];
  await manager.installFromFiles(new Map([
    ["spindle.json", new TextEncoder().encode(JSON.stringify({ identifier: "lumiagent", name: "LumiAgent bridge fixture", version: "0.0.1", author: "Test", description: "Isolated bridge test", github: "https://github.com/example/bridge-fixture", permissions, entry_backend: "backend.js" }))],
    ["backend.js", new TextEncoder().encode("")],
  ]), {});
  for (const permission of permissions) manager.grantPermission("lumiagent", permission);
  const rpc = await fromHost("spindle/shared-rpc-pool.service.ts");
  const agent = { identifier: "lumiagent", userId: state.userId };
  const dial = async (request: any) => {
    const envelope = request.op === "describe" ? request : { userId: state.userId, ...request };
    rpc.syncSharedRpcEndpoint(agent, "phoneline_request", envelope, { requires: ["characters"] });
    return rpc.readSharedRpcEndpoint("lumi_books.phoneline", agent, manager.getGrantedPermissions);
  };
  assert.equal((await dial({ op: "describe" })).extension.id, "lumi_books");
  await assert.rejects(dial({ op: "list_items", surfaceId: "lumibooks_docs", userId: "other-account" }), /another account/);
    const guide = await dial({ op: "list_items", surfaceId: "lumibooks_docs" });
    assert.equal(guide.total, guide.items.length); assert(guide.total > 0);
    for (const topic of guide.items) {
      const page = await dial({ op: "read_item", surfaceId: "lumibooks_docs", itemId: topic.id });
      assert.equal(typeof page.value, "string"); assert(page.value.length > 100);
    }
    assert.equal((await dial({ op: "write_field", surfaceId: "lumibooks_docs", itemId: "overview", field: "text", value: "changed" })).ok, false);
    pass("LumiBooks worker serves read-only guide topics for the active account without a character");
  const bridgeRequest = { userId: state.userId, surfaceId: "lumi_books.codex", itemId: alice.id, field: "key" };
  assert.deepEqual(await dial({ ...bridgeRequest, op: "write_field", value: ["agent-specific"] }), { ok: true });
  assert.deepEqual((await dial({ ...bridgeRequest, op: "read_item" })).value, ["agent-specific"]);
  await assert.rejects(rpc.readSharedRpcEndpoint("lumi_books.phoneline", { ...agent, identifier: "unapproved" }, manager.getGrantedPermissions));
  pass("the permission-checked LumiAgent bridge reads and edits real Codex records through the worker");
  await api(`/api/v1/world-books/${bookId}/entries/${alice.id}`, "PUT", { content: "USER_LOREBOOK_CORRECTION", key: ["specific fact"], keysecondary: ["condition"] });
  await response({ type: "codex_write_file", chatId, file: "characters", content: JSON.stringify({ entities: [{ id: "char:alice", name: "Alice", description: "Generated change" }, { id: "char:bob", name: "Bob", noInject: true }] }) }, "codex_files");
  assert.equal((await entries()).find((e: any) => e.id === alice.id).content, "USER_LOREBOOK_CORRECTION");
  assert.deepEqual((await entries()).find((e: any) => e.id === alice.id).key, ["specific fact"]);
  await response({ type: "codex_write_file", chatId, file: "relations", content: JSON.stringify({ relations: [{ type: "pair", a: "char:alice", b: "char:bob", kind: "friend", state: "close" }] }) }, "codex_files");
  await response({ type: "codex_write_file", chatId, file: "knowledge", content: JSON.stringify({ items: [{ fact: "KEEP_KNOWLEDGE_FACT", knownBy: ["char:alice", "char:bob"] }] }) }, "codex_files");
  const bob = (await entries()).find((entry: any) => entry.comment === "[Codex] Character: Bob");
  await api(`/api/v1/world-books/${bookId}/entries/${bob.id}`, "PUT", { content: "Edited Bob still must be deleted", disabled: false });
  const deleted = await response({ type: "codex_write_file", chatId, file: "characters", content: JSON.stringify({ entities: [{ id: "char:alice", name: "Alice", description: "Generated change" }] }) }, "codex_files");
  assert.equal(JSON.parse(deleted.files.relations).relations.length, 0);
  assert.deepEqual(JSON.parse(deleted.files.knowledge).items[0].knownBy, ["char:alice"]);
  assert.equal(JSON.parse(deleted.files.knowledge).items[0].fact, "KEEP_KNOWLEDGE_FACT");
  assert(!(await entries()).some((entry: any) => entry.comment === "[Codex] Character: Bob"));
  const undone = await response({ type: "codex_undo", chatId }, "codex_files");
  assert(JSON.parse(undone.files.characters).entities.some((e: any) => e.id === "char:bob"));
  assert.equal(JSON.parse(undone.files.relations).relations.length, 1);
  pass("deleting a Codex entity automatically removes its references and Undo restores the entity with its links");
  await action({ type: "save_profile", chatId, profile: { id: "default", codexActivationMode: "vector_only" } }, (s) => s.codexInjectedTokens === 0);
  await until("vector-only Codex resync", entries, (list) => list.every((e: any) => !e.constant && e.vectorized && e.key.length === 0 && e.keysecondary.length === 0));
  const dry = await api("/api/v1/generate/dry-run", "POST", { chat_id: chatId, connection_id: connectionId });
  assert(!JSON.stringify(dry.messages).includes("TIMELINE_FIX_MARKER"));
  assert(!JSON.stringify(dry.messages).includes("USER_LOREBOOK_CORRECTION"));
  pass("direct lorebook edits survive Codex writes and vector-only has no constant or keyword fallback in host prompts");
  await action({ type: "set_message_excluded", chatId, messageIds: messages.slice(0, 2).map(m => m.id), excluded: true });
  for (const message of messages.slice(0, 2)) await api(`/api/v1/chats/${chatId}/messages/${message.id}`, "DELETE");
  const afterDelete = await action({ type: "refresh", chatId });
  assert.equal(afterDelete.codexBacklog, 0);
  pass("deleting two excluded messages keeps 200 later indexed turns current through real host deletion events");
  const source = await api("/api/v1/chats", "POST", { character_id: characterId, name: "Transfer source" });
  const target = await api("/api/v1/chats", "POST", { character_id: characterId, name: "Transfer target" });
  const sourceIds: string[] = [];
  for (const id of [source.id, target.id]) {
    for (let i = 0; i < 5; i++) {
      const msg = await api("/api/v1/chats/" + id + "/messages", "POST", { name: "User", is_user: true, content: "Transfer turn " + i });
      if (id === source.id) sourceIds.push(msg.id);
    }
  }
  await action({ type: "save_profile", chatId: source.id, profile: { id: "default", codexInjectionPosition: "lorebook_after",
    codexLagValue: 80, codexWindowValue: 2, hideCoveredMessages: true } }, s => s.activeChatId === source.id && s.activeProfile.codexLagValue === 80);
  const filed = await action({ type: "create_chapter_range", chatId: source.id, messageIds: sourceIds },
    s => s.activeChatId === source.id && s.coverage.coveredMessages === 5);
  assert(filed.messages.every((m: any) => m.hidden));
  assert.equal(filed.codexBacklog, 5);
  assert.equal(filed.codexBacklogPasses, 3);
  pass("the full manual range hides through the final message and Codex counts lagged messages for catch-up");
  await action({ type: "set_scope", chatId: source.id, target: "character", mode: "off" },
    s => s.activeChatId === source.id && s.settings.scopes?.["character:" + characterId] === "off" && s.messages.every((m: any) => !m.hidden));
  await action({ type: "set_scope", chatId: source.id, target: "chat", mode: "both" },
    s => s.activeChatId === source.id && s.settings.scopes?.["chat:" + source.id] === "both" && s.messages.every((m: any) => m.hidden));
  pass("character off restores covered history and a chat override re-enables filing visibility");
  await response({ type: "codex_restore", chatId: source.id, raw: { kind: "lumibooks.codex.backup", version: 1, chatId: source.id,
    cursor: { ...emptyCursor(), runs: 1, lastMsgId: sourceIds[4], consumedSigs: sourceIds.map((id, i) => ({ id, sig: msgSig("user", "Transfer turn " + i) })) },
    files: { world: JSON.stringify({ entries: [{ topic: "Weather", facts: ["Blue sky"] }] }) } } }, "codex_files");
  const archive = JSON.parse((await response({ type: "migration_export", chatId: source.id, all: true }, "migration_data")).content);
  const selected = archive.chats.find((c: any) => c.id === source.id);
  assert(selected?.codex && selected.summaries);
  assert(archive.chats.length >= 2);
  const restored = await action({ type: "migration_import", chatId: target.id, part: "chat", raw: { ...archive, chats: [selected] } },
    s => s.activeChatId === target.id && !s.busy.length && s.codexExists && s.coverage.coveredMessages === 5);
  assert.equal(restored.codexBacklog, 0);
  assert(restored.messages.every((m: any) => !m.hidden && !sourceIds.includes(m.id)));
  const targetBookId = (await api("/api/v1/chats/" + target.id)).metadata.lumibooks_codex_book_id;
  const rows = (await api("/api/v1/world-books/" + targetBookId + "/entries")).data;
  assert(rows.some((e: any) => e.position === 1 && e.content.includes("Blue sky")));
  pass("all-chat export restores shelf, after-main Codex entries and reading position onto new host message IDs");
  await action({ type: "set_scope", chatId: source.id, target: "character", mode: "" },
    s => s.activeChatId === source.id && !s.settings.scopes?.["character:" + characterId]);
  await api("/api/v1/chats/" + source.id + "/messages/" + sourceIds[0], "PUT", { content: "Transfer turn 0." });
  const paused = await action({ type: "refresh", chatId: source.id }, s => s.activeChatId === source.id && s.codexReplayPaused);
  assert(paused.codexEditVersion);
  await api("/api/v1/chats/" + source.id + "/messages", "POST", { name: "User", is_user: true, content: "Unread message" });
  await action({ type: "codex_accept_edits", chatId: source.id, version: paused.codexEditVersion },
    s => s.activeChatId === source.id && !s.codexReplayPaused && s.codexBacklog === 1);
  pass("accepting cosmetic changes leaves newer turns unread in the live host");
  const secret = (await entries()).find((e: any) => e.content.includes("KEEP_KNOWLEDGE_FACT"));
  assert(secret);
  await api("/api/v1/world-books/" + bookId + "/entries/" + secret.id, "PUT", { content: "Edited secret" });
  await response({ type: "codex_write_file", chatId, file: "knowledge", content: JSON.stringify({ items: [] }) }, "codex_files");
  assert(!(await entries()).some((e: any) => e.id === secret.id));
  pass("explicit Secrets deletion removes a manually edited lorebook mirror in the host");
  const standalone = await api("/api/v1/chats", "POST", { character_id: characterId, name: "Missing inheritance", metadata: { branched_from: crypto.randomUUID(), branch_at_message: "missing" } });
  await action({ type: "refresh", chatId: standalone.id });
  await until("standalone fork adoption", async () => (await api(`/api/v1/chats/${standalone.id}`)).metadata,
    (md: any) => md.lumibooks_codex_fork_adopted === standalone.id);
  pass("a missing inheritance source settles in the host instead of permanently blocking a standalone chat");
  const codexOnly = await api("/api/v1/chats", "POST", { character_id: characterId, name: "Codex only rebuild" });
  for (let i = 0; i < 30; i++) await api(`/api/v1/chats/${codexOnly.id}/messages`, "POST", { name: "User", is_user: true, content: `Codex only turn ${i}` });
  await action({ type: "set_scope", chatId: codexOnly.id, target: "chat", mode: "codex" });
  await action({ type: "save_settings", chatId: codexOnly.id, patch: { profiles: [{ ...profile, autoCreate: true, autoCreateChapter: true, lagValue: 0, windowValue: 5, retryCount: 0 }] } });
  await response({ type: "codex_rebuild", chatId: codexOnly.id, mode: "ultra" }, "codex_files");
  const unfiled = await action({ type: "refresh", chatId: codexOnly.id }, (s) => s.activeChatId === codexOnly.id && !s.busy.length);
  assert.equal(unfiled.chapters.length, 0);
  pass("rebuilding the Codex files no chapters in a chat that only uses the Codex");
}
