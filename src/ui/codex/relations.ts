import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { lessonMark, makeButton, section, showToast, textNode } from "../components";
import { makeNameResolver, matches, type ParsedCodex, relationSearchText, splitComma, splitLines, str, strArray } from "./data";
import { renderRelationGraph } from "./graph";
import { arrowSpan, ensureRefDatalist, type RecordFieldSpec, recordItemActions, renderRecordForm } from "./records";
import { cache, local, type RecordDraft, rerender, resolveDraftIndex, sendCodexWrite, spliceOutIfCurrent, staleDraftAbort } from "./store";

function relationDraftFrom(r: Record<string, unknown> | null, index: number): RecordDraft {
  return {
    kind: "relation",
    index,
    ...(r ? { orig: JSON.stringify(r) } : {}),
    saving: false,
    fields: {
      type: r?.["type"] === "group" ? "group" : "pair",
      a: str(r?.["a"]),
      b: str(r?.["b"]),
      members: strArray(r?.["members"]).join(", "),
      kind: str(r?.["kind"]),
      state: str(r?.["state"]),
      history: strArray(r?.["history"]).join("\n"),
    },
  };
}

function buildRelationFromDraft(d: RecordDraft): Record<string, unknown> | null {
  const kind = (d.fields["kind"] ?? "").trim();
  const stateText = (d.fields["state"] ?? "").trim();
  if (!kind || !stateText) return null;
  const history = splitLines(d.fields["history"] ?? "");
  if (d.fields["type"] === "group") {
    const members = splitComma(d.fields["members"] ?? "");
    if (members.length < 2) return null;
    return { type: "group", kind, members, state: stateText, ...(history.length ? { history } : {}) };
  }
  const a = (d.fields["a"] ?? "").trim();
  const b = (d.fields["b"] ?? "").trim();
  if (!a || !b) return null;
  return { type: "pair", a, b, kind, state: stateText, ...(history.length ? { history } : {}) };
}

function saveRelationDraft(d: RecordDraft, state: FrontendState, send: (m: FrontendToBackend) => void): void {
  const parsed = cache.parsed;
  if (!parsed) return;
  const rel = buildRelationFromDraft(d);
  if (!rel) {
    showToast("warn", d.fields["type"] === "group"
      ? tr("ui.tabs.codexTab.saveRelationDraft.theGroupNeedsAtLeastTwoMembers")
      : tr("ui.tabs.codexTab.saveRelationDraft.theRelationNeedsFromToAKind"));
    return;
  }
  const idx = resolveDraftIndex(parsed.relations, d);
  if (d.index >= 0 && idx === -1) {
    staleDraftAbort();
    return;
  }
  // The row key survives a hand edit so agent patch ops keep addressing it.
  if (idx >= 0) {
    const rid = str(parsed.relations[idx]!["rid"]);
    if (rid) rel["rid"] = rid;
    const roles = parsed.relations[idx]!["roles"];
    if (rel["type"] === "group" && roles && typeof roles === "object" && !Array.isArray(roles)) {
      rel["roles"] = roles;
    }
  }
  const next = idx >= 0
    ? [...parsed.relations.slice(0, idx), rel, ...parsed.relations.slice(idx + 1)]
    : [...parsed.relations, rel];
  d.saving = true;
  sendCodexWrite("relations", { relations: next }, state, send);
  rerender();
}

function relationFormEl(
  draft: RecordDraft,
  refListId: string,
  state: FrontendState,
  send: (msg: FrontendToBackend) => void,
): HTMLElement {
  const isGroup = draft.fields["type"] === "group";
  const specs: RecordFieldSpec[] = [
    { key: "type", label: tr("ui.tabs.codexTab.specs.type"), widget: "select", options: [{ value: "pair", label: tr("ui.tabs.codexTab.specs.pairAB") }, { value: "group", label: tr("ui.tabs.codexTab.specs.group") }] },
    ...(isGroup
      ? [{ key: "members", label: tr("ui.tabs.codexTab.specs.membersCommaSeparatedRefs"), widget: "input" as const, refList: true, placeholder: tr("ui.tabs.codexTab.specs.charEliasCharWren") }]
      : [
          { key: "a", label: tr("ui.tabs.codexTab.specs.fromA"), widget: "input" as const, refList: true, placeholder: tr("ui.tabs.codexTab.specs.charElias") },
          { key: "b", label: tr("ui.tabs.codexTab.specs.toB"), widget: "input" as const, refList: true, placeholder: tr("ui.tabs.codexTab.specs.charWren") },
        ]),
    { key: "kind", label: tr("ui.tabs.codexTab.specs.kind"), widget: "input", placeholder: tr("ui.tabs.codexTab.specs.bondOwnsAtRival") },
    { key: "state", label: tr("ui.tabs.codexTab.specs.state"), widget: "textarea", placeholder: tr("ui.tabs.codexTab.specs.lovesHerHidesIt") },
    { key: "history", label: tr("ui.tabs.codexTab.specs.historyOnePerLine"), widget: "lines", placeholder: tr("ui.tabs.codexTab.specs.day12SheSawHimKill") },
  ];
  const form = renderRecordForm(
    draft.index >= 0 ? tr("ui.tabs.codexTab.form.editRelation") : tr("ui.tabs.codexTab.form.newRelation"),
    specs,
    draft,
    refListId,
    () => saveRelationDraft(draft, state, send),
  );
  // Lesson do-steps expand their spotlight onto the open relation form.
  lessonMark(form, "codex.rel.form");
  // Type flips rebuild the form so the member/pair fields swap.
  form.querySelector("select")?.addEventListener("change", () => rerender());
  return form;
}

