import { t as tr } from "../../i18n";
/**
 * The Knowledge Codex data model: eight JSON files per chat, each a snapshot
 * of the story's present state. Validation is hand-rolled in the same style
 * as shared.ts (this repo has no runtime deps). Validators return precise,
 * path-labelled errors because they are fed back to the codex agent verbatim
 * as tool_result errors for self-correction.
 */

import { CODEX_FILE_KEYS, type CodexFileKey } from "../../shared/codex-files";

export { CODEX_FILE_KEYS, type CodexFileKey };

export function isCodexFileKey(v: unknown): v is CodexFileKey {
  return typeof v === "string" && (CODEX_FILE_KEYS as readonly string[]).includes(v);
}

export type EntityNamespace = "char" | "loc" | "thing";

const ENTITY_REF_RE = /^(char|loc|thing):[a-z0-9_]+$/;

function isEntityRef(v: unknown): v is string {
  return typeof v === "string" && ENTITY_REF_RE.test(v);
}

/** Ref-shaped strings get integrity-checked; plain prose strings are left alone. */
function looksLikeEntityRef(v: string): boolean {
  return /^(char|loc|thing):/.test(v);
}

const FILE_NAMESPACE: Partial<Record<CodexFileKey, EntityNamespace>> = {
  characters: "char",
  locations: "loc",
  things: "thing",
};

/**
 * One shape serves all three entity files. Required: id, name. The rest are
 * optional, and unknown extra fields are kept when they are primitive
 * (string / number / string[]) so the agent can add sheet fields like "age"
 * without the validator eating them. The compress directive keeps this from
 * becoming a junk drawer.
 */
export interface CodexEntity {
  id: string;
  name: string;
  aliases?: string[];
  kind?: string;
  role?: string;
  appearance?: string;
  description?: string;
  traits?: string[];
  goals?: string[];
  significance?: string;
  /** Inline relationship notes - only legal when the relations table is disabled. */
  ties?: string[];
  notes?: string;
  /** Retrieval tags for the synced lorebook entry; never rendered into the prompt body. */
  keywords?: string[];
  /** User-owned: the agent may not modify or drop a locked entity. */
  locked?: boolean;
  /** User-owned fields on an otherwise agent-managed sheet: the agent sees
   * LOCKED_FIELD_MASK instead of their values and its writes to them revert. */
  lockedFields?: string[];
  /** User-owned: the record syncs in a disabled state, so it never injects. */
  noInject?: boolean;
  [extra: string]: unknown;
}

/** What the agent reads in place of a locked field's value. */
export const LOCKED_FIELD_MASK = "Locked, do not edit" as const;

export interface CodexEntityFile {
  entities: CodexEntity[];
}

export type CodexRelation =
  | {
      type: "pair";
      /** Stable row key for patch-mode writes; assigned on load when absent. */
      rid?: string;
      a: string;
      b: string;
      kind: string;
      state: string;
      history?: string[];
    }
  | {
      type: "group";
      rid?: string;
      kind: string;
      members: string[];
      state: string;
      roles?: Record<string, string>;
      history?: string[];
    };

export interface CodexRelationsFile {
  relations: CodexRelation[];
}

export interface CodexTimelineEvent {
  rid?: string;
  when: string;
  event: string;
  participants?: string[];
  where?: string;
  causes?: string;
}

export interface CodexTimelineFile {
  events: CodexTimelineEvent[];
}

export type CodexThreadStatus = "open" | "stalled" | "resolved" | "abandoned";

export interface CodexThread {
  rid?: string;
  name: string;
  status: CodexThreadStatus;
  summary: string;
  latest?: string;
  planted?: string[];
}

export interface CodexThreadsFile {
  threads: CodexThread[];
  /** Planted details awaiting payoff that don't belong to a named thread. */
  seeds: string[];
}

export interface CodexWorldEntry {
  rid?: string;
  topic: string;
  facts: string[];
  /** Retrieval tags for the synced lorebook entry; never rendered into the prompt body. */
  keywords?: string[];
}

export interface CodexWorldFile {
  entries: CodexWorldEntry[];
}

export interface CodexFalseBelief {
  who: string;
  believes: string;
}

/**
 * One item covers plain asymmetric knowledge and secrets alike: a secret is
 * a fact with hiddenFrom. Facts every character knows don't belong here at
 * all - those live in world or timeline.
 */
export interface CodexKnowledgeItem {
  rid?: string;
  fact: string;
  knownBy?: string[];
  hiddenFrom?: string[];
  falseBeliefs?: CodexFalseBelief[];
  note?: string;
  /** Retrieval tags for the synced lorebook entry; never rendered into the prompt body. */
  keywords?: string[];
}

