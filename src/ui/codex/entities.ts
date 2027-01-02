import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { applyExtraFields, draftExtraFields } from "./extra-fields";
import { lessonMark, makeButton, pill, section, select, showToast, textArea, textInput, textNode } from "../components";
import { confirmDelete } from "../modals";
import { ENTITY_GROUPS, type EntityGroup, matches, type ParsedCodex, slugId, str, strArray } from "./data";
import { fieldWrap } from "./records";
import { cache, type EntityDraft, local, rerender, sendCodexWrite } from "./store";

/* ------------------------------------------------------------- entities */

const ENTITY_TEXT_FIELDS = ["kind", "role", "significance"] as const;
const ENTITY_LONG_FIELDS = ["appearance", "description", "notes"] as const;
const ENTITY_LIST_FIELDS = ["aliases", "traits", "goals", "ties", "keywords"] as const;
const ENTITY_FIELD_LABELS: Record<string, string> = {
  kind: tr("ui.tabs.codexTab.entityFields.kind"), role: tr("ui.tabs.codexTab.entityFields.role"),
  significance: tr("ui.tabs.codexTab.entityFields.significance"), appearance: tr("ui.tabs.codexTab.entityFields.appearance"),
  description: tr("ui.tabs.codexTab.entityFields.description"), notes: tr("ui.tabs.codexTab.entityFields.notes"),
  aliases: tr("ui.tabs.codexTab.entityFields.aliases"), traits: tr("ui.tabs.codexTab.entityFields.traits"),
  goals: tr("ui.tabs.codexTab.entityFields.goals"), ties: tr("ui.tabs.codexTab.entityFields.ties"),
  keywords: tr("ui.tabs.codexTab.entityFields.keywords"),
};
// "status" is deprecated, "locked"/"lockedFields"/"noInject" user-owned, "rid"
// plumbing: never shown as extras.
const ENTITY_KNOWN = new Set<string>(["id", "name", "status", "locked", "lockedFields", "lockedfields", "noInject", "noinject", "rid", ...ENTITY_TEXT_FIELDS, ...ENTITY_LONG_FIELDS, ...ENTITY_LIST_FIELDS]);

/** Fields a per-field lock can hold. Name stays writable, it identifies the
 * sheet to the agent. */
const LOCKABLE_FIELDS = new Set<string>([...ENTITY_TEXT_FIELDS, ...ENTITY_LONG_FIELDS, ...ENTITY_LIST_FIELDS]);

/** Where the Lock button sits in its cycle: open, then locked, then held back. */
type EntitySheetState = "open" | "locked" | "held";

function entityNoInject(e: Record<string, unknown>): boolean {
  return e["noInject"] === true || e["noinject"] === true;
}

function entitySheetState(e: Record<string, unknown>): EntitySheetState {
  if (entityNoInject(e)) return "held";
  return e["locked"] === true ? "locked" : "open";
}

const SHEET_STATE_TITLE: Record<EntitySheetState, string> = {
  open: tr("ui.tabs.codexTab.sheetStateTitle.memoriaMaintainsThisSheetClickToLock"),
  locked: tr("ui.tabs.codexTab.sheetStateTitle.frozenAndStillInjectedClickToHold"),
  held: tr("ui.tabs.codexTab.sheetStateTitle.frozenAndHeldOutOfThePrompt"),
};

// Both axes, so a hand-authored noInject without a lock still reads true.
function sheetStateLabel(e: Record<string, unknown>): string {
  const locked = e["locked"] === true;
  return tr("ui.tabs.codexTab.sheetStateLabel.state", { locked: locked ? "yes" : "no", injected: entityNoInject(e) ? "no" : "yes" });
}

function entitySearchText(e: Record<string, unknown>): string[] {
  const bits: string[] = [];
  for (const v of Object.values(e)) {
    if (typeof v === "string") bits.push(v);
    else if (Array.isArray(v)) bits.push(...strArray(v));
  }
  return bits;
}

