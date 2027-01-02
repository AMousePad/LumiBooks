declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

import { AsyncLocalStorage } from "node:async_hooks";
import { CODEX_FILE_KEYS } from "../../shared/codex-files";
import { EXTENSION_ID } from "../../shared/settings";
import { describeError, warn } from "./runtime";

export interface ChapterCreatedEvent {
  chatId: string;
  chapterEntryId: string;
  bookId: string;
  sourceMessageIds: string[];
  summaryText: string;
  model: string;
  title?: string | undefined;
  createdAt: number;
}

export interface ArcCreatedEvent {
  chatId: string;
  arcEntryId: string;
  bookId: string;
  sourceChapterEntryIds: string[];
  sourceMessageIds: string[];
  summaryText: string;
  model: string;
  title?: string | undefined;
  createdAt: number;
}

export interface VolumeCreatedEvent {
  chatId: string;
  volumeEntryId: string;
  bookId: string;
  sourceArcEntryIds: string[];
  sourceMessageIds: string[];
  summaryText: string;
  model: string;
  title?: string | undefined;
  createdAt: number;
}

export type CodexChangeReason = "run" | "tidy" | "refresh" | "edit" | "states" | "wipe";

/** Snapshot published at `lumi_books.codex.<chatId>` for other extensions. */
export interface CodexSnapshotPayload {
  chatId: string;
  userId: string;
  /** All 8 codex files as parsed JSON, keyed by file name (no .json suffix). */
  files: Record<string, unknown>;
  /** Per-file switches; absent key = "on". Consumers should respect these. */
  fileStates: Record<string, string>;
  runs: number;
  updatedAt: number;
}

/** Change signal published at `lumi_books.codex_updated`. */
export interface CodexUpdatedEvent {
  chatId: string;
  userId: string;
  changedFiles: string[];
  reason: CodexChangeReason;
  updatedAt: number;
}

const CHAPTER_KEY = `${EXTENSION_ID}.latest_chapter`;
const ARC_KEY = `${EXTENSION_ID}.latest_arc`;
const VOLUME_KEY = `${EXTENSION_ID}.latest_volume`;
const CODEX_UPDATED_KEY = `${EXTENSION_ID}.codex_updated`;

const codexEndpoint = (chatId: string): string => `${EXTENSION_ID}.codex.${chatId}`;

// Deferred work may run in a different host callback from the one that queued it.
const publishers = new Map<string, (name: string, value: unknown) => void>();

function sync(name: string, value: unknown): void {
  spindle.rpcPool.sync(name, value, { requires: [] });
}

export function publishForAccount(userId: string, name: string, value: unknown): boolean {
  const publish = publishers.get(userId);
  if (!publish) return false;
  publish(name, value);
  return true;
}

/** LumiCache reads this per chat, so a planned prompt change does not read as an accident. */
export function bumpCacheEpoch(chatId: string, userId: string): void {
  try {
    publishForAccount(userId, `cache_epoch.${chatId}`, { epoch: `${Date.now()}` });
  } catch (err) {
    warn(`cache epoch publish failed: ${describeError(err)}`);
  }
}

export function registerHookEndpoints(userId: string): void {
  if (publishers.has(userId)) return;
  for (const name of [CHAPTER_KEY, ARC_KEY, VOLUME_KEY, CODEX_UPDATED_KEY]) sync(name, null);
  publishers.set(userId, AsyncLocalStorage.bind(sync));
}

export function publishCodexSnapshot(
  userId: string,
  chatId: string,
  snapshot: CodexSnapshotPayload | null,
  rendered: string | null,
): void {
  try {
    publishForAccount(userId, codexEndpoint(chatId), snapshot);
    publishForAccount(userId, `${codexEndpoint(chatId)}.rendered`, rendered);
  } catch (err) {
    warn(`failed to publish codex snapshot: ${describeError(err)}`);
  }
}

export function publishCodexUpdated(event: Omit<CodexUpdatedEvent, "updatedAt">): void {
  try {
    publishForAccount(event.userId, CODEX_UPDATED_KEY, { ...event, updatedAt: Date.now() });
  } catch (err) {
    warn(`failed to publish codex_updated: ${describeError(err)}`);
  }
}

export function publishCodexWiped(chatId: string, userId: string): void {
  publishCodexSnapshot(userId, chatId, null, null);
  publishCodexUpdated({ chatId, userId, changedFiles: [...CODEX_FILE_KEYS], reason: "wipe" });
}

export function publishChapterCreated(userId: string, event: Omit<ChapterCreatedEvent, "createdAt">): void {
  const payload: ChapterCreatedEvent & { userId: string } = {
    ...event,
    createdAt: Date.now(),
    userId,
  };
  try {
    publishForAccount(userId, CHAPTER_KEY, payload);
  } catch (err) {
    warn(`failed to publish chapter_created: ${describeError(err)}`);
  }
}

export function publishArcCreated(userId: string, event: Omit<ArcCreatedEvent, "createdAt">): void {
  const payload: ArcCreatedEvent & { userId: string } = {
    ...event,
    createdAt: Date.now(),
    userId,
  };
  try {
    publishForAccount(userId, ARC_KEY, payload);
  } catch (err) {
    warn(`failed to publish arc_created: ${describeError(err)}`);
  }
}

export function publishVolumeCreated(userId: string, event: Omit<VolumeCreatedEvent, "createdAt">): void {
  const payload: VolumeCreatedEvent & { userId: string } = {
    ...event,
    createdAt: Date.now(),
    userId,
  };
  try {
    publishForAccount(userId, VOLUME_KEY, payload);
  } catch (err) {
    warn(`failed to publish volume_created: ${describeError(err)}`);
  }
}
