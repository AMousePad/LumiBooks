import { t as tr } from "../../i18n";
import { type SummaryKind, TIER_KINDS, TIER_NAMES } from "../../shared/tiers";
import type { BusyEntry, StreamChunk } from "../../shared/wire";
import { type PhraseKind, pickPhrase } from "./memoria";
import { describeError, warn } from "../host/runtime";

export type BusyKind = BusyEntry["kind"];

export interface PipelineCallbacks {
  onBusyChange(userId: string, entries: BusyEntry[]): void;
  onToast(userId: string, tone: "success" | "info" | "warn" | "error", text: string, automation?: boolean): void;
  onStateChange(userId: string, chatId: string): void;
  onStreamText(userId: string, chatId: string, kind: BusyKind, chunk: StreamChunk): void;
}

export let cb: PipelineCallbacks | null = null;
export function registerPipelineCallbacks(c: PipelineCallbacks): void {
  // Frontend delivery is observational. A disconnected viewer must not strand
  // a busy operation, turn a saved result into a failure, or trigger a retry.
  function delivery<A extends unknown[]>(name: string, send: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      try { send(...args); }
      catch (err) { warn(`${name} delivery failed: ${describeError(err)}`); }
    };
  }
  cb = {
    onBusyChange: delivery(tr("backend.pipeline.registerPipelineCallbacks.busyStatus"), c.onBusyChange.bind(c)),
    onToast: delivery("toast", c.onToast.bind(c)),
    onStateChange: delivery("state", c.onStateChange.bind(c)),
    onStreamText: delivery(tr("backend.pipeline.registerPipelineCallbacks.streamViewer"), c.onStreamText.bind(c)),
  };
}

export function nyaaToast(userId: string, kind: PhraseKind, automation: boolean): void {
  if (!cb) return;
  const tone = kind === "retry" ? "warn"
    : kind === "success" || kind === "arc_success" || kind === "volume_success" ? "success"
    : "info";
  cb.onToast(userId, tone, pickPhrase(kind), automation);
}

export function shortErrorText(err: unknown): string {
  const raw = describeError(err).replace(/\s+/g, " ").trim();
  const firstSentence = raw.split(/(?<=[.!?])\s/, 1)[0] || raw;
  const cleaned = firstSentence.replace(/;/g, ",");
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
}

export function failToast(userId: string, kind: BusyKind, err: unknown): void {
  const tier = TIER_KINDS.indexOf(kind as SummaryKind);
  const noun = kind === "arc" ? tr("backend.pipeline.noun.bindTheArc") : kind === "volume" ? tr("backend.pipeline.noun.pressTheVolume")
    : tier > 2 ? tr("backend.pipeline.noun.createHigher", { tier: TIER_NAMES[tier]!.toLocaleLowerCase() }) : tr("backend.pipeline.noun.fileTheChapter");
  cb?.onToast(userId, "error", tr("backend.pipeline.failToast.memoriaCouldnT", { noun: noun, shortErrorText: shortErrorText(err) }));
}
