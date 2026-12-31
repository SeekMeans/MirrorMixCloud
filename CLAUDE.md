# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

MirrorMix is a local web desk for AI coding sessions that already exist on this Windows PC. It **never calls model
APIs for conversations**: it reads each tool's own local records (Claude Code JSONL, Codex JSONL + SQLite, Cursor's
`state.vscdb`, DeepSeek Harness `~/.dsh`, Antigravity's app data) and writes back by driving the CLI through a PTY or
the desktop app window through PowerShell UI Automation. Five tools are supported in code
(`ToolId = claude | codex | cursor | deepseek | antigravity`), even though the README advertises three.

Requires Node.js 22+ (`node:sqlite`). Built for Windows (PowerShell, `node-pty`, UI Automation, DPAPI) and also runs
on macOS, where every Windows-only call has a POSIX branch beside it (see "macOS" below). Never change a Windows
branch while adding the Mac one.

## Commands

```powershell
npm install
npm run dev       # server with tsx watch; Vite runs in middleware mode in-process (HMR, no build step)
npm run serve     # the same without tsx watch: page HMR still works, server edits wait for a manual restart
npm start         # vite build && tsx src/server/main.ts  (production path: server serves dist/)
npm run build     # client only -> dist/
npm test          # vitest run
npx vitest run tests/server.test.ts           # one file
npx vitest run tests/server.test.ts -t "name" # one case
npx tsc --noEmit  # no lint step in this repo; typecheck is the gate
```

`npx tsc --noEmit` is clean at the moment, so any error it reports is yours.

Every server restart kills the Claude/Codex CLIs it hosts in node-pty, cutting their replies off mid-round. With
`npm run dev` any edit under `src/` restarts it, so the instance people actually use (from a phone, say) should run
with `npm run serve` or `npm start`, never under `tsx watch` while AI sessions are editing this repo.

The `start` and `dev` sections of `mirrormix.config.json` define `port` and `previewPort`.
`npm start` serves the static `dist/` on port 3789 by default. Rebuild after client changes.
`npm run dev` and `npm run serve` default to 4789 and keep MMC settings in `~/.mirrormixcloud/dev`.

`dev` and `serve` start tsx through `scripts/no-stdin.mjs`, which closes stdin: `tsx watch` restarts on Enter, and
the old `< NUL` redirect only exists in cmd.exe. Keep new server scripts going through it.

## Architecture

Server (`src/`) and SPA (`client/`) are one TypeScript project (`tsconfig.json` covers `src`, `client`, `tests`) with
one Vite config at the root whose `root` is `client/` and whose `test` root is `.`.

Request/data flow:

```
tool data dirs ──> src/transcript/*  (parsers: jsonl, sqlite, screen scraping)
                   src/catalog/*     (discover sessions, pins, quotas, attention, archive)
                        │
                   src/process/supervisor.ts   <- the hub: session state, status, queueing, sending
                        │
                   src/server/app.ts  (HTTP routes + WebSocket upgrade) ──> client/src
```

- **`src/process/supervisor.ts` (~2.9k lines) is the core.** Everything about "what is this session doing and how do
  I send to it" lives there. It is fully dependency-injected via `SupervisorOptions` (spawn, bins, `CatalogRoots`,
  `listProcesses`, and one optional callback per transport), which is why tests can drive it with fakes and temp
  dirs. `src/server/main.ts` is the only place that wires real PowerShell/node-pty/desktop implementations into it.
- **`src/server/app.ts` (~1.9k lines)** is a hand-rolled `http` server: routes are `if (method && url.pathname === …)`
  chains with regex matches for id'd paths, no framework. `createApp` takes **positional optional arguments** (20 of
  them); `main.ts` passes `undefined` placeholders. Adding a dependency means appending a parameter and fixing the
  call site, so prefer extending an existing grouped argument.
