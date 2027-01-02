import type { FailureRecord } from "../../shared/wire";
import { diagnosticErrorReason, recordDiagnostic } from "../host/diagnostics";
import { describeError } from "../host/runtime";
import { AbortedSummarizerError, FatalSummarizerError } from "./summarizer";
import { capMap, chatKey } from "./busy";

const failureByChat = new Map<string, FailureRecord>();

const FAILURE_MAP_CAP = 500;

export function getLastFailure(userId: string, chatId: string): FailureRecord | null {
  return failureByChat.get(chatKey(userId, chatId)) ?? null;
}

export function clearLastFailure(userId: string, chatId: string): void {
  failureByChat.delete(chatKey(userId, chatId));
}

export async function runWithRetry<T>(
  attempts: number,
  fn: () => Promise<T>,
  onRetry: (attemptNum: number, err: unknown) => void,
): Promise<{ ok: true; value: T } | { ok: false; err: unknown; retries: number }> {
  let lastErr: unknown = null;
  const tries = Math.max(1, attempts);
  for (let i = 0; i < tries; i++) {
    try {
      const v = await fn();
      return { ok: true, value: v };
    } catch (err) {
      lastErr = err;
      if (err instanceof FatalSummarizerError || err instanceof AbortedSummarizerError) {
        return { ok: false, err, retries: i };
      }
      if (i < tries - 1) onRetry(i + 1, err);
    }
  }
  return { ok: false, err: lastErr, retries: tries - 1 };
}

export function recordFailure(userId: string, chatId: string, kind: FailureRecord["kind"], retries: number, err: unknown,
  selection?: Pick<FailureRecord, "sourceEntryIds" | "sourceMessageIds" | "replacesEntryId">,
  phase: FailureRecord["phase"] = "generation"): void {
  void recordDiagnostic(userId, { event: "failure", chatId, mode: kind, outcome: "failed", reason: diagnosticErrorReason(err), numbers: { attempt: retries }, replacesEntryId: selection?.replacesEntryId });
  const key = chatKey(userId, chatId);
  if (failureByChat.has(key)) failureByChat.delete(key);
  failureByChat.set(key, {
    kind,
    message: describeError(err),
    retriedTimes: retries,
    phase,
    at: Date.now(),
    ...selection,
  });
  capMap(failureByChat, FAILURE_MAP_CAP);
}
