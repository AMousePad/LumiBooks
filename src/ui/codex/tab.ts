import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import { cacheFriendlyFileLocked, type CodexFileKey } from "../../shared/codex-files";
import { codexLessonGated } from "../../shared/lessons";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { makeSubtabs, scrollPaneTop, searchField, section, textNode } from "../components";
import { renderCodexTabLock } from "../lessons/seal";
import { renderEntities } from "./entities";
import { renderLore } from "./lore";
import { renderManage, renderOverview } from "./overview";
import { renderRelations } from "./relations";
import { renderSecrets } from "./secrets";
import { cache, clearExpansions, type CodexSubtab, local, pendingCodexSaves, rememberRender, rerender, setCodexRenderer } from "./store";
import { renderThreads } from "./threads";
import { renderTimeline } from "./timeline";

const SUBTABS: { key: CodexSubtab; label: string }[] = [
  { key: "overview", label: tr("ui.tabs.codexTab.subtabs.overview") },
  { key: "entities", label: tr("ui.tabs.codexTab.subtabs.entities") },
  { key: "relations", label: tr("ui.tabs.codexTab.subtabs.relations") },
  { key: "timeline", label: tr("ui.tabs.codexTab.subtabs.timeline") },
  { key: "threads", label: tr("ui.tabs.codexTab.subtabs.threads") },
  { key: "lore", label: tr("ui.tabs.codexTab.subtabs.lore") },
  { key: "secrets", label: tr("ui.tabs.codexTab.subtabs.secrets") },
  { key: "manage", label: tr("ui.tabs.codexTab.subtabs.manage") },
];

/* ------------------------------------------------------------ rendering */

export function renderCodexTab(
  host: HTMLElement,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  rememberRender({ host, state, ctx, send });
  host.replaceChildren();
  if (codexLessonGated(state.lessons)) {
    renderCodexTabLock(host, send);
    return;
  }
  const chatId = state.activeChatId;
  if (!chatId) {
    const empty = section(tr("ui.tabs.codexTab.empty.knowledgeCodex"));
    empty.body.appendChild(textNode(tr("ui.tabs.codexTab.renderCodexTab.openAChatToConsultTheCodex"), "lmb-empty"));
    host.appendChild(empty.wrap);
    return;
  }

  if (cache.chatId !== chatId) {
    cache.chatId = chatId;
    cache.held = null;
    cache.files = null;
    cache.parsed = null;
    cache.pending = false;
    local.query = "";
    local.queryRaw = "";
    local.expandedEntity = null;
    local.entityDraft = null;
    local.recordDraft = null;
    local.addFormGroup = null;
    local.addFormName = "";
    clearExpansions();
    local.showFullTimeline = false;
    pendingCodexSaves.clear();
  }
  // Any mutation bumps the revision, a wipe included, so this one check covers
  // runs, tidies, rebuilds, imports, and resets alike. Drafts in flight hold
  // the refresh so a save cannot be clobbered mid-edit.
  const stale = cache.files !== null && cache.revision !== state.codexRevision;
  const editing = local.entityDraft !== null || local.recordDraft !== null || pendingCodexSaves.size > 0;
  if (stale && !editing) {
    cache.files = null;
    cache.parsed = null;
  }
  // Fetched whether or not a codex exists: the backend answers with empty
  // scaffolds, which is what lets the panes be hand-authored from nothing.
  if (!cache.files && !cache.pending) {
    cache.pending = true;
    send({ type: "codex_read", chatId, have: cache.held?.rev });
  }

  host.appendChild(makeSubtabs(SUBTABS, local.subtab, (key) => {
    local.subtab = key;
    // "Search this section" means this section: a filter silently carrying
    // into the next pane looks like lost data.
    local.query = "";
    local.queryRaw = "";
    local.recordDraft = null;
    clearExpansions();
    rerender();
    scrollPaneTop(host);
  }));

  const parsed = cache.parsed;
  if (local.subtab === "overview") {
    renderOverview(host, state, ctx, send, parsed);
    return;
  }
  // Manage reads no records, and an empty chat is exactly when carrying a
  // codex over or importing one matters, so it sits ahead of the file gates.
  if (local.subtab === "manage") {
    renderManage(host, state, ctx, send);
    return;
  }

  if (!parsed) {
    const sec = section(tr("ui.tabs.codexTab.sec.knowledgeCodex"));
    sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderCodexTab.memoriaIsFetchingTheCodexFiles"), "lmb-empty"));
    host.appendChild(sec.wrap);
    return;
  }

  // Search filters the current pane; typing only rebuilds the pane container
  // below so the input keeps focus.
  const search = searchField({
    value: local.queryRaw,
    placeholder: tr("ui.tabs.codexTab.search.searchThisSection"),
    onChange: (v) => {
      local.queryRaw = v;
      local.query = v.toLowerCase();
      drawPane();
    },
  });
  host.appendChild(search.wrap);

  const paneHost = document.createElement("div");
  paneHost.className = "lmb-pane";
  host.appendChild(paneHost);

  const drawPane = (): void => {
    paneHost.replaceChildren();
    if (state.settings.cacheFriendly && cacheFriendlyFileLocked(local.subtab as CodexFileKey)) {
      paneHost.appendChild(textNode(tr("ui.tabs.codexTab.cacheFriendlyDisabled"), "lmb-empty"));
      return;
    }
    switch (local.subtab) {
      case "entities": renderEntities(paneHost, parsed, state, ctx, send); break;
      case "relations": renderRelations(paneHost, parsed, state, ctx, send); break;
      case "timeline": renderTimeline(paneHost, parsed, state, ctx, send); break;
      case "threads": renderThreads(paneHost, parsed, state, ctx, send); break;
      case "lore": renderLore(paneHost, parsed, state, ctx, send); break;
      case "secrets": renderSecrets(paneHost, parsed, state, ctx, send); break;
      default: break;
    }
  };
  drawPane();
}

setCodexRenderer((a) => renderCodexTab(a.host, a.state, a.ctx, a.send));