- **Live updates**: `/api/live?tool=&id=` sends one `snapshot` frame then `patch` frames containing only the changed
  tail of the transcript (`windowOf`, `PAGE_SIZE = 60`). `client/src/sessionFeed.ts` polls over HTTP whenever the
  socket is down, so the UI must tolerate both paths. Other sockets: `/api/terminal`, `/api/cmd`, `/api/ssh/term`,
  and `/api/local/browser` / `/api/local/term` for 本地工作区; the upgrade handler refuses every other path.
- **Claude transcripts are read incrementally** (`readClaudeGrowing` in `src/catalog/readCatalog.ts`, over
  `claudeTranscriptReader` in `src/transcript/claude.ts`): only the bytes appended since the last read are parsed,
  because a long session's JSONL passes 100 MB and a whole parse (~600 ms, synchronous) on every 500 ms poll starved
  the server. So everything `parseClaudeJsonl` carries between records lives in `ReadState`, `finishRead` must work
  on copies, and message objects are replaced, never mutated in place (results already handed out share them).
  `tests/claudeIncremental.test.ts` checks that every split of the records reads the same as one whole parse.
- **Transports**: MirrorMixCloud always runs `legacy`: it resumes the CLI in a PTY and uses the Claude inbox / Codex
  queue. By the owner's decision (2026-11-28) `src/server/main.ts` wires none of the desktop-app transports
  (submitDesktop, createDesktop, submitCodex, desktop sessions, window prompts, submitCursor, the DeepSeek app) and
  ignores `connection-mode.json` / `AIMISS_CONNECTION_MODE`; the supervisor code for them stays, unused.
  The one exception is Antigravity on Windows, where `main.ts` still wires `submitAntigravityDesktop` /
  `stopAntigravityDesktop` (`antigravityComposer.ps1`) and the screen-lock check beside the `agy` CLI.
  Following from that (2026-12-01): a session the tool's own desktop app is running no longer counts as
  `occupied` — `isOccupied` takes the app's process tree (`desktopAppPids`) as pids to skip, so MirrorMixCloud
  resumes it in its own CLI beside the app; only a command line the person opened themselves still refuses.
  And `settings.status()` (the `running` flag the page shows per tool) is now whether that tool's **CLI** was
  found (`cliReady` in `main.ts`), not whether its app is open; `detectTools` stays for reading the apps' meters.
  Window automation lives in `src/process/*.ps1` next to the `.ts` that spawns it (`desktopComposer`,
  `cursorComposer`, `windowPrompt`, `workstationLock`).
