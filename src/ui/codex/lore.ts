import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { lessonMark, makeButton, section, showToast, textNode } from "../components";
import { matches, type ParsedCodex, splitComma, splitLines, str, strArray } from "./data";
import { type RecordFieldSpec, recordItemActions, renderRecordForm } from "./records";
import { cache, local, type RecordDraft, rerender, resolveDraftIndex, sendCodexWrite, spliceOutIfCurrent, staleDraftAbort } from "./store";

/* ----------------------------------------------------------------- lore */

function worldDraftFrom(w: Record<string, unknown> | null, index: number): RecordDraft {
  return {
    kind: "world",
    index,
    ...(w ? { orig: JSON.stringify(w) } : {}),
    saving: false,
    fields: {
      topic: str(w?.["topic"]),
      facts: strArray(w?.["facts"]).join("\n"),
      keywords: strArray(w?.["keywords"]).join(", "),
    },
  };
}

function saveWorldDraft(d: RecordDraft, state: FrontendState, send: (m: FrontendToBackend) => void): void {
  const parsed = cache.parsed;
  if (!parsed) return;
  const topic = (d.fields["topic"] ?? "").trim();
  const facts = splitLines(d.fields["facts"] ?? "");
  if (!topic || facts.length === 0) {
    showToast("warn", tr("ui.tabs.codexTab.saveWorldDraft.theTopicNeedsANameAndAt"));
    return;
  }
  const entry: Record<string, unknown> = { topic, facts };
  const keywords = splitComma(d.fields["keywords"] ?? "");
  if (keywords.length) entry["keywords"] = keywords;
  const idx = resolveDraftIndex(parsed.world, d);
  if (d.index >= 0 && idx === -1) {
    staleDraftAbort();
    return;
  }
  if (idx >= 0) {
    const rid = str(parsed.world[idx]!["rid"]);
    if (rid) entry["rid"] = rid;
  }
  const next = idx >= 0
    ? [...parsed.world.slice(0, idx), entry, ...parsed.world.slice(idx + 1)]
    : [...parsed.world, entry];
  d.saving = true;
  sendCodexWrite("world", { entries: next }, state, send);
  rerender();
}

const WORLD_SPECS: RecordFieldSpec[] = [
  { key: "topic", label: tr("ui.tabs.codexTab.worldSpecs.topic"), widget: "input", placeholder: tr("ui.tabs.codexTab.worldSpecs.magic") },
  { key: "facts", label: tr("ui.tabs.codexTab.worldSpecs.factsOnePerLine"), widget: "lines", placeholder: tr("ui.tabs.codexTab.worldSpecs.bloodMagicCostsMemories") },
  { key: "keywords", label: tr("ui.tabs.codexTab.worldSpecs.keywordsCommaSeparatedRetrievalTags"), widget: "input", placeholder: tr("ui.tabs.codexTab.worldSpecs.ritualMemoriesBloodMagic") },
];

export function renderLore(
  host: HTMLElement,
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  const draft = local.recordDraft;

  const world = section(tr("ui.tabs.codexTab.world.worldRules"));
  lessonMark(world.wrap, "codex.lore");
  const worldBar = document.createElement("div");
  worldBar.className = "lmb-actions";
  worldBar.appendChild(makeButton(tr("ui.tabs.codexTab.renderLore.topic"), () => {
    local.recordDraft = worldDraftFrom(null, -1);
    rerender();
  }, { small: true, primary: true }));
  world.body.appendChild(worldBar);
  if (draft?.kind === "world" && draft.index === -1) {
    world.body.appendChild(renderRecordForm(
      tr("ui.tabs.codexTab.renderLore.newTopic"),
      WORLD_SPECS,
      draft,
      null,
      () => saveWorldDraft(draft, state, send),
    ));
  }
  const worldShown = parsed.world
    .map((w, i) => ({ w, i }))
    .filter(({ w }) => matches(local.query, str(w["topic"]), strArray(w["facts"]), strArray(w["keywords"])));
  if (parsed.world.length === 0) {
    world.body.appendChild(textNode(tr("ui.tabs.codexTab.renderLore.noWorldLoreRecordedYet"), "lmb-empty"));
  } else if (worldShown.length === 0) {
    world.body.appendChild(textNode(tr("ui.tabs.codexTab.renderLore.noTopicMatchesTheSearch"), "lmb-empty"));
  }
  for (const { w, i } of worldShown) {
    // The topic under edit is replaced by its form, right where it was.
    if (draft?.kind === "world" && draft.index === i) {
      world.body.appendChild(renderRecordForm(
        tr("ui.tabs.codexTab.renderLore.editTopic"),
        WORLD_SPECS,
        draft,
        null,
        () => saveWorldDraft(draft, state, send),
      ));
      continue;
    }
    const expanded = local.expandedWorld.has(i);
    const block = document.createElement("div");
    block.className = "lmb-lore-topic lmb-record-click";
    block.title = tr("ui.tabs.codexTab.renderLore.clickForEditAndDelete");
    const t = document.createElement("div");
    t.className = "lmb-lore-title";
    t.textContent = str(w["topic"]) || "?";
    block.appendChild(t);
    const ul = document.createElement("ul");
    ul.className = "lmb-lore-facts";
    for (const f of strArray(w["facts"])) {
      const li = document.createElement("li");
      li.textContent = f;
      ul.appendChild(li);
    }
    block.appendChild(ul);
    block.addEventListener("click", () => {
      if (expanded) local.expandedWorld.delete(i);
      else local.expandedWorld.add(i);
      rerender();
    });
    if (expanded) {
      const kws = strArray(w["keywords"]);
      if (kws.length) block.appendChild(textNode(tr("ui.tabs.codexTab.renderLore.keywords", { join: kws.join(" · ") }), "lmb-thread-detail"));
      const actions = recordItemActions(
        () => { local.recordDraft = worldDraftFrom(w, i); rerender(); },
        () => {
          const next = cache.parsed ? spliceOutIfCurrent(cache.parsed.world, i, w) : null;
          if (!next) { staleDraftAbort(); return; }
          sendCodexWrite("world", { entries: next }, state, send);
        },
        ctx,
        tr("ui.tabs.codexTab.actions.memoriaWillRemoveThisTopicAndIts"),
      );
      actions.addEventListener("click", (ev) => ev.stopPropagation());
      block.appendChild(actions);
    }
    world.body.appendChild(block);
  }
  host.appendChild(world.wrap);
}
