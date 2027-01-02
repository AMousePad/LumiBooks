import type { LlmMessageDTO } from "lumiverse-spindle-types";
import { activateRpc } from "../accounts";
import { buildInjection } from "./injection";
import { describeError, warn } from "../host/runtime";
import { chatScope } from "../chat/scope";
import { loadSettings } from "../host/storage";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

export function registerPrompt(): void {
  spindle.registerInterceptor(async (messages, context) => {
    try {
      const interceptorContext =
        context && typeof context === "object"
          ? (context as unknown as Record<string, unknown>)
          : null;
      const chatId =
        interceptorContext && typeof interceptorContext["chatId"] === "string"
          ? interceptorContext["chatId"]
          : null;
      if (!chatId) return messages;
      const capturedValue = interceptorContext?.["capturedWorldInfo"];
      const capturedWorldInfo = Array.isArray(capturedValue)
        ? capturedValue.flatMap((value) =>
            value &&
            typeof value === "object" &&
            typeof (value as { id?: unknown }).id === "string"
              ? [{ id: (value as { id: string }).id }]
              : [],
          )
        : undefined;
      const contracts = (spindle as unknown as {
        contracts?: Readonly<Record<string, number>>;
      }).contracts;
      const worldInfoActivationCapture =
        (contracts?.["worldInfoActivationCapture"] ?? 0) >= 1;
      const userId = typeof interceptorContext?.userId === "string" ? interceptorContext.userId : undefined;
      activateRpc(userId);
      if (!userId) return messages;
      const settings = await loadSettings(userId);
      if (!(await chatScope(userId, chatId, settings)).books) return messages;
      const result = await buildInjection(
        chatId,
        messages as LlmMessageDTO[],
        userId,
        {
          capturedWorldInfo,
          worldInfoActivationCapture,
        },
      );
      if (!result) return messages;
      return { messages: result.messages, breakdown: result.breakdown };
    } catch (err) {
      warn(`interceptor failed: ${describeError(err)}`);
      return messages;
    }
  }, 40);
}