- **服务管理 services outlive MirrorMixCloud**: `windowsServiceHost.spawn` starts `serviceRunner.cjs --detach`, a
  launcher that starts the real runner and exits, so the runner has no living parent and is in no process tree that
  holds the server (`taskkill /T`, quitting, `tsx watch` restarts leave it alone). Its PID comes back through a file,
  not a pipe (an inherited pipe would hold `spawnSync` open for the service's lifetime); exit is noticed by polling.
  Runs recorded before the last boot are treated as ended (`bootedAt`), so a reused PID is never reported or killed.
- **Security model** (do not loosen): bind is `127.0.0.1` only; `sameDesk`/`originAllowed` check Origin on both HTTP
  and WebSocket upgrades (extra origins only via `MIRRORMIX_ALLOWED_ORIGINS`); requests not made on this PC need the
  login gate (`src/server/loginSessions.ts`), which authenticates against the Windows account; secrets go through
  DPAPI (`src/settings/secrets.ts`). Remote access is expected to be a user-run tunnel in front of loopback
  (`src/remote/tunnel.ts`, `mirrormix.config.json`, bundled `frpc.exe`, or `frpc-darwin-{arm64,amd64}` on macOS — see `bundledFrpcFile`).
- **A second HTTP server** (`src/server/preview.ts`, `AIMISS_PREVIEW_PORT`) serves project HTML previews on its own
  port so project files never share the app's origin.
- **All mutable state lives outside the repo**: `~/.mirrormixcloud/` (`src/settings/dataDir.ts`, `AIMISS_DATA_DIR`;
  copied once from the older MirrorMix's `~/.mirrormix/` on first start and never shared with it since) (commands, tasks, schedules, uploads, models,
  workflows, preview picks, hidden sessions) plus the AI tools' own directories. Every root is overridable by an
  `AIMISS_*` env var (`AIMISS_CLAUDE_ROOT`, `AIMISS_CODEX_ROOT`, `AIMISS_CURSOR_DB`, `AIMISS_SETTINGS`, …) — that is
  how tests point the code at fixtures, so keep new paths injectable rather than computing `homedir()` inline.
- **Client/server type sharing is partial**: `client/src/api.ts` re-declares the wire types that `src/shared/types.ts`
  also defines (keep both in step when changing a payload), but imports `src/shared/{projectServices,shortcuts,ssh,
  terminalScope}`, `src/workflow/types` and `src/transcript/cursor` directly across the boundary. Anything imported
  from `src/` into `client/` must stay browser-safe (no `node:` imports).
- `client/src/features.ts` holds the switches for built-but-unreleased features. `WORKFLOWS_SHOWN` is currently
  `true`, so 工作流 and 模型管理 are shown; flipping it hides both while the server side stays active.
- **用户管理 (`src/users/`)**: several people share this PC, each signing in at `<slug>.<domain>` and kept to
  `<root>\<slug>`. Every tool still runs as the one OS account, so this separates people without locking them out:
  the fence is `.claude/settings.json` deny rules for Claude Code and `codexGuard.ts` for Codex (which picks permission
  profiles or the older `sandbox_mode` by what `~/.codex/config.toml` says). `usageStore.ts` keeps per-user daily use.
- **本地工作区 (`src/local/`, `docs/local-workspaces.md`)**: a project that lives on the person's own computer, as a
  synced copy or on demand. `bridge.ts` is an MCP server the hosted Claude/Codex CLI calls to read and write files
  through the open browser page or the paired Windows client; `Agent.cs`, `Sync.cs` and `Term.cs` (a ConPTY
  command line on the person's PC, behind `/api/local/term`) are that client's source, compiled with `csc.exe` on
  first download, so keep them. The client names a workspace but never its account or
  storage root (`LocalWorkspaces`); on-demand projects work with Claude and Codex only.
- **Other plugins**: `src/ssh/` (saved hosts, terminals, SFTP, port forwarding), `src/workflow/` + `src/models/`
  (工作流 and the API models it uses), `src/git/` (Git 管理: a multi-repo dashboard over the `git` CLI under `/api/git/*`,
  spec `2026-12-19-git-manager-plugin-design.md`, wire types in `src/shared/git.ts`), `src/services/` + `src/tasks/` (服务管理 and 任务, run by detached `.cjs` runners).
- **Skill 管理 (`src/skills/`, `skills-library/`)**: installs skills into each tool's own folder (`~/.claude/skills`,
  `~/.codex/skills`, …), from `skills-library/` (other people's skills, bundled at the commits in `library.json`; only
  MIT/Apache-2.0 ones; refresh with `scripts/fetch-skill-library.mts`, never edit them by hand) or from GitHub file by
  file, each checked against its git hash. Which skills a tool has is `toolSkills` in `src/catalog/slashCommands.ts`.
- `video/` is a separate Remotion project (its own `package.json`) for promo videos; nothing in the app imports it.

## macOS

The Mac support lives next to each Windows call, chosen by `process.platform`, with the Windows code left as it was:

- Processes and ports: `ps`/`lsof` (`src/process/posixProcess.cjs`, typed by `posix.ts`; the detached `.cjs` runners
  require it too) instead of Get-CimInstance/Get-NetTCPConnection; `killTree` instead of `taskkill /T /F`;
  `parsePsListing` (occupancy.ts) for `listProcesses`. Commands typed into 任务/服务管理/workflows run in the person's
  login shell (`$SHELL -lc`), page terminals in `$SHELL -l` (`commandShell`).
- CLIs: `which -a` instead of `where.exe`; Claude from `claude-code-darwin-<arch>/claude` (`runnableClaude` skips the
  npm wrapper's stub `bin/claude.exe`); node-pty's `spawn-helper` gets its execute bit at startup (pnpm drops it);
  `main.ts` appends Homebrew and `~/.local/bin` to PATH. DeepSeek Harness is read from its `.app` bundle, cursor-agent
  from `~/.local/share/cursor-agent`, Cursor's DB and the Claude app's records from `~/Library/Application Support`.
- Not on a Mac: the desktop-window transports and the screen-lock check (UI Automation) are not wired, so Antigravity
  always goes through `agy`. Secrets use an AES-GCM key kept in the login Keychain (`posixSeal`, prefix `mmk1:`);
  older base64-only values still open. Deleted files go to `~/.Trash`. frpc is `frpc-darwin-{arm64,amd64}`.
- Limits (设置 → AI 工具): Claude's come only from `scripts/claude-statusline.mjs` set as `statusLine` in
  `~/.claude/settings.json` (Help shows the Mac snippet); Codex from its session JSONL; Cursor's month needs
  `cursor-agent`, Antigravity's needs `agy`. Without them the card shows the model / 暂无数据, not an error.
- The page learns the server's OS from `/api/settings` (`platform`, `client/src/platform.ts`: `byServer`) for
  examples, hints and the terminal's command suggestions (Ctrl+U, not Esc, clears a zsh line).
- Tests that encode Windows behaviour pass `"win32"` explicitly where the function takes a platform. About 18 older
  tests still assume Windows paths and fail on a Mac; compare against that baseline rather than expecting all green.

## Internationalization

The UI ships zh-CN + en. Two mechanisms coexist: i18next resource keys in `client/src/i18n/resources/{en,zh-CN}.ts`,
and inline `tr("中文", "English")` from `client/src/i18n` for fixed copy, read at render time (`useLanguage()` makes
memoized components re-render on switch). New user-visible strings need both languages. `tests/setup.ts` forces
zh-CN, so a test that checks English copy must `await setLanguage("en")` itself.

## Testing conventions

Vitest, `environment: "node"`, only `tests/**/*.test.ts`. There is no DOM/jsdom and no React Testing Library:

- Component behaviour is tested with `renderToStaticMarkup` (see `tests/helpDialog.test.ts`), sometimes after
  `Object.assign(globalThis, { self: globalThis })`.
- **Several tests assert on component source text**, reading `client/src/*.tsx` and `styles.css` as strings and
  requiring specific class names, `role=` attributes and help-page wording (e.g. `tests/fileBrowserLayout.test.ts`).
  Renaming a class or rewording Help will fail tests that look unrelated — update them deliberately.
- Server/supervisor tests build a temp `CatalogRoots` fixture tree and inject a `FakePty` implementing `PtyLike`
  (`tests/server.test.ts`). Never let a test read the real `~/.claude`, `~/.codex` or Cursor database.
- `node:sqlite` is loaded through `createRequire` with a split module name (`["node","sqlite"].join(":")`) so the
  bundler/test runner does not resolve it statically — keep that pattern if you add SQLite reads.

## Code style in this repo

- Comments explain *why*, in full prose sentences, usually above the declaration; many encode hard-won Windows or
  tool-version behaviour. Keep that tone and do not strip them.
- Interface fields carry doc comments describing what the UI does with them; follow suit when extending wire types.
- Strings the user sees, and many thrown error messages, are Chinese. Design docs live in
  `docs/superpowers/specs/` and `docs/superpowers/plans/` as dated Chinese markdown (`YYYY-MM-DD-topic[-design].md`);
  read the matching spec before reworking a feature it covers.
- `deploy/` (Windows installer + tray panel build) is gitignored and not present in a clone.