export interface CodexKnowledgeFile {
  items: CodexKnowledgeItem[];
}

export interface CodexBundle {
  characters: CodexEntityFile;
  locations: CodexEntityFile;
  things: CodexEntityFile;
  relations: CodexRelationsFile;
  timeline: CodexTimelineFile;
  threads: CodexThreadsFile;
  world: CodexWorldFile;
  knowledge: CodexKnowledgeFile;
}

export type CodexFileValue = CodexBundle[CodexFileKey];

export function emptyCodexFile(key: CodexFileKey): CodexFileValue {
  switch (key) {
    case "characters":
    case "locations":
    case "things":
      return { entities: [] };
    case "relations":
      return { relations: [] };
    case "timeline":
      return { events: [] };
    case "threads":
      return { threads: [], seeds: [] };
    case "world":
      return { entries: [] };
    case "knowledge":
      return { items: [] };
  }
}

export function emptyBundle(): CodexBundle {
  return {
    characters: { entities: [] },
    locations: { entities: [] },
    things: { entities: [] },
    relations: { relations: [] },
    timeline: { events: [] },
    threads: { threads: [], seeds: [] },
    world: { entries: [] },
    knowledge: { items: [] },
  };
}

export function bundleIsEmpty(bundle: CodexBundle): boolean {
  return (
    bundle.characters.entities.length === 0
    && bundle.locations.entities.length === 0
    && bundle.things.entities.length === 0
    && bundle.relations.relations.length === 0
    && bundle.timeline.events.length === 0
    && bundle.threads.threads.length === 0
    && bundle.threads.seeds.length === 0
    && bundle.world.entries.length === 0
    && bundle.knowledge.items.length === 0
  );
}

export type ValidationResult<T> =
  | { ok: true; value: T; notes: string[] }
  | { ok: false; errors: string[] };

interface Ctx {
  errors: string[];
  /** Silent corrections worth telling the agent about, not failures. */
  notes: string[];
}

/** Keywords are lorebook activation keys. Past a dozen they match everything,
 * the record goes constant, and keyword retrieval stops meaning anything. */
export const KEYWORD_LIMIT = 12;
const KEYWORD_MAX_WORDS = 2;
const KEYWORD_MAX_CHARS = 40;

function keywordArray(ctx: Ctx, v: unknown, path: string, reserved: readonly string[]): string[] | undefined {
  const raw = strArray(ctx, v, path);
  if (!raw) return undefined;
  const skip = new Set(reserved.map((r) => r.toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  let dropped = 0;
  for (const k of raw) {
    const key = k.toLowerCase();
    const tooLong = k.length > KEYWORD_MAX_CHARS || k.split(/\s+/).length > KEYWORD_MAX_WORDS;
    if (tooLong || seen.has(key) || skip.has(key) || out.length >= KEYWORD_LIMIT) {
      dropped++;
      continue;
    }
    seen.add(key);
    out.push(k);
  }
  if (dropped > 0) {
    ctx.notes.push(
      tr("backend.codex.schema.keywordArray.keptOfDroppedTheRestAsDuplicates", { path: path, length: out.length, length2: raw.length, keywordMaxWords: KEYWORD_MAX_WORDS, keywordLimit: KEYWORD_LIMIT }),
    );
  }
  return out.length ? out : undefined;
}

function fail<T>(errors: string[]): ValidationResult<T> {
  return { ok: false, errors };
}

function str(ctx: Ctx, v: unknown, path: string, required: boolean): string | undefined {
  if (v === undefined || v === null || v === "") {
    if (required) ctx.errors.push(tr("backend.codex.schema.str.requiredNonEmptyString", { path: path }));
    return undefined;
  }
  if (typeof v !== "string") {
    ctx.errors.push(tr("backend.codex.schema.str.expectedAString", { path: path }));
    return undefined;
  }
  const t = v.trim();
  if (!t && required) {
    ctx.errors.push(tr("backend.codex.schema.str.requiredNonEmptyString", { path: path }));
    return undefined;
  }
  return t || undefined;
}

function strArray(ctx: Ctx, v: unknown, path: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    ctx.errors.push(tr("backend.codex.schema.strArray.expectedAnArrayOfStrings", { path: path }));
    return undefined;
  }
  const out: string[] = [];
  v.forEach((x, i) => {
    if (typeof x !== "string") ctx.errors.push(tr("backend.codex.schema.strArray.expectedAString", { path: path, i: i }));
    else if (x.trim()) out.push(x.trim());
  });
  return out.length ? out : undefined;
}

function objArray(ctx: Ctx, v: unknown, path: string): Record<string, unknown>[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    ctx.errors.push(tr("backend.codex.schema.objArray.expectedAnArray", { path: path }));
    return [];
  }
  const out: Record<string, unknown>[] = [];
  v.forEach((x, i) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) {
      ctx.errors.push(tr("backend.codex.schema.objArray.expectedAnObject", { path: path, i: i }));
    } else {
      out.push(x as Record<string, unknown>);
    }
  });
  return out;
}

