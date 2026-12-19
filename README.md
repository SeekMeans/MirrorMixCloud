# MirrorMixCloud

[中文说明](README.zh-CN.md)

A local desk for sessions already on your machine. Open Claude Code, Codex, and Cursor chats in the browser and keep typing there. MirrorMixCloud does **not** call model APIs; it reads and writes each tool’s own local records and talks to the desktop apps when needed.

Default URL: <http://127.0.0.1:3789>

Requires **Node.js 22+** (uses `node:sqlite`).

## Features

- Browse and continue Claude Code, Codex, and Cursor sessions on this PC
- Send from the web UI into the desktop window when possible; fall back to CLI / queue paths when the screen is locked or the window cannot take input
- Shared project terminals per workspace folder, global shortcut commands, plugins (command tasks, schedules, SSH)
- Named project services in the terminal, with suggested start commands and per-service start, stop and restart
- Read-only Codex paginated SQLite history alongside JSONL transcripts
- Optional remote access via your own tunnel or reverse proxy (still bound to localhost on the app side)

## Windows installer

Maintainers can build a Setup exe on Windows with the local (gitignored) `deploy/build.ps1` script. The installer does not bundle Node.js; it requires Node.js 22+ on the target machine and installs a tray panel to start/stop MirrorMixCloud.

## Quick start

```powershell
npm install
npm start
```


`npm start` builds the client, then starts the server. When you see `MirrorMixCloud listening on http://127.0.0.1:3789`, open that address in a browser.

Development:

```powershell
npm run dev
```

Vite applies changes in `client/` in the browser. Changes in `src/` automatically restart the development server. The watcher runs with stdin closed, so pressing Enter does not restart it.

For the production server, use `npm run build` to rebuild the client into `dist/`, or run `npm start` again.

MirrorMixCloud prefers the project's Claude Code dependency and disables its background updater. Update the dependency manually through npm.

### Configure startup ports

Edit [mirrormix.config.json](mirrormix.config.json) in the project root. Keep the existing `remote` section and restart the affected instance after changing its ports.

| Command | Section | Main `port` | `previewPort` | Default data directory |
|---|---|---:|---:|---|
| `npm start` | `start` | 3789 | 3790 | `~/.mirrormixcloud` |
| `npm run dev`, `npm run serve` | `dev` | 4789 | 4790 | `~/.mirrormixcloud/dev` |

Run `npm start` and `npm run dev` in separate terminals to use <http://127.0.0.1:3789> and <http://127.0.0.1:4789> together. Choose four distinct available ports from 1 to 65535. Omitting `previewPort` uses the main port plus one.

Existing settings and users stay with production. Development starts with separate settings. Both instances still read the same Codex and Claude sessions by default. Avoid sending messages to the same session from both instances at once.

Set `MIRRORMIX_CONFIG` to choose another config file or `AIMISS_DATA_DIR` to override the instance's data directory. Environment variables take priority. Setting only `AIMISS_PORT` also moves the preview port to the next port. To override both ports temporarily, run these commands.

```powershell
$env:AIMISS_PORT = "5800"
$env:AIMISS_PREVIEW_PORT = "5900"
npm run dev
```

Stop each instance with Ctrl+C in its terminal. If the terminal is gone, look up the actual main port and verify the process belongs to the intended instance before stopping it.

```powershell
Get-NetTCPConnection -LocalPort 4789 -State Listen | Select-Object LocalPort, OwningProcess
```

## Connection mode

Unset defaults to `legacy` (original Codex CLI resume/create and Claude inbox / desktop follow / CLI takeover paths). Cursor behavior is unchanged either way.

For Codex and Claude to send through the desktop apps instead, set before start:

```powershell
$env:AIMISS_CONNECTION_MODE = "desktop"
```

Or write `%USERPROFILE%\.mirrormixcloud\connection-mode.json`:

```json
{ "mode": "desktop" }
```

Environment variables win over the file. That file lives outside the repo.

In `desktop` mode the web UI drives the desktop session input via Windows UI Automation and syncs replies from local history. The matching desktop app must be open and signed in. Sessions are matched by full title; open the chat in the desktop app first if it is missing from the sidebar.

## Security

MirrorMixCloud listens on **`127.0.0.1` only**. Do not bind it to `0.0.0.0`. It can send into Claude/Codex/Cursor and open shells in your project folders—exposing it on the public internet is equivalent to handing over the machine.

To use it from a phone or another PC, put a reverse proxy or tunnel in front of `127.0.0.1:3789`, and:

- Serve the outside with **HTTPS** (login uses the Windows account)
- Prefer an extra gate (Tailscale, proxy auth, Cloudflare Access, etc.)
- Keep MirrorMixCloud login enabled; use a strong Windows password

### Tailscale (simple)

```powershell
tailscale serve --bg 3789
```

Open `https://<machine>.<tailnet>.ts.net` from your phone on the same Tailscale account.

### Self-hosted tunnel

Point frp/Caddy/nginx (or similar) at `127.0.0.1:3789`, terminate TLS on the server, and do not expose the raw tunnel port to the internet. If your public origin differs from what the browser uses, set:

```powershell
$env:MIRRORMIX_ALLOWED_ORIGINS = "https://mm.example.com"
npm start
```

## Config tips

| Item | Where |
|---|---|
| Ports | `start` and `dev` in `mirrormix.config.json`, or `AIMISS_PORT` and `AIMISS_PREVIEW_PORT` |
| Connection mode | `AIMISS_CONNECTION_MODE` or `~\.mirrormixcloud\connection-mode.json` |
| Global shortcuts | `~\.mirrormixcloud\commands.json` (or `AIMISS_COMMANDS`) |
| Remote / tunnel settings | `~\.mirrormixcloud\` and optional `mirrormix.config.json` / `MIRRORMIX_CONFIG` |

Pinned chats, quotas, and most “how do I …” details are in the in-app Help page.

## License

[MIT](LICENSE) © tnndworlds