export function renderEntities(
  host: HTMLElement,
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  const sec = section(tr("ui.tabs.codexTab.sec.entities"));
  lessonMark(sec.wrap, "codex.entities");
  sec.body.appendChild(textNode(
    tr("ui.tabs.codexTab.renderEntities.clickANameToOpenItsSheet"),
    "lmb-help",
  ));
  let any = false;
  for (const g of ENTITY_GROUPS) {
    const all = parsed[g.key];
    const list = all.filter((e) => matches(local.query, ...entitySearchText(e)));
    if (all.length > 0) any = true;

    const searching = local.query !== "";
    const sub = document.createElement("div");
    sub.className = "lmb-section-title";
    sub.textContent = searching ? tr("ui.tabs.codexTab.renderEntities.of", { title: g.title, length: list.length, length2: all.length }) : `${g.title} (${all.length})`;
    sec.body.appendChild(sub);

    const grid = document.createElement("div");
    grid.className = "lmb-chipgrid";
    for (const e of list) {
      const id = str(e["id"]) || str(e["name"]);
      const chipEl = document.createElement("button");
      chipEl.type = "button";
      chipEl.className = `lmb-chip${local.expandedEntity === id ? " active" : ""}`;
      chipEl.textContent = str(e["name"]) || id || "?";
      chipEl.addEventListener("click", () => {
        local.expandedEntity = local.expandedEntity === id ? null : id;
        local.entityDraft = null;
        rerender();
      });
      grid.appendChild(chipEl);
    }
    // Add button lives in the chip grid like a ghost chip - but not amid
    // search results, where it would read as a match.
    if (!searching) {
      const addChip = document.createElement("button");
      addChip.type = "button";
      addChip.className = "lmb-chip add";
      if (g.key === "characters") lessonMark(addChip, "codex.entities.add");
      addChip.textContent = tr("ui.tabs.codexTab.renderEntities.value", { singular: g.singular });
      addChip.addEventListener("click", () => {
        local.addFormGroup = local.addFormGroup === g.key ? null : g.key;
        local.addFormName = "";
        rerender();
      });
      grid.appendChild(addChip);
    }
    sec.body.appendChild(grid);

    if (local.addFormGroup === g.key) {
      sec.body.appendChild(renderAddForm(g.key, g.ns, parsed));
    }

    const draft = local.entityDraft;
    if (draft && draft.group === g.key) {
      sec.body.appendChild(renderEntityForm(draft, state, send));
    } else {
      const open = all.find((e) => (str(e["id"]) || str(e["name"])) === local.expandedEntity);
      if (open) sec.body.appendChild(renderEntityCard(g.key, open, parsed, state, ctx, send));
    }
  }
  if (!any) sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderEntities.noEntitiesRecordedYetAddOneOr"), "lmb-empty"));
  host.appendChild(sec.wrap);
}

function renderAddForm(
  group: EntityGroup,
  ns: string,
  parsed: ParsedCodex,
): HTMLElement {
  const row = document.createElement("div");
  row.className = "lmb-add-form";
  // Lesson do-steps keep their spotlight on this form as it appears.
  lessonMark(row, "codex.entities.addform");
  const input = textInput({
    value: local.addFormName,
    placeholder: tr("ui.tabs.codexTab.input.name"),
    autoFocus: true,
    onChange: (v) => { local.addFormName = v; },
  });
  input.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") submit();
  });
  const submit = (): void => {
    const name = local.addFormName.trim();
    if (!name) return;
    const taken = new Set(parsed[group].map((e) => str(e["id"])));
    const id = slugId(ns, name, taken);
    // Open the sheet editor immediately; Save writes the whole file.
    local.entityDraft = makeDraft(group, { id, name });
    local.expandedEntity = id;
    local.addFormGroup = null;
    local.addFormName = "";
    rerender();
  };
  row.append(
    input,
    makeButton(tr("ui.tabs.codexTab.renderAddForm.create"), submit, { primary: true, small: true }),
    makeButton(tr("ui.tabs.codexTab.renderAddForm.cancel"), () => {
      local.addFormGroup = null;
      local.addFormName = "";
      rerender();
    }, { small: true }),
  );
  return row;
}