function asRecord(ctx: Ctx, raw: unknown, path: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    ctx.errors.push(tr("backend.codex.schema.asRecord.expectedAJsonObject", { path: path }));
    return null;
  }
  return raw as Record<string, unknown>;
}

/** Known fields whose canonical spelling is not all-lowercase, exempt from
 * the strict-mode lowercase complaint below. */
const CANONICAL_MIXED_CASE = new Set(["lockedFields", "noInject"]);

/** Keep primitive extra fields; strict mode rejects the rest instead of dropping them. */
function keepExtras(
  ctx: Ctx,
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  known: readonly string[],
  path: string,
  strict: boolean,
): void {
  for (const [k, v] of Object.entries(source)) {
    const lower = k.toLowerCase();
    if (known.some((f) => f === lower)) {
      if (k !== lower && strict && !CANONICAL_MIXED_CASE.has(k)) ctx.errors.push(tr("backend.codex.schema.keepExtras.useLowercase", { path: path, k: k, lower: lower }));
      continue;
    }
    // JSON.parse can produce an own "__proto__" key; assigning it would hit
    // the prototype accessor instead of storing a field.
    if (k === "__proto__") continue;
    if (typeof v === "string") {
      if (v.trim()) target[k] = v.trim();
    } else if (typeof v === "number" && Number.isFinite(v)) {
      target[k] = v;
    } else if (typeof v === "boolean") {
      // The prompt advertises "extra primitive fields", and a boolean is one.
      // Keep it as a string so the durable fact isn't silently dropped behind
      // an ok ack while the flat-structure rule still holds.
      target[k] = v ? "true" : "false";
    } else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
      const arr = (v as string[]).map((x) => x.trim()).filter(Boolean);
      if (arr.length) target[k] = arr;
    } else if (v !== null && v !== undefined && strict) {
      ctx.errors.push(tr("backend.codex.schema.keepExtras.extraFieldsMustBePrimitiveStringNumber", { path: path, k: k }));
    }
    // Lenient mode drops the rest (nested objects, null): structure stays flat.
  }
}

// "status" and "rid" are listed so keepExtras never keeps them as extras:
// status is deprecated, and entities key by id so a parroted rid is noise.
const ENTITY_KNOWN_FIELDS = [
  "id", "name", "aliases", "kind", "role", "appearance", "description",
  "traits", "goals", "significance", "status", "ties", "notes", "keywords", "locked", "lockedfields", "noinject", "rid",
] as const;

/** Optional stable row key, kept short so it stays cheap in the prompt. */
function ridOf(ctx: Ctx, v: unknown, path: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !v.trim()) {
    ctx.errors.push(tr("backend.codex.schema.ridOf.ridExpectedAShortString", { path: path }));
    return undefined;
  }
  return v.trim().slice(0, 24);
}

export interface ValidateOptions {
  /** Whether the relations table is enabled for this profile. */
  relationsTable: boolean;
  /** On for agent writes, off for loads and hand-saves so legacy files never brick. */
  strictExtras?: boolean;
}

