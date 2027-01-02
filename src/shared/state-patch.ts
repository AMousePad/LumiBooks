import type { FrontendState, RowPatch, StateList, StatePatch } from "./wire";

const LISTS = { messages: "id", messageRuns: "from", chapters: "entryId", arcs: "entryId", volumes: "entryId", higherBooks: "entryId" } as const satisfies Record<StateList, string>;
type ListKey = StateList;
const LIST_KEYS = Object.keys(LISTS) as ListKey[];
type Row = Record<string, unknown>;


/** What the panel holds, kept as hashes so the backend does not retain a second copy of every summary. */
export interface SentState { values: Map<string, string>; rows: Record<ListKey, { ids: string[]; hashes: string[] }> }

const isList = (key: string): key is ListKey => key in LISTS;
const rowsOf = (state: FrontendState, key: ListKey) => state[key] as unknown as Row[];

export function describeSent(state: FrontendState, hash: (text: string) => string): SentState {
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(state)) if (!isList(key) && value !== undefined) values.set(key, hash(JSON.stringify(value)));
  const rows = Object.fromEntries(LIST_KEYS.map((key) => [key, {
    ids: rowsOf(state, key).map((row) => String(row[LISTS[key]])),
    hashes: rowsOf(state, key).map((row) => hash(JSON.stringify(row))),
  }])) as SentState["rows"];
  return { values, rows };
}

export function diffState(before: SentState, after: SentState, state: FrontendState): StatePatch {
  const patch: StatePatch = { set: {}, unset: [...before.values.keys()].filter((key) => !after.values.has(key)), rows: {} };
  for (const [key, value] of after.values) if (before.values.get(key) !== value) (patch.set as Row)[key] = (state as unknown as Row)[key];
  for (const key of LIST_KEYS) {
    const old = before.rows[key], now = after.rows[key], rows = rowsOf(state, key);
    const shared = Math.min(old.ids.length, now.ids.length);
    let at = 0, tail = 0;
    while (at < shared && old.ids[at] === now.ids[at]) at++;
    while (tail < shared - at && old.ids.at(-1 - tail) === now.ids.at(-1 - tail)) tail++;
    const remove = old.ids.length - at - tail, added = now.ids.length - at - tail;
    const update: RowPatch["update"] = [];
    for (let i = 0; i < now.ids.length; i++) {
      if (i >= at && i < at + added) continue;
      if (now.hashes[i] !== old.hashes[i < at ? i : i - added + remove]) update.push([i, rows[i]!]);
    }
    if (remove || added || update.length) patch.rows[key] = { at, remove, insert: rows.slice(at, at + added), update };
  }
  return patch;
}

export function applyStatePatch(state: FrontendState, patch: StatePatch): FrontendState {
  const next = { ...state, ...patch.set } as unknown as Row;
  for (const key of patch.unset) delete next[key];
  for (const key of LIST_KEYS) {
    const change = patch.rows[key];
    if (!change) continue;
    const rows = [...rowsOf(state, key)];
    rows.splice(change.at, change.remove, ...change.insert);
    for (const [index, row] of change.update) rows[index] = row;
    next[key] = rows;
  }
  return next as unknown as FrontendState;
}
