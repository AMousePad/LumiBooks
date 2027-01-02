import { t as tr } from "../../i18n";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;
import { approximateTokensFromChars } from "../../shared/numbers";
import { CODEX_FILE_KEYS, type CodexBundle, type CodexFileKey } from "./schema";
import { renderCodexFileSections, renderCodexRecords } from "./prompt";
import type { CodexFileState } from "./store";
import { codexFullness, type CodexFullness, type CodexTokenLimits } from "./limits";

export interface CodexTokenCounts {
  files: Record<string, number>;
  constant: number;
  approximate: boolean;
}

/** Count saved prose with the story model's tokenizer, never generation usage. */
export async function countCodexText(text: string, userId: string): Promise<{ tokens: number; approximate: boolean }> {
  if (!text) return { tokens: 0, approximate: false };
  try {
    const result = await spindle.tokens.countText(text, { modelSource: "main", userId });
    if (!Number.isFinite(result.total_tokens) || result.total_tokens < 0) throw new Error(tr("backend.codex.tokens.countCodexText.invalidTokenCount"));
    return { tokens: result.total_tokens, approximate: result.approximate };
  } catch {
    return { tokens: approximateTokensFromChars(text.length), approximate: true };
  }
}

/** Injectable tokens per category, estimated from length so a run makes no tokenizer calls per record. */
export async function measureCodexFullness(
  bundle: CodexBundle, userId: string, fileStates: Partial<Record<CodexFileKey, CodexFileState>>, limits: CodexTokenLimits,
): Promise<CodexFullness[]> {
  const disabledFiles = new Set(CODEX_FILE_KEYS.filter((k) => fileStates[k] === "noInject" || fileStates[k] === "frozen"));
  const tokens: Partial<Record<CodexFileKey, number>> = {};
  for (const record of renderCodexRecords(bundle, { includeRelations: !disabledFiles.has("relations"), disabledFiles })) {
    if (disabledFiles.has(record.file) || record.disabled) continue;
    tokens[record.file] = (tokens[record.file] ?? 0) + approximateTokensFromChars(record.content.length);
  }
  return codexFullness(tokens, limits);
}

/** File sizes describe the saved codex; constant cost describes actual lorebook records. */
export async function measureCodexTokens(
  bundle: CodexBundle, userId: string, fileStates: Partial<Record<CodexFileKey, CodexFileState>> = {}, forceConstant = false,
): Promise<CodexTokenCounts> {
  const sections = renderCodexFileSections(bundle);
  const counts: CodexTokenCounts = { files: {}, constant: 0, approximate: false };
  for (const key of CODEX_FILE_KEYS) {
    const count = await countCodexText(sections[key], userId);
    counts.files[key] = count.tokens;
    counts.approximate ||= count.approximate;
  }
  const disabledFiles = new Set(CODEX_FILE_KEYS.filter((k) => fileStates[k] === "noInject" || fileStates[k] === "frozen"));
  const records = renderCodexRecords(bundle, { includeRelations: !disabledFiles.has("relations"), disabledFiles });
  for (const record of records) {
    if (disabledFiles.has(record.file) || record.disabled || !(forceConstant || record.constant)) continue;
    const count = await countCodexText(record.content, userId);
    counts.constant += count.tokens;
    counts.approximate ||= count.approximate;
  }
  return counts;
}
