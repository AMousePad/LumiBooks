import { readMessages } from "../host/messages";
import { diagnosticEntries, recordDiagnostic } from "../host/diagnostics";
import { listLmbEntries } from "../host/world-book";
import { isExcluded, isHidden } from "../rules/messages";
import { loadSettings } from "../host/storage";
import { buildCoverage } from "./coverage";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const SNAPSHOT_MESSAGES = 1200;
const SNAPSHOT_ENTRIES = 1200;
const SNAPSHOT_SOURCES = 40;

/** Export includes a fresh structural snapshot even if the bug preceded logging. */
export async function captureDiagnosticSnapshot(userId: string, chatId: string): Promise<void> {
  try {
    if ((await loadSettings(userId)).localLogsDisabled) return;
    if (!await spindle.chats.get(chatId, userId)) throw new Error("Snapshot chat unavailable");
    const [messages, entries] = await Promise.all([readMessages(chatId), listLmbEntries(chatId, userId)]);
    const coverage = await buildCoverage(chatId, userId, entries, true);
    const indexes = new Map(messages.map((m) => [m.id, m.index_in_chat]));
    const owners = new Map<string, number>();
    let missingSources = 0, rangeMismatches = 0;
    for (const e of entries) {
      if (e.meta.isRoot) continue;
      const live = e.meta.msgIds.flatMap((id) => indexes.has(id) ? [indexes.get(id)!] : []);
      missingSources += e.meta.msgIds.length - live.length;
      if (live.length && (Math.min(...live) !== e.meta.firstMsgIdx || Math.max(...live) !== e.meta.lastMsgIdx)) rangeMismatches++;
      if (coverage.activeEntries.includes(e)) for (const id of e.meta.msgIds) owners.set(id, (owners.get(id) ?? 0) + 1);
    }
    // Long chats keep their newest rows so the event stays under its size cap.
    const skipped = Math.max(0, messages.length - SNAPSHOT_MESSAGES);
    const byEnd = [...entries].sort((a, b) => (a.meta.lastMsgIdx ?? 0) - (b.meta.lastMsgIdx ?? 0)).slice(-SNAPSHOT_ENTRIES);
    const detailed = new Set(byEnd.filter((e) => e.meta.tier === 1).slice(-SNAPSHOT_SOURCES).map((e) => e.raw.id));
    const active = new Set(coverage.activeEntries.map((e) => e.raw.id));
    await recordDiagnostic(userId, { event: "snapshot", chatId, outcome: "success", messageScope: "all", truncated: skipped > 0 || byEnd.length < entries.length || detailed.size < entries.length,
      numbers: { total: messages.length, entries: entries.length, missingSources, rangeMismatches, overlaps: [...owners.values()].filter((n) => n > 1).length },
      messages: messages.slice(skipped).map((m, i) => ({ id: m.id, index: m.index_in_chat, position: skipped + i, coveredBy: coverage.coveredBy.get(m.id), excluded: isExcluded(m), hidden: isHidden(m) })),
      entries: byEnd.flatMap((e) => diagnosticEntries([e], active, detailed.has(e.raw.id) || e.meta.ghost === true)) });
  } catch {
    await recordDiagnostic(userId, { event: "snapshot", chatId, outcome: "failed", reason: "snapshot_unavailable" });
  }
}