function validateEntityFile(
  key: "characters" | "locations" | "things",
  raw: unknown,
  opts: ValidateOptions,
): ValidationResult<CodexEntityFile> {
  const ctx: Ctx = { errors: [], notes: [] };
  const root = asRecord(ctx, raw, key);
  if (!root) return fail(ctx.errors);
  const ns = FILE_NAMESPACE[key]!;
  const seen = new Set<string>();
  const entities: CodexEntity[] = [];
  for (const [i, e] of objArray(ctx, root["entities"], "entities").entries()) {
    const path = `entities[${i}]`;
    const id = str(ctx, e["id"], `${path}.id`, true);
    const name = str(ctx, e["name"], `${path}.name`, true);
    if (!id || !name) continue;
    if (!ENTITY_REF_RE.test(id)) {
      ctx.errors.push(tr("backend.codex.schema.validateEntityFile.idMustMatch", { path: path, id: id, ns: ns }));
      continue;
    }
    if (!id.startsWith(`${ns}:`)) {
      ctx.errors.push(tr("backend.codex.schema.validateEntityFile.idBelongsInAnotherFileIdsHere", { path: path, id: id, ns: ns }));
      continue;
    }
    if (seen.has(id)) {
      ctx.errors.push(tr("backend.codex.schema.validateEntityFile.idDuplicateId", { path: path, id: id }));
      continue;
    }
    seen.add(id);
    const out: CodexEntity = { id, name };
    const aliases = strArray(ctx, e["aliases"], `${path}.aliases`);
    if (aliases) out.aliases = aliases;
    for (const f of ["kind", "role", "appearance", "description", "significance", "notes"] as const) {
      const v = str(ctx, e[f], `${path}.${f}`, false);
      if (v) out[f] = v;
    }
    if (e["locked"] === true || e["locked"] === "true") out.locked = true;
    const noInject = e["noInject"] ?? e["noinject"];
    if (noInject === true || noInject === "true") out.noInject = true;
    // Accept either spelling on read; canonical is lockedFields.
    const lockedFields = strArray(ctx, e["lockedFields"] ?? e["lockedfields"], `${path}.lockedFields`);
    if (lockedFields) {
      const cleaned = [...new Set(lockedFields.filter((f) => f !== "id" && f !== "name"))];
      if (cleaned.length) out.lockedFields = cleaned;
    }
    if (opts.strictExtras === true && e["status"] !== undefined && e["status"] !== null && e["status"] !== "") {
      ctx.errors.push(tr("backend.codex.schema.validateEntityFile.statusThisFieldWasRemovedKeepDurable", { path: path }));
    }
    for (const f of ["traits", "goals"] as const) {
      const v = strArray(ctx, e[f], `${path}.${f}`);
      if (v) out[f] = v;
    }
    const kw = keywordArray(ctx, e["keywords"], `${path}.keywords`, [name, ...(out.aliases ?? [])]);
    if (kw) out.keywords = kw;
    const ties = strArray(ctx, e["ties"], `${path}.ties`);
    if (ties) {
      // Locked rows keep their ties even in table mode: the agent may not
      // rewrite them, so rejecting would brick the whole file.
      if (opts.relationsTable && !out.locked) {
        ctx.errors.push(tr("backend.codex.schema.validateEntityFile.tiesTheRelationsTableIsEnabledMove", { path: path }));
      } else {
        out.ties = ties;
      }
    }
    keepExtras(ctx, out, e, ENTITY_KNOWN_FIELDS, path, opts.strictExtras === true);
    entities.push(out);
  }
  if (ctx.errors.length) return fail(ctx.errors);
  return { ok: true, value: { entities }, notes: ctx.notes };
}

function validateRelationsFile(raw: unknown, opts: ValidateOptions): ValidationResult<CodexRelationsFile> {
  const ctx: Ctx = { errors: [], notes: [] };
  const root = asRecord(ctx, raw, "relations");
  if (!root) return fail(ctx.errors);
  // Check the raw array length, not the object-filtered rows: a populated but
  // malformed payload in inline mode should still get the mode-specific
  // guidance rather than generic per-row shape errors.
  const rawLen = Array.isArray(root["relations"]) ? (root["relations"] as unknown[]).length : 0;
  if (!opts.relationsTable && rawLen > 0) {
    return fail([tr("backend.codex.schema.validateRelationsFile.relationsTheRelationsTableIsDisabledFor")]);
  }
  const rows = objArray(ctx, root["relations"], "relations");
  const relations: CodexRelation[] = [];
  for (const [i, r] of rows.entries()) {
    const path = `relations[${i}]`;
    const type = r["type"];
    const rid = ridOf(ctx, r["rid"], path);
    if (type === "pair") {
      const a = str(ctx, r["a"], `${path}.a`, true);
      const b = str(ctx, r["b"], `${path}.b`, true);
      const kind = str(ctx, r["kind"], `${path}.kind`, true);
      const state = str(ctx, r["state"], `${path}.state`, true);
      if (!a || !b || !kind || !state) continue;
      if (!isEntityRef(a)) ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.aIsNotAValidEntityRef", { path: path, a: a }));
      if (!isEntityRef(b)) ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.bIsNotAValidEntityRef", { path: path, b: b }));
      if (a === b) ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.aAndBAreTheSameEntity", { path: path }));
      const history = strArray(ctx, r["history"], `${path}.history`);
      relations.push({ type: "pair", ...(rid ? { rid } : {}), a, b, kind, state, ...(history ? { history } : {}) });
    } else if (type === "group") {
      const kind = str(ctx, r["kind"], `${path}.kind`, true);
      const state = str(ctx, r["state"], `${path}.state`, true);
      const members = [...new Set(strArray(ctx, r["members"], `${path}.members`) ?? [])];
      if (!kind || !state) continue;
      if (members.length < 2) ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.membersAGroupNeedsAtLeast2", { path: path }));
      for (const m of members) {
        if (!isEntityRef(m)) ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.membersIsNotAValidEntityRef", { path: path, m: m }));
      }
      let roles: Record<string, string> | undefined;
      const rawRoles = r["roles"];
      if (rawRoles !== undefined && rawRoles !== null) {
        const rec = asRecord(ctx, rawRoles, `${path}.roles`);
        if (rec) {
          roles = {};
          for (const [k, v] of Object.entries(rec)) {
            if (!isEntityRef(k)) ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.rolesKeyIsNotAValidEntity", { path: path, k: k }));
            else if (typeof v !== "string" || !v.trim()) ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.rolesExpectedAStringRole", { path: path, k: k }));
            else roles[k] = v.trim();
          }
          if (Object.keys(roles).length === 0) roles = undefined;
        }
      }
      const history = strArray(ctx, r["history"], `${path}.history`);
      relations.push({
        type: "group", ...(rid ? { rid } : {}), kind, members, state,
        ...(roles ? { roles } : {}),
        ...(history ? { history } : {}),
      });
    } else {
      ctx.errors.push(tr("backend.codex.schema.validateRelationsFile.typeExpectedPairOrGroup", { path: path }));
    }
  }
  if (ctx.errors.length) return fail(ctx.errors);
  return { ok: true, value: { relations }, notes: ctx.notes };
}