function entityLockedFields(e: Record<string, unknown>): string[] {
  return strArray(e["lockedFields"] ?? e["lockedfields"]);
}

function makeDraft(group: EntityGroup, e: Record<string, unknown>): EntityDraft {
  const fields: Record<string, string> = { name: str(e["name"]) };
  for (const f of ENTITY_TEXT_FIELDS) fields[f] = str(e[f]);
  for (const f of ENTITY_LONG_FIELDS) fields[f] = str(e[f]);
  for (const f of ENTITY_LIST_FIELDS) fields[f] = strArray(e[f]).join(", ");
  return { group, id: str(e["id"]), fields, extras: draftExtraFields(e, ENTITY_KNOWN), lockedFields: new Set(entityLockedFields(e)), saving: false };
}

function renderEntityCard(
  group: EntityGroup,
  e: Record<string, unknown>,
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "lmb-entity-card";
  // Where a do-step's spotlight lands once the sheet editor closes.
  lessonMark(card, "codex.entities.card");
  const locked = e["locked"] === true;
  const sheetState = entitySheetState(e);
  const name = document.createElement("div");
  name.className = "lmb-entity-name";
  name.textContent = str(e["name"]) || "?";
  const id = str(e["id"]);
  if (id) {
    const idEl = document.createElement("span");
    idEl.className = "lmb-entity-id";
    idEl.textContent = id;
    name.appendChild(idEl);
  }
  if (sheetState === "held") name.appendChild(lessonMark(pill(tr("ui.tabs.codexTab.renderEntityCard.notInjected"), "warn"), "codex.entities.statepill"));
  else if (locked) name.appendChild(lessonMark(pill(tr("ui.tabs.codexTab.renderEntityCard.locked"), "warn"), "codex.entities.statepill"));
  card.appendChild(name);

  const kv = document.createElement("div");
  kv.className = "lmb-kv";
  const fieldLocks = new Set(entityLockedFields(e));
  const addKv = (label: string, value: string): void => {
    if (!value) return;
    const k = document.createElement("div");
    k.className = "lmb-kv-key";
    const displayLabel = Object.hasOwn(ENTITY_FIELD_LABELS, label) ? ENTITY_FIELD_LABELS[label]! : label;
    k.textContent = fieldLocks.has(label) ? `${displayLabel} 🔒` : displayLabel;
    if (fieldLocks.has(label)) k.title = tr("ui.tabs.codexTab.addKv.lockedFieldMemoriaCanNeverChangeIt");
    const v = document.createElement("div");
    v.className = "lmb-kv-value";
    v.textContent = value;
    kv.append(k, v);
  };
  for (const f of [...ENTITY_TEXT_FIELDS, ...ENTITY_LONG_FIELDS]) addKv(f, str(e[f]));
  for (const f of ENTITY_LIST_FIELDS) {
    const list = strArray(e[f]);
    if (list.length) addKv(f, list.join(" · "));
  }
  for (const [k, v] of Object.entries(e)) {
    if (ENTITY_KNOWN.has(k)) continue;
    if (typeof v === "string" && v) addKv(k, v);
    else if (typeof v === "number" || typeof v === "boolean") addKv(k, String(v));
    else if (Array.isArray(v)) addKv(k, strArray(v).join(" · "));
  }
  card.appendChild(kv);

  const actions = document.createElement("div");
  actions.className = "lmb-actions";
  actions.append(
    makeButton(tr("ui.tabs.codexTab.renderEntityCard.editSheet"), () => {
      local.entityDraft = makeDraft(group, e);
      rerender();
    }, { primary: true, small: true }),
    lessonMark(makeButton(sheetStateLabel(e), () => {
      const list = (cache.parsed ?? parsed)[group];
      const next = list.map((x) => {
        if (str(x["id"]) !== id) return x;
        const row = { ...x };
        delete row["locked"];
        delete row["noInject"];
        delete row["noinject"];
        if (sheetState === "open") row["locked"] = true;
        else if (sheetState === "locked") {
          row["locked"] = true;
          row["noInject"] = true;
        }
        return row;
      });
      sendCodexWrite(group, { entities: next }, state, send);
    }, {
      small: true,
      title: SHEET_STATE_TITLE[sheetState],
    }), "codex.entities.lock"),
    makeButton(tr("ui.tabs.codexTab.renderEntityCard.delete"), async () => {
      const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.deleteEntity"), tr("ui.tabs.codexTab.ok.memoriaWillRemoveFromTheCodexReferences", { str: str(e["name"]) }));
      if (!ok) return;
      const next = (cache.parsed ?? parsed)[group].filter((x) => str(x["id"]) !== id);
      sendCodexWrite(group, { entities: next }, state, send);
    }, { danger: true, small: true }),
  );
  card.appendChild(actions);
  return card;
}

