import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { t as tr } from "../../i18n";
import { cacheFriendlyFileLocked, type CodexFileKey } from "../../shared/codex-files";
import { memoryScope } from "../../shared/settings";
import type { FrontendState, FrontendToBackend } from "../../shared/wire";
import { formatTokens, lessonMark, makeButton, relativeTime, section, showLockTip, showToast, textNode } from "../components";
import { renderContinuitySection } from "../continuity";
import { confirmDelete, requestCodexRebuild, requestCodexTidy, requestCodexUpdate } from "../modals";
import { emptyParsedCodex, type ParsedCodex } from "./data";
import { cache, fileStateChanges, local, sendCodexWrite } from "./store";

/* ------------------------------------------------------------- overview */

// One tile per file, labelled to match the section tabs above.
const CODEX_TILES: { id: string; label: string; files: CodexFileKey[] }[] = [
  { id: "characters", label: tr("ui.tabs.codexTab.codexTiles.characters"), files: ["characters"] },
  { id: "locations", label: tr("ui.tabs.codexTab.codexTiles.locations"), files: ["locations"] },
  { id: "things", label: tr("ui.tabs.codexTab.codexTiles.things"), files: ["things"] },
  { id: "relations", label: tr("ui.tabs.codexTab.codexTiles.relations"), files: ["relations"] },
  { id: "timeline", label: tr("ui.tabs.codexTab.codexTiles.timeline"), files: ["timeline"] },
  { id: "threads", label: tr("ui.tabs.codexTab.codexTiles.threads"), files: ["threads"] },
  { id: "lore", label: tr("ui.tabs.codexTab.codexTiles.lore"), files: ["world"] },
  { id: "secrets", label: tr("ui.tabs.codexTab.codexTiles.secrets"), files: ["knowledge"] },
];

type FileState = "on" | "noInject" | "frozen";

/** Empty scaffold written by the per-category Purge button. */
const PURGE_SCAFFOLD: Record<CodexFileKey, unknown> = {
  characters: { entities: [] },
  locations: { entities: [] },
  things: { entities: [] },
  relations: { relations: [] },
  timeline: { events: [] },
  threads: { threads: [], seeds: [] },
  world: { entries: [] },
  knowledge: { items: [] },
};

function purgeMessage(def: { id: string; label: string }): string {
  const bits = [tr("ui.tabs.codexTab.bits.memoriaWillDeleteEveryRecordInFor", { label: def.label })];
  if (def.id === "characters" || def.id === "locations" || def.id === "things") {
    bits.push(tr("ui.tabs.codexTab.purgeMessage.referencesToThemInOtherRecordsBecome"));
  }
  if (def.id === "threads") bits.push(tr("ui.tabs.codexTab.purgeMessage.theResolvedThreadArchiveClearsToo"));
  bits.push(tr("ui.tabs.codexTab.purgeMessage.thisCannotBeUndone"));
  return bits.join(" ");
}

function tileCount(parsed: ParsedCodex, id: string): number {
  switch (id) {
    case "characters": return parsed.characters.length;
    case "locations": return parsed.locations.length;
    case "things": return parsed.things.length;
    case "relations": return parsed.relations.length;
    case "timeline": return parsed.events.length;
    case "threads": return parsed.threads.length;
    case "lore": return parsed.world.length;
    case "secrets": return parsed.knowledge.length;
    default: return 0;
  }
}

function tileState(state: FrontendState, files: CodexFileKey[]): FileState {
  const states = files.map((f) => {
    const s = state.codexFileStates?.[f];
    return fileStateChanges.value(state.activeChatId!, f, s === "noInject" || s === "frozen" ? s : "on");
  });
  if (states.includes("on")) return "on";
  if (states.includes("noInject")) return "noInject";
  return "frozen";
}

const TILE_STATE_LABEL: Record<FileState, string> = {
  on: tr("ui.tabs.codexTab.tileStateLabel.injectedUpdated"),
  noInject: tr("ui.tabs.codexTab.tileStateLabel.notInjectedStillUpdated"),
  frozen: tr("ui.tabs.codexTab.tileStateLabel.frozenNoUpdates"),
};

