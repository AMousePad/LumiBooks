import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { lessonMark, makeButton, section, showToast, textNode } from "../components";
import { makeNameResolver, matches, type ParsedCodex, splitComma, str, strArray } from "./data";
import { ensureRefDatalist, type RecordFieldSpec, recordItemActions, renderRecordForm } from "./records";
import { cache, local, type RecordDraft, rerender, resolveDraftIndex, sendCodexWrite, spliceOutIfCurrent, staleDraftAbort } from "./store";

const TIMELINE_RECENT = 12;

/* ------------------------------------------------------------- timeline */

function eventDraftFrom(e: Record<string, unknown> | null, index: number): RecordDraft {
  return {
    kind: "event",
    index,
    ...(e ? { orig: JSON.stringify(e) } : {}),
    saving: false,
    fields: {
      when: str(e?.["when"]),
      event: str(e?.["event"]),
      participants: strArray(e?.["participants"]).join(", "),
      where: str(e?.["where"]),
      causes: str(e?.["causes"]),
    },
  };
}

function saveEventDraft(d: RecordDraft, state: FrontendState, send: (m: FrontendToBackend) => void): void {
  const parsed = cache.parsed;
  if (!parsed) return;
  const when = (d.fields["when"] ?? "").trim();
  const eventText = (d.fields["event"] ?? "").trim();
  if (!when || !eventText) {
    showToast("warn", tr("ui.tabs.codexTab.saveEventDraft.theEventNeedsAWhenAndWhat"));
    return;
  }
  const participants = splitComma(d.fields["participants"] ?? "");
  const where = (d.fields["where"] ?? "").trim();
  const causes = (d.fields["causes"] ?? "").trim();
  const ev: Record<string, unknown> = { when, event: eventText };
  if (participants.length) ev["participants"] = participants;
  if (where) ev["where"] = where;
  if (causes) ev["causes"] = causes;
  const idx = resolveDraftIndex(parsed.events, d);
  if (d.index >= 0 && idx === -1) {
    staleDraftAbort();
    return;
  }
  if (idx >= 0) {
    const rid = str(parsed.events[idx]!["rid"]);
    if (rid) ev["rid"] = rid;
  }
  const next = idx >= 0
    ? [...parsed.events.slice(0, idx), ev, ...parsed.events.slice(idx + 1)]
    : [...parsed.events, ev];
  d.saving = true;
  sendCodexWrite("timeline", { events: next }, state, send);
  rerender();
}

const EVENT_SPECS: RecordFieldSpec[] = [
  { key: "when", label: tr("ui.tabs.codexTab.eventSpecs.when"), widget: "input", placeholder: tr("ui.tabs.codexTab.eventSpecs.day12") },
  { key: "event", label: tr("ui.tabs.codexTab.eventSpecs.event"), widget: "textarea", placeholder: tr("ui.tabs.codexTab.eventSpecs.maraSeesEliasKillTheDuke") },
  { key: "participants", label: tr("ui.tabs.codexTab.eventSpecs.participantsCommaSeparatedRefs"), widget: "input", refList: true },
  { key: "where", label: tr("ui.tabs.codexTab.eventSpecs.where"), widget: "input", refList: true, placeholder: tr("ui.tabs.codexTab.eventSpecs.locAshfordManor") },
  { key: "causes", label: tr("ui.tabs.codexTab.eventSpecs.causes"), widget: "input", placeholder: tr("ui.tabs.codexTab.eventSpecs.sheFleesTheCity") },
];

