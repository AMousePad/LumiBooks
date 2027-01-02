import { t as tr } from "../i18n";
import { LessonOutbox } from "./lesson-outbox";
import { bindHostUuid, newId } from "./uuid";
import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import type { BackendToFrontend, FrontendState, FrontendToBackend, ProfilePatch } from "../shared/wire";
import { applyStatePatch } from "../shared/state-patch";
import type { LMBProfile } from "../shared/profile";
import { mergeProfilePatch } from "../shared/profile-patch";
import { ICON_SVG, STYLES } from "./styles";
import { makeButton, preserveScroll, scrollPaneTop, showToast } from "./components";
import { closeCodexCatchupModal, confirmCacheBreak, showCodexToolsHintModal, showDryRunModal } from "./modals";
import { CACHE_BREAKING_ACTIONS } from "../shared/cache-friendly";
import { deliverStreamText, renderHomeTab, resetHomeTabLocal, tryUpdateBusyLabelsInPlace } from "./tabs/home-tab";
import { deliverPromptBreakdown } from "./prompt-breakdown";
import { deliverRegexScriptsPage, resetRegexPicker } from "./regex-picker";
import { deliverShelfMatches, focusShelfEntry, renderBooksTab } from "./tabs/books-tab";
import { cache as codexCache, codexWantsRefresh, deliverCodexFiles, deliverCodexFileState } from "./codex/store";
import { downloadCodexBackup } from "./codex/overview";
import { renderCodexTab } from "./codex/tab";
import { renderTuningTab } from "./tabs/tuning-tab";
import { renderAboutTab } from "./tabs/about-tab";
import { createLessonEngine } from "./lessons/engine";
import type { LessonRequestDetail } from "./lessons/seal";
import { clearSealBusy, renderSealPanel, updateSealBusy } from "./lessons/seal";
import { APP_TABS, type AppTabKey } from "./tab-meta";
import { createSummaryTransferPanel } from "./summary-transfer";
import type { SummaryTransferStatus } from "../shared/summary-transfer";
import { createUiDiagnostics, observeUiDiagnostics, setUiDiagnostics, uiErrorCode, type UiDiagnostics } from "./diagnostics";
import type { UiDiagnostic } from "../shared/frontend-diagnostics";

type TabKey = AppTabKey;

const FONT_LINK_ID = "lmb-deco-fonts";

/** Marcellus (display) + Josefin Sans (body) carry the Art Deco voice. Loaded
 * once per document; the stylesheet falls back to Georgia/system stacks when
 * offline, so this is progressive enhancement only. */
function ensureDecoFonts(): void {
  if (document.getElementById(FONT_LINK_ID)) return;
  const preconnect = document.createElement("link");
  preconnect.rel = "preconnect";
  preconnect.href = "https://fonts.gstatic.com";
  preconnect.crossOrigin = "anonymous";
  const link = document.createElement("link");
  link.id = FONT_LINK_ID;
  link.rel = "stylesheet";
  link.href = "https://fonts.googleapis.com/css2?family=Marcellus&family=Josefin+Sans:ital,wght@0,400;0,600;1,400&display=swap";
  document.head.append(preconnect, link);
}

export function setup(ctx: SpindleFrontendContext): () => void {
  bindHostUuid(ctx);
  let context: { chatId?: string | null; view: UiDiagnostic["view"] } = { view: "startup" };
  const diagnostics = createUiDiagnostics({ send: (message) => ctx.sendToBackend(message), context: () => context });
  setUiDiagnostics(diagnostics);
  const unobserve = observeUiDiagnostics(diagnostics, import.meta.url);
  diagnostics.capabilities();
  try {
    const cleanup = setupApp(ctx, diagnostics, (next) => { context = next; });
    return () => {
      try { cleanup(); }
      catch (error) { diagnostics.record("error", { code: uiErrorCode(error) }); throw error; }
      finally { unobserve(); diagnostics.dispose(); setUiDiagnostics(null); }
    };
  } catch (error) {
    diagnostics.record("error", { code: uiErrorCode(error) });
    unobserve(); diagnostics.dispose(); setUiDiagnostics(null);
    throw error;
  }
}

