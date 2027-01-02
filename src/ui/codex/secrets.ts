import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { lessonMark, makeButton, pill, section, showToast, textNode } from "../components";
import { makeNameResolver, matches, objArray, type ParsedCodex, splitComma, splitLines, str, strArray } from "./data";
import { ensureRefDatalist, type RecordFieldSpec, recordItemActions, renderRecordForm } from "./records";
import { cache, local, type RecordDraft, rerender, resolveDraftIndex, sendCodexWrite, spliceOutIfCurrent, staleDraftAbort } from "./store";

function knowledgeDraftFrom(k: Record<string, unknown> | null, index: number): RecordDraft {
  const beliefs = objArray(k?.["falseBeliefs"])
    .map((b) => `${str(b["who"])} => ${str(b["believes"])}`)
    .join("\n");
  return {
    kind: "knowledge",
    index,
    ...(k ? { orig: JSON.stringify(k) } : {}),
    saving: false,
    fields: {
      fact: str(k?.["fact"]),
      knownBy: strArray(k?.["knownBy"]).join(", "),
      hiddenFrom: strArray(k?.["hiddenFrom"]).join(", "),
      falseBeliefs: beliefs,
      note: str(k?.["note"]),
      keywords: strArray(k?.["keywords"]).join(", "),
    },
  };
}

function saveKnowledgeDraft(d: RecordDraft, state: FrontendState, send: (m: FrontendToBackend) => void): void {
  const parsed = cache.parsed;
  if (!parsed) return;
  const fact = (d.fields["fact"] ?? "").trim();
  if (!fact) {
    showToast("warn", tr("ui.tabs.codexTab.saveKnowledgeDraft.theSecretNeedsItsFact"));
    return;
  }
  const item: Record<string, unknown> = { fact };
  const knownBy = splitComma(d.fields["knownBy"] ?? "");
  if (knownBy.length) item["knownBy"] = knownBy;
  const hiddenFrom = splitComma(d.fields["hiddenFrom"] ?? "");
  if (hiddenFrom.length) item["hiddenFrom"] = hiddenFrom;
  const falseBeliefs = splitLines(d.fields["falseBeliefs"] ?? "")
    .map((line) => {
      const at = line.indexOf("=>");
      if (at === -1) return null;
      const who = line.slice(0, at).trim();
      const believes = line.slice(at + 2).trim();
      return who && believes ? { who, believes } : null;
    })
    .filter((x): x is { who: string; believes: string } => !!x);
  if (falseBeliefs.length) item["falseBeliefs"] = falseBeliefs;
  const note = (d.fields["note"] ?? "").trim();
  if (note) item["note"] = note;
  const kws = splitComma(d.fields["keywords"] ?? "");
  if (kws.length) item["keywords"] = kws;
  const idx = resolveDraftIndex(parsed.knowledge, d);
  if (d.index >= 0 && idx === -1) {
    staleDraftAbort();
    return;
  }
  if (idx >= 0) {
    const rid = str(parsed.knowledge[idx]!["rid"]);
    if (rid) item["rid"] = rid;
  }
  const next = idx >= 0
    ? [...parsed.knowledge.slice(0, idx), item, ...parsed.knowledge.slice(idx + 1)]
    : [...parsed.knowledge, item];
  d.saving = true;
  sendCodexWrite("knowledge", { items: next }, state, send);
  rerender();
}

const KNOWLEDGE_SPECS: RecordFieldSpec[] = [
  { key: "fact", label: tr("ui.tabs.codexTab.knowledgeSpecs.fact"), widget: "textarea", placeholder: tr("ui.tabs.codexTab.knowledgeSpecs.eliasKilledTheDuke") },
  { key: "knownBy", label: tr("ui.tabs.codexTab.knowledgeSpecs.knownByCommaSeparatedRefs"), widget: "input", refList: true },
  { key: "hiddenFrom", label: tr("ui.tabs.codexTab.knowledgeSpecs.hiddenFromCommaSeparatedRefs"), widget: "input", refList: true },
  { key: "falseBeliefs", label: tr("ui.tabs.codexTab.knowledgeSpecs.falseBeliefsOnePerLineWhoBelief"), widget: "lines", placeholder: tr("ui.tabs.codexTab.knowledgeSpecs.charCaptainBanditsDidIt") },
  { key: "note", label: tr("ui.tabs.codexTab.knowledgeSpecs.note"), widget: "input" },
  { key: "keywords", label: tr("ui.tabs.codexTab.knowledgeSpecs.keywordsCommaSeparatedRetrievalTags"), widget: "input", placeholder: tr("ui.tabs.codexTab.knowledgeSpecs.murderDaggerDuke") },
];