export function renderTimeline(
  host: HTMLElement,
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  const sec = section(tr("ui.tabs.codexTab.sec.timeline"));
  lessonMark(sec.wrap, "codex.tl");
  const nameOf = makeNameResolver(parsed);
  const refListId = ensureRefDatalist(parsed);

  const toolbar = document.createElement("div");
  toolbar.className = "lmb-actions";
  toolbar.appendChild(makeButton(tr("ui.tabs.codexTab.renderTimeline.event"), () => {
    local.recordDraft = eventDraftFrom(null, -1);
    rerender();
  }, { small: true, primary: true }));
  sec.body.appendChild(toolbar);

  const draft = local.recordDraft;
  if (draft?.kind === "event" && draft.index === -1) {
    sec.body.appendChild(renderRecordForm(
      tr("ui.tabs.codexTab.renderTimeline.newEvent"),
      EVENT_SPECS,
      draft,
      refListId,
      () => saveEventDraft(draft, state, send),
    ));
  }

  if (parsed.events.length === 0) {
    sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderTimeline.noEventsRecordedYet"), "lmb-empty"));
    host.appendChild(sec.wrap);
    return;
  }
  const withIndex = parsed.events.map((e, i) => ({ e, i }));
  const all = withIndex.filter(({ e }) =>
    matches(local.query, str(e["when"]), str(e["event"]), str(e["causes"]), strArray(e["participants"]).map(nameOf)),
  );
  if (all.length === 0) {
    sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderTimeline.noEventMatchesTheSearch"), "lmb-empty"));
    host.appendChild(sec.wrap);
    return;
  }
  // A search means "find it": show every hit, not just the recent page.
  const paged = !local.query && !local.showFullTimeline && all.length > TIMELINE_RECENT;
  // Newest first: the question a timeline answers mid-story is "what just
  // happened", so the fresh end leads and "Show earlier" waits at the bottom.
  const shown = (paged ? all.slice(-TIMELINE_RECENT) : all).slice().reverse();
  const rail = document.createElement("div");
  rail.className = "lmb-timeline";
  let prevContext = "";
  for (const { e, i } of shown) {
    // The event under edit is replaced by its form, right where it was.
    if (draft?.kind === "event" && draft.index === i) {
      rail.appendChild(renderRecordForm(
        tr("ui.tabs.codexTab.renderTimeline.editEvent"),
        EVENT_SPECS,
        draft,
        refListId,
        () => saveEventDraft(draft, state, send),
      ));
      prevContext = "";
      continue;
    }
    const expanded = local.expandedEvents.has(i);
    const item = document.createElement("div");
    item.className = `lmb-timeline-item lmb-record-click${expanded ? " expanded" : ""}`;
    item.title = tr("ui.tabs.codexTab.renderTimeline.clickForEditAndDelete");
    const when = document.createElement("div");
    when.className = "lmb-timeline-when";
    when.textContent = str(e["when"]) || "?";
    const eventText = document.createElement("div");
    eventText.className = "lmb-timeline-event";
    eventText.textContent = str(e["event"]);
    item.append(when, eventText);
    const contextBits: string[] = [];
    const participants = strArray(e["participants"]).map(nameOf);
    if (participants.length) contextBits.push(participants.join(", "));
    const where = str(e["where"]);
    if (where) contextBits.push(`@ ${nameOf(where)}`);
    // The same cast in the same place event after event is noise: only
    // render the context line when it changes.
    const context = contextBits.join("  ·  ");
    const detailBits: string[] = [];
    if (context && context !== prevContext) detailBits.push(context);
    prevContext = context;
    const causes = str(e["causes"]);
    if (causes) detailBits.push(`→ ${causes}`);
    if (detailBits.length) {
      item.appendChild(textNode(detailBits.join("  ·  "), "lmb-timeline-detail"));
    }
    item.addEventListener("click", () => {
      if (expanded) local.expandedEvents.delete(i);
      else local.expandedEvents.add(i);
      rerender();
    });
    if (expanded) {
      const actions = recordItemActions(
        () => { local.recordDraft = eventDraftFrom(e, i); rerender(); },
        () => {
          const next = cache.parsed ? spliceOutIfCurrent(cache.parsed.events, i, e) : null;
          if (!next) { staleDraftAbort(); return; }
          sendCodexWrite("timeline", { events: next }, state, send);
        },
        ctx,
        tr("ui.tabs.codexTab.actions.memoriaWillRemoveThisEventFromThe"),
      );
      actions.addEventListener("click", (ev) => ev.stopPropagation());
      item.appendChild(actions);
    }
    rail.appendChild(item);
  }
  sec.body.appendChild(rail);
  if (!local.query && all.length > TIMELINE_RECENT) {
    sec.body.appendChild(makeButton(
      local.showFullTimeline ? tr("ui.tabs.codexTab.renderTimeline.showRecentOnly") : tr("ui.tabs.codexTab.renderTimeline.showEarlier", { lengthTimelineRecent: all.length - TIMELINE_RECENT }),
      () => {
        local.showFullTimeline = !local.showFullTimeline;
        rerender();
      },
      { small: true },
    ));
  }
  host.appendChild(sec.wrap);
}