function setupApp(ctx: SpindleFrontendContext, diagnostics: UiDiagnostics,
  setContext: (context: { chatId?: string | null; view: UiDiagnostic["view"] }) => void): () => void {
  ensureDecoFonts();
  ctx.dom.addStyle(STYLES);

  const tab = ctx.ui.registerDrawerTab({
    id: "lumi_books_tab",
    title: tr("ui.app.tab.lumiBooks"),
    shortName: tr("ui.app.tab.books"),
    description: tr("ui.app.tab.memoriaFilesYourChatIntoChaptersAnd"),
    keywords: ["lumibooks", tr("ui.app.tab.lumiBooks2"), "memoria", "memory", "chapters", "arcs", "summary", "codex"],
    headerTitle: tr("ui.app.tab.lumiBooks"),
    iconSvg: ICON_SVG,
  });

  const root = document.createElement("div");
  root.className = "lmb-root";
  tab.root.appendChild(root);

  const strip = document.createElement("div");
  strip.className = "lmb-tabstrip";
  root.appendChild(strip);

  const loadNotice = document.createElement("div");
  loadNotice.className = "lmb-load-notice";
  loadNotice.setAttribute("role", "status");
  root.appendChild(loadNotice);
  const lessonSyncNotice = document.createElement("div");
  lessonSyncNotice.className = "lmb-help";
  lessonSyncNotice.setAttribute("role", "status");
  lessonSyncNotice.hidden = true;
  root.appendChild(lessonSyncNotice);
  const transferHost = document.createElement("div");
  transferHost.hidden = true;
  root.appendChild(transferHost);

  const content = document.createElement("div");
  content.className = "lmb-tab-content";
  root.appendChild(content);

  let activeTab: TabKey = "home";
  let lastState: FrontendState | null = null;
  let renderPending = false;
  let disposed = false;
  let loadTimer: ReturnType<typeof setTimeout> | undefined;
  let handshakeRetries = 0;
  const saveSession = newId();
  let saveSeq = 0;
  let pendingProfileSaves: Array<{ seq: number; profile: ProfilePatch & { id: string } }> = [];
  // State pushed mid-save predates later edits, so unconfirmed edits stay on top until acked.
  const overlayProfileSaves = (state: FrontendState): FrontendState => {
    if (!pendingProfileSaves.length) return state;
    const apply = (profile: LMBProfile) => pendingProfileSaves.reduce(
      (acc, save) => (save.profile.id === acc.id ? mergeProfilePatch(acc, save.profile) : acc), profile);
    return { ...state, activeProfile: apply(state.activeProfile), settings: { ...state.settings, profiles: state.settings.profiles.map(apply) } };
  };
  const tabButtons = new Map<TabKey, HTMLButtonElement>();
  let lessonStorage: Storage | null = null;
  try { lessonStorage = window.localStorage; } catch { /* In-memory retries still work when browser storage is disabled. */ }
  const lessonOutbox = new LessonOutbox(message => ctx.sendToBackend(message), lessonStorage, () => {
    lessonSyncNotice.hidden = lessonOutbox.pending === 0;
    lessonSyncNotice.textContent = lessonOutbox.pending ? tr("ui.app.lessonSync.pending") : "";
  });
  const lessonRetryTimer = setInterval(() => lessonOutbox.flush(), 3000);
  const retryLessons = () => lessonOutbox.flush();
  window.addEventListener("online", retryLessons);

  const send = (msg: FrontendToBackend) => {
    if (lessonOutbox.enqueue(msg)) return;
    if (lastState?.settings.cacheFriendly && CACHE_BREAKING_ACTIONS.has(msg.type)) {
      void confirmCacheBreak(ctx).then((confirmed) => { if (confirmed) deliver(msg); });
      return;
    }
    deliver(msg);
  };
  const deliver = (msg: FrontendToBackend) => {
    if (msg.type === "save_profile") {
      const seq = ++saveSeq;
      msg = { ...msg, save: { session: saveSession, seq } };
      pendingProfileSaves.push({ seq, profile: msg.profile });
      if (lastState) lastState = overlayProfileSaves(lastState);
    }
    if (msg.type === "save_settings" && typeof msg.patch.localLogsDisabled === "boolean") diagnostics.setEnabled(!msg.patch.localLogsDisabled);
    if (msg.type === "diagnostics_clear") diagnostics.clear();
    else if (msg.type === "diagnostics_export") diagnostics.flush();
    else diagnostics.record("send", { op: msg.type as UiDiagnostic["op"] });
    if (msg.type === "summary_export" || msg.type === "summary_import") {
      transferPanel.deliver({ id: "local", chatId: msg.chatId, stage: "working", text: msg.type === "summary_export" ? tr("ui.app.send.preparingSummaryExport") : tr("ui.app.send.checkingSummaryCoverage") });
    }
    try { ctx.sendToBackend(msg); }
    catch (error) { diagnostics.record("error", { op: msg.type as UiDiagnostic["op"], code: uiErrorCode(error) }); throw error; }
  };
  const transferPanel = createSummaryTransferPanel(transferHost, send);
  const onLocalTransfer = (event: Event) => transferPanel.deliver((event as CustomEvent<SummaryTransferStatus>).detail);
  document.addEventListener("lmb-summary-transfer", onLocalTransfer);
  const clearLoadTimer = () => { clearTimeout(loadTimer); loadTimer = undefined; };
  const showLoadNotice = (text: string, loading = false) => {
    loadNotice.replaceChildren();
    loadNotice.hidden = !text;
    if (!text) return;
    if (loading) {
      const spinner = document.createElement("span");
      spinner.className = "lmb-spinner";
      spinner.setAttribute("aria-hidden", "true");
      loadNotice.appendChild(spinner);
    }
    loadNotice.append(document.createTextNode(text));
    if (!loading) loadNotice.appendChild(makeButton(tr("ui.app.showLoadNotice.retry"), () => requestState("refresh")));
  };
  // The state as the backend sent it, before local overlays, because patches apply to that copy.
  let serverState: FrontendState | null = null;
  let serverRev: string | undefined;
  let resyncAt = 0;
  const requestState = (type: "ready" | "refresh") => {
    if (disposed) return;
    clearLoadTimer();
    if (!lastState) showLoadNotice(tr("ui.app.requestState.loadingLumiBooks"), true);
    // Retry a lost startup handshake, but stop resending once the backend
    // acknowledges it: building a large chat's state can take a while.
    loadTimer = setTimeout(() => {
      if (disposed || lastState) return;
      diagnostics.record("timeout", { code: "state", op: type });
      if (handshakeRetries++ < 2) requestState("ready");
      else showLoadNotice(tr("ui.app.requestState.lumiBooksHasnTRespondedYouCanRetry"));
    }, 5000);
    try { send(type === "refresh" ? { type, chatId: null, have: serverRev } : { type, chatId: null }); }
    catch (err) { clearLoadTimer(); showLoadNotice(tr("ui.app.requestState.couldNotLoadLumiBooks", { string: String(err) })); }
  };

  const engine = createLessonEngine({
    ctx,
    send,
    getState: () => lastState,
    onModeChange: () => {
      refreshTabStyles();
      doRender();
    },
    applyLessons: (course, patch) => {
      if (!lastState) return;
      const cur = lastState.lessons[course];
      lastState = {
        ...lastState,
        lessons: {
          ...lastState.lessons,
          [course]: {
            ...cur,
            ...patch,
            answers: patch.answers ? { ...cur.answers, ...patch.answers } : cur.answers,
          },
        },
      };
    },
  });

  type ViewMode = "tabs" | "sealed" | "lesson";
  /** The one render-mode rule: every render entry point consults this. */
  const viewMode = (): ViewMode => {
    if (engine.isActive()) return "lesson";
    if (
      lastState
      && lastState.lessons
      && lastState.lessons.books.status !== "done"
      && !lastState.lessons.booksSealSkipped
    ) {
      return "sealed";
    }
    return "tabs";
  };

  const refreshTabStyles = () => {
    for (const [key, btn] of tabButtons) {
      btn.classList.toggle("active", key === activeTab);
    }
    // The lesson stage carries its own working tab strip: leaving the real
    // one visible above it reads as a duplicate nav bar.
    strip.style.display = engine.isActive() ? "none" : "";
  };

  for (const t of APP_TABS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lmb-tab";
    const icon = document.createElement("span");
    icon.className = "lmb-tab-icon";
    icon.innerHTML = t.icon;
    const label = document.createElement("span");
    label.className = "lmb-tab-label";
    label.textContent = t.label;
    btn.append(icon, label);
    btn.addEventListener("click", () => {
      activeTab = t.key;
      setContext({ chatId: lastState?.activeChatId, view: activeTab });
      diagnostics.record("view");
      refreshTabStyles();
      doRender();
      // A new tab starts at its top - inheriting the previous tab's scroll
      // position lands the user mid-page.
      scrollPaneTop(content);
    });
    strip.appendChild(btn);
    tabButtons.set(t.key, btn);
  }

  const hasFocusedEditableChild = () => {
    const active = document.activeElement;
    if (!active || !content.contains(active)) return false;
    const tag = active.tagName;
    if (tag === "TEXTAREA") return true;
    if (tag !== "INPUT") return false;
    const type = ((active as HTMLInputElement).type || "text").toLowerCase();
    return type === "text" || type === "number" || type === "search"
      || type === "email" || type === "url" || type === "tel"
      || type === "password";
  };

  const renderTabInto = (host: HTMLElement) => {
    if (!lastState) return;
    if (activeTab === "home") renderHomeTab(host, lastState, ctx, send);
    else if (activeTab === "books") renderBooksTab(host, lastState, ctx, send);
    else if (activeTab === "codex") renderCodexTab(host, lastState, ctx, send);
    else if (activeTab === "tuning") renderTuningTab(host, lastState, ctx, send);
    else renderAboutTab(host, lastState, send);
  };

  let lastRenderedTab: TabKey | null = null;
  const renderContent = () => {
    if (!lastState) {
      content.replaceChildren();
      lastRenderedTab = null;
      return;
    }
    const mode = viewMode();
    if (mode === "lesson") {
      lastRenderedTab = null;
      clearSealBusy();
      engine.mount(content);
      return;
    }
    if (mode === "sealed") {
      lastRenderedTab = null;
      content.replaceChildren();
      const wrap = document.createElement("div");
      wrap.className = "lmb-seal-wrap";
      const under = document.createElement("div");
      under.className = "lmb-seal-under";
      under.setAttribute("inert", "");
      renderTabInto(under);
      wrap.appendChild(under);
      renderSealPanel(wrap, lastState, send);
      content.appendChild(wrap);
      return;
    }
    clearSealBusy();
    const renderInner = () => renderTabInto(content);
    if (lastRenderedTab === activeTab) {
      preserveScroll(content, renderInner);
    } else {
      renderInner();
    }
    lastRenderedTab = activeTab;
  };
  const doRender = () => {
    setContext({ chatId: lastState?.activeChatId, view: engine.isActive() ? "lesson" : activeTab });
    try { renderContent(); diagnostics.record("render", { code: "ok" }); }
    catch (err) {
      diagnostics.record("error", { code: uiErrorCode(err), op: "state" });
      console.error("[LumiBooks] render failed", err);
      content.replaceChildren();
      lastRenderedTab = null;
      showLoadNotice(tr("ui.app.doRender.lumiBooksCouldnTDisplayThisViewRetry"));
    }
  };

  const renderActive = () => {
    if (viewMode() === "lesson") {
      engine.onHostState();
      return;
    }
    if (hasFocusedEditableChild()) {
      renderPending = true;
      return;
    }
    renderPending = false;
    doRender();
  };

  content.addEventListener("focusout", () => {
    if (!renderPending) return;
    if (viewMode() === "lesson") return;
    setTimeout(() => {
      if (hasFocusedEditableChild()) return;
      renderPending = false;
      doRender();
    }, 0);
  });

  refreshTabStyles();

  const unsub = ctx.onBackendMessage((raw) => {
    let msg = raw as BackendToFrontend;
    try {
    if (msg.type === "state_patch") {
      diagnostics.record("receive", { op: "state_patch" });
      if (!serverState || msg.base !== serverRev) {
        serverRev = undefined;
        if (Date.now() - resyncAt > 5000) {
          resyncAt = Date.now();
          requestState("refresh");
        }
        return;
      }
      msg = { type: "state", state: applyStatePatch(serverState, msg.patch), rev: msg.rev };
    }
    if (msg.type === "state") {
      serverState = msg.state;
      serverRev = msg.rev;
      resyncAt = 0;
      diagnostics.setEnabled(!msg.state.settings.localLogsDisabled);
      setContext({ chatId: msg.state.activeChatId, view: activeTab });
    }
    diagnostics.record("receive", { op: msg.type as UiDiagnostic["op"],
      code: msg.type === "state_error" || msg.type === "error" || (msg.type === "codex_file_state_saved" && msg.error)
        || (msg.type === "summary_transfer_status" && msg.status.stage === "error") ? "failed" : undefined });
    switch (msg.type) {
      case "regex_scripts_page":
        deliverRegexScriptsPage(msg);
        break;
      case "prompt_breakdown":
        deliverPromptBreakdown(msg);
        break;
      case "state":
        clearLoadTimer();
        handshakeRetries = 0;
        showLoadNotice("");
        if (lastState && lastState.activeChatId !== msg.state.activeChatId) closeCodexCatchupModal();
        if (msg.state.userId) lessonOutbox.setUser(msg.state.userId);
        {
          const acks = msg.state.profileSaveAcks;
          if (acks && lastState?.profileSaveAcks && acks.boot !== lastState.profileSaveAcks.boot) pendingProfileSaves = [];
          const acked = acks?.sessions[saveSession] ?? 0;
          pendingProfileSaves = pendingProfileSaves.filter((save) => save.seq > acked);
        }
        lastState = overlayProfileSaves({ ...msg.state, lessons: lessonOutbox.overlay(msg.state.lessons) });
        lessonOutbox.flush();
        transferPanel.setChat(lastState.activeChatId);
        renderActive();
        break;
      case "lesson_saved":
        if (lessonOutbox.acknowledge(msg.id, msg.userId, msg.lessons) && lastState) {
          lastState = { ...lastState, lessons: lessonOutbox.overlay(msg.lessons) };
          renderActive();
        }
        break;
      case "state_loading":
        clearLoadTimer();
        if (!lastState) {
          showLoadNotice(tr("ui.app.unsub.loadingLumiBooks"), true);
          loadTimer = setTimeout(() => {
            diagnostics.record("timeout", { code: "state" });
            showLoadNotice(tr("ui.app.unsub.thisChatIsTakingLongerToLoad"));
          }, 20000);
        }
        break;
      case "state_error":
        clearLoadTimer();
        showLoadNotice(msg.text);
        break;
      case "toast":
        if (msg.tone === "error") console.error(`[LumiBooks] ${msg.text}`);
        else if (msg.tone === "warn") console.warn(`[LumiBooks] ${msg.text}`);
        else console.info(`[LumiBooks] ${msg.tone}: ${msg.text}`);
        showToast(msg.tone, msg.text);
        break;
      case "busy":
        if (lastState) {
          const prev = lastState.busy;
          const next = msg.entries;
          lastState = { ...lastState, busy: next };
          // A codex run finishing while the codex tab or file editor is open
          // means their baseline just went stale - refresh it or a Save would
          // clobber the agent's fresh files.
          const finishedCodexChats = new Set<string>();
          for (const b of prev) {
            if (b.kind !== "codex") continue;
            if (!next.some((n) => n.kind === "codex" && n.chatId === b.chatId)) {
              finishedCodexChats.add(b.chatId);
            }
          }
          for (const chatId of finishedCodexChats) {
            if (codexWantsRefresh(chatId)) send({ type: "codex_read", chatId, have: codexCache.held?.rev });
          }
          const mode = viewMode();
          if (mode === "lesson") {
            engine.onHostState();
            break;
          }
          if (mode === "sealed") {
            updateSealBusy(lastState);
            break;
          }
          const sameShape =
            prev.length === next.length
            && prev.every((b, i) => b.kind === next[i]!.kind && b.chatId === next[i]!.chatId);
          if (activeTab === "home") {
            // Per-second progress ticks patch labels in place; only a shape
            // change (run started/finished) justifies a full re-render.
            if (sameShape && tryUpdateBusyLabelsInPlace(next)) break;
            if (hasFocusedEditableChild()) renderPending = true;
            else renderHomeTab(content, lastState, ctx, send);
          } else if (activeTab === "codex" && !sameShape) {
            if (hasFocusedEditableChild()) renderPending = true;
            else renderCodexTab(content, lastState, ctx, send);
          }
        }
        break;
      case "error":
        console.error(`[LumiBooks] error: ${msg.text}`);
        showToast("error", msg.text);
        break;
      case "dry_run_result":
        showDryRunModal(msg.kind, msg.messages, msg.diagnostics);
        break;
      case "codex_files":
        if (!deliverCodexFiles(msg)) send({ type: "codex_read", chatId: msg.chatId });
        if (viewMode() === "tabs" && activeTab === "codex" && lastState) renderActive();
        // A real-mode lesson pane showing the codex needs the fresh files too.
        else if (viewMode() === "lesson") engine.onHostState();
        break;
      case "codex_file_state_saved": {
        const confirmed = deliverCodexFileState(msg.chatId, msg.file, msg.seq, msg.error);
        if (confirmed !== null && lastState?.activeChatId === msg.chatId) {
          lastState = { ...lastState, codexFileStates: { ...lastState.codexFileStates, [msg.file]: confirmed } };
          if (activeTab === "codex") renderActive();
        }
        break;
      }
      case "shelf_matches":
        deliverShelfMatches(msg);
        break;
      case "stream_text":
        deliverStreamText(msg, send);
        break;
      case "summary_transfer_status":
        transferPanel.deliver(msg.status);
        break;
      case "migration_data":
      case "summary_export_data":
      case "diagnostics_export_data":
      case "codex_backup_data":
        downloadCodexBackup(msg.filename, msg.content);
        break;
      case "codex_tools_hint":
        // The backend already checks the suppress flag; re-check the local
        // copy so a just-ticked "don't show again" wins races.
        if (lastState && !lastState.settings.suppressToolCallingPrompt) {
          showCodexToolsHintModal(lastState.activeProfile.id, send);
        }
        break;
    }
    } catch (error) {
      diagnostics.record("error", { op: msg.type as UiDiagnostic["op"], code: uiErrorCode(error) });
      throw error;
    }
  });

  // Home's coverage spine dispatches this to jump straight to an entry on
  // the Books shelf.
  const onRevealEntry = (e: Event): void => {
    if (viewMode() !== "tabs") return;
    const entryId = (e as CustomEvent<{ entryId?: string }>).detail?.entryId;
    if (!entryId || !lastState) return;
    focusShelfEntry(entryId);
    activeTab = "books";
    refreshTabStyles();
    doRender();
    scrollPaneTop(content);
  };
  document.addEventListener("lmb-reveal-entry", onRevealEntry);

  // Sealed surfaces and the Academy request lessons through this event, the
  // tabs cannot import the engine without a cycle.
  const onLessonRequest = (e: Event): void => {
    // The fixture renders the real locked codex surfaces, and their seal
    // buttons dispatch this event. Starting a course from inside a course
    // would eat the running one.
    if (engine.isActive()) return;
    const detail = (e as CustomEvent<LessonRequestDetail>).detail;
    if (!detail || (detail.course !== "books" && detail.course !== "codex")) return;
    engine.start(detail.course, { mode: detail.mode ?? "lesson", section: detail.section, fresh: detail.fresh });
  };
  document.addEventListener("lmb-lesson-request", onLessonRequest);

  const unsubActivate = tab.onActivate(() => requestState("refresh"));
  requestState("ready");

  return () => {
    disposed = true;
    clearInterval(lessonRetryTimer);
    window.removeEventListener("online", retryLessons);
    resetRegexPicker();
    resetHomeTabLocal();
    clearLoadTimer();
    try { if (engine.isActive()) engine.exit(); } catch (_) { void _; }
    try { unsub(); } catch (_) { void _; }
    try { unsubActivate?.(); } catch (_) { void _; }
    try { document.removeEventListener("lmb-reveal-entry", onRevealEntry); } catch (_) { void _; }
    try { document.removeEventListener("lmb-lesson-request", onLessonRequest); } catch (_) { void _; }
    document.removeEventListener("lmb-summary-transfer", onLocalTransfer);
    try { tab.destroy?.(); } catch (_) { void _; }
  };
}
