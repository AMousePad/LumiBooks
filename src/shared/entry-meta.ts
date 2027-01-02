import { t as tr } from "../i18n";
import type { SummaryTier } from "./tiers";

export const EXTENSION_KEY = "lumibooks" as const;
export const WORLD_BOOK_NAME_PREFIX = "LumiBooks" as const;
/** Marker for lorebook entries synced from codex records. Distinct from
 * EXTENSION_KEY on purpose: summary entries are host-disabled and re-injected
 * by our interceptor, codex entries ride the host's own keyword activation. */
export const CODEX_ENTRY_EXTENSION_KEY = "lumibooks_codex" as const;

export interface LMBEntryMeta {
  /** Chapter, Arc, Volume, Series, Saga, Library, Universe (1 through 7). */
  tier: SummaryTier;
  chatId: string;
  msgIds: string[];
  /** Ids of the tier below: chapter ids on an arc, arc ids on a volume. */
  sourceChapterEntryIds?: string[];
  firstMsgIdx?: number;
  lastMsgIdx?: number;
  tokenCountInput: number;
  tokenCountOutput: number;
  model: string;
  connectionId: string;
  createdAt: number;
  supersededByEntryId?: string | null;
  title?: string;
  shortComment?: string;
  presetKey?: string;
  sceneNumber?: number;
  rawOutput?: string;
  isRoot?: boolean;
  rootOrigin?: string;
  /** Chapter generated ahead of the injection lag: stored disabled, feeds the
   * codex agent as context, promoted to a real chapter when the lag arrives. */
  ghost?: boolean;
  /** Per-message content signatures (ghosts only), for staleness detection. */
  msgSigs?: string[];
}

export function normalizeEntryMeta(raw: unknown): LMBEntryMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Partial<LMBEntryMeta>;
  const tier = Number.isInteger(v.tier) && Number(v.tier) >= 1 && Number(v.tier) <= 7 ? v.tier as SummaryTier : null;
  if (!tier) return null;
  if (typeof v.chatId !== "string" || !v.chatId.trim()) return null;
  const msgIds = Array.isArray(v.msgIds) ? v.msgIds.filter((x): x is string => typeof x === "string") : [];
  return {
    tier,
    chatId: v.chatId,
    msgIds,
    sourceChapterEntryIds: Array.isArray(v.sourceChapterEntryIds)
      ? v.sourceChapterEntryIds.filter((x): x is string => typeof x === "string")
      : undefined,
    firstMsgIdx: typeof v.firstMsgIdx === "number" ? v.firstMsgIdx : undefined,
    lastMsgIdx: typeof v.lastMsgIdx === "number" ? v.lastMsgIdx : undefined,
    tokenCountInput: typeof v.tokenCountInput === "number" ? v.tokenCountInput : 0,
    tokenCountOutput: typeof v.tokenCountOutput === "number" ? v.tokenCountOutput : 0,
    model: typeof v.model === "string" ? v.model : "",
    connectionId: typeof v.connectionId === "string" ? v.connectionId : "",
    createdAt: typeof v.createdAt === "number" ? v.createdAt : Date.now(),
    supersededByEntryId:
      typeof v.supersededByEntryId === "string" && v.supersededByEntryId.trim() ? v.supersededByEntryId : null,
    title: typeof v.title === "string" ? v.title : undefined,
    shortComment: typeof v.shortComment === "string" ? v.shortComment : undefined,
    presetKey: typeof v.presetKey === "string" ? v.presetKey : undefined,
    sceneNumber:
      typeof v.sceneNumber === "number" && Number.isFinite(v.sceneNumber) && v.sceneNumber > 0
        ? Math.floor(v.sceneNumber)
        : undefined,
    rawOutput: typeof v.rawOutput === "string" ? v.rawOutput : undefined,
    isRoot: v.isRoot === true ? true : undefined,
    rootOrigin: typeof v.rootOrigin === "string" && v.rootOrigin.trim() ? v.rootOrigin : undefined,
    ghost: v.ghost === true ? true : undefined,
    msgSigs: Array.isArray(v.msgSigs) ? v.msgSigs.filter((x): x is string => typeof x === "string") : undefined,
  };
}

export function bookNameFor(chatName: string | null | undefined, chatId: string, characterName?: string): string {
  const cleanName = (chatName ?? "").trim();
  const suffix = cleanName ? cleanName.slice(0, 60) : chatId.slice(0, 8);
  const character = characterName?.trim().slice(0, 60);
  return `${WORLD_BOOK_NAME_PREFIX} - ${character ? `${character} - ` : ""}${suffix}`;
}

/** The Codex has a separate editable lorebook from the summary shelf. */
export function codexBookNameFor(chatName: string | null | undefined, chatId: string, characterName?: string): string {
  const cleanName = (chatName ?? "").trim();
  const character = characterName?.trim().slice(0, 60);
  const suffix = `${character ? `${character} - ` : ""}${cleanName ? cleanName.slice(0, 60) : chatId.slice(0, 8)}`;
  return tr("shared.codexBookNameFor.codexDoNotEdit", { worldBookNamePrefix: WORLD_BOOK_NAME_PREFIX, suffix: suffix });
}