export function renderRelations(
  host: HTMLElement,
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  const sec = section(tr("ui.tabs.codexTab.sec.relations"));
  const nameOf = makeNameResolver(parsed);
  const refListId = ensureRefDatalist(parsed);
  const relationsOn = state.activeProfile.codexRelationsTable;

  const viewRow = document.createElement("div");
  viewRow.className = "lmb-actions";
  lessonMark(viewRow, "codex.rel.view");
  viewRow.append(
    makeButton(tr("ui.tabs.codexTab.renderRelations.list"), () => {
      if (local.relationsView === "list") return;
      local.relationsView = "list";
      local.recordDraft = null;
      rerender();
    }, { small: true }),
    lessonMark(makeButton(tr("ui.tabs.codexTab.renderRelations.graph"), () => {
      if (local.relationsView === "graph") return;
      local.relationsView = "graph";
      // An open editor doesn't exist in graph view: leaving it live would
      // strand a form the user can no longer see the context of.
      local.recordDraft = null;
      rerender();
    }, { small: true }), "codex.rel.graphbtn"),
  );
  (viewRow.children[local.relationsView === "list" ? 0 : 1] as HTMLElement).classList.add("active");
  if (relationsOn && local.relationsView === "list") {
    const spacer = document.createElement("span");
    spacer.className = "lmb-spacer";
    viewRow.append(spacer, lessonMark(makeButton(tr("ui.tabs.codexTab.renderRelations.relation"), () => {
      local.recordDraft = relationDraftFrom(null, -1);
      rerender();
    }, { small: true, primary: true }), "codex.rel.add"));
  }
  sec.body.appendChild(viewRow);

  const draft = local.recordDraft;
  // Only NEW relations form at the top; edits render in place of their row.
  if (draft?.kind === "relation" && draft.index === -1) {
    sec.body.appendChild(relationFormEl(draft, refListId, state, send));
  }

  if (parsed.relations.length === 0) {
    sec.body.appendChild(textNode(
      relationsOn
        ? tr("ui.tabs.codexTab.renderRelations.noRelationsRecordedYetAddOneOr")
        : tr("ui.tabs.codexTab.renderRelations.theRelationsTableIsOffForThis"),
      "lmb-empty",
    ));
    host.appendChild(sec.wrap);
    return;
  }

  if (local.relationsView === "graph") {
    renderRelationGraph(sec.body, parsed, nameOf);
    host.appendChild(sec.wrap);
    return;
  }

  const list = document.createElement("div");
  list.className = "lmb-relation-list";
  let shown = 0;
  parsed.relations.forEach((r, i) => {
    if (!matches(local.query, ...relationSearchText(r, nameOf))) return;
    shown++;
    // The row under edit is replaced by its form, right where it was.
    if (draft?.kind === "relation" && draft.index === i) {
      list.appendChild(relationFormEl(draft, refListId, state, send));
      return;
    }
    const expanded = local.expandedRelations.has(i);
    const row = document.createElement("div");
    row.className = "lmb-relation";
    const head = document.createElement("button");
    head.type = "button";
    head.className = "lmb-record-head";

    const names = document.createElement("span");
    names.className = "lmb-relation-names lmb-grow";
    if (r["type"] === "group") {
      names.textContent = strArray(r["members"]).map(nameOf).join(" · ");
    } else {
      names.append(
        document.createTextNode(nameOf(str(r["a"]))),
        arrowSpan(),
        document.createTextNode(nameOf(str(r["b"]))),
      );
    }
    const kind = str(r["kind"]);
    head.appendChild(names);
    if (kind) {
      const tag = document.createElement("span");
      tag.className = "lmb-entry-tag";
      tag.textContent = kind;
      head.appendChild(tag);
    }
    const chevron = document.createElement("span");
    chevron.className = `lmb-chevron${expanded ? " open" : ""}`;
    head.appendChild(chevron);
    head.addEventListener("click", () => {
      if (expanded) local.expandedRelations.delete(i);
      else local.expandedRelations.add(i);
      rerender();
    });
    row.appendChild(head);

    const stateText = str(r["state"]);
    if (stateText) row.appendChild(textNode(stateText, "lmb-relation-state"));

    if (expanded) {
      const history = strArray(r["history"]);
      if (history.length) {
        const ul = document.createElement("ul");
        ul.className = "lmb-history";
        for (const h of history) {
          const li = document.createElement("li");
          li.textContent = h;
          ul.appendChild(li);
        }
        row.appendChild(ul);
      }
      const roles = r["roles"];
      if (roles && typeof roles === "object" && !Array.isArray(roles)) {
        for (const [ref, role] of Object.entries(roles as Record<string, unknown>)) {
          if (typeof role === "string") row.appendChild(textNode(`${role}: ${nameOf(ref)}`, "lmb-thread-detail"));
        }
      }
      row.appendChild(recordItemActions(
        () => { local.recordDraft = relationDraftFrom(r, i); rerender(); },
        () => {
          const next = cache.parsed ? spliceOutIfCurrent(cache.parsed.relations, i, r) : null;
          if (!next) { staleDraftAbort(); return; }
          sendCodexWrite("relations", { relations: next }, state, send);
        },
        ctx,
        tr("ui.tabs.codexTab.renderRelations.memoriaWillRemoveThisRelationFromThe"),
      ));
    }
    list.appendChild(row);
  });
  if (shown === 0) {
    sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderRelations.noRelationMatchesTheSearch"), "lmb-empty"));
  } else {
    sec.body.appendChild(list);
  }
  host.appendChild(sec.wrap);
}
