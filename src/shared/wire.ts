import type { SummaryKind, HigherTier, HigherTierSettings } from "./tiers";
import type { PromptRole, PresetCategory } from "./profile";
import type { CodexFileKey } from "./codex-files";
import type { CustomPreset, LMBProfile, SamplerSet } from "./profile";
import type { LMBSettings } from "./settings";
import type { LMBEntryMeta } from "./entry-meta";
import type { LessonAnswer, LessonCourseKey, LessonCourseState, LessonGrade, LessonsState } from "./lessons";

export interface ChapterView {
  entryId: string;
  comment: string;
  /** Missing until the panel asks for this entry with `load`. */
  content?: string;
  meta: Pick<LMBEntryMeta, "tier" | "title" | "shortComment" | "model" | "firstMsgIdx" | "lastMsgIdx" | "supersededByEntryId">;
  messageCount: number;
  active: boolean;
  contentTokens: number;
  sourceTokensInput: number;
  isRoot: boolean;
  isGhost: boolean;
}

export interface RootSourceOption {
  chatId: string;
  chatName: string;
  entryCount: number;
}

export interface ConnectionOption {
  id: string;
  name: string;
  provider: string;
  model: string;
  isDefault: boolean;
  hasApiKey: boolean;
}

export interface CoverageStats {
  totalMessages: number;
  coveredMessages: number;
  uncoveredMessages: number;
  approxUncoveredTokens: number;
  lagSatisfied: boolean;
  windowAvailable: boolean;
}

export interface BusyEntry {
  kind: SummaryKind | "codex";
  chatId: string;
  label: string;
  startedAt: number;
}

export interface FailureRecord {
  kind: SummaryKind;
  message: string;
  retriedTimes: number;
  phase?: "generation" | "save";
  at: number;
  sourceEntryIds?: string[];
  sourceMessageIds?: string[];
  replacesEntryId?: string;
}

export interface MessageStub {
  id: string;
  role: "system" | "user" | "assistant";
  preview: string;
  charCount: number;
  approxTokens: number;
  hidden: boolean;
  covered: boolean;
  staged: boolean;
  coveredByEntryId: string | null;
  indexInChat: number;
  excluded: boolean;
}

/** Which message rows the panel has: none, the ones not filed yet, or all of them. */
export type MessageRows = "none" | "open" | "all";

/** Neighbouring messages covered by the same entry, excluded, or not filed. `from` counts from the first message. */
export interface MessageRun {
  from: number;
  count: number;
  entryId: string | null;
  excluded: boolean;
  tokens: number;
}

export interface BuiltInPreset {
  key: string;
  displayName: string;
  prompt: string;
}

export interface RegexScriptOption {
  id: string;
  name: string;
}

export interface RegexScriptPage {
  scripts: RegexScriptOption[];
  offset: number;
  limit: number;
  total: number;
}

export type RegexScriptsResponse = { type: "regex_scripts_page"; requestId: string } &
  ({ page: RegexScriptPage } | { progress: { scanned: number; total: number } } | { error: string });

export interface PendingPreview {
  kind: SummaryKind;
  draftId: string;
  title: string;
  content: string;
  shortComment: string;
  /** Retrieval keywords from the model; accepting the preview must not
   * strip them off the saved entry. */
  keywords: string[];
  sourceMessageIds: string[];
  /** Ids of the tier below: chapter ids for an arc preview, arc ids for a volume preview. */
  sourceChapterEntryIds?: string[];
  model: string;
  connectionId: string;
  tokenCountInput: number;
  tokenCountOutput: number;
  firstMsgIdx?: number;
  lastMsgIdx?: number;
  presetKey: string;
  replacesEntryId?: string;
}

type Row = Record<string, unknown>;
export type StateList = "messages" | "messageRuns" | "chapters" | "arcs" | "volumes" | "higherBooks";

/** Replace `remove` rows at `at` with `insert`, then overwrite the rows in `update` by their new position. */
export interface RowPatch { at: number; remove: number; insert: Row[]; update: Array<[number, Row]> }
export interface StatePatch { set: Partial<FrontendState>; unset: string[]; rows: Partial<Record<StateList, RowPatch>> }

