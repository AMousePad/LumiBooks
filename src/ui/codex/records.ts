import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import { makeButton, select, textArea, textInput } from "../components";
import { confirmDelete } from "../modals";
import { type ParsedCodex, str } from "./data";
import { local, type RecordDraft, rerender } from "./store";

export function fieldWrap(label: string): HTMLElement {
  const w = document.createElement("div");
  w.className = "lmb-field";
  const l = document.createElement("div");
  l.className = "lmb-field-label";
  l.textContent = label;
  w.appendChild(l);
  return w;
}

/** Datalist of entity refs so relation/knowledge fields autocomplete. */
export function ensureRefDatalist(parsed: ParsedCodex): string {
  const ID = "lmb-entity-refs";
  document.getElementById(ID)?.remove();
  const dl = document.createElement("datalist");
  dl.id = ID;
  for (const list of [parsed.characters, parsed.locations, parsed.things]) {
    for (const e of list) {
      const id = str(e["id"]);
      if (!id) continue;
      const opt = document.createElement("option");
      opt.value = id;
      opt.label = str(e["name"]);
      dl.appendChild(opt);
    }
  }
  document.body.appendChild(dl);
  return ID;
}

export interface RecordFieldSpec {
  key: string;
  label: string;
  widget: "input" | "textarea" | "lines" | "select";
  options?: { value: string; label: string }[];
  placeholder?: string;
  refList?: boolean;
}

export function renderRecordForm(
  title: string,
  specs: RecordFieldSpec[],
  draft: RecordDraft,
  refListId: string | null,
  onSave: () => void,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "lmb-entity-card editing";
  const head = document.createElement("div");
  head.className = "lmb-entity-name";
  head.textContent = title;
  card.appendChild(head);

  const form = document.createElement("div");
  form.className = "lmb-entity-form";
  for (const spec of specs) {
    const w = fieldWrap(spec.label);
    let el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if (spec.widget === "select") {
      el = select({
        value: draft.fields[spec.key] ?? spec.options?.[0]?.value ?? "",
        options: spec.options ?? [],
        onChange: (v) => { draft.fields[spec.key] = v; },
      });
    } else if (spec.widget === "input") {
      el = textInput({ value: draft.fields[spec.key] ?? "", placeholder: spec.placeholder });
      if (spec.refList && refListId) el.setAttribute("list", refListId);
      el.addEventListener("input", () => { draft.fields[spec.key] = (el as HTMLInputElement).value; });
    } else {
      el = textArea({ value: draft.fields[spec.key] ?? "", rows: spec.widget === "lines" ? 3 : 2, placeholder: spec.placeholder });
      el.addEventListener("input", () => { draft.fields[spec.key] = (el as HTMLTextAreaElement).value; });
    }
    w.appendChild(el);
    form.appendChild(w);
  }
  card.appendChild(form);

  const actions = document.createElement("div");
  actions.className = "lmb-actions";
  actions.append(
    makeButton(draft.saving ? tr("ui.tabs.codexTab.renderRecordForm.saving") : tr("ui.tabs.codexTab.renderRecordForm.save"), () => {
      if (!draft.saving) onSave();
    }, { primary: true, small: true, disabled: draft.saving }),
    makeButton(tr("ui.tabs.codexTab.renderRecordForm.cancel"), () => {
      local.recordDraft = null;
      rerender();
    }, { small: true }),
  );
  card.appendChild(actions);
  return card;
}

export function recordItemActions(
  onEdit: () => void,
  onDelete: () => void,
  ctx: SpindleFrontendContext,
  deleteMessage: string,
): HTMLElement {
  const actions = document.createElement("div");
  actions.className = "lmb-actions";
  actions.append(
    makeButton(tr("ui.tabs.codexTab.recordItemActions.edit"), onEdit, { small: true }),
    makeButton(tr("ui.tabs.codexTab.recordItemActions.delete"), async () => {
      const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.delete"), deleteMessage);
      if (ok) onDelete();
    }, { small: true, danger: true }),
  );
  return actions;
}

export function arrowSpan(): HTMLElement {
  const s = document.createElement("span");
  s.className = "lmb-relation-arrow";
  s.textContent = tr("ui.tabs.codexTab.arrowSpan.value");
  return s;
}
