import { t as tr } from "../../i18n";
import { shortErrorText } from "../shelf/feedback";
import { CodexContextError, CodexValidationError, ToolProtocolError } from "./agent";

export interface CodexCallbacks {
  onToast(userId: string, tone: "success" | "info" | "warn" | "error", text: string, automation?: boolean): void;
  onStateChange(userId: string, chatId: string): void;
  /** A run died on ToolProtocolError: offer the JSON fallback in the UI. */
  onToolsHint?(userId: string, chatId: string): void;
}

/** Shared failure tail for every codex entry point: toast the error, and on
 * a tool-transport failure also surface the JSON-fallback offer. */
export function reportCodexFailure(userId: string, chatId: string, verb: string, err: unknown): void {
  // These carry their remedy and what survived past the first sentence, which
  // is exactly what shortErrorText would cut off.
  if (err instanceof CodexContextError || err instanceof CodexValidationError) {
    cb?.onToast(userId, "error", err.message);
    return;
  }
  cb?.onToast(userId, "error", tr("backend.codex.index.reportCodexFailure.memoriaCouldnTTheCodex", { verb: verb, shortErrorText: shortErrorText(err) }));
  if (err instanceof ToolProtocolError) cb?.onToolsHint?.(userId, chatId);
}

export let cb: CodexCallbacks | null = null;
export function registerCodexCallbacks(c: CodexCallbacks): void {
  cb = c;
}

/** Provider phrasings for a prompt that outgrew the model's context. */
export const CONTEXT_ERROR_RE = /context[ _](?:window|length|size|limit)|maximum context|prompt is too long|too many tokens|max(?:imum)? (?:input )?tokens|token limit|input is too (?:long|large)/i;
