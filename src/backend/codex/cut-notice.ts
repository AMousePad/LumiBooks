import { t as tr } from "../../i18n";
import { notify } from "../host/notify";
import { createCodexCutWarning } from "./cut-warnings";

export const warnOnNewCodexCuts = createCodexCutWarning((userId) => {
  void notify(userId, "warn", tr("backend.cacheFriendly.codexPartiallyCut"));
});
