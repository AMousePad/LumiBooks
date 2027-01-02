import { t as tr } from "../../i18n";

/* ------------------------------------------------------- tolerant parsing */
/* The viewer renders whatever is on disk without judging it - files were
   validated on save, and a half-broken hand edit should still display. */

export type EntityGroup = "characters" | "locations" | "things";

export const ENTITY_GROUPS: { key: EntityGroup; title: string; singular: string; ns: string }[] = [
  { key: "characters", title: tr("ui.tabs.codexTab.entityGroups.characters"), singular: "character", ns: "char" },
  { key: "locations", title: tr("ui.tabs.codexTab.entityGroups.locations"), singular: "location", ns: "loc" },
  { key: "things", title: tr("ui.tabs.codexTab.entityGroups.things"), singular: "thing", ns: "thing" },
];

export interface ParsedCodex {
  characters: Record<string, unknown>[];
  locations: Record<string, unknown>[];
  things: Record<string, unknown>[];
  relations: Record<string, unknown>[];
  events: Record<string, unknown>[];
  threads: Record<string, unknown>[];
  seeds: string[];
  world: Record<string, unknown>[];
  knowledge: Record<string, unknown>[];
  /** Files that exist but failed to parse as JSON. */
  broken: string[];
}

export function objArray(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x));
}

export function strArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

export function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function parseCodexFiles(files: Record<string, string>): ParsedCodex {
  const out: ParsedCodex = {
    characters: [], locations: [], things: [], relations: [],
    events: [], threads: [], seeds: [], world: [], knowledge: [], broken: [],
  };
  const read = (key: string): Record<string, unknown> | null => {
    const raw = files[key];
    if (raw === undefined) return null;
    try {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      out.broken.push(`${key}.json`);
      return null;
    }
  };
  for (const key of ["characters", "locations", "things"] as const) {
    const v = read(key);
    if (v) out[key] = objArray(v["entities"]);
  }
  const rel = read("relations");
  if (rel) out.relations = objArray(rel["relations"]);
  const tl = read("timeline");
  if (tl) out.events = objArray(tl["events"]);
  const th = read("threads");
  if (th) {
    out.threads = objArray(th["threads"]);
    out.seeds = strArray(th["seeds"]);
  }
  const wo = read("world");
  if (wo) out.world = objArray(wo["entries"]);
  const kn = read("knowledge");
  if (kn) out.knowledge = objArray(kn["items"]);
  return out;
}

/** char:elias -> Elias (via entity sheets), or a humanized fallback. */
export function makeNameResolver(parsed: ParsedCodex): (ref: string) => string {
  const names = new Map<string, string>();
  for (const list of [parsed.characters, parsed.locations, parsed.things]) {
    for (const e of list) {
      const id = str(e["id"]);
      const name = str(e["name"]);
      if (id && name) names.set(id, name);
    }
  }
  return (ref: string): string => {
    const hit = names.get(ref);
    if (hit) return hit;
    const m = /^(?:char|loc|thing):(.+)$/.exec(ref);
    return m ? m[1]!.replace(/_/g, " ") : ref;
  };
}

export function matches(q: string, ...bits: (string | string[] | undefined)[]): boolean {
  if (!q) return true;
  for (const b of bits) {
    if (b === undefined) continue;
    if (typeof b === "string") {
      if (b.toLowerCase().includes(q)) return true;
    } else if (b.some((x) => x.toLowerCase().includes(q))) {
      return true;
    }
  }
  return false;
}

/** Zeroed stand-in so the overview renders its tiles before the first run:
 * the switches already persist, so records can be frozen ahead of time. */
export function emptyParsedCodex(): ParsedCodex {
  return {
    characters: [], locations: [], things: [], relations: [],
    events: [], threads: [], seeds: [], world: [], knowledge: [], broken: [],
  };
}

export function slugId(ns: string, name: string, taken: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "unnamed";
  let id = `${ns}:${base}`;
  let n = 2;
  while (taken.has(id)) id = `${ns}:${base}_${n++}`;
  return id;
}

/* ------------------------------------------------ generic record editing */

export function splitLines(v: string): string[] {
  return v.split(/\n/).map((x) => x.trim()).filter(Boolean);
}

export function splitComma(v: string): string[] {
  return v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
}

/* ------------------------------------------------------------ relations */

export function relationSearchText(r: Record<string, unknown>, nameOf: (ref: string) => string): string[] {
  const bits: string[] = [str(r["kind"]), str(r["state"]), ...strArray(r["history"])];
  if (r["type"] === "group") bits.push(...strArray(r["members"]).map(nameOf));
  else bits.push(nameOf(str(r["a"])), nameOf(str(r["b"])));
  return bits;
}