function renderEntityForm(
  draft: EntityDraft,
  state: FrontendState,
  send: (msg: FrontendToBackend) => void,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "lmb-entity-card editing";
  // Lesson do-steps expand their spotlight onto the open sheet editor.
  lessonMark(card, "codex.entities.editor");
  const name = document.createElement("div");
  name.className = "lmb-entity-name";
  name.textContent = draft.fields["name"] || tr("ui.tabs.codexTab.renderEntityForm.newEntity");
  const idEl = document.createElement("span");
  idEl.className = "lmb-entity-id";
  idEl.textContent = draft.id;
  name.appendChild(idEl);
  card.appendChild(name);

  const bind = (key: string, el: HTMLInputElement | HTMLTextAreaElement): void => {
    el.addEventListener("input", () => { draft.fields[key] = el.value; });
  };

  // Per-field lock toggle in the label row: a locked field is user-owned, the
  // agent reads "Locked, do not edit" in its place and its writes revert.
  const lockableWrap = (key: string, label: string): HTMLElement => {
    const w = fieldWrap(label);
    if (!LOCKABLE_FIELDS.has(key) && !draft.extras.some(extra => extra.key === key)) return w;
    const lbl = w.firstElementChild as HTMLElement;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lmb-field-lock";
    const sync = (): void => {
      const on = draft.lockedFields.has(key);
      btn.textContent = on ? tr("ui.tabs.codexTab.sync.locked") : "🔓";
      btn.title = on
        ? tr("ui.tabs.codexTab.sync.lockedMemoriaReadsALockMarkerInstead")
        : tr("ui.tabs.codexTab.sync.lockThisFieldSoOnlyYouCan");
      btn.classList.toggle("active", on);
    };
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (draft.lockedFields.has(key)) draft.lockedFields.delete(key);
      else draft.lockedFields.add(key);
      sync();
    });
    sync();
    lbl.appendChild(btn);
    return w;
  };

  const form = document.createElement("div");
  form.className = "lmb-entity-form";

  const nameField = fieldWrap(tr("ui.tabs.codexTab.nameField.name"));
  const nameInput = textInput({ value: draft.fields["name"] ?? "" });
  bind("name", nameInput);
  nameField.appendChild(nameInput);
  form.appendChild(nameField);

  const grid = document.createElement("div");
  grid.className = "lmb-grid-2";
  for (const f of ENTITY_TEXT_FIELDS) {
    const w = lockableWrap(f, ENTITY_FIELD_LABELS[f]!);
    const input = textInput({ value: draft.fields[f] ?? "" });
    bind(f, input);
    w.appendChild(input);
    grid.appendChild(w);
  }
  form.appendChild(grid);

  for (const f of ENTITY_LONG_FIELDS) {
    const w = lockableWrap(f, ENTITY_FIELD_LABELS[f]!);
    const ta = textArea({ value: draft.fields[f] ?? "", rows: 2 });
    bind(f, ta);
    w.appendChild(ta);
    form.appendChild(w);
  }

  const relationsOn = state.activeProfile.codexRelationsTable;
  for (const f of ENTITY_LIST_FIELDS) {
    if (f === "ties" && relationsOn) continue;
    const w = lockableWrap(f, tr("ui.tabs.codexTab.w.commaSeparated", { f: ENTITY_FIELD_LABELS[f]! }));
    const input = textInput({ value: draft.fields[f] ?? "" });
    bind(f, input);
    w.appendChild(input);
    form.appendChild(w);
  }
  for (const extra of draft.extras) {
    const label = extra.type === "list" ? tr("ui.tabs.codexTab.label.onePerLine", { key: extra.key }) : extra.key;
    const w = lockableWrap(extra.key, label);
    const input = extra.type === "list" || extra.type === "string"
      ? textArea({ value: extra.value, rows: 2 })
      : extra.type === "boolean"
        ? select({ value: extra.value, options: [{ value: "true", label: tr("ui.tabs.codexTab.input.true") }, { value: "false", label: tr("ui.tabs.codexTab.input.false") }], onChange: value => { extra.value = value; } })
        : textInput({ value: extra.value });
    if (extra.type === "number") (input as HTMLInputElement).inputMode = "decimal";
    input.addEventListener("input", () => { extra.value = input.value; });
    w.appendChild(input);
    form.appendChild(w);
  }
  const fieldError = textNode("", "lmb-help");
  fieldError.setAttribute("role", "alert");
  form.appendChild(fieldError);
  card.appendChild(form);

  const actions = document.createElement("div");
  actions.className = "lmb-actions";
  const saveBtn = makeButton(draft.saving ? tr("ui.tabs.codexTab.saveBtn.saving") : tr("ui.tabs.codexTab.saveBtn.save"), () => {
    if (draft.saving) return;
    const parsed = cache.parsed;
    if (!parsed) return;
    let entity: Record<string, unknown> | null;
    try { entity = buildEntityFromDraft(draft, parsed); }
    catch (error) {
      fieldError.textContent = error instanceof Error ? error.message : String(error);
      return;
    }
    if (!entity) {
      showToast("warn", tr("ui.tabs.codexTab.saveBtn.theEntityNeedsAName"));
      return;
    }
    const list = parsed[draft.group];
    const idx = list.findIndex((x) => str(x["id"]) === draft.id);
    const next = idx >= 0 ? [...list.slice(0, idx), entity, ...list.slice(idx + 1)] : [...list, entity];
    draft.saving = true;
    sendCodexWrite(draft.group, { entities: next }, state, send);
    rerender();
  }, { primary: true, small: true, disabled: draft.saving });
  actions.append(
    saveBtn,
    makeButton(tr("ui.tabs.codexTab.renderEntityForm.cancel"), () => {
      local.entityDraft = null;
      rerender();
    }, { small: true }),
  );
  card.appendChild(actions);
  return card;
}

