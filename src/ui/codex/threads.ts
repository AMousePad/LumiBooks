import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { lessonMark, makeButton, pill, section, showToast, textNode } from "../components";
import { matches, type ParsedCodex, splitLines, str, strArray } from "./data";
import { type RecordFieldSpec, recordItemActions, renderRecordForm } from "./records";
import { cache, local, type RecordDraft, rerender, resolveDraftIndex, sendCodexWrite, spliceOutIfCurrent, staleDraftAbort } from "./store";

/* -------------------------------------------------------------- threads */

const THREAD_TONE: Record<string, "ok" | "warn" | "danger" | undefined> = {
  open: "ok",
  stalled: "warn",
  abandoned: "danger",
  resolved: undefined,
};

function threadDraftFrom(t: Record<string, unknown> | null, index: number): RecordDraft {
  return {
    kind: "thread",
    index,
    ...(t ? { orig: JSON.stringify(t) } : {}),
    saving: false,
    fields: {
      name: str(t?.["name"]),
      status: str(t?.["status"]) || "open",
      summary: str(t?.["summary"]),
      latest: str(t?.["latest"]),
      planted: strArray(t?.["planted"]).join("\n"),
    },
  };
}

const THREAD_SPECS: RecordFieldSpec[] = [
  { key: "name", label: tr("ui.tabs.codexTab.threadSpecs.name"), widget: "input", placeholder: tr("ui.tabs.codexTab.threadSpecs.theStolenCrown") },
  { key: "status", label: tr("ui.tabs.codexTab.threadSpecs.status"), widget: "select", options: [
    { value: "open", label: tr("ui.tabs.codexTab.threadSpecs.open") },
    { value: "stalled", label: tr("ui.tabs.codexTab.threadSpecs.stalled") },
    { value: "resolved", label: tr("ui.tabs.codexTab.threadSpecs.resolved") },
    { value: "abandoned", label: tr("ui.tabs.codexTab.threadSpecs.abandoned") },
  ] },
  { key: "summary", label: tr("ui.tabs.codexTab.threadSpecs.summary"), widget: "textarea" },
  { key: "latest", label: tr("ui.tabs.codexTab.threadSpecs.latestDevelopment"), widget: "input" },
  { key: "planted", label: tr("ui.tabs.codexTab.threadSpecs.plantedDetailsOnePerLine"), widget: "lines" },
];

function saveThreadDraft(d: RecordDraft, state: FrontendState, send: (m: FrontendToBackend) => void): void {
  const parsed = cache.parsed;
  if (!parsed) return;
  const name = (d.fields["name"] ?? "").trim();
  const summary = (d.fields["summary"] ?? "").trim();
  if (!name || !summary) {
    showToast("warn", tr("ui.tabs.codexTab.saveThreadDraft.theThreadNeedsANameAndA"));
    return;
  }
  const t: Record<string, unknown> = { name, status: d.fields["status"] || "open", summary };
  const latest = (d.fields["latest"] ?? "").trim();
  if (latest) t["latest"] = latest;
  const planted = splitLines(d.fields["planted"] ?? "");
  if (planted.length) t["planted"] = planted;
  const idx = resolveDraftIndex(parsed.threads, d);
  if (d.index >= 0 && idx === -1) {
    staleDraftAbort();
    return;
  }
  if (idx >= 0) {
    const rid = str(parsed.threads[idx]!["rid"]);
    if (rid) t["rid"] = rid;
  }
  const next = idx >= 0
    ? [...parsed.threads.slice(0, idx), t, ...parsed.threads.slice(idx + 1)]
    : [...parsed.threads, t];
  d.saving = true;
  sendCodexWrite("threads", { threads: next, seeds: parsed.seeds }, state, send);
  rerender();
}