function validateTimelineFile(raw: unknown): ValidationResult<CodexTimelineFile> {
  const ctx: Ctx = { errors: [], notes: [] };
  const root = asRecord(ctx, raw, "timeline");
  if (!root) return fail(ctx.errors);
  const events: CodexTimelineEvent[] = [];
  for (const [i, e] of objArray(ctx, root["events"], "events").entries()) {
    const path = `events[${i}]`;
    const when = str(ctx, e["when"], `${path}.when`, true);
    const event = str(ctx, e["event"], `${path}.event`, true);
    const rid = ridOf(ctx, e["rid"], path);
    if (!when || !event) continue;
    const out: CodexTimelineEvent = { ...(rid ? { rid } : {}), when, event };
    const participants = strArray(ctx, e["participants"], `${path}.participants`);
    if (participants) out.participants = participants;
    const where = str(ctx, e["where"], `${path}.where`, false);
    if (where) out.where = where;
    const causes = str(ctx, e["causes"], `${path}.causes`, false);
    if (causes) out.causes = causes;
    events.push(out);
  }
  if (ctx.errors.length) return fail(ctx.errors);
  return { ok: true, value: { events }, notes: ctx.notes };
}

function validateThreadsFile(raw: unknown): ValidationResult<CodexThreadsFile> {
  const ctx: Ctx = { errors: [], notes: [] };
  const root = asRecord(ctx, raw, "threads");
  if (!root) return fail(ctx.errors);
  const threads: CodexThread[] = [];
  for (const [i, t] of objArray(ctx, root["threads"], "threads").entries()) {
    const path = `threads[${i}]`;
    const name = str(ctx, t["name"], `${path}.name`, true);
    const summary = str(ctx, t["summary"], `${path}.summary`, true);
    const status = t["status"];
    const rid = ridOf(ctx, t["rid"], path);
    if (!name || !summary) continue;
    if (status !== "open" && status !== "stalled" && status !== "resolved" && status !== "abandoned") {
      ctx.errors.push(tr("backend.codex.schema.validateThreadsFile.statusExpectedOpenStalledResolvedAbandoned", { path: path }));
      continue;
    }
    const out: CodexThread = { ...(rid ? { rid } : {}), name, status, summary };
    const latest = str(ctx, t["latest"], `${path}.latest`, false);
    if (latest) out.latest = latest;
    const planted = strArray(ctx, t["planted"], `${path}.planted`);
    if (planted) out.planted = planted;
    threads.push(out);
  }
  const seeds = strArray(ctx, root["seeds"], "seeds") ?? [];
  if (ctx.errors.length) return fail(ctx.errors);
  return { ok: true, value: { threads, seeds }, notes: ctx.notes };
}

function validateWorldFile(raw: unknown): ValidationResult<CodexWorldFile> {
  const ctx: Ctx = { errors: [], notes: [] };
  const root = asRecord(ctx, raw, "world");
  if (!root) return fail(ctx.errors);
  const entries: CodexWorldEntry[] = [];
  for (const [i, e] of objArray(ctx, root["entries"], "entries").entries()) {
    const path = `entries[${i}]`;
    const topic = str(ctx, e["topic"], `${path}.topic`, true);
    const facts = strArray(ctx, e["facts"], `${path}.facts`) ?? [];
    const rid = ridOf(ctx, e["rid"], path);
    if (!topic) continue;
    if (facts.length === 0) {
      ctx.errors.push(tr("backend.codex.schema.validateWorldFile.factsAtLeastOneFactRequiredDrop", { path: path }));
      continue;
    }
    const keywords = keywordArray(ctx, e["keywords"], `${path}.keywords`, [topic]);
    entries.push({ ...(rid ? { rid } : {}), topic, facts, ...(keywords ? { keywords } : {}) });
  }
  if (ctx.errors.length) return fail(ctx.errors);
  return { ok: true, value: { entries }, notes: ctx.notes };
}

