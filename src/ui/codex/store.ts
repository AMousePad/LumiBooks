import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import type { CodexFileKey } from "../../shared/codex-files";
import type { BackendToFrontend, FrontendState, FrontendToBackend } from "../../shared/wire";
import type { ExtraFieldDraft } from "./extra-fields";
import { CodexFileStateChanges } from "./file-state";
import { preserveScroll, showToast } from "../components";
import { type EntityGroup, parseCodexFiles, type ParsedCodex } from "./data";

export const fileStateChanges = new CodexFileStateChanges();
export function deliverCodexFileState(chatId: string, file: string, seq: number, error?: string): "on" | "noInject" | "frozen" | null {
  const confirmed = fileStateChanges.acknowledge(chatId, file, seq, !!error);
  if (error && confirmed !== null) showToast("error", tr("ui.tabs.codexTab.deliverCodexFileState.couldnTSaveThisCategorySSetting", { error: error }));
  return confirmed;
}

export type CodexSubtab = "overview" | "entities" | "relations" | "timeline" | "threads" | "lore" | "secrets" | "manage";

/* ------------------------------------------------------------ tab state */

interface CodexTabCache {
  chatId: string | null;
  files: Record<string, string> | null;
  parsed: ParsedCodex | null;
  pending: boolean;
  /** The last files received, kept so the backend can answer with only what changed. */
  held: { rev: string; files: Record<string, string> } | null;
  /** Backend revision these files came from; a mismatch means refetch. */
  revision: number;
}

export const cache: CodexTabCache = { chatId: null, files: null, parsed: null, pending: false, held: null, revision: -1 };

export interface EntityDraft {
  group: EntityGroup;
  /** Entity id being edited; also used for entities not yet acked. */
  id: string;
  fields: Record<string, string>;
  extras: ExtraFieldDraft[];
  /** Per-field locks: the agent sees "Locked, do not edit" for these. */
  lockedFields: Set<string>;
  saving: boolean;
}

type RecordKind = "relation" | "event" | "thread" | "seeds" | "world" | "knowledge";

export interface RecordDraft {
  kind: RecordKind;
  /** Index in the file's array, -1 for a new record ("seeds" edits the whole list). */
  index: number;
  /** JSON at draft time, so saves relocate the record after an agent rewrite. */
  orig?: string;
  fields: Record<string, string>;
  saving: boolean;
}

export function resolveDraftIndex(list: Record<string, unknown>[], draft: RecordDraft): number {
  if (draft.index < 0) return -1;
  if (draft.orig !== undefined) {
    if (draft.index < list.length && JSON.stringify(list[draft.index]) === draft.orig) return draft.index;
    return list.findIndex((x) => JSON.stringify(x) === draft.orig);
  }
  return draft.index < list.length ? draft.index : -1;
}

export function staleDraftAbort(): void {
  local.recordDraft = null;
  showToast("warn", tr("ui.tabs.codexTab.staleDraftAbort.memoriaRewroteThatRecordWhileYouWere"));
  rerender();
}

export function spliceOutIfCurrent(
  list: Record<string, unknown>[],
  index: number,
  expected: Record<string, unknown>,
): Record<string, unknown>[] | null {
  const expectedJson = JSON.stringify(expected);
  if (index < list.length && JSON.stringify(list[index]) === expectedJson) {
    return list.filter((_, j) => j !== index);
  }
  const found = list.findIndex((x) => JSON.stringify(x) === expectedJson);
  if (found >= 0) return list.filter((_, j) => j !== found);
  return null;
}

export const local = {
  subtab: "overview" as CodexSubtab,
  query: "",
  queryRaw: "",
  expandedEntity: null as string | null,
  entityDraft: null as EntityDraft | null,
  recordDraft: null as RecordDraft | null,
  addFormGroup: null as EntityGroup | null,
  addFormName: "",
  expandedRelations: new Set<number>(),
  expandedEvents: new Set<number>(),
  expandedWorld: new Set<number>(),
  expandedSecrets: new Set<number>(),
  relationsView: "list" as "list" | "graph",
  expandedThreads: new Set<string>(),
  showFullTimeline: false,
  codexSourceId: null as string | null,
};

export function clearExpansions(): void {
  local.expandedRelations.clear();
  local.expandedEvents.clear();
  local.expandedWorld.clear();
  local.expandedSecrets.clear();
  local.expandedThreads.clear();
}

/** One save nonce per file, so parallel editors can never steal each other's ack. */
let globalSaveSeq = 0;
export const pendingCodexSaves = new Map<string, number>();

function draftFile(d: RecordDraft): CodexFileKey {
  switch (d.kind) {
    case "relation": return "relations";
    case "event": return "timeline";
    case "thread":
    case "seeds": return "threads";
    case "world": return "world";
    default: return "knowledge";
  }
}