export interface FrontendState {
  userId?: string;
  lumiCacheAvailable: boolean;
  activeChatId: string | null;
  activeChatName: string | null;
  activeCharacterId: string | null;
  activeCharacterName: string | null;
  settings: LMBSettings;
  activeProfile: LMBProfile;
  chapters: ChapterView[];
  arcs: ChapterView[];
  volumes: ChapterView[];
  higherBooks: ChapterView[];
  bookId: string | null;
  bookName: string | null;
  connections: ConnectionOption[];
  resolvedSidecarConnectionId: string | null;
  coverage: CoverageStats;
  busy: BusyEntry[];
  lastFailure: FailureRecord | null;
  messages: MessageStub[];
  messageRows: MessageRows;
  messageRuns: MessageRun[];
  newestMessageId: string | null;
  customPresets: CustomPreset[];
  pendingPreviews: PendingPreview[];
  backlogChapters: number;
  backlogArcs: number;
  rootOrigin: string | null;
  rootOriginName: string | null;
  rootEntryCount: number;
  availableRoots: RootSourceOption[];
  codexExists: boolean;
  codexBacklog: number;
  codexReplayPaused?: boolean;
  codexEditVersion?: string;
  codexStatusUnavailable?: boolean;
  /** Estimated slow-mode passes the backlog would take at the current window. */
  codexBacklogPasses: number;
  codexLastRunAt: number | null;
  /** When the pre-run snapshot was taken, or null when there is nothing to undo. */
  codexUndoAt: number | null;
  /** What the snapshot was taken before ("tidy", "wipe", ...). */
  codexUndoReason: string | null;
  /** Other chats holding a codex this one could continue from. */
  codexSources: RootSourceOption[];
  /** Chat this codex was carried over from, mirroring rootOrigin for the shelf. */
  codexRootOrigin: string | null;
  codexRootOriginName: string | null;
  /** Tokens of enabled constant codex lorebook entries; the
   * keyword-retrieved records cost extra only when a scene activates them. */
  codexInjectedTokens: number;
  /** Per-file inject/update switches; absent key = "on". */
  codexFileStates: Record<string, "on" | "noInject" | "frozen">;
  /** Frozen files that missed at least one codex run since freezing. */
  codexStaleFiles: string[];
  /** Re-enabled files awaiting the one-pass catch-up refresh. */
  codexRefreshPending: string[];
  /** Tokenized saved prose per codex file, including non-injected files. */
  codexFileTokens: Record<string, number>;
  /** The host could not provide an exact tokenizer, or content was unreadable. */
  codexTokensApproximate: boolean;
  /** Why the token counts could not be read; the UI shows N/A instead of 0. */
  codexTokensError: string | null;
  /** boot changes when the backend restarts. */
  profileSaveAcks?: { boot: string; sessions: Record<string, number> };
  /** Bumped on every codex mutation; the Codex tab refetches file contents
   * when it moves past the revision its cache was filled from. */
  codexRevision: number;
  /** Lessons from Memoria progress, account-wide. */
  lessons: LessonsState;
}

/** Nested settings carry only the keys that changed; the backend merges them. */
export type ProfilePatch = Omit<Partial<LMBProfile>, "codexTokenLimits" | "higherTiers"> & {
  codexTokenLimits?: Partial<Record<CodexFileKey, number>>;
  higherTiers?: Partial<Record<HigherTier, Partial<HigherTierSettings>>>;
};