function validateKnowledgeFile(raw: unknown): ValidationResult<CodexKnowledgeFile> {
  const ctx: Ctx = { errors: [], notes: [] };
  const root = asRecord(ctx, raw, "knowledge");
  if (!root) return fail(ctx.errors);
  const items: CodexKnowledgeItem[] = [];
  const seen = new Map<string, CodexKnowledgeItem>();
  for (const [i, k] of objArray(ctx, root["items"], "items").entries()) {
    const path = `items[${i}]`;
    const fact = str(ctx, k["fact"], `${path}.fact`, true);
    const rid = ridOf(ctx, k["rid"], path);
    if (!fact) continue;
    const out: CodexKnowledgeItem = { ...(rid ? { rid } : {}), fact };
    const knownBy = strArray(ctx, k["knownBy"], `${path}.knownBy`);
    if (knownBy) out.knownBy = knownBy;
    const hiddenFrom = strArray(ctx, k["hiddenFrom"], `${path}.hiddenFrom`);
    if (hiddenFrom) out.hiddenFrom = hiddenFrom;
    const rawBeliefs = k["falseBeliefs"];
    if (rawBeliefs !== undefined && rawBeliefs !== null) {
      const beliefs: CodexFalseBelief[] = [];
      for (const [j, b] of objArray(ctx, rawBeliefs, `${path}.falseBeliefs`).entries()) {
        const who = str(ctx, b["who"], `${path}.falseBeliefs[${j}].who`, true);
        const believes = str(ctx, b["believes"], `${path}.falseBeliefs[${j}].believes`, true);
        if (who && believes) beliefs.push({ who, believes });
      }
      if (beliefs.length) out.falseBeliefs = beliefs;
    }
    const note = str(ctx, k["note"], `${path}.note`, false);
    if (note) out.note = note;
    const keywords = keywordArray(ctx, k["keywords"], `${path}.keywords`, []);
    if (keywords) out.keywords = keywords;
    if (out.knownBy && out.hiddenFrom) {
      const known = new Set(out.knownBy.map((s) => s.toLowerCase()));
      const both = out.hiddenFrom.filter((s) => known.has(s.toLowerCase()));
      if (both.length) {
        ctx.errors.push(
          tr("backend.codex.schema.validateKnowledgeFile.appearsInBothKnownByAndHiddenFromWrite", { path: path, join: both.join(", ") }),
        );
        continue;
      }
    }
    if (!out.knownBy && !out.hiddenFrom && !out.falseBeliefs) {
      ctx.errors.push(tr("backend.codex.schema.validateKnowledgeFile.needsAtLeastOneOfKnownByHiddenFrom", { path: path }));
      continue;
    }
    // Replayed additions often omit rid. Compare all content, not just the
    // fact: different audiences or beliefs must remain separate records.
    const signature = JSON.stringify({
      fact: out.fact,
      knownBy: [...(out.knownBy ?? [])].sort(),
      hiddenFrom: [...(out.hiddenFrom ?? [])].sort(),
      falseBeliefs: (out.falseBeliefs ?? []).map((belief) => JSON.stringify(belief)).sort(),
      note: out.note,
      keywords: [...(out.keywords ?? [])].sort(),
    });
    const duplicate = seen.get(signature);
    if (duplicate) {
      if (!duplicate.rid && out.rid) duplicate.rid = out.rid;
      ctx.notes.push(tr("backend.codex.schema.validateKnowledgeFile.omittedDuplicateKnowledgeItem", { path: path }));
      continue;
    }
    seen.set(signature, out);
    items.push(out);
  }
  if (ctx.errors.length) return fail(ctx.errors);
  return { ok: true, value: { items }, notes: ctx.notes };
}

export function validateCodexFile(
  key: CodexFileKey,
  raw: unknown,
  opts: ValidateOptions,
): ValidationResult<CodexFileValue> {
  switch (key) {
    case "characters":
    case "locations":
    case "things":
      return validateEntityFile(key, raw, opts);
    case "relations":
      return validateRelationsFile(raw, opts);
    case "timeline":
      return validateTimelineFile(raw);
    case "threads":
      return validateThreadsFile(raw);
    case "world":
      return validateWorldFile(raw);
    case "knowledge":
      return validateKnowledgeFile(raw);
  }
}

function collectEntityIds(bundle: CodexBundle): Set<string> {
  const ids = new Set<string>();
  for (const file of [bundle.characters, bundle.locations, bundle.things]) {
    for (const e of file.entities) ids.add(e.id);
  }
  return ids;
}

