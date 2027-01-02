import type { ChatMessage } from "../rules/messages";
declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

/** Every message with its current text. Other swipes and saved reasoning stay in the host. */
export function readMessages(chatId: string, options: { tail?: number } = {}): Promise<ChatMessage[]> {
  return spindle.chat.getMessages(chatId, { ...options, light: true, includeExtra: false });
}
