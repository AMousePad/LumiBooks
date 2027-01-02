import type { WorldBookEntryDTO } from "lumiverse-spindle-types";
import type { LMBEntryMeta } from "../shared/entry-meta";

export interface LMBEntry {
  raw: WorldBookEntryDTO;
  meta: LMBEntryMeta;
}
