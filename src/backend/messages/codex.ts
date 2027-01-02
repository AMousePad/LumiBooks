import { t as tr } from "../../i18n";
import { cacheFriendlyFileLocked } from "../../shared/codex-files";
import { normalizeProfile } from "../../shared/profile";
import { applyCodexBackup, buildCodexBackup, clearCodexUndo, parseCodexBackup, readCodexUndo, snapshotCodexForUndo } from "../codex/backup";
import { acceptHistoryEdits } from "../codex/plan";
import { dryRunCodex } from "../codex/status";
import { invalidateCodexInjectionCache, publishCodexPool } from "../codex/cache";
import { rebuildCodex, runCodexNow } from "../codex/run";
import { rebuildCodexFiles, refreshCodexFiles, runCodexTidy, setCodexFileState } from "../codex/upkeep";
import { repairCodexReferences, saveCodexEdit } from "../codex/repair";
import { checkIntegrity, CODEX_FILE_KEYS, isCodexFileKey, validateCodexFile } from "../codex/schema";
import { adoptCodexFrom, clearCodexStaleFlags, deleteCodex, loadCodex, loadCursor, saveCursor, withCursorLock } from "../codex/store";
import { syncCodexEntries, wipeCodexEntries } from "../codex/sync";
import { publishCodexWiped } from "../host/hooks";
import { notify } from "../host/notify";
import { codexGated, ensureLessons } from "../host/lessons";
import { confirmCodexFiles, sendCodexFiles } from "../panel/codex-files";
import { pushState } from "../panel/push";
import { describeError, send, warn } from "../host/runtime";
import { chatPolicy, chatScope } from "../chat/scope";
import { clearBusy, getBusy, setBusy } from "../shelf/busy";
import { shortErrorText } from "../shelf/feedback";
import { loadSettings } from "../host/storage";
import type { MessageHandlers } from "./types";