export type FrontendToBackend =
  | { type: "regex_scripts_page"; requestId: string; offset: number; query?: string; refresh?: boolean }
  | { type: "ui_diagnostics"; rows: import("./frontend-diagnostics").UiDiagnosticRow[] }
  | import("./prompt-breakdown").PromptBreakdownRequest
  | { type: "diagnostics_export"; chatId?: string | null }
  | { type: "diagnostics_clear"; chatId?: string | null }
  | { type: "ready"; chatId?: string | null }
  | { type: "refresh"; chatId?: string | null; have?: string }
  /** Asks for message rows or summary texts the overview leaves out. */
  | { type: "load"; chatId: string; messages?: MessageRows; entries?: string[] }
  | { type: "shelf_search"; chatId: string; requestId: string; query: string }
  | { type: "set_scope"; chatId: string; target: "chat" | "character"; mode: string }
  | { type: "save_settings"; patch: Partial<LMBSettings>; chatId?: string | null }
  | { type: "save_profile"; profile: ProfilePatch & { id: string }; chatId?: string | null; save?: { session: string; seq: number } }
  /** codex answers the prompt shown before the Codex course is done. */
  | { type: "cache_friendly_set"; enabled: boolean; chatId?: string | null; codex?: "off" | "force" }
  | { type: "save_samplers"; profileId: string; samplers: Partial<SamplerSet>; target?: "main" | "codex"; chatId?: string | null }
  | { type: "create_profile"; name: string; copyFromId?: string; chatId?: string | null }
  | { type: "delete_profile"; profileId: string; chatId?: string | null }
  | { type: "set_active_profile"; profileId: string; chatId?: string | null }
  | { type: "create_chapter"; chatId: string }
  | { type: "create_chapter_range"; chatId: string; messageIds: string[] }
  | { type: "create_all_chapters"; chatId: string }
  | { type: "create_arc"; chatId: string }
  | { type: "create_arc_from"; chatId: string; chapterEntryIds: string[] }
  | { type: "create_all_arcs"; chatId: string }
  | { type: "create_higher_from"; chatId: string; tier: HigherTier; entryIds: string[] }
  | { type: "create_higher_auto"; chatId: string; tier: HigherTier }
  | { type: "create_volume_from"; chatId: string; arcEntryIds: string[] }
  | { type: "retry_last_failure"; chatId: string }
  | { type: "delete_entry"; chatId: string; entryId: string }
  | { type: "promote_ghost"; chatId: string; entryId: string }
  | { type: "release_entry"; chatId: string; entryId: string }
  | { type: "regenerate_entry"; chatId: string; entryId: string }
  | { type: "update_entry"; chatId: string; entryId: string; patch: { content?: string; comment?: string } }
  | { type: "resync_hidden"; chatId: string }
  | { type: "resync_visibility"; chatId: string }
  | { type: "set_summary_activation"; mode: import("./activation").ActivationMode; chatId?: string | null }
  | { type: "abort_busy"; chatId: string; kind: SummaryKind | "codex" }
  | { type: "dry_run_chapter"; chatId: string }
  | { type: "dry_run_arc"; chatId: string }
  | { type: "dry_run_volume"; chatId: string; tier?: HigherTier }
  | { type: "dry_run_codex"; chatId: string }
  | { type: "ensure_book"; chatId: string }
  | { type: "import_preset"; raw: unknown; category: "chapter" | "arc"; chatId?: string | null }
  | { type: "save_custom_preset"; preset: CustomPreset; chatId?: string | null }
  | { type: "delete_custom_preset"; key: string; category: PresetCategory; chatId?: string | null }
  | { type: "accept_preview"; draftId: string; chatId: string }
  | { type: "discard_preview"; draftId: string; chatId: string }
  | { type: "edit_preview"; draftId: string; chatId: string; patch: { title?: string; content?: string } }
  | { type: "rebase_root"; chatId: string; sourceChatId: string }
  | { type: "rebuild_root"; chatId: string; sourceChatId: string }
  | { type: "detach_root"; chatId: string }
  | { type: "set_message_excluded"; chatId: string; messageIds: string[]; excluded: boolean }
  | { type: "codex_update_now"; chatId: string; mode?: "slow" | "fast" | "ultra" }
  | { type: "codex_read"; chatId: string; have?: string }
  | { type: "codex_write_file"; chatId: string; file: string; content: string; seq: number }
  | { type: "codex_reset"; chatId: string }
  | { type: "codex_rebuild"; chatId: string; mode?: "slow" | "fast" | "ultra" }
  | { type: "codex_tidy"; chatId: string; files?: string[]; target: import("./codex-tidy").CodexTidyTarget }
  | { type: "codex_repair_references"; chatId: string }
  | { type: "codex_rebuild_files"; chatId: string; files: string[] }
  | { type: "codex_clear_stale"; chatId: string }
  | { type: "codex_refresh"; chatId: string }
  | { type: "codex_set_file_state"; chatId: string; file: string; state: "on" | "noInject" | "frozen"; seq?: number }
  | { type: "codex_accept_edits"; chatId: string; version: string }
  | { type: "codex_backup"; chatId: string }
  | { type: "codex_restore"; chatId: string; raw: unknown }
  | { type: "codex_undo"; chatId: string }
  | { type: "codex_adopt"; chatId: string; sourceChatId: string }
  | { type: "migration_export"; chatId: string; all: boolean }
  | { type: "migration_import"; chatId: string; part: "settings" | "chat"; raw: unknown }
  | { type: "summary_export"; chatId: string }
  | { type: "summary_import"; chatId: string; raw: unknown }
  | { type: "summary_import_resolve"; chatId: string; id: string; choice: import("./summary-transfer").SummaryImportChoice; through?: number }
  | { type: "wipe_books"; chatId: string }
  | { type: "rebuild_books"; chatId: string }
  | { type: "watch_stream"; chatId: string; kind: SummaryKind | "codex"; on: boolean }
  | { type: "lesson_patch"; course: LessonCourseKey; patch: Partial<LessonCourseState>; chatId?: string | null }
  | {
      type: "lesson_complete";
      course: LessonCourseKey;
      wrong: number;
      total: number;
      grade: LessonGrade;
      signedName: string | null;
      answers?: Record<string, LessonAnswer>;
      chatId?: string | null;
    }
  | {
      type: "lesson_reset";
      course: LessonCourseKey;
      mode: "course" | "section";
      section?: number;
      answerIds?: string[];
      chatId?: string | null;
    }
  | { type: "lesson_seal_skip"; course?: LessonCourseKey; chatId?: string | null }
  | { type: "lesson_delivery"; id: string; ownerUserId: string; message: LessonMutation };