export function renderOverview(
  host: HTMLElement,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
  parsed: ParsedCodex | null,
): void {
  const chatId = state.activeChatId!;
  const profile = { ...state.activeProfile, codexEnabled: memoryScope(state.settings, state.activeChatId ?? "", state.activeCharacterId).codex };
  const sec = section(tr("ui.tabs.codexTab.sec.codex"));

  const bits: string[] = [];
  bits.push(state.codexExists ? tr("ui.tabs.codexTab.renderOverview.codexOnFile") : tr("ui.tabs.codexTab.renderOverview.noCodexYet"));
  bits.push(state.codexStatusUnavailable ? tr("updates.unavailable") : tr("ui.tabs.codexTab.renderOverview.messageUnindexed", { codexBacklog: state.codexBacklog }));
  if (state.codexReplayPaused) bits.push(tr("updates.replay"));
  if (state.codexLastRunAt) bits.push(tr("ui.tabs.codexTab.renderOverview.updated", { codexLastRunAt: relativeTime(state.codexLastRunAt) }));
  sec.body.appendChild(lessonMark(textNode(bits.join(" · "), "lmb-help"), "codex.status"));

  if (state.codexEditVersion && profile.codexEnabled) {
    const version = state.codexEditVersion;
    sec.body.appendChild(makeButton(tr("updates.keep"), async () => {
      if (await confirmDelete(ctx, tr("updates.keep"), tr("updates.keepConfirm"), tr("updates.keep"))) {
        send({ type: "codex_accept_edits", chatId, version });
      }
    }, { small: true, disabled: state.busy.length > 0 }));
  }
  if (!profile.codexEnabled) {
    sec.body.appendChild(textNode(tr("ui.tabs.codexTab.renderOverview.theCodexAgentIsOffForThis"), "lmb-empty"));
  }

  const busy = state.busy.some((b) => b.kind === "codex" && b.chatId === chatId);
  if (busy) {
    const row = document.createElement("div");
    row.className = "lmb-busy";
    const dot = document.createElement("div");
    dot.className = "lmb-busy-dot";
    row.append(dot, document.createTextNode(tr("ui.tabs.codexTab.renderOverview.memoriaIsWorkingOnTheCodexWatch")));
    sec.body.appendChild(row);
  }

  // Before the first run the tiles render zeroed instead of vanishing: the
  // per-file switches persist in the cursor, so a record can be frozen ahead
  // of time and never costs a single pass.
  const shownParsed = parsed ?? (!state.codexExists ? emptyParsedCodex() : null);
  if (shownParsed) {
    if (shownParsed.broken.length > 0) {
      sec.body.appendChild(textNode(
        tr("ui.tabs.codexTab.renderOverview.unreadableOnDiskRebuildCodexRegeneratesThem", { join: shownParsed.broken.join(", ") }),
        "lmb-help",
      ));
    }
    const tiles = document.createElement("div");
    tiles.className = "lmb-tiles";
    lessonMark(tiles, "codex.tiles");
    for (const def of CODEX_TILES) {
      tiles.appendChild(renderCodexTile(def, shownParsed, state, ctx, send, busy));
    }
    sec.body.appendChild(tiles);
    if (!state.codexExists) {
      sec.body.appendChild(textNode(
        tr("ui.tabs.codexTab.renderOverview.noCodexYet2"),
        "lmb-help",
      ));
    }
    if ((state.codexRefreshPending?.length ?? 0) + (state.codexStaleFiles?.length ?? 0) > 0) {
      sec.body.appendChild(makeButton(tr("ui.tabs.codexTab.renderOverview.clearStaleTags"), () => send({ type: "codex_clear_stale", chatId }), {
        small: true, disabled: busy,
        title: tr("ui.tabs.codexTab.renderOverview.acceptTheCurrentRecordsAsUpTo"),
      }));
    }
    const pending = state.codexRefreshPending ?? [];
    if (pending.length > 0) {
      const banner = document.createElement("div");
      banner.className = "lmb-actions";
      banner.append(
        textNode(
          tr("ui.tabs.codexTab.renderOverview.recordMissedUpdatesWhileFrozen", { length: pending.length }),
          "lmb-help",
        ),
        makeButton(tr("ui.tabs.codexTab.renderOverview.catchUp1Pass"), () => send({ type: "codex_refresh", chatId }), {
          primary: true,
          small: true,
          disabled: busy || !state.settings.enabled || !profile.codexEnabled,
          title: tr("ui.tabs.codexTab.renderOverview.onePassRebuildsJustTheReEnabled"),
        }),
        makeButton(tr("ui.tabs.codexTab.renderOverview.rebuildInstead"), async () => {
          const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.rebuildTheCodex"), tr("ui.tabs.codexTab.ok.memoriaWillEraseTheCodexAnd"));
          if (ok) requestCodexRebuild(state, chatId, send);
        }, {
          small: true,
          disabled: busy || !state.settings.enabled || !profile.codexEnabled,
          title: tr("ui.tabs.codexTab.renderOverview.wipeEverythingAndRegenerateFromTheStart"),
        }),
      );
      sec.body.appendChild(banner);
    }
    sec.body.appendChild(textNode(
      tr("ui.tabs.codexTab.renderOverview.clickARecordCardToCycleIt"),
      "lmb-help",
    ));
    sec.body.appendChild(textNode(
      tr("ui.tabs.codexTab.renderOverview.shorterAndSimplerChatsOftenRunBetter"),
      "lmb-help",
    ));
  }

  const row = document.createElement("div");
  row.className = "lmb-actions";
  lessonMark(row, "codex.actions");
  row.append(
    lessonMark(makeButton(tr("ui.tabs.codexTab.renderOverview.updateNow"), () => requestCodexUpdate(state, chatId, send), {
      primary: true,
      disabled: busy || !state.settings.enabled || !profile.codexEnabled,
      title: tr("ui.tabs.codexTab.renderOverview.consumeEverythingUpToTheNewestMessage"),
    }), "codex.actions.update"),
    busy
      ? makeButton(tr("ui.tabs.codexTab.renderOverview.cancel"), () => send({ type: "abort_busy", chatId, kind: "codex" }), {
          danger: true,
          title: tr("ui.tabs.codexTab.renderOverview.abortTheCodexTaskInFlight"),
        })
      : makeButton(tr("ui.tabs.codexTab.renderOverview.tidyUp"), () => requestCodexTidy(state, chatId, send), {
          disabled: !state.settings.enabled || !profile.codexEnabled || !state.codexExists,
          title: tr("ui.tabs.codexTab.renderOverview.chooseATargetSizeThenCompactUp"),
        }),
    makeButton(
      state.codexUndoAt ? tr("ui.tabs.codexTab.renderOverview.undo", { codexUndoReasonUpdate: state.codexUndoReason ?? "update" }) : tr("ui.tabs.codexTab.renderOverview.undo2"),
      async () => {
        const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.undoTheLastCodexChange"), tr("ui.tabs.codexTab.ok.memoriaWillRollTheCodexBackTo", { codexUndoReasonUpdate: state.codexUndoReason ?? "update", codexUndoAt: relativeTime(state.codexUndoAt!) }));
        if (ok) send({ type: "codex_undo", chatId });
      },
      {
        disabled: busy || !state.codexUndoAt,
        title: state.codexUndoAt
          ? tr("ui.tabs.codexTab.renderOverview.rollBackToTheSnapshotTakenBefore")
          : tr("ui.tabs.codexTab.renderOverview.nothingToUndoYetMemoriaSnapshotsThe"),
      },
    ),
  );
  sec.body.appendChild(row);
  host.appendChild(sec.wrap);
}

