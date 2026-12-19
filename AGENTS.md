# Repository Guidelines

## Project Structure

- `src/server/main.ts` wires the Windows runtime. `src/server/app.ts` defines HTTP and WebSocket routes, and `src/process/supervisor.ts` manages sessions.
- `src/catalog/` discovers sessions, `src/transcript/` parses tool records, and `src/shared/` holds shared types and utilities.
- `client/src/` contains the React UI, styles, and translations. Static assets live in `client/public/`. Vite builds the client into `dist/`.
- `tests/` holds the Vitest suite, with fixtures and helpers under `tests/fixtures/` and `tests/helpers/`. Consult `docs/superpowers/specs/` before changing a feature covered there.

## Build, Test, and Development

Use Windows with Node.js 22 or later. Run these commands from the repository root in PowerShell.

- `npm install` installs dependencies.
- `npm run dev` starts the watched server with Vite hot reload at `http://127.0.0.1:4789`. Set `port` and `previewPort` in the `dev` and `start` sections of `mirrormix.config.json`.
- `npm run build` builds the client. `npm start` builds it and serves the production bundle.
- `npm test` runs the suite. Use `npx vitest run tests/server.test.ts` for one file.
- `npx tsc --noEmit` checks types. The project uses this check in place of a dedicated lint script.

## Coding Style and Naming

Follow nearby TypeScript and TSX code: two-space indentation, double quotes, and semicolons. Use PascalCase for React component filenames (`HelpDialog.tsx`) and camelCase for utilities and hooks (`sessionFeed.ts`, `useSession.ts`). Provide both English and Simplified Chinese for user-facing copy. Keep client imports browser-safe and update both client and server types when changing a wire payload.

## Testing

Vitest runs `tests/**/*.test.ts` in Node. Use temporary tool-data directories and inject fakes for PTY or provider interactions. UI tests can use `renderToStaticMarkup`. The test setup defaults to `zh-CN`, so switch languages explicitly when asserting English copy. The Vitest configuration defines no coverage threshold.

## Commits and Pull Requests

Recent history uses terse subjects and timestamped entries, with no consistent prefix. Write a short subject that describes your change. In pull requests, explain the behavior change and how you verified it, link relevant issues, and include screenshots for visible UI changes.