export function renderSecrets(
  host: HTMLElement,
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  const nameOf = makeNameResolver(parsed);
  const refListId = ensureRefDatalist(parsed);
  const draft = local.recordDraft;

  const secrets = section(tr("ui.tabs.codexTab.secrets.whoKnowsWhat"));
  lessonMark(secrets.wrap, "codex.secrets");
  const secretBar = document.createElement("div");
  secretBar.className = "lmb-actions";
  secretBar.appendChild(makeButton(tr("ui.tabs.codexTab.renderSecrets.secret"), () => {
    local.recordDraft = knowledgeDraftFrom(null, -1);
    rerender();
  }, { small: true, primary: true }));
  secrets.body.appendChild(secretBar);
  if (draft?.kind === "knowledge" && draft.index === -1) {
    secrets.body.appendChild(renderRecordForm(
      tr("ui.tabs.codexTab.renderSecrets.newSecret"),
      KNOWLEDGE_SPECS,
      draft,
      refListId,
      () => saveKnowledgeDraft(draft, state, send),
    ));
  }
  const knowledgeShown = parsed.knowledge
    .map((k, i) => ({ k, i }))
    .filter(({ k }) => matches(
      local.query,
      str(k["fact"]),
      str(k["note"]),
      strArray(k["knownBy"]).map(nameOf),
      strArray(k["hiddenFrom"]).map(nameOf),
      objArray(k["falseBeliefs"]).map((b) => str(b["believes"])),
      objArray(k["falseBeliefs"]).map((b) => nameOf(str(b["who"]))),
      strArray(k["keywords"]),
    ));
  if (parsed.knowledge.length === 0) {
    secrets.body.appendChild(textNode(tr("ui.tabs.codexTab.renderSecrets.noSecretsOrAsymmetricKnowledgeTrackedYet"), "lmb-empty"));
  } else if (knowledgeShown.length === 0) {
    secrets.body.appendChild(textNode(tr("ui.tabs.codexTab.renderSecrets.noSecretMatchesTheSearch"), "lmb-empty"));
  }
  for (const { k, i } of knowledgeShown) {
    // The secret under edit is replaced by its form, right where it was.
    if (draft?.kind === "knowledge" && draft.index === i) {
      secrets.body.appendChild(renderRecordForm(
        tr("ui.tabs.codexTab.renderSecrets.editSecret"),
        KNOWLEDGE_SPECS,
        draft,
        refListId,
        () => saveKnowledgeDraft(draft, state, send),
      ));
      continue;
    }
    const expanded = local.expandedSecrets.has(i);
    const block = document.createElement("div");
    block.className = "lmb-secret lmb-record-click";
    block.title = tr("ui.tabs.codexTab.renderSecrets.clickForEditAndDelete");
    block.appendChild(textNode(str(k["fact"]), "lmb-secret-fact"));
    const chips = document.createElement("div");
    chips.className = "lmb-actions";
    for (const who of strArray(k["knownBy"])) chips.appendChild(pill(tr("ui.tabs.codexTab.renderSecrets.knows", { nameOf: nameOf(who) }), "ok"));
    for (const who of strArray(k["hiddenFrom"])) chips.appendChild(pill(tr("ui.tabs.codexTab.renderSecrets.hidden", { nameOf: nameOf(who) }), "warn"));
    if (chips.childElementCount) block.appendChild(chips);
    for (const b of objArray(k["falseBeliefs"])) {
      block.appendChild(textNode(tr("ui.tabs.codexTab.renderSecrets.wronglyBelieves", { nameOf: nameOf(str(b["who"])), str: str(b["believes"]) }), "lmb-thread-detail"));
    }
    const note = str(k["note"]);
    if (note) block.appendChild(textNode(note, "lmb-thread-detail"));
    block.addEventListener("click", () => {
      if (expanded) local.expandedSecrets.delete(i);
      else local.expandedSecrets.add(i);
      rerender();
    });
    if (expanded) {
      const kws = strArray(k["keywords"]);
      if (kws.length) block.appendChild(textNode(tr("ui.tabs.codexTab.renderSecrets.keywords", { join: kws.join(" · ") }), "lmb-thread-detail"));
      const actions = recordItemActions(
        () => { local.recordDraft = knowledgeDraftFrom(k, i); rerender(); },
        () => {
          const next = cache.parsed ? spliceOutIfCurrent(cache.parsed.knowledge, i, k) : null;
          if (!next) { staleDraftAbort(); return; }
          sendCodexWrite("knowledge", { items: next }, state, send);
        },
        ctx,
        tr("ui.tabs.codexTab.actions.memoriaWillRemoveThisSecretFromThe"),
      );
      actions.addEventListener("click", (ev) => ev.stopPropagation());
      block.appendChild(actions);
    }
    secrets.body.appendChild(block);
  }
  host.appendChild(secrets.wrap);
}
