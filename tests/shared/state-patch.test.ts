import { expect, test } from "bun:test";
import { applyStatePatch, describeSent, diffState } from "../../src/shared/state-patch";
import type { FrontendState } from "../../src/shared/wire";

const hash = (text: string) => String(Bun.hash(text));
const row = (id: number, extra = {}) => ({ id: `m${id}`, preview: "x".repeat(200), hidden: false, ...extra });
const make = (ids: number[], extra: object = {}) => ({ activeChatId: "c", backlogChapters: 0, settings: { a: 1 },
  messages: ids.map((id) => row(id)), messageRuns: [], chapters: [], arcs: [], volumes: [], higherBooks: [], ...extra }) as unknown as FrontendState;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
function patchFor(before: FrontendState, after: FrontendState) {
  const patch = JSON.parse(JSON.stringify(diffState(describeSent(before, hash), describeSent(after, hash), after)));
  expect(applyStatePatch(before, patch)).toEqual(JSON.parse(JSON.stringify(after)));
  return patch;
}

test("a new message in a long chat sends that row only", () => {
  const patch = patchFor(make(range(4000)), make(range(4001)));
  expect(patch.rows.messages.insert).toHaveLength(1);
  expect(JSON.stringify(patch).length).toBeLessThan(500);
});

test("unchanged state sends nothing", () => {
  expect(patchFor(make(range(50)), make(range(50)))).toEqual({ set: {}, unset: [], rows: {} });
});

test("deletes, inserts, edits, reorders and removed fields rebuild exactly", () => {
  const before = make(range(30), { codexEditVersion: "v1", chapters: [{ entryId: "a", content: "1" }, { entryId: "b", content: "2" }] });
  const edited = make(range(30).filter((i) => i !== 4), { backlogChapters: 2, chapters: [{ entryId: "b", content: "2" }, { entryId: "a", content: "new" }] });
  edited.messages[20]!.hidden = true;
  edited.messages[2]!.hidden = true;
  patchFor(before, edited);
  patchFor(edited, before);
  patchFor(make([]), before);
  patchFor(before, make([]));
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let current = make(range(20));
  for (let i = 0; i < 300; i++) {
    const ids = current.messages.map((m) => Number(m.id.slice(1)));
    for (let k = random(4); k > 0; k--) random(2) ? ids.splice(random(ids.length + 1), random(3)) : ids.splice(random(ids.length + 1), 0, 1000 + i * 10 + k);
    const next = make(ids);
    for (const m of next.messages) if (random(9) === 0) m.hidden = true;
    patchFor(current, next);
    current = next;
  }
});
