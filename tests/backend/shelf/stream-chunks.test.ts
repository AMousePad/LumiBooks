import { expect, test } from "bun:test";
import { appendStreamText, clearBusy, setBusy, setStreamWatcher, updateProgressNumbers } from "../../../src/backend/shelf/busy";
import { registerPipelineCallbacks } from "../../../src/backend/shelf/feedback";
import type { StreamChunk } from "../../../src/shared/wire";

const where = ["stream-user", "stream-chat", "chapter"] as const;
function record() {
  const chunks: StreamChunk[] = [], busy: number[] = [];
  registerPipelineCallbacks({ onBusyChange(_u, entries) { busy.push(entries.length); }, onToast() {}, onStateChange() {}, onStreamText(_u, _c, _k, chunk) { chunks.push(chunk); } });
  return { chunks, busy };
}
/** Rebuilds the text the way the viewer does. */
function view(chunks: StreamChunk[]) {
  let text = "", end = 0;
  for (const c of chunks) {
    if (c.reset) text = "";
    else expect(c.at.content).toBe(end);
    text += c.content;
    end = c.at.content + c.content.length;
  }
  return text;
}

test("watching sends each piece of output once", async () => {
  const { chunks, busy } = record();
  setBusy(...where, "writing");
  appendStreamText(...where, "text", "before ");
  setStreamWatcher(...where, true);
  appendStreamText(...where, "text", "one ");
  appendStreamText(...where, "text", "two ");
  await Bun.sleep(360);
  appendStreamText(...where, "thinking", "hmm");
  clearBusy(...where);
  expect(view(chunks)).toBe("before one two ");
  expect(chunks.map((c) => c.content).join("")).toBe("before one two ");
  expect(chunks.map((c) => c.thinking).join("")).toBe("hmm");
  expect(chunks.at(-1)!.running).toBe(false);
  expect(busy.at(-1)).toBe(0);
});

test("a viewer that fell behind the trimmed buffer starts over", async () => {
  const { chunks } = record();
  setBusy(...where, "writing");
  setStreamWatcher(...where, true);
  appendStreamText(...where, "text", "a");
  appendStreamText(...where, "text", "b".repeat(230_000));
  await Bun.sleep(360);
  appendStreamText(...where, "text", "c");
  const last = chunks.at(-1)!;
  expect(last.reset).toBe(true);
  expect(last.at.content).toBe(30_001);
  expect(last.content).toHaveLength(200_001);
  clearBusy(...where);
  setStreamWatcher(...where, false);
});

test("progress numbers wait for the heartbeat", () => {
  const { busy } = record();
  setBusy(...where, "writing");
  for (let i = 0; i < 50; i++) updateProgressNumbers(...where, i, 0);
  expect(busy).toHaveLength(1);
  clearBusy(...where);
});