export function renderThreads(
  host: HTMLElement,
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  const sec = section(tr("ui.tabs.codexTab.sec.threads"));
  lessonMark(sec.wrap, "codex.th");

  const toolbar = document.createElement("div");
  toolbar.className = "lmb-actions";
  toolbar.append(
    makeButton(tr("ui.tabs.codexTab.renderThreads.thread"), () => {
      local.recordDraft = threadDraftFrom(null, -1);
      rerender();
    }, { small: true, primary: true }),
    makeButton(tr("ui.tabs.codexTab.renderThreads.editSeeds"), () => {
      local.recordDraft = { kind: "seeds", index: -1, saving: false, fields: { seeds: parsed.seeds.join("\n") } };
      rerender();
    }, { small: true }),
  );
  sec.body.appendChild(toolbar);

  const draft = local.recordDraft;
  if (draft?.kind === "thread" && draft.index === -1) {
    sec.body.appendChild(renderRecordForm(
      tr("ui.tabs.codexTab.renderThreads.newThread"),
      THREAD_SPECS,
      draft,
      null,
      () => saveThreadDraft(draft, state, send),
    ));
  } else if (draft?.kind === "seeds") {
    sec.body.appendChild(renderRecordForm(
      tr("ui.tabs.codexTab.renderThreads.editSeeds"),
      [{ key: "seeds", label: tr("ui.tabs.codexTab.renderThreads.seedsOnePerLine"), widget: "lines" }],
      draft,
      null,
      () => {
        draft.saving = true;
        sendCodexWrite("threads", { threads: parsed.threads, seeds: splitLines(draft.fields["seeds"] ?? "") }, state, send);
        rerender();
      },
    ));
  }

  if (parsed.threads.length === 0 && parsed.seeds.length === 0) {
    sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderThreads.noOpenStorylinesTrackedYet"), "lmb-empty"));
    host.appendChild(sec.wrap);
    return;
  }
  if (parsed.threads.some((t) => str(t["status"]) === "resolved")) {
    sec.body.appendChild(textNode(
      tr("ui.tabs.codexTab.renderThreads.resolvedThreadsStayHereAsYourArchive"),
      "lmb-help",
    ));
  }
  const list = document.createElement("div");
  list.className = "lmb-thread-list";
  let shown = 0;
  parsed.threads.forEach((t, i) => {
    if (!matches(local.query, str(t["name"]), str(t["summary"]), str(t["latest"]), strArray(t["planted"]))) return;
    shown++;
    // The thread under edit is replaced by its form, right where it was.
    if (draft?.kind === "thread" && draft.index === i) {
      list.appendChild(renderRecordForm(
        tr("ui.tabs.codexTab.renderThreads.editThread"),
        THREAD_SPECS,
        draft,
        null,
        () => saveThreadDraft(draft, state, send),
      ));
      return;
    }
    const name = str(t["name"]);
    const row = document.createElement("div");
    row.className = "lmb-thread";
    const head = document.createElement("button");
    head.type = "button";
    head.className = "lmb-thread-head";
    const status = str(t["status"]) || "open";
    head.append(pill(tr("ui.tabs.codexTab.threadStatus", { status }), THREAD_TONE[status]));
    const title = document.createElement("span");
    title.className = "lmb-thread-name";
    title.textContent = name || "?";
    head.appendChild(title);
    const chevron = document.createElement("span");
    chevron.className = `lmb-chevron${local.expandedThreads.has(name) ? " open" : ""}`;
    head.appendChild(chevron);
    head.addEventListener("click", () => {
      if (local.expandedThreads.has(name)) local.expandedThreads.delete(name);
      else local.expandedThreads.add(name);
      rerender();
    });
    row.appendChild(head);
    row.appendChild(textNode(str(t["summary"]), "lmb-thread-summary"));
    if (local.expandedThreads.has(name)) {
      const latest = str(t["latest"]);
      if (latest) row.appendChild(textNode(tr("ui.tabs.codexTab.renderThreads.latest", { latest: latest }), "lmb-thread-detail"));
      for (const p of strArray(t["planted"])) {
        row.appendChild(textNode(tr("ui.tabs.codexTab.renderThreads.planted", { p: p }), "lmb-thread-detail"));
      }
      row.appendChild(recordItemActions(
        () => { local.recordDraft = threadDraftFrom(t, i); rerender(); },
        () => {
          const cur = cache.parsed;
          const next = cur ? spliceOutIfCurrent(cur.threads, i, t) : null;
          if (!cur || !next) { staleDraftAbort(); return; }
          sendCodexWrite("threads", { threads: next, seeds: cur.seeds }, state, send);
        },
        ctx,
        tr("ui.tabs.codexTab.renderThreads.memoriaWillRemoveThisThreadFromThe"),
      ));
    }
    list.appendChild(row);
  });
  if (shown > 0) sec.body.appendChild(list);
  else if (parsed.threads.length > 0) sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderThreads.noThreadMatchesTheSearch"), "lmb-empty"));

  const seeds = parsed.seeds.filter((s) => matches(local.query, s));
  if (seeds.length) {
    const sub = document.createElement("div");
    sub.className = "lmb-section-title";
    sub.textContent = tr("ui.tabs.codexTab.renderThreads.seeds", { length: parsed.seeds.length });
    sec.body.appendChild(sub);
    for (const s of seeds) {
      sec.body.appendChild(textNode(`◆ ${s}`, "lmb-thread-detail"));
    }
  }
  host.appendChild(sec.wrap);
}
