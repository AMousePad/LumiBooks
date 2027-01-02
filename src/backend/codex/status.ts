import { t as tr } from "../../i18n";
import { approximateTokensFromChars } from "../../shared/numbers";
import { type LMBProfile, promptRoleFor } from "../../shared/profile";
import { type LMBSettings } from "../../shared/settings";
import type { ChatMessage } from "../rules/messages";
import { describeError, warn } from "../host/runtime";
import { buildCodexSamplerParameters, type DryRunAssembly, resolveMacrosWithDiagnostics } from "../shelf/summarizer";
import { CodexContextError, codexMaxInputTokens, resolveCodexConnection } from "./agent";
import { activatedLoreText, effectiveLoreLimitTokens, LORE_OMITTED_MARKER, storySoFarText } from "./context";
import { editedHistory, needsReplayReview, planRun } from "./plan";
import { buildCodexSystemPrompt, buildCodexUserMessage, type CodexRunNotes, frozenCodexFiles, makeCodexPromptCtx } from "./prompt";
import { CODEX_FILE_KEYS } from "./schema";
import { codexExists, type CodexFileState, codexPresence, loadCodex, loadCursor } from "./store";
import { measureCodexFullness } from "./tokens";
import { nonEmpty, takeWindow, windowReached } from "./window";

export interface CodexStatus {
  exists: boolean;
  backlog: number;
  lastRunAt: number | null;
  /** Estimated slow-mode passes the current backlog would take. */
  backlogPasses: number;
  replayPaused?: boolean;
  editVersion?: string;
  unavailable?: boolean;
}

export async function getCodexStatus(chatId: string, userId: string, profile: LMBProfile): Promise<CodexStatus> {
  const exists = (await codexPresence(chatId, userId)) === "present";
  if (!profile.codexEnabled && !exists) return { exists: false, backlog: 0, lastRunAt: null, backlogPasses: 0 };
  try {
    // The dashboard and catch-up picker describe a manual update, which ignores lag.
    const plan = await planRun(chatId, userId, profile.codexLagUnit, 0);
    let backlogPasses = 0;
    let rest = plan.compressible;
    while (rest.length > 0 && backlogPasses < 99) {
      const w = takeWindow(rest, profile.codexWindowUnit, profile.codexWindowValue, profile.codexTokenBreakpoint);
      if (w.length === 0) break;
      rest = rest.slice(w.length);
      backlogPasses++;
    }
    const replayPaused = needsReplayReview(plan, profile);
    const editVersion = replayPaused ? editedHistory(await loadCursor(chatId, userId), plan.messages)?.version : undefined;
    return { exists, replayPaused, editVersion, backlog: plan.compressible.length, lastRunAt: plan.cursor.lastRunAt, backlogPasses };
  } catch (err) {
    warn(`codex status failed: ${describeError(err)}`);
    return { exists, unavailable: true, backlog: 0, lastRunAt: null, backlogPasses: 0 };
  }
}

/** Newest window-sized tail, for a dry run on a fully consumed chat. */
function previewTail(messages: ChatMessage[], profile: LMBProfile): ChatMessage[] {
  if (profile.codexWindowUnit === "messages") return messages.slice(-Math.max(1, profile.codexWindowValue));
  const out: ChatMessage[] = [];
  let acc = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    out.unshift(messages[i]!);
    acc += approximateTokensFromChars((messages[i]!.content || "").length);
    if (acc >= profile.codexWindowValue) break;
  }
  return out;
}

/**
 * Assemble exactly what the next codex run would send (system and user
 * message, host macros resolved, frozen files omitted) without calling the
 * model. Mirrors runChunk's assembly step for step.
 */