/** Rebuild, wipe, and file transfer, plus the continuity picker. Kept off the
 * Overview so the everyday row stays down to Update, Tidy, and Undo. */
export function renderManage(
  host: HTMLElement,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
): void {
  const chatId = state.activeChatId!;
  const profile = { ...state.activeProfile, codexEnabled: memoryScope(state.settings, state.activeChatId ?? "", state.activeCharacterId).codex };
  const busy = state.busy.some((b) => b.kind === "codex" && b.chatId === chatId);
  const sources = state.codexSources;

  const repair = section(tr("codexRepair.title"));
  repair.body.appendChild(textNode(tr("codexRepair.help"), "lmb-help"));
  repair.body.appendChild(makeButton(tr("codexRepair.action"), () => send({ type: "codex_repair_references", chatId }), {
    disabled: busy || !state.codexExists,
  }));
  host.appendChild(repair.wrap);
  const lorebook = section(tr("codexLorebook.title"));
  lorebook.body.appendChild(textNode(tr("codexLorebook.help"), "lmb-help"));
  host.appendChild(lorebook.wrap);

  const known = sources.some((s) => s.chatId === local.codexSourceId);
  if (!known) local.codexSourceId = "";

  renderContinuitySection(host, ctx, {
    emptyText: tr("ui.tabs.codexTab.renderManage.noOtherChatHasACodexTo"),
    inherited: state.codexRootOrigin
      ? {
          text: tr("ui.tabs.codexTab.renderManage.carriedOverFromMemoriaIndexesThisChat", { codexRootOriginName: state.codexRootOriginName }),
          detach: {
            label: tr("ui.tabs.codexTab.renderManage.detachCodex"),
            title: tr("ui.tabs.codexTab.renderManage.eraseTheCarriedOverCodexFromThis"),
            confirmTitle: tr("ui.tabs.codexTab.renderManage.detachTheCarriedOverCodex"),
            confirmBody: tr("ui.tabs.codexTab.renderManage.codexRecordsMergeAsMemoriaWorksSo"),
            run: () => send({ type: "codex_reset", chatId }),
          },
        }
      : null,
    picker: !state.codexExists && sources.length > 0
      ? {
          help: tr("ui.tabs.codexTab.renderManage.continuingAnEarlierChatCarryItsStory"),
          ariaLabel: tr("ui.tabs.codexTab.renderManage.sourceChatToCarryTheCodexFrom"),
          placeholder: tr("ui.tabs.codexTab.renderManage.pickASourceChat"),
          options: sources.map((s) => ({ chatId: s.chatId, chatName: s.chatName })),
          selectedId: local.codexSourceId ?? "",
          onSelect: (v) => { local.codexSourceId = v; },
          action: {
            label: tr("ui.tabs.codexTab.renderManage.carryCodexOver"),
            title: tr("ui.tabs.codexTab.renderManage.copyAnotherChatSCodexIntoThis"),
            primary: true,
            confirm: {
              title: tr("ui.tabs.codexTab.renderManage.carryTheCodexOver"),
              body: tr("ui.tabs.codexTab.renderManage.memoriaWillCopyTheChosenChatS"),
            },
            run: (sourceChatId) => send({ type: "codex_adopt", chatId, sourceChatId }),
          },
        }
      : null,
  });

  const files = section(tr("ui.tabs.codexTab.files.codexFiles"));
  files.body.appendChild(textNode(
    tr("ui.tabs.codexTab.renderManage.exportWritesEveryCodexFileAndIts"),
    "lmb-help",
  ));
  const fileRow = document.createElement("div");
  fileRow.className = "lmb-actions";
  fileRow.append(
    makeButton(tr("ui.tabs.codexTab.renderManage.export"), () => send({ type: "codex_backup", chatId }), {
      disabled: busy || !state.codexExists,
      title: tr("ui.tabs.codexTab.renderManage.downloadEveryCodexFilePlusItsInject"),
    }),
    makeButton(tr("ui.tabs.codexTab.renderManage.import"), async () => {
      const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.importACodexFile"), tr("ui.tabs.codexTab.ok.memoriaWillReplaceEveryCodexFileIn"));
      if (ok) restoreBackup(ctx, chatId, send);
    }, { disabled: busy, title: tr("ui.tabs.codexTab.renderManage.replaceThisChatSCodexFromAn") }),
  );
  files.body.appendChild(fileRow);
  host.appendChild(files.wrap);

  const danger = section(tr("ui.tabs.codexTab.danger.startOver"));
  danger.body.appendChild(textNode(
    tr("ui.tabs.codexTab.renderManage.rebuildReReadsTheWholeChatFrom"),
    "lmb-help",
  ));
  const dangerRow = document.createElement("div");
  dangerRow.className = "lmb-actions";
  lessonMark(dangerRow, "codex.manage.startover");
  dangerRow.append(
    makeButton(tr("ui.tabs.codexTab.renderManage.rebuildCodex"), async () => {
      const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.rebuildTheCodex"), tr("ui.tabs.codexTab.ok.memoriaWillEraseTheCodexAnd"));
      if (ok) requestCodexRebuild(state, chatId, send);
    }, {
      disabled: busy || !state.settings.enabled || !profile.codexEnabled,
      title: tr("ui.tabs.codexTab.renderManage.wipeAndRegenerateTheWholeCodex"),
    }),
    makeButton(tr("ui.tabs.codexTab.renderManage.wipeCodex"), async () => {
      const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.wipeTheCodex"), tr("ui.tabs.codexTab.ok.memoriaWillEraseEveryCodexRecordFor"));
      if (ok) send({ type: "codex_reset", chatId });
    }, { danger: true, disabled: busy || !state.codexExists }),
  );
  danger.body.appendChild(dangerRow);
  host.appendChild(danger.wrap);
}