export const codexHandlers = {
  async dry_run_codex(msg, userId) {
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    try {
      const result = await dryRunCodex(msg.chatId, profile, cur, userId);
      send({ type: "dry_run_result", kind: "codex", messages: result.messages, diagnostics: result.diagnostics }, userId);
    } catch (err) {
      const text = describeError(err);
      warn(`dry_run_codex failed: ${text}`);
      await notify(userId, "error", tr("backend.index.messages.dryRunFailed", { text: text }));
    }
  },

  async codex_accept_edits(msg, userId) {
    if (!setBusy(userId, msg.chatId, "codex", tr("updates.keep"))) return;
    try { await acceptHistoryEdits(msg.chatId, userId, msg.version); }
    finally { clearBusy(userId, msg.chatId, "codex"); await pushState(userId, msg.chatId); }
  },

  async codex_update_now(msg, userId) {
    if (codexGated(await ensureLessons(userId))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
      return;
    }
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    if (!(await chatScope(userId, msg.chatId, cur)).codex) {
      await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
      return;
    }
    const scope = await chatScope(userId, msg.chatId, cur);
    await runCodexNow(msg.chatId, { ...profile, codexEnabled: true, autoCreate: profile.autoCreate && scope.books }, userId, msg.mode ?? "slow", cur);
    await pushState(userId, msg.chatId);
  },

  async codex_clear_stale(msg, userId) {
    if (!setBusy(userId, msg.chatId, "codex", tr("backend.index.messages.acceptingCurrentCodexRecords"))) return;
    try {
      await snapshotCodexForUndo(msg.chatId, userId, tr("backend.index.messages.clearStaleTags"));
      await clearCodexStaleFlags(msg.chatId, userId);
    } finally {
      clearBusy(userId, msg.chatId, "codex");
    }
    await pushState(userId, msg.chatId);
  },

  async codex_read(msg, userId) {
    confirmCodexFiles(userId, msg.have);
    await sendCodexFiles(userId, msg.chatId);
  },

  async codex_backup(msg, userId) {
    const backup = await buildCodexBackup(msg.chatId, userId);
    const stamp = new Date(backup.savedAt).toISOString().replace(/[:.]/g, "-").slice(0, 19);
    send({
      type: "codex_backup_data",
      chatId: msg.chatId,
      filename: `lumibooks-codex-${msg.chatId.slice(0, 8)}-${stamp}.json`,
      content: JSON.stringify(backup, null, 2),
    }, userId);
  },

  async codex_restore(msg, userId) {
    if (!setBusy(userId, msg.chatId, "codex", tr("backend.codex.index.drain.memoriaIsUpdatingTheCodex"))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexRestoreAgain"));
      return;
    }
    try {
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    const profileMode = profile ? profile.codexRelationsTable : true;
    const cursor = await loadCursor(msg.chatId, userId);
    const parsedBackup = parseCodexBackup(msg.raw, cursor.relationsTableMode ?? profileMode);
    if ("error" in parsedBackup) {
      await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTRestoreThatBackup", { error: parsedBackup.error }));
      return;
    }
    await applyCodexBackup(msg.chatId, userId, parsedBackup);
    invalidateCodexInjectionCache(msg.chatId);
    const restoredFiles = parsedBackup.values.map((v) => v.key);
    if (profile) await publishCodexPool(msg.chatId, userId, profile, restoredFiles, "edit");
    try {
      await syncCodexEntries(msg.chatId, userId, parsedBackup.relationsTableMode ?? profileMode);
    } catch (err) {
      warn(`codex_restore entry sync failed: ${describeError(err)}`);
      await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
    }
    await notify(userId, "success", tr("backend.index.messages.memoriaRestoredCodexFile", { length: restoredFiles.length }));
    await sendCodexFiles(userId, msg.chatId);
    } finally {
      clearBusy(userId, msg.chatId, "codex");
      await pushState(userId, msg.chatId);
    }
  },

  async codex_adopt(msg, userId) {
    if (!setBusy(userId, msg.chatId, "codex", tr("backend.codex.index.drain.memoriaIsUpdatingTheCodex"))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
      return;
    }
    try {
    const outcome = await adoptCodexFrom(msg.sourceChatId, msg.chatId, userId).catch((err) => {
      warn(`codex adopt failed: ${describeError(err)}`);
      return err instanceof Error ? err : new Error(String(err));
    });
    if (outcome instanceof Error) {
      await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTCarryThatCodexOver", { shortErrorText: shortErrorText(outcome) }));
      return;
    }
    if (outcome !== "ok") {
      const text = outcome === "has_own"
        ? tr("backend.index.text.thisChatAlreadyHasACodexWipe")
        : outcome === "no_source"
          ? tr("backend.index.text.thatChatHasNoCodexToCarry")
          : tr("backend.index.text.memoriaCanTCarryACodexOnto");
      await notify(userId, "warn", text);
      return;
    }
    invalidateCodexInjectionCache(msg.chatId);
    const adoptSettings = await loadSettings(userId);
    const adoptProfile = adoptSettings.profiles.find((p) => p.id === adoptSettings.activeProfileId);
    if (adoptProfile) await publishCodexPool(msg.chatId, userId, adoptProfile, [...CODEX_FILE_KEYS], "edit");
    try {
      await syncCodexEntries(msg.chatId, userId, adoptProfile?.codexRelationsTable);
    } catch (err) {
      warn(`codex_adopt entry sync failed: ${describeError(err)}`);
      await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
    }
    await notify(userId, "success", tr("backend.index.messages.memoriaCarriedTheCodexOverSheWill"));
    await sendCodexFiles(userId, msg.chatId);
    } finally {
      clearBusy(userId, msg.chatId, "codex");
      await pushState(userId, msg.chatId);
    }
  },

  async codex_undo(msg, userId) {
    if (!setBusy(userId, msg.chatId, "codex", tr("backend.codex.index.drain.memoriaIsUpdatingTheCodex"))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
      return;
    }
    try {
    const snap = await readCodexUndo(msg.chatId, userId);
    if (!snap) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaHasNoCodexSnapshotToUndo"));
      return;
    }
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    const profileMode = profile ? profile.codexRelationsTable : true;
    const parsedSnap = parseCodexBackup(snap, profileMode);
    if ("error" in parsedSnap) {
      await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTUndo", { error: parsedSnap.error }));
      return;
    }
    await applyCodexBackup(msg.chatId, userId, parsedSnap, snap.cursor);
    invalidateCodexInjectionCache(msg.chatId);
    // One undo per snapshot: keeping it would silently re-apply stale files.
    await clearCodexUndo(msg.chatId, userId);
    const undoneFiles = parsedSnap.values.map((v) => v.key);
    if (profile) await publishCodexPool(msg.chatId, userId, profile, undoneFiles, "edit");
    try {
      await syncCodexEntries(msg.chatId, userId, parsedSnap.relationsTableMode ?? profileMode);
    } catch (err) {
      warn(`codex_undo entry sync failed: ${describeError(err)}`);
      await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
    }
    await notify(userId, "success", tr("backend.index.messages.memoriaRolledTheCodexBack"));
    await sendCodexFiles(userId, msg.chatId);
    } finally {
      clearBusy(userId, msg.chatId, "codex");
      await pushState(userId, msg.chatId);
    }
  },

  async codex_write_file(msg, userId) {
    if (!isCodexFileKey(msg.file)) {
      send({ type: "error", text: tr("backend.index.messages.unknownCodexFile", { file: msg.file }) }, userId);
      return;
    }
    if (!setBusy(userId, msg.chatId, "codex", tr("codexRepair.saving"))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexSaveAgain"));
      return;
    }
    try {
      const cur = await loadSettings(userId);
      const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
      const profileMode = profile ? profile.codexRelationsTable : true;
      // Hand-saves validate against the DISK mode so the file stays
      // consistent with its siblings. Overwriting a non-null recorded mode
      // here would cancel a pending migration and brick the old-mode files.
      const cursor = await loadCursor(msg.chatId, userId);
      const relationsTable = cursor.relationsTableMode ?? profileMode;
      let parsed: unknown;
      try {
        parsed = JSON.parse(msg.content);
      } catch (err) {
        await notify(userId, "error", tr("backend.index.messages.thatIsNotValidJson", { describeError: describeError(err) }));
        return;
      }
      const result = validateCodexFile(msg.file, parsed, { relationsTable });
      if (!result.ok) {
        const extra = result.errors.length > 1 ? tr("backend.index.extra.more", { length1: result.errors.length - 1 }) : "";
        await notify(userId, "error", tr("backend.index.messages.validationFailed", { errors0: result.errors[0], extra: extra }));
        return;
      }
      const changedFiles = await saveCodexEdit(msg.chatId, userId, msg.file, result.value, relationsTable);
      invalidateCodexInjectionCache(msg.chatId);
      // A hand-seeded codex must count as existing: injection and status key
      // off the cursor.
      await withCursorLock(msg.chatId, userId, async () => {
        const cur = await loadCursor(msg.chatId, userId);
        if (cur.relationsTableMode === null) {
          cur.relationsTableMode = relationsTable;
          await saveCursor(msg.chatId, cur, userId);
        }
      });
      if (profile) await publishCodexPool(msg.chatId, userId, profile, changedFiles, "edit");
      try {
        await syncCodexEntries(msg.chatId, userId, relationsTable);
      } catch (err) {
        warn(`codex_write_file entry sync failed: ${describeError(err)}`);
        await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTSyncTheCodexTo", { shortErrorText: shortErrorText(err) }));
      }
      const { bundle, problems } = await loadCodex(msg.chatId, userId, { relationsTable });
      if (problems.length > 0) {
        // A dangling count computed against a bundle missing corrupt siblings
        // would blame references whose targets are fine on disk. Point at the
        // real culprit instead.
        const names = problems.map((p) => `${p.file}.json`).join(", ");
        await notify(userId, "warn", tr("backend.index.messages.savedButCouldNotBeReadSo", { names: names }));
      } else {
        const dangling = checkIntegrity(bundle);
        if (dangling.length > 0) {
          await notify(userId, "warn", tr("backend.index.messages.savedWithDanglingReferenceToFixIn", { length: dangling.length }));
        } else {
          await notify(userId, "success", tr("backend.index.messages.memoriaSavedJson", { file: msg.file }));
        }
      }
    } finally {
      invalidateCodexInjectionCache(msg.chatId);
      clearBusy(userId, msg.chatId, "codex");
    }
    await sendCodexFiles(userId, msg.chatId, { file: msg.file, seq: msg.seq });
    if ((await loadSettings(userId)).cacheFriendly) await notify(userId, "warn", tr("backend.cacheFriendly.handEditBreaksCache"));
    await pushState(userId, msg.chatId);
  },

  async codex_reset(msg, userId) {
    if (!setBusy(userId, msg.chatId, "codex", tr("backend.index.messages.memoriaIsClearingTheCodex"))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
      return;
    }
    try {
      await snapshotCodexForUndo(msg.chatId, userId, "wipe");
      const failed = await deleteCodex(msg.chatId, userId);
      invalidateCodexInjectionCache(msg.chatId);
      if (failed.length > 0) {
        await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTClearCodexFileTry", { length: failed.length }));
      } else {
        publishCodexWiped(msg.chatId, userId);
        let entriesCleared = true;
        try {
          await wipeCodexEntries(msg.chatId, userId);
        } catch (err) {
          entriesCleared = false;
          warn(`codex_reset entry wipe failed: ${describeError(err)}`);
          await notify(userId, "error", tr("backend.index.messages.memoriaCouldnTClearTheCodexLorebook", { shortErrorText: shortErrorText(err) }));
        }
        if (entriesCleared) {
          await notify(userId, "info", tr("backend.index.messages.memoriaClearedTheCodexForThisChat"));
        }
      }
    } finally {
      clearBusy(userId, msg.chatId, "codex");
    }
    // The codex tab caches file contents; without a fresh push it keeps
    // rendering the wiped records.
    await sendCodexFiles(userId, msg.chatId);
    await pushState(userId, msg.chatId);
  },

  async codex_rebuild(msg, userId) {
    if (codexGated(await ensureLessons(userId))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
      return;
    }
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    const scope = await chatScope(userId, msg.chatId, cur);
    if (!scope.codex) {
      await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
      return;
    }
    if (getBusy(userId).some((b) => b.kind === "codex" && b.chatId === msg.chatId)) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaIsUpdatingTheCodexAbortThat"));
      return;
    }
    await snapshotCodexForUndo(msg.chatId, userId, "rebuild");
    await rebuildCodex(msg.chatId, { ...profile, codexEnabled: true, autoCreate: profile.autoCreate && scope.books }, userId, msg.mode ?? "slow", cur);
    await sendCodexFiles(userId, msg.chatId);
    await pushState(userId, msg.chatId);
  },

  async codex_repair_references(msg, userId) {
    if (!setBusy(userId, msg.chatId, "codex", tr("codexRepair.busy"))) return;
    try {
      const settings = await loadSettings(userId);
      const profile = settings.profiles.find(p => p.id === settings.activeProfileId);
      if (!profile) return;
      const changed = await repairCodexReferences(msg.chatId, userId, profile.codexRelationsTable);
      if (changed.length) {
        invalidateCodexInjectionCache(msg.chatId);
        await publishCodexPool(msg.chatId, userId, profile, changed, "edit");
        await syncCodexEntries(msg.chatId, userId, profile.codexRelationsTable);
      }
      await notify(userId, "success", changed.length ? tr("codexRepair.success") : tr("codexRepair.noChanges"));
    } finally {
      invalidateCodexInjectionCache(msg.chatId);
      clearBusy(userId, msg.chatId, "codex");
      await sendCodexFiles(userId, msg.chatId);
      await pushState(userId, msg.chatId);
    }
  },

  async codex_tidy(msg, userId) {
    if (codexGated(await ensureLessons(userId))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
      return;
    }
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    if (!(await chatScope(userId, msg.chatId, cur)).codex) {
      await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
      return;
    }
    const files = Array.isArray(msg.files) ? msg.files.filter(isCodexFileKey) : undefined;
    await runCodexTidy(msg.chatId, profile, userId, files && files.length ? files : undefined, msg.target);
    await pushState(userId, msg.chatId);
  },

  async codex_rebuild_files(msg, userId) {
    if (codexGated(await ensureLessons(userId))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
      return;
    }
    const cur = await loadSettings(userId);
    const profile = cur.profiles.find((p) => p.id === cur.activeProfileId);
    if (!profile) return;
    if (!(await chatScope(userId, msg.chatId, cur)).codex) {
      await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
      return;
    }
    const files = Array.isArray(msg.files) ? msg.files.filter(isCodexFileKey) : [];
    if (files.length === 0) return;
    await rebuildCodexFiles(msg.chatId, profile, userId, files);
    await sendCodexFiles(userId, msg.chatId);
    await pushState(userId, msg.chatId);
  },

  async codex_refresh(msg, userId) {
    if (codexGated(await ensureLessons(userId))) {
      await notify(userId, "warn", tr("backend.index.messages.memoriaTeachesTheCodexBeforeSheOpens"));
      return;
    }
    const cur = await loadSettings(userId);
    const { profile } = await chatPolicy(userId, msg.chatId, cur);
    if (!profile) return;
    if (!profile.codexEnabled) {
      await notify(userId, "warn", tr("backend.index.messages.enableTheCodexInTuningFirst"));
      return;
    }
    await refreshCodexFiles(msg.chatId, profile, userId);
    await sendCodexFiles(userId, msg.chatId);
    await pushState(userId, msg.chatId);
  },

  async codex_set_file_state(msg, userId) {
    if (!isCodexFileKey(msg.file)) {
      send({ type: "error", text: tr("backend.index.messages.unknownCodexFile", { file: msg.file }) }, userId);
      return;
    }
    let profile: ReturnType<typeof normalizeProfile> = null;
    try {
      const cur = await loadSettings(userId);
      if (cur.cacheFriendly && cacheFriendlyFileLocked(msg.file)) {
        throw new Error(tr("backend.cacheFriendly.fileLocked"));
      }
      profile = cur.profiles.find((p) => p.id === cur.activeProfileId) ?? null;
      await setCodexFileState(msg.chatId, userId, msg.file, msg.state, profile?.codexRelationsTable);
    } catch (err) {
      if (msg.seq !== undefined) send({ type: "codex_file_state_saved", chatId: msg.chatId, file: msg.file, state: msg.state, seq: msg.seq, error: describeError(err) }, userId);
      throw err;
    }
    if (msg.seq !== undefined) send({ type: "codex_file_state_saved", chatId: msg.chatId, file: msg.file, state: msg.state, seq: msg.seq }, userId);
    if (profile) await publishCodexPool(msg.chatId, userId, profile, [msg.file], "states");
    await pushState(userId, msg.chatId);
  },
} satisfies Partial<MessageHandlers>;
