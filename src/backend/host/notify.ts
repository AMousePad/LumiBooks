import { describeError, error, send, warn } from "./runtime";
import { loadSettings } from "./storage";

export async function notify(
  userId: string,
  tone: "success" | "info" | "warn" | "error",
  text: string,
  automation = false,
): Promise<void> {
  try {
    if (automation && tone !== "error") {
      const settings = await loadSettings(userId).catch(() => null);
      if (settings && !settings.showAutomationToasts) return;
    }
    // One toast system only: the frontend's styled stack. Doubling up with
    // the host's toast rendered the same message twice in the same corner.
    // Errors are additionally logged server-side so they survive even if no
    // frontend is listening.
    if (tone === "error") error(`toast(error): ${text}`);
    send({ type: "toast", tone, text }, userId);
  } catch (err) {
    warn(`toast delivery failed: ${describeError(err)}`);
  }
}