function restoreBackup(
  ctx: SpindleFrontendContext,
  chatId: string,
  send: (msg: FrontendToBackend) => void,
): void {
  ctx.uploads.pickFile({ accept: [".json", "application/json"], maxSizeBytes: 20_000_000 })
    .then((files) => {
      if (!files.length) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(files[0]!.bytes));
      } catch (err) {
        console.warn("[LumiBooks] codex backup parse failed", err);
        showToast("error", tr("ui.tabs.codexTab.restoreBackup.memoriaCouldnTReadThatBackupFile"));
        return;
      }
      send({ type: "codex_restore", chatId, raw: parsed });
    })
    .catch((err) => {
      console.warn("[LumiBooks] codex backup picker failed", err);
    });
}

/** Backup content arrives from the backend so it reflects disk, not the tab cache. */
export function downloadCodexBackup(filename: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderCodexTile(
  def: { id: string; label: string; files: CodexFileKey[] },
  parsed: ParsedCodex,
  state: FrontendState,
  ctx: SpindleFrontendContext,
  send: (msg: FrontendToBackend) => void,
  busy: boolean,
): HTMLElement {
  const chatId = state.activeChatId!;
  let st = tileState(state, def.files);
  const stale = def.files.some((f) => state.codexStaleFiles?.includes(f));
  const needsCatchup = def.files.some((f) => state.codexRefreshPending?.includes(f));
  const locked = state.settings.cacheFriendly && def.files.some(cacheFriendlyFileLocked);
  // Rendered-injection pricing from the backend; raw JSON length (with its
  // syntax overhead) only as a version-skew fallback.
  const tokens = state.codexFileTokens
    ? def.files.reduce((acc, f) => acc + (state.codexFileTokens[f] ?? 0), 0)
    : def.files.reduce((acc, f) => acc + Math.ceil((cache.files?.[f]?.length ?? 0) / 4), 0);

  const tile = document.createElement("div");
  tile.className = `lmb-tile lmb-codex-tile ${locked ? "locked" : `${st}${stale || needsCatchup ? " stale" : ""}`}`;
  lessonMark(tile, `codex.tile.${def.id}`);
  tile.title = tr("ui.tabs.codexTab.renderCodexTile.clickToCycle", { tileStateLabelSt: TILE_STATE_LABEL[st], choice: (stale) ? "yes" : "no", choice2: (needsCatchup) ? "yes" : "no" });

  const v = document.createElement("div");
  v.className = "lmb-tile-value";
  v.textContent = String(tileCount(parsed, def.id));
  const l = document.createElement("div");
  l.className = "lmb-tile-label";
  l.textContent = def.label;
  const s = document.createElement("div");
  s.className = "lmb-tile-sub";
  s.textContent = state.codexTokensError
    ? tr("ui.tabs.codexTab.renderCodexTile.tokensUnavailable")
    : tr("ui.tabs.codexTab.renderCodexTile.tokens", { choice: (state.codexTokensApproximate) ? "yes" : "no", formatTokens: formatTokens(tokens) });
  if (state.codexTokensError) s.title = tr("ui.tabs.codexTab.renderCodexTile.tokensFailed", { error: state.codexTokensError });
  const stateLine = document.createElement("div");
  stateLine.className = "lmb-tile-state";
  stateLine.textContent = `${TILE_STATE_LABEL[st]}${stale ? tr("ui.tabs.codexTab.renderCodexTile.stale") : ""}${needsCatchup ? tr("ui.tabs.codexTab.renderCodexTile.needsCatchUp") : ""}`;
  tile.append(v, l, s, stateLine);

  const tools = document.createElement("div");
  tools.className = "lmb-tile-tools";
  const tidyBtn = makeButton(busy ? tr("ui.tabs.codexTab.tidyBtn.cancel") : tr("ui.tabs.codexTab.tidyBtn.tidy"), () => {
    if (busy) send({ type: "abort_busy", chatId, kind: "codex" });
    else requestCodexTidy(state, chatId, send, def.files);
  }, {
    small: true,
    disabled: !busy && (st === "frozen" || !state.settings.enabled || !memoryScope(state.settings, state.activeChatId ?? "", state.activeCharacterId).codex || !state.codexExists),
    title: busy ? tr("ui.tabs.codexTab.tidyBtn.abortTheCodexTaskInFlight") : tr("ui.tabs.codexTab.tidyBtn.chooseATargetSizeForThisRecord"),
  });
  tidyBtn.addEventListener("click", (e) => e.stopPropagation());
  tools.appendChild(tidyBtn);
  const rebuildBtn = makeButton(tr("ui.tabs.codexTab.rebuildBtn.rebuild"), () => {
    void (async () => {
      const ok = await confirmDelete(
        ctx,
        tr("ui.tabs.codexTab.ok.rebuildThisRecord"),
        tr("ui.tabs.codexTab.ok.memoriaWillRegenerateEveryRecordInFrom", { label: def.label }),
      );
      if (ok) send({ type: "codex_rebuild_files", chatId, files: def.files });
    })();
  }, {
    small: true,
    disabled: busy || st === "frozen" || !state.codexExists || !state.settings.enabled || !memoryScope(state.settings, state.activeChatId ?? "", state.activeCharacterId).codex,
    title: tr("ui.tabs.codexTab.rebuildBtn.regenerateJustThisCategoryFromTheWhole"),
  });
  rebuildBtn.addEventListener("click", (e) => e.stopPropagation());
  tools.appendChild(rebuildBtn);
  const purgeBtn = makeButton(tr("ui.tabs.codexTab.purgeBtn.purge"), () => {
    void (async () => {
      const ok = await confirmDelete(ctx, tr("ui.tabs.codexTab.ok.purgeThisRecord"), purgeMessage(def));
      if (!ok) return;
      sendCodexWrite(def.files[0]!, PURGE_SCAFFOLD[def.files[0]!], state, send);
    })();
  }, {
    small: true,
    danger: true,
    disabled: busy || st === "frozen" || !state.codexExists || tileCount(parsed, def.id) === 0,
    title: tr("ui.tabs.codexTab.purgeBtn.deleteEveryRecordInThisCategoryAt"),
  });
  purgeBtn.addEventListener("click", (e) => e.stopPropagation());
  tools.appendChild(purgeBtn);
  tile.appendChild(tools);

  const disabledText = tr("ui.tabs.codexTab.cacheFriendlyDisabled");
  if (locked) {
    tile.title = disabledText;
    stateLine.textContent = disabledText;
    tools.remove();
  }
  tile.addEventListener("click", () => {
    if (locked) {
      showLockTip(tile, disabledText);
      return;
    }
    cycleTileState(def, st, state, send);
    st = tileState(state, def.files);
    tile.classList.remove("on", "noInject", "frozen");
    tile.classList.add(st);
    tile.title = tr("ui.tabs.codexTab.renderCodexTile.clickToCycle2", { tileStateLabelSt: TILE_STATE_LABEL[st] });
    stateLine.textContent = `${TILE_STATE_LABEL[st]}${stale ? tr("ui.tabs.codexTab.renderCodexTile.stale") : ""}${needsCatchup ? tr("ui.tabs.codexTab.renderCodexTile.needsCatchUp") : ""}`;
    tidyBtn.disabled = !busy && (st === "frozen" || !state.settings.enabled || !memoryScope(state.settings, state.activeChatId ?? "", state.activeCharacterId).codex || !state.codexExists);
    rebuildBtn.disabled = busy || st === "frozen" || !state.codexExists || !state.settings.enabled || !memoryScope(state.settings, state.activeChatId ?? "", state.activeCharacterId).codex;
    purgeBtn.disabled = busy || st === "frozen" || !state.codexExists || tileCount(parsed, def.id) === 0;
  });
  return tile;
}

/** on -> noInject -> frozen -> on. Re-enabling a stale record is instant;
 * the backend flags it for the one-pass catch-up and the banner offers it. */
function cycleTileState(
  def: { files: CodexFileKey[] },
  st: FileState,
  state: FrontendState,
  send: (msg: FrontendToBackend) => void,
): void {
  const chatId = state.activeChatId!;
  const next: FileState = st === "on" ? "noInject" : st === "noInject" ? "frozen" : "on";
  for (const f of def.files) fileStateChanges.change(chatId, f, st, next, send);
}
