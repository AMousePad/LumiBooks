import type { FrontendToBackend } from "../../shared/wire";

/** Messages the router answers itself. */
type RoutedMessage = Exclude<FrontendToBackend["type"], "ui_diagnostics">;
export type FrontendMessage<K extends FrontendToBackend["type"]> = Extract<FrontendToBackend, { type: K }>;
export type MessageHandlers = { [K in RoutedMessage]: (msg: FrontendMessage<K>, userId: string) => Promise<void> };