export interface DanglingRef {
  path: string;
  ref: string;
  /** File holding the reference, so tolerance budgets stay per file. */
  file: CodexFileKey;
}

export function collectDangling(bundle: CodexBundle): DanglingRef[] {
  const ids = collectEntityIds(bundle);
  const out: DanglingRef[] = [];
  const check = (ref: string, path: string, file: CodexFileKey): void => {
    if (looksLikeEntityRef(ref) && !ids.has(ref)) out.push({ ref, path, file });
  };
  bundle.relations.relations.forEach((r, i) => {
    if (r.type === "pair") {
      check(r.a, `relations[${i}].a`, "relations");
      check(r.b, `relations[${i}].b`, "relations");
    } else {
      r.members.forEach((m) => check(m, `relations[${i}].members`, "relations"));
      for (const k of Object.keys(r.roles ?? {})) check(k, `relations[${i}].roles`, "relations");
    }
  });
  bundle.knowledge.items.forEach((k, i) => {
    (k.knownBy ?? []).forEach((w) => check(w, `knowledge items[${i}].knownBy`, "knowledge"));
    (k.hiddenFrom ?? []).forEach((w) => check(w, `knowledge items[${i}].hiddenFrom`, "knowledge"));
    (k.falseBeliefs ?? []).forEach((b, j) => check(b.who, `knowledge items[${i}].falseBeliefs[${j}].who`, "knowledge"));
  });
  bundle.timeline.events.forEach((e, i) => {
    (e.participants ?? []).forEach((p) => check(p, `timeline events[${i}].participants`, "timeline"));
    if (e.where) check(e.where, `timeline events[${i}].where`, "timeline");
  });
  return out;
}

function formatDangling(d: DanglingRef): string {
  return d.file === "relations"
    ? tr("backend.codex.schema.formatDangling.isNotDefinedInAnyEntityFile", { path: d.path, ref: d.ref })
    : tr("backend.codex.schema.formatDangling.isNotDefinedInAnyEntityFile2", { path: d.path, ref: d.ref });
}

/**
 * Cross-file referential integrity: every ref-shaped string in relations,
 * knowledge, and timeline must name an entity that exists. Plain prose
 * strings (a participant written as "the innkeeper") are left alone. Errors
 * name the offending path so the agent can either add the entity or demote
 * the ref to prose.
 */
export function checkIntegrity(bundle: CodexBundle): string[] {
  return collectDangling(bundle).map(formatDangling);
}

/** Deleted entities stay deleted. Only structural links are removed; prose,
 * events, and knowledge facts remain. A deletion save can limit cleanup to
 * the IDs it actually removed, leaving unrelated problems for explicit repair. */
export function pruneDanglingReferences(bundle: CodexBundle, only?: ReadonlySet<string>): CodexFileKey[] {
  const ids = collectEntityIds(bundle);
  const changed = new Set<CodexFileKey>();
  const missing = (ref: string): boolean => looksLikeEntityRef(ref) && !ids.has(ref) && (!only || only.has(ref));
  const keep = (ref: string, file: CodexFileKey): boolean => {
    if (!missing(ref)) return true;
    changed.add(file);
    return false;
  };
  bundle.relations.relations = bundle.relations.relations.filter(relation => {
    if (relation.type === "pair") return keep(relation.a, "relations") && keep(relation.b, "relations");
    relation.members = relation.members.filter(ref => keep(ref, "relations"));
    if (relation.roles) relation.roles = Object.fromEntries(Object.entries(relation.roles).filter(([ref]) => keep(ref, "relations")));
    return relation.members.length >= 2;
  });
  for (const item of bundle.knowledge.items) {
    if (item.knownBy) item.knownBy = item.knownBy.filter(ref => keep(ref, "knowledge"));
    if (item.hiddenFrom) item.hiddenFrom = item.hiddenFrom.filter(ref => keep(ref, "knowledge"));
    if (item.falseBeliefs) item.falseBeliefs = item.falseBeliefs.filter(belief => keep(belief.who, "knowledge"));
  }
  for (const event of bundle.timeline.events) {
    if (event.participants) event.participants = event.participants.filter(ref => keep(ref, "timeline"));
    if (event.where && !keep(event.where, "timeline")) delete event.where;
  }
  return [...changed];
}

/**
 * Dangling refs a run must be held responsible for: everything currently
 * broken minus what was already broken on disk. Tolerance is per file and
 * ref, so a new occurrence can never consume an untouched file's budget.
 */