export async function dryRunCodex(
  chatId: string,
  profile: LMBProfile,
  settings: LMBSettings,
  userId: string,
): Promise<DryRunAssembly> {
  const conn = await resolveCodexConnection(profile, userId);
  const diagnostics: Array<{ message: string }> = [];
  let plan = await planRun(chatId, userId, profile.codexLagUnit, profile.codexLagValue);
  let chunk: ChatMessage[];
  if (plan.compressible.length > 0) {
    chunk = takeWindow(plan.compressible, profile.codexWindowUnit, profile.codexWindowValue, profile.codexTokenBreakpoint);
    if (!windowReached(plan.compressible, profile)) {
      diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.theWindowHasNotFilledYetAutomation") });
    }
  } else {
    const eager = await planRun(chatId, userId, profile.codexLagUnit, 0);
    if (eager.compressible.length > 0) {
      plan = eager;
      chunk = takeWindow(eager.compressible, profile.codexWindowUnit, profile.codexWindowValue, profile.codexTokenBreakpoint);
      diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.theLagReserveStillHoldsTheseTurns") });
    } else {
      const eligible = plan.messages.filter(nonEmpty);
      if (eligible.length === 0) throw new Error(tr("backend.codex.index.dryRunCodex.chatHasNoMessages"));
      chunk = previewTail(eligible, profile);
      diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.theCodexHasReadEverythingSoThis") });
    }
  }
  if (chunk.length === 0) throw new Error(tr("backend.codex.index.dryRunCodex.noConsumableWindowSendAMessageAnd"));

  const prevMode = plan.cursor.relationsTableMode;
  const diskMode = prevMode ?? profile.codexRelationsTable;
  const { bundle, problems } = await loadCodex(chatId, userId, { relationsTable: diskMode });
  const frozenFiles = frozenCodexFiles(plan.cursor.fileStates);
  if (frozenFiles.size === CODEX_FILE_KEYS.length) {
    throw new Error(tr("backend.codex.index.dryRunCodex.everyCodexRecordIsFrozenUnfreezeOne"));
  }
  const fullness = await measureCodexFullness(bundle, userId, plan.cursor.fileStates, profile.codexTokenLimits);
  const notes: CodexRunNotes = {
    reconcile: plan.reconcile,
    migrateToTable: prevMode === false && profile.codexRelationsTable,
    migrateToInline: prevMode === true && !profile.codexRelationsTable,
    loadProblems: problems.map((p) => `${p.file}.json`),
  };
  const promptCtx = { ...makeCodexPromptCtx(profile, settings.customPresets, frozenFiles), fullness };

  const posById = new Map(plan.messages.map((m, i) => [m.id, i] as const));
  const firstIdx = posById.get(chunk[0]!.id) ?? 0;
  const lastIdx = posById.get(chunk[chunk.length - 1]!.id) ?? firstIdx;
  const chunkLabel = tr("backend.codex.index.chunkLabel.messagesOf", { firstIdx1: firstIdx + 1, lastIdx1: lastIdx + 1, length: plan.messages.length });
  const lore = await activatedLoreText(chatId, userId, effectiveLoreLimitTokens(profile));
  const storySoFar = await storySoFarText(chatId, userId, profile, firstIdx, posById);

  const system = await resolveMacrosWithDiagnostics(buildCodexSystemPrompt(promptCtx), chatId, userId, diagnostics);
  const user = buildCodexUserMessage(
    promptCtx, bundle, plan.messages.slice(firstIdx, lastIdx + 1), chunkLabel, firstIdx, notes, lore, storySoFar,
  );

  const preset = settings.customPresets.find((p) => p.category === "codex" && p.key === profile.codexPresetKey);
  const overrideCount = preset?.templates ? Object.keys(preset.templates).length : 0;
  diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.connection", { name: conn.name, provider: conn.provider, model: conn.model }) });
  diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.transport", { choice: (promptCtx.useTools) ? "yes" : "no" }) });
  diagnostics.push({
    message: tr("backend.codex.index.dryRunCodex.updateDeliveryAndEveryRecordMustBe", { choice: (promptCtx.sequential) ? "yes" : "no", length: [...promptCtx.activeFiles].length }),
  });
  diagnostics.push({
    message: tr("backend.codex.index.dryRunCodex.preset", { choice: (preset) ? "yes" : "no", displayName: (preset) ? (preset.displayName) : "", choice2: (overrideCount) ? "yes" : "no", value: (overrideCount) ? (overrideCount) : "", value2: (overrideCount) ? (overrideCount) : 0 }),
  });
  diagnostics.push({
    message: tr("backend.codex.index.dryRunCodex.relationsMode", { choice: (profile.codexRelationsTable) ? "yes" : "no", choice2: (notes.migrateToTable || notes.migrateToInline) ? "yes" : "no" }),
  });
  diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.activeFiles", { join: [...promptCtx.activeFiles].join(", ") }) });
  if (frozenFiles.size) diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.frozenOmittedFromThePromptEntirely", { join: [...frozenFiles].join(", ") }) });
  diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.chunkMessage", { chunkLabel: chunkLabel, length: chunk.length }) });
  if (plan.reconcile) diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.reconcilePendingTheStoryWasEditedBehind") });
  if (notes.loadProblems.length) diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.unreadableFilesShownEmpty", { join: notes.loadProblems.join(", ") }) });
  const lockedEntities: string[] = [];
  const fieldLocked: string[] = [];
  for (const key of ["characters", "locations", "things"] as const) {
    for (const e of bundle[key].entities) {
      if (e.locked === true) lockedEntities.push(e.id);
      if (Array.isArray(e.lockedFields) && e.lockedFields.length) fieldLocked.push(e.id);
    }
  }
  if (lockedEntities.length || fieldLocked.length) {
    diagnostics.push({
      message: tr("backend.codex.index.dryRunCodex.locksLockedEntitWithLockedFieldsMasked", { length: lockedEntities.length, length2: fieldLocked.length }),
    });
  }
  if (storySoFar) diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.storySoFarContextTokens", { length: approximateTokensFromChars(storySoFar.length) }) });
  if (lore) diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.activatedLoreReferenceTokens", { length: approximateTokensFromChars(lore.length) }) });
  if (lore?.includes(LORE_OMITTED_MARKER)) {
    diagnostics.push({
      message: tr("backend.codex.index.dryRunCodex.activatedLoreExceededTheLoreLimitTokens", { effectiveLoreLimitTokens: effectiveLoreLimitTokens(profile) }),
    });
  }
  diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.thoroughMode", { choice: (profile.codexThorough) ? "yes" : "no" }) });
  diagnostics.push({
    message: tr("backend.codex.index.dryRunCodex.promptSizeTokensSystemTokensUserCodex", { length: approximateTokensFromChars(system.length), length2: approximateTokensFromChars(user.length), codexMaxInputTokens: codexMaxInputTokens(profile) }),
  });
  const promptTokens = approximateTokensFromChars(system.length + user.length);
  if (promptTokens > codexMaxInputTokens(profile)) {
    diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.wouldFail", { message: new CodexContextError(promptTokens, codexMaxInputTokens(profile)).message }) });
  }
  diagnostics.push({ message: tr("backend.codex.index.dryRunCodex.samplerParametersBeingSentOnTheWire", { stringify: JSON.stringify(buildCodexSamplerParameters(profile)) }) });

  return {
    messages: [
      { role: promptRoleFor(profile, "codex"), content: system },
      { role: "user", content: user },
    ],
    diagnostics,
  };
}

/* --------------------------------------------------- file states + tidy */

export interface CodexPanelState {
  fileStates: Record<string, CodexFileState>;
  /** Frozen files that missed at least one run: re-enabling flags a catch-up. */
  staleFiles: string[];
  /** Re-enabled files awaiting the one-pass refresh. */
  refreshPending: string[];
}

export async function getCodexPanelState(chatId: string, userId: string): Promise<CodexPanelState> {
  const exists = await codexExists(chatId, userId);
  if (!exists) return { fileStates: {}, staleFiles: [], refreshPending: [] };
  const cursor = await loadCursor(chatId, userId);
  const staleFiles: string[] = [];
  for (const [file, st] of Object.entries(cursor.fileStates)) {
    if (st !== "frozen") continue;
    const at = cursor.frozenAtRuns[file];
    if (typeof at === "number" && cursor.runs > at) staleFiles.push(file);
  }
  return { fileStates: cursor.fileStates, staleFiles, refreshPending: cursor.refreshPending };
}
