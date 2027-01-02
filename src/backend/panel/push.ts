import { t as tr } from "../../i18n";
import { describeSent, diffState, type SentState } from "../../shared/state-patch";
import type { FrontendState } from "../../shared/wire";
import { createPushQueue } from "./push-queue";
import { describeError, error, send } from "../host/runtime";
import { shownFor } from "./shown";
import { buildState } from "./view";
import { getSummaryTransfer } from "../shelf/transfer";
declare const Bun: { hash(text: string): bigint };
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

const PUSH_DEBOUNCE_MS = 30;

export const profileSaveAcks = new Map<string, Map<string, number>>();
const BOOT_ID = crypto.randomUUID();

export const sentStates = new Map<string, { rev: string; sent: SentState }>();
let stateSerial = 0;

/** The panel gets a full copy when it has none, and only the changes after that. */
function sendState(userId: string, state: FrontendState): void {
  const previous = sentStates.get(userId);
  const rev = `${BOOT_ID}:${++stateSerial}`;
  const sent = describeSent(state, (text) => Bun.hash(text).toString(36));
  sentStates.set(userId, { rev, sent });
  if (previous) send({ type: "state_patch", base: previous.rev, rev, patch: diffState(previous.sent, sent, state) }, userId);
  else send({ type: "state", state, rev }, userId);
}

async function doPushState(userId: string, chatId?: string | null): Promise<void> {
  // Read before the state is built, so the settings in it are at least as new as the save it confirms.
  const saveAcks = { boot: BOOT_ID, sessions: Object.fromEntries(profileSaveAcks.get(userId) ?? []) };
  try {
    if (chatId) {
      const active = await spindle.chats.getActive(userId).catch(() => null);
      if (active && active.id !== chatId) return;
    }
    const state = await buildState(userId, chatId, (id) => shownFor(userId, id));
    if (chatId) {
      const active = await spindle.chats.getActive(userId).catch(() => null);
      if (active && active.id !== chatId) return;
    }
    sendState(userId, { ...state, profileSaveAcks: saveAcks });
    if (state.activeChatId) {
      const status = getSummaryTransfer(userId, state.activeChatId);
      if (status) send({ type: "summary_transfer_status", status }, userId);
    }
  } catch (err) {
    error(`pushState failed: ${describeError(err)}`);
    send({ type: "state_error", text: tr("backend.index.doPushState.lumiBooksStateRefreshFailed", { describeError: describeError(err) }) }, userId);
  }
}

export const pushState = createPushQueue(doPushState, PUSH_DEBOUNCE_MS);