/** True when a finished codex run for this chat should trigger a re-read. */
export function codexWantsRefresh(chatId: string): boolean {
  return cache.chatId === chatId;
}

/** Lesson-stage navigation: pick the subtab before a demo render. Mirrors a
 * real subtab click so a draft or filter left by free play can't linger. */
export function setCodexSubtab(key: string): void {
  if (key === "overview" || key === "entities" || key === "relations"
    || key === "timeline" || key === "threads" || key === "lore" || key === "secrets"
    || key === "manage") {
    if (local.subtab !== key) {
      local.query = "";
      local.queryRaw = "";
      local.recordDraft = null;
      clearExpansions();
    }
    local.subtab = key;
  }
}

/** Lesson-stage navigation: list or graph in the Relations pane. */
export function setCodexRelationsView(v: "list" | "graph"): void {
  local.relationsView = v;
}

/** Lesson-stage navigation: open an entity sheet before a demo render. */
export function setCodexExpandedEntity(id: string | null): void {
  local.expandedEntity = id;
  local.entityDraft = null;
}

/** Lesson-stage exit hook: the fixture chat owned this module's cache, so the
 * real chat must re-read on its next render. */
export function resetCodexTabLocal(): void {
  cache.chatId = null;
  cache.held = null;
  cache.files = null;
  cache.parsed = null;
  cache.pending = false;
  local.subtab = "overview";
  local.query = "";
  local.queryRaw = "";
  local.expandedEntity = null;
  local.entityDraft = null;
  local.recordDraft = null;
  local.addFormGroup = null;
  local.addFormName = "";
  clearExpansions();
  local.relationsView = "list";
  local.showFullTimeline = false;
  pendingCodexSaves.clear();
}

interface RenderArgs {
  host: HTMLElement;
  state: FrontendState;
  ctx: SpindleFrontendContext;
  send: (msg: FrontendToBackend) => void;
}

let lastArgs: RenderArgs | null = null;
let draw: (args: RenderArgs) => void = () => {};

/** The tab registers its renderer so editors can redraw without importing it. */
export function setCodexRenderer(render: (args: RenderArgs) => void): void { draw = render; }

export function rememberRender(args: RenderArgs): void { lastArgs = args; }

/** Re-render after a local interaction (expand, subtab, show-all), keeping scroll. */
export function rerender(): void {
  const a = lastArgs;
  if (!a || !a.host.isConnected) return;
  preserveScroll(a.host, () => draw(a));
}

/** Returns false when the message builds on files this panel does not hold. */
export function deliverCodexFiles(msg: Omit<Extract<BackendToFrontend, { type: "codex_files" }>, "type">): boolean {
  const { chatId, savedFile, savedSeq } = msg;
  const here = cache.chatId === chatId;
  const fits = !msg.base || cache.held?.rev === msg.base;
  if (here && fits) {
    const files = msg.base ? { ...cache.held!.files, ...msg.files } : msg.files;
    cache.held = { rev: msg.rev, files };
    cache.files = files;
    cache.parsed = parseCodexFiles(files);
    cache.pending = false;
    cache.revision = msg.revision;
  } else if (here) cache.held = null;
  // Editor ack: the save landed, close whichever form was in flight. An
  // unsolicited refresh (agent run finished) carries no seq and leaves
  // drafts open.
  if (savedFile !== undefined && savedSeq !== undefined && pendingCodexSaves.get(savedFile) === savedSeq) {
    pendingCodexSaves.delete(savedFile);
    if (savedFile === "characters" || savedFile === "locations" || savedFile === "things") {
      if (local.entityDraft?.group === savedFile) local.entityDraft = null;
    } else if (local.recordDraft && draftFile(local.recordDraft) === savedFile) {
      local.recordDraft = null;
    }
  }
  return !here || fits;
}

export function sendCodexWrite(
  file: CodexFileKey,
  value: unknown,
  state: FrontendState,
  send: (msg: FrontendToBackend) => void,
): void {
  const chatId = state.activeChatId;
  if (!chatId) return;
  globalSaveSeq++;
  const seq = globalSaveSeq;
  pendingCodexSaves.set(file, seq);
  send({
    type: "codex_write_file",
    chatId,
    file,
    content: JSON.stringify(value, null, 2),
    seq,
  });
  // A rejected write is reported as an error toast with no codex_files ack.
  // Unstick the form after a grace period so the user can correct and retry.
  setTimeout(() => {
    if (pendingCodexSaves.get(file) !== seq) return;
    pendingCodexSaves.delete(file);
    let touched = false;
    if (local.entityDraft?.saving && local.entityDraft.group === file) { local.entityDraft.saving = false; touched = true; }
    if (local.recordDraft?.saving && draftFile(local.recordDraft) === file) { local.recordDraft.saving = false; touched = true; }
    if (touched) rerender();
  }, 5000);
}