export type LessonMutation = Extract<FrontendToBackend, { type: "lesson_patch" | "lesson_complete" | "lesson_reset" | "lesson_seal_skip" }>;

/** New output since the last chunk. `at` is where each part starts, and a reset replaces what the viewer shows. */
export interface StreamChunk {
  content: string;
  thinking: string;
  at: { content: number; thinking: number };
  reset: boolean;
  running: boolean;
}

export interface DryRunMessage {
  role: PromptRole;
  content: string;
}

export interface DryRunDiagnostic {
  message: string;
}

export type BackendToFrontend =
  | { type: "lesson_saved"; id: string; userId: string; lessons: LessonsState }
  | RegexScriptsResponse
  | import("./prompt-breakdown").PromptBreakdownResponse
  | { type: "diagnostics_export_data"; filename: string; content: string }
  | { type: "state"; state: FrontendState; rev?: string }
  | { type: "state_patch"; base: string; rev: string; patch: StatePatch }
  | { type: "state_loading" }
  | { type: "state_error"; text: string }
  | { type: "toast"; tone: "success" | "info" | "warn" | "error"; text: string }
  | { type: "busy"; entries: BusyEntry[] }
  | { type: "error"; text: string }
  | { type: "dry_run_result"; kind: SummaryKind | "codex"; messages: DryRunMessage[]; diagnostics: DryRunDiagnostic[] }
  /** With `base`, files holds only what changed since that revision. */
  | { type: "codex_files"; chatId: string; files: Record<string, string>; base?: string; rev: string; revision: number; savedFile?: string; savedSeq?: number }
  | { type: "codex_file_state_saved"; chatId: string; file: string; state: "on" | "noInject" | "frozen"; seq: number; error?: string }
  | { type: "shelf_matches"; requestId: string; entryIds: string[] }
  | ({ type: "stream_text"; chatId: string; kind: SummaryKind | "codex" } & StreamChunk)
  /** A codex run died because the model narrated instead of tool-calling:
   * the frontend offers the JSON fallback once (unless suppressed). */
  | { type: "codex_tools_hint"; chatId: string }
  | { type: "migration_data"; filename: string; content: string }
  | { type: "summary_export_data"; chatId: string; filename: string; content: string }
  | { type: "summary_transfer_status"; status: import("./summary-transfer").SummaryTransferStatus }
  | { type: "codex_backup_data"; chatId: string; filename: string; content: string };