function buildEntityFromDraft(draft: EntityDraft, parsed: ParsedCodex): Record<string, unknown> | null {
  const name = (draft.fields["name"] ?? "").trim();
  if (!name) return null;
  const orig = parsed[draft.group].find((x) => str(x["id"]) === draft.id);
  const out: Record<string, unknown> = {};
  // Preserve fields outside this draft, then apply the editable primitive extras.
  if (orig) {
    for (const [k, v] of Object.entries(orig)) {
      if (!ENTITY_KNOWN.has(k)) out[k] = v;
    }
    if (orig["locked"] === true) out["locked"] = true;
    if (entityNoInject(orig)) out["noInject"] = true;
  }
  out["id"] = draft.id;
  out["name"] = name;
  applyExtraFields(out, draft.extras);
  for (const f of [...ENTITY_TEXT_FIELDS, ...ENTITY_LONG_FIELDS]) {
    const v = (draft.fields[f] ?? "").trim();
    if (v) out[f] = v;
  }
  for (const f of ENTITY_LIST_FIELDS) {
    const items = (draft.fields[f] ?? "")
      .split(/[,\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
    if (items.length) out[f] = items;
  }
  const locks = [...draft.lockedFields].filter((f) => LOCKABLE_FIELDS.has(f) || (draft.extras.some(extra => extra.key === f) && Object.hasOwn(out, f)));
  if (locks.length) out["lockedFields"] = locks;
  return out;
}