export function newDangling(bundle: CodexBundle, tolerate: Map<string, number>): DanglingRef[] {
  const used = new Map<string, number>();
  const out: DanglingRef[] = [];
  for (const d of collectDangling(bundle)) {
    const key = `${d.file}::${d.ref}`;
    const budget = tolerate.get(key) ?? 0;
    const spent = used.get(key) ?? 0;
    used.set(key, spent + 1);
    if (spent < budget) continue; // within the pre-existing count, tolerate
    out.push(d);
  }
  return out;
}

export function danglingKey(d: DanglingRef): string {
  return `${d.file}::${d.ref}`;
}

export function formatDanglingRef(d: DanglingRef): string {
  return formatDangling(d);
}

export function newDanglingErrors(bundle: CodexBundle, tolerate: Map<string, number>): string[] {
  return newDangling(bundle, tolerate).map(formatDangling);
}

/** Demote unresolvable refs to plain text; knowledge and timeline take prose,
 * relations do not and stay with the validator. */
export function repairDanglingRefs(bundle: CodexBundle, files: ReadonlySet<CodexFileKey>): string[] {
  const ids = collectEntityIds(bundle);
  const fixed: string[] = [];
  const fix = (ref: string, path: string): string => {
    if (!looksLikeEntityRef(ref) || ids.has(ref)) return ref;
    const plain = ref.slice(ref.indexOf(":") + 1).replace(/_/g, " ").trim();
    if (!plain) return ref;
    fixed.push(tr("backend.codex.schema.fix.wasNotAKnownEntityRecordedAs", { path: path, ref: ref, plain: plain }));
    return plain;
  };
  if (files.has("knowledge")) {
    bundle.knowledge.items.forEach((k, i) => {
      if (k.knownBy) k.knownBy = k.knownBy.map((w) => fix(w, `knowledge items[${i}].knownBy`));
      if (k.hiddenFrom) k.hiddenFrom = k.hiddenFrom.map((w) => fix(w, `knowledge items[${i}].hiddenFrom`));
      (k.falseBeliefs ?? []).forEach((b, j) => {
        b.who = fix(b.who, `knowledge items[${i}].falseBeliefs[${j}].who`);
      });
    });
  }
  if (files.has("timeline")) {
    bundle.timeline.events.forEach((e, i) => {
      if (e.participants) e.participants = e.participants.map((p) => fix(p, `timeline events[${i}].participants`));
      if (e.where) e.where = fix(e.where, `timeline events[${i}].where`);
    });
  }
  return fixed;
}

/** Files still carrying a dangling ref this run is answerable for. */
export function newDanglingFiles(bundle: CodexBundle, tolerate: Map<string, number>): Set<CodexFileKey> {
  return new Set(newDangling(bundle, tolerate).map((d) => d.file));
}

export function danglingRefCounts(bundle: CodexBundle): Map<string, number> {
  const m = new Map<string, number>();
  for (const d of collectDangling(bundle)) {
    const key = `${d.file}::${d.ref}`;
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  return m;
}

/* --------------------------------------------------------- patch-mode keys */

/** The keyed collection each file's patch ops address. Entity files key by
 * entity id; every other file keys by the per-row rid. */
export const FILE_ROW_KEY: Readonly<Record<CodexFileKey, { field: string; key: "id" | "rid" }>> = {
  characters: { field: "entities", key: "id" },
  locations: { field: "entities", key: "id" },
  things: { field: "entities", key: "id" },
  relations: { field: "relations", key: "rid" },
  timeline: { field: "events", key: "rid" },
  threads: { field: "threads", key: "rid" },
  world: { field: "entries", key: "rid" },
  knowledge: { field: "items", key: "rid" },
};

export function fileRows(value: CodexFileValue, key: CodexFileKey): Record<string, unknown>[] {
  const arr = (value as unknown as Record<string, unknown>)[FILE_ROW_KEY[key].field];
  return Array.isArray(arr) ? (arr as Record<string, unknown>[]) : [];
}

/** Assign rids to rows missing one (healing duplicates), numbering past the
 * highest existing "r<n>". Deterministic per file content, mutates in place. */
export function assignMissingRids(key: CodexFileKey, value: CodexFileValue): void {
  if (FILE_ROW_KEY[key].key !== "rid") return;
  const rows = fileRows(value, key);
  let max = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    const rid = typeof row["rid"] === "string" ? row["rid"] : "";
    if (!rid || seen.has(rid)) {
      delete row["rid"];
      continue;
    }
    seen.add(rid);
    const m = /^r(\d+)$/.exec(rid);
    if (m) max = Math.max(max, parseInt(m[1]!, 10));
  }
  for (const row of rows) {
    if (typeof row["rid"] === "string" && row["rid"]) continue;
    let next = `r${++max}`;
    while (seen.has(next)) next = `r${++max}`;
    row["rid"] = next;
    seen.add(next);
  }
}
