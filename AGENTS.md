# LumiBooks layout

LumiBooks ships two bundles: the worker (`src/host-backend.ts`) and the browser panel (`src/host-frontend.ts`). The worker owns all state. The panel only draws what the worker sends.

## Commands

- `bun run build` typechecks, checks the import rules, and rebuilds `dist/`, which is committed with every source change.
- `bun run test` runs the unit tests.
- `bun run test:host <Lumiverse checkout>` runs the built extension in a real host. Set `LMB_TEST_PORT` to run its parts side by side.

## Folders

- `src/shared/` holds types, settings and pure helpers used by both bundles. `wire.ts` defines every message between them.
- `src/backend/main.ts` only wires things together.
- `src/backend/events/`, `interceptors/` and `messages/` are the only ways in from the host and the panel.
- `src/backend/rules/` makes decisions from values it is given and never calls the host.
- `src/backend/automation/` decides when a chat is checked for filing.
- `src/backend/shelf/` makes and files summaries, `codex/` runs the Codex, and `chat/` handles scope, forks and transfers.
- `src/backend/panel/` builds the panel state and sends only what changed.
- `src/backend/host/` wraps storage, lorebooks, locks, diagnostics and toasts.
- `src/ui/` is the panel. `tests/` mirrors `src/`.

## Rules

- When lag + window is reached, the chat files. `rules/window.ts` is the only place that decides this.
- Use `chatPolicy` to learn what applies to a chat. Do not read the active profile directly.
- Read chats through `readMessages`. Everything the panel does not draw at once is left out of the state and sent when a pane asks with `load`.
- A failure is logged to diagnostics and shown as a toast.
- `bun run check:architecture` rejects import cycles, imports across the two bundles, and host calls from `rules/`.
