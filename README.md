<p align="center">
  <img src="assets/paat-readme-banner.png" alt="Port Authority Agent Terminal" width="720" />
</p>

# Port Authority Agent Terminal (`PAAT`)

> **Air-traffic control for the AI agents that use your web browser.**
> Give Claude, Codex, Cursor and friends each their own browser — Chrome,
> Edge, or Firefox — with its own port, profile, and window, so they never
> collide on the same machine.

A fast-growing share of what happens in a web browser is now driven by AI
agents, not people. They log into sites, fill out forms, shop, and pull data,
and to do any of it they each need to drive a real browser. Run several
agents on one machine and they start fighting over the same browser: one ends up
steering another's window, breaks a login, or reports on the wrong page.

`PAAT` is a small CLI, MCP server, and native dashboard you run locally. Before
any agent opens a browser, it asks `PAAT` for a **lane**: its own app port, its
own remote-debugging port, and its own dedicated browser profile (Chrome, Edge,
or Firefox). `PAAT` then guarantees, on every check, that an agent only ever
attaches to the browser running its own profile, never a sibling agent's — and
its `page_*` tools drive all three backends through one interface.

<p align="center">
  <img src="assets/demo.gif" alt="Port Pilot dashboard: four AI agents, four isolated Chrome lanes" width="900" />
  <br/>
  <em>Four agents (Cloudflare API keys, AWS IAM, eBay, Newegg), each in its own isolated Chrome lane on one live dashboard. &nbsp;<a href="assets/demo.mp4">▶ Watch as video (MP4)</a></em>
</p>

[![Platforms](https://img.shields.io/badge/platform-Windows%20%2B%20macOS-0078d4)]()
[![CI](https://img.shields.io/github/actions/workflow/status/charlesonogwu/port-authority-agent-terminal/ci.yml?branch=main)](https://github.com/charlesonogwu/port-authority-agent-terminal/actions)
[![npm](https://img.shields.io/npm/v/port-authority-agent-terminal-mcp.svg)](https://www.npmjs.com/package/port-authority-agent-terminal-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

---

## Install

**Prereq:** Node.js ≥ 22.4 (from <https://nodejs.org/>). CDP and Firefox BiDi use Node's native WebSocket client.

```
npm install -g port-authority-agent-terminal-mcp
```

Pre-built, ~5 seconds, no build step. You get three interchangeable CLI aliases
(`paat`, `port-authority`, `portpilot`, all the same binary), a dashboard you
open with `paat dashboard`, and the MCP server auto-wired into Claude Desktop /
Codex Desktop / Claude Code if any are installed. Upgrading is the same command.

<details>
<summary>Other ways to install</summary>

- **From GitHub `main`** (bleeding edge; builds on your machine, needs `git` + Rust):
  `npm install -g github:charlesonogwu/port-authority-agent-terminal`
- **PowerShell installer** (also runs `paat config init` + prints next steps; add `-Autostart` to start at login):
  `iwr -useb https://raw.githubusercontent.com/charlesonogwu/port-authority-agent-terminal/main/scripts/install.ps1 | iex`

</details>

> **Platform.** Windows and macOS have CI coverage. On macOS, PortPilot only
> attaches after `lsof` plus `ps` proves the browser command line contains the
> lane's dedicated profile. Unknown, personal, and foreign profiles are refused.
> Native macOS `.app` packaging, signing, Dock integration, and login-start are
> not included yet.

---

## The problem

Run more than one local AI agent and they collide. Two agents both reach for
Chrome debug port `9222` (the port every CDP tutorial uses), and the second
**silently attaches to the first one's browser**. It tests the wrong app,
inherits stale cookies, overwrites work. You only notice when an agent
confidently reports "the homepage looks great" about a different repo. Worse,
two agents sharing one `--user-data-dir` **corrupt each other's profile**:
Chrome's SingletonLock breaks, sessions invalidate, extensions reset.

`PAAT` hands each `(agent, project)` pair a separate **lane** so that never
happens.

## What a lane is

| Field             | What it is                                                            |
|-------------------|-----------------------------------------------------------------------|
| `owner`           | Which agent: `claude`, `codex`, `gemini`, `cursor`, `copilot`, …       |
| `project`         | Slug derived from the project directory                               |
| `cwd`             | Absolute project working directory                                    |
| `appPort`         | A free port in the app range (default `3000-3099`)                    |
| `chromeDebugPort` | A free port in the Chrome debug range (default `9322-9399`)           |
| `chromeProfileDir`| Dedicated `--user-data-dir` (persists logins across sessions)         |
| `sessionId`       | Optional: lets one agent run several Chromes in the same project       |
| `status`          | `reserved` → `active` → `stale` → `released`                          |

Lanes live in `~/.portpilot/lanes.json`, guarded by a lockfile so concurrent
writes can't corrupt the registry.

## Wire it into your agents

The installer auto-wires the MCP server into Claude Desktop / Codex Desktop /
Claude Code. To do it by hand, add this block to the desktop's config.

**Claude Desktop**, in `%APPDATA%\Claude\claude_desktop_config.json`:

```json
{ "mcpServers": { "paat": { "command": "paat", "args": ["mcp"] } } }
```

**Codex Desktop**, in `~\.codex\config.toml`:

```toml
[mcp_servers.paat]
command = "paat"
args = ["mcp"]
```

Restart the app and the agent has these tools:

- **`open`** — reserve + launch + navigate in one call, the one to reach for.
  Takes `browser: "chrome" | "edge" | "firefox"` (default chrome, or whatever
  you picked as the dashboard's default browser).
- Lane management: `reserve_lane`, `check_lane`, `release_lane`, `close_browser`,
  `launch_browser_lane` (any backend), `launch_chrome_lane` (kept for
  back-compat), `list_lanes`, `find_free_lane`, `scan_ports`, `doctor`.
- **Page control** — drive the lane's browser through one uniform interface,
  whatever the backend: `page_tabs`, `page_goto` (navigate + wait for load),
  `page_eval` (JS expression → JSON value), `page_text`, `page_click`,
  `page_fill`, `page_screenshot`, `page_newtab`, `page_closetab` (only tabs an
  agent opened and nobody else used). Chrome/Edge are driven over CDP, Firefox
  over WebDriver BiDi — the tools hide the difference. Page control only ever
  touches the lane's own browser (safe-attach verdict required), never your
  personal one.

Then a prompt like *"Open https://example.com via PAAT in this folder"* just works:
the agent calls `open` and the session appears on the dashboard.

### Use PortPilot in T3 Code, Codex, or Claude Code

The MCP connection supplies browser tools; it does not itself add a slash
command. The npm installer adds a task-scoped **PortPilot** skill to Codex and
Claude Code. This includes Claude Code's graphical **Code tab inside Claude
Desktop**, but not ordinary Claude Desktop Chat or Cowork.

In the **T3 Code GUI**, type `/portpilot` to filter the picker, select
**`/skill:Portpilot`**, then describe the browser task. T3 Code may also show
an older **`/skill:Use Portpilot`** plugin entry; the `Portpilot` entry is the
task-scoped skill described here. In Codex, you can also write
`$portpilot <browser task>`. In Claude Code, use `/portpilot <browser task>`.
For example:

```text
$portpilot Search eBay for a used Pixel 7 and summarize three listings.
```

OpenCode's standalone CLI can have a separate custom `/portpilot` command,
but `paat install-skill all` does not install that command or an OpenCode skill.
In an OpenCode-backed T3 thread, the `/skill:Portpilot` picker entry appears
when the skill is installed in a shared directory such as
`~/.agents/skills/portpilot`.

For that task, the agent must use PortPilot MCP only. It will not silently
fall back to built-in web search, another browser tool, or a personal browser
profile. If PortPilot is disconnected, it stops and tells you instead. The
skill also keeps one lane for the task and uses `page_newtab` when it needs
more pages, avoiding unnecessary full-browser processes.

To reinstall the skill without reinstalling the package:

```text
paat install-skill all
```

PortPilot updates only copies it installed. An upgrade replaces only the files
PortPilot put there, backs up any of them you edited (to
`~/.portpilot/skill-backups/`, outside the skills folders so a backup never
loads as a second copy of the skill), and keeps files you added yourself. A
`portpilot` folder PortPilot didn't create, or one whose `SKILL.md` you renamed
to switch the skill off, is left unchanged, and PortPilot never writes or
deletes through a link at or inside the `portpilot` folder.

The npm installer adds the skill only for apps that are already installed
(their `~/.codex` or `~/.claude` folder exists), never under `sudo`, and not
when PortPilot is installed as another project's dependency. Set
`PAAT_SKIP_INSTALL_SKILL=1` (or `PAAT_SKIP_INSTALL_MCP=1`, which also skips
the MCP wiring) to turn it off.

The MCP entry for Claude Code is still written by Claude Code's own
`claude mcp add`. If the standalone `claude` command isn't available, PortPilot
skips that step and tells you the command to run, rather than editing
`~/.claude.json` itself while Claude Code may be writing it.

### Persistent browser lifetime

The native PortPilot app starts one local supervisor that owns persistent
browser launches. MCP servers and CLI commands are clients of that supervisor;
they do not own the Chrome, Edge, or Firefox process tree. An MCP cancellation,
agent restart, or controller disconnect therefore does not close every browser.
Restarted agents reconnect only after PortPilot re-verifies the exact lane,
browser, profile, debugging port, and live process.

`release_lane` only changes registry bookkeeping. To actually exit one browser,
call `close_browser` (or `paat close-browser`), which performs a fresh ownership
check and refuses foreign or unverifiable processes. If the supervisor is not
running, persistent launch fails clearly instead of falling back to a
controller-owned browser; open or restart the PortPilot dashboard and retry.

## Browser backends

Every lane has a browser backend — pass `browser` to `open` / `reserve_lane`,
or set a default in the dashboard (used only when the agent doesn't ask for
one explicitly):

| Backend | Protocol on the debug port | Modes | Tab list on dashboard |
|---|---|---|---|
| `chrome` *(default)* | Chrome DevTools Protocol (CDP) | visible, background, headless | yes |
| `edge` | CDP (Edge is Chromium) | visible, background, headless | yes |
| `firefox` | **WebDriver BiDi** (`ws://127.0.0.1:<port>/session`) — NOT CDP | visible, headless (`background` is refused: Firefox has no off-screen positioning) | no — use `page_tabs` |

Each backend gets its own dedicated PortPilot profile (never your personal
browser), and chrome/edge/firefox lanes for the same (owner, cwd, session) are
three distinct lanes. Agents with their own CDP tooling can drive chrome/edge
directly; for firefox, use the `page_*` tools — they speak BiDi for you.

## Launch modes

`open` and `launch_browser_lane` (and `paat open` / `paat launch-chrome`) take a `mode`:

| Mode | Window | Use it for |
|---|---|---|
| `visible` *(default)* | Normal window on your desktop | Manual steps: logging in, solving a captcha |
| `background` | **Real headed browser rendered fully off-screen.** Never appears on a monitor, never steals focus | Non-interactive read/click automation. Same cookies, extensions, and anti-bot fingerprint as a normal browser. Chrome/Edge only. |
| `headless` | No window (`--headless=new`; `-headless` on Firefox) | Lowest footprint, but many sites detect and block headless browsers. |

On macOS and Windows every mode is quiet: windows open behind yours and never
take the screen or keyboard. On macOS `background` is a normal window behind
yours too, because macOS doesn't keep windows off-screen. When you need to act in
the browser, the agent brings it to the front with `show_browser`, or run
`portpilot page show`. On Windows each extra page an agent opens gets its own
window instead of a tab, because Chrome takes the keyboard for a new tab. Firefox
on Windows is not covered: it still opens on top.
Nor, on macOS, is a browser set through `PORTPILOT_CHROME_BIN` that isn't inside
an `.app`: macOS can only start apps in the background.

Set a machine-wide default with `chromeMode` in `~/.portpilot/config.json` or the
`PORTPILOT_CHROME_MODE` env var. Precedence: **per-call `mode` > env var > config
> `visible`**.

> **Background-mode contract:** to keep the window off-screen, your CDP client
> must not call `Page.bringToFront()` or `Browser.setWindowBounds` with on-screen
> coordinates, since both re-raise the window. Read and click freely; just don't
> re-home the window.

## Drop-in prompt for your agents

Running several agents across different folders? Paste this into any of them
(system prompt, `CLAUDE.md`, `AGENTS.md`, or a one-off message):

```text
This machine runs multiple AI agents in parallel across different project
folders. Whenever a task here needs to drive a real browser (logging into a
site, scraping, clicking through a web app or dashboard, or any automation),
go through PortPilot instead of launching a browser yourself on a hardcoded
debug port. PortPilot hands you your own debug port and an isolated profile
so you never collide with another agent's browser, and the human can watch
every live session on a dashboard.

How to use it:

1. Claim a browser in one call. Use the `open` MCP tool with:
   - owner: identify WHICH AGENT YOU ARE and pass that name only. If you are
     Claude use "claude", if you are Codex use "codex", likewise "cursor",
     "gemini", "windsurf", "copilot", "goose", "opencode", etc. This is how
     the dashboard shows the human which agent is driving each browser, so be
     honest about your own identity. No suffixes, batch numbers, or task IDs;
     put any per-task distinction in sessionId instead.
   - cwd: this project's absolute path.
   - browser (optional): "chrome", "edge", or "firefox". Omit it unless the
     human asked for a specific browser — the human's configured default
     applies when you don't specify.
   - url (optional): the first page to open.
   - mode: "background" for non-interactive read/click automation (a real
     headed browser that stays off-screen and never steals focus; chrome/edge
     only); "visible" when a human must log in or solve a captcha; "headless"
     only if you know the target site allows it. Firefox supports visible and
     headless only.
   - sessionId (optional): only when you need several separate browsers in
     this same project at once.
2. Drive the page. Two options:
   - PortPilot's page_* tools work on EVERY backend: page_goto (navigate +
     wait), page_eval (run a JS expression, get JSON back), page_text,
     page_click, page_fill, page_screenshot, page_tabs, page_newtab. Close
     tabs you opened with page_closetab when done. For FIREFOX lanes
     these are the way — the debug port speaks WebDriver BiDi, not CDP.
   - For chrome/edge lanes you may instead connect your own CDP client
     (puppeteer-core browserURL, Playwright connectOverCDP) to
     http://127.0.0.1:<chromeDebugPort> from the response.
3. Respect the safety verdict: if check_lane returns unsafe-foreign-chrome or
   unsafe-unknown, that port belongs to another agent, so back off, do not
   attach, and never force-kill someone else's browser.
4. Background-mode rule: if you launched in "background" mode, do NOT call
   Page.bringToFront() or Browser.setWindowBounds with on-screen coordinates,
   since both yank the window onto the user's screen.
5. Release when finished: call release_lane (it does not kill the browser).
   Use close_browser only when the browser itself should explicitly exit.

No PortPilot MCP tools in this agent? Use the CLI instead:
   paat open --owner <you> --cwd "<path>" --browser chrome --mode background
   paat page goto --owner <you> --cwd "<path>" --url https://example.com
then drive it with `paat page <tabs|newtab|closetab|goto|eval|text|click|fill|screenshot>`.
`paat dashboard` opens the live view.
```

The whole point is composability: every agent passes `owner = <its own name>`
and `cwd = <its own folder>`, and PortPilot keeps their browsers (ports,
profiles, and focus) from ever stepping on each other.

## Real-world recipes

How `PAAT` actually gets used. Two patterns cover most of it.

### Recipe 1: Log in once, automate for hours

The most common flow. An agent has to drive a site behind a login it can't (or
shouldn't) do itself, like a marketplace seller dashboard, a SaaS console, or an
account gated by SMS / billing / identity screens.

1. The agent opens a **visible** lane: `open` with `owner=<llm>`, `cwd=<project>`,
   a `sessionId` for the task, the login/settings `url`, and `mode="visible"`.
   A real Chrome window appears.
2. **The human logs in once** in that window, including any first-time
   verification (phone, bank, captcha) the agent must not touch.
3. The agent drives the page — with the `page_*` tools (any backend), or its
   own CDP client on chrome/edge lanes: reads the DOM, clicks, fills forms,
   uploads files.
4. **It keeps working.** The lane's dedicated profile is persistent, so the login
   survives across agent sessions. Come back hours later, reattach to the same
   debug port, still signed in, no re-auth.

The human does the one thing only a human can; the agent does everything else,
indefinitely, without ever clobbering another agent's browser.

### Recipe 2: Raw CDP, no framework required

You don't need Puppeteer or Playwright. Every chrome/edge lane exposes a
standard Chrome DevTools-Protocol endpoint at
`http://127.0.0.1:<chromeDebugPort>/json`, so a dozen lines in any language is
enough (Firefox lanes speak WebDriver BiDi instead — use the `page_*` MCP
tools or `paat page`, which work on every backend):

```python
import requests, json, asyncio, websockets

PORT = 9322  # the chromeDebugPort PAAT assigned this lane

async def run(expr):
    tabs = requests.get(f"http://127.0.0.1:{PORT}/json", timeout=5).json()
    page = next(t for t in tabs if t["type"] == "page")
    async with websockets.connect(page["webSocketDebuggerUrl"]) as ws:
        await ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
            "params": {"expression": expr, "returnByValue": True, "awaitPromise": True}}))
        print(json.loads(await ws.recv()))

asyncio.run(run("document.body.innerText"))
```

The debug-port URL is a stable contract: read the DOM, click buttons, set file
inputs (`DOM.setFileInputFiles`), or synthesize real keystrokes
(`Input.insertText`) for stubborn framework-driven forms that ignore programmatic
value writes. This is the reliable fallback when a browser-automation extension
isn't connected.

### Tips from the field

- **`stale` ≠ dead.** A lane can read `stale` (the owning agent hasn't checked in)
  while its Chrome is alive and the debug port still answers. Before re-opening,
  probe `http://127.0.0.1:<port>/json/version`. If it responds, just reattach.
  Re-opening would spin up a fresh, logged-out profile and lose the session.
- **One tab, navigate in place.** `window.open` is popup-blocked without a user
  gesture. To visit another page mid-task, set `location.href` and come back via
  a stable URL (a draft link, a permalink) rather than juggling tabs.
- **Headed beats headless for real sites.** Many sites block `--headless`. Use
  `mode="background"` for a real headed browser that renders off-screen, with the
  same fingerprint as a normal window, but nothing pops up or steals focus.

## Vault sign-in

Agents can sign in with logins saved in a Bitwarden vault, without the password ever reaching the agent.

```bash
npm install -g @bitwarden/cli
# once per computer, in a terminal: asks for the API key and master password with typing hidden
portpilot vault setup
# or from files, each holding one value (delete them afterwards)
portpilot vault setup --master-password-file m.txt --client-id-file id.txt --client-secret-file secret.txt
portpilot vault list
```

An agent then calls `vault_sign_in` with a lane and an exact item name such as `John's Amazon`. PortPilot:

- refuses unless the tab is on a site saved with that login, over https, and checks again inside the page at the moment of typing;
- types the password only into a visible `<input type="password">`, also when the agent passes a selector, and returns which fields it filled, never the values;
- requires `userConfirmed` for logins in the Bitwarden folder named **Ask first**.

Several accounts on one service work side by side: name each login (`Tyler's Supabase`, `Work Supabase`). `vault_link_project`, or `portpilot vault project --item "Tyler's Supabase" --name lash-booking`, records which projects an account is used for, and `vault_list` returns them. The list is a plain text custom field named **Projects** on the login, comma-separated, so it syncs to every computer and you can edit it in Bitwarden. A hidden field with that name is ignored.

Each computer keeps a Bitwarden device session key, so the vault reopens after restarts: DPAPI on Windows, the login Keychain on macOS, a file readable only by you on Linux. PortPilot never stores the master password. The Bitwarden CLI does keep the API key in its own data file (`~/.portpilot/vault/bw/data.json`, readable by your user) because it needs it to renew its sign-in; keep that folder out of shared backups. `portpilot vault lock` forgets the session; `portpilot vault disconnect` also deletes that folder, API key included, even if `bw` has been uninstalled.

Bitwarden's URI match settings are honoured: Default and Base domain allow the site and its subdomains (a leading `www.` is dropped, except where that would leave a shared suffix like `gov.uk`; for hosts that rent out subdomains, like `wordpress.com`, only the host itself), Host needs the exact host and port, Starts with and Exact compare the whole URL, and Regular expression and Never are not used. Logins in **Ask first**, in folders nested under it (`Ask first/Banks`), or in a folder this computer can't see, and logins set to ask for the master password again, all need confirmation. Every sign-in syncs first, so a login moved into Ask first elsewhere is gated at once. If Bitwarden can't be reached, sign-in uses the last synced copy and returns `stale: true` with `lastSync`; any other sync failure stops the sign-in. Setup signs in to a fresh Bitwarden data folder and swaps it in only when that worked, so a typo or an outage leaves a working computer connected. The snap package of `bw` can't reach `~/.portpilot`; install it from npm. The fill runs in an isolated script world, so the page's own scripts can't read it or tamper with its checks, and in Chrome and Edge it is tied to that exact page, so a redirect at the last moment gets nothing.

Limits: an agent with shell access on the same computer could still read the vault while it is unlocked, or read a filled field with `page_eval`. The browser's debug port has no password, so another account signed in to the same computer could do that too. Vault sign-in keeps passwords out of chats, logs and tool results in normal use; it is not a sandbox against a hostile agent.

## Safety contract

| Verdict from `check_lane` | Meaning |
|---|---|
| `safe-free`              | Debug port is free. You may launch the lane's browser with its profile. |
| `safe-attach`            | Debug port holds **the lane's browser with the matching profile**. You may attach. |
| `unsafe-foreign-chrome`  | Debug port holds the right kind of browser but a *different* profile. **Do not attach.** |
| `unsafe-unknown`         | Debug port holds some other process (for a Firefox lane, even a Chrome counts). **Do not attach.** |

`unsafe-*` verdicts make `paat check` exit 3 and `launch-chrome` / `open` refuse.
**`PAAT` never kills a process on its own.** The dashboard's manual Kill button is
the only path to termination, and it refuses anything that isn't Chromium-family.

## CLI

| Command | Purpose |
|---|---|
| `paat list`                               | List every lane |
| `paat list --cwd <p> --purpose <tag>`     | Find saved profiles by workspace and intended purpose |
| `paat remember-profile --lane-id <PPID> --label "Vendor support" --purpose vendor-portal` | Generic metadata (not a confirmed website login) |
| `paat remember-login --lane-id <PPID> --website example.com --confirmed --account-label "Work"` | Record a website login only after explicit user confirmation |
| `paat find-login --cwd /path/to/project --website example.com --account-label "Work" --json` | Find confirmed saved logins, then reopen the exact returned PPID |
| `paat status`                             | List + live port observations + warnings |
| `paat reserve --owner <n> --cwd <p> --task <s>` | Reserve a lane (idempotent per owner+cwd+session) |
| `paat check --owner <n> --cwd <p>`        | Verify the lane is safe to use right now |
| `paat release --owner <n> --cwd <p>`      | Release a lane (does NOT kill Chrome) |
| `paat open --owner <n> --cwd <p> [--browser chrome\|edge\|firefox] [--url <u>] [--mode ...]` | Reserve + launch + navigate in one step |
| `paat open --lane-id <PPID> [--url <u>]` | Reopen one exact saved browser profile by immutable identity |
| `paat adopt-profile --owner <n> --cwd <p> --profile-dir <path>` | Explicitly adopt an orphan beneath `~/.portpilot/profiles` |
| `paat launch-chrome --owner <n> --cwd <p> [--mode visible\|background\|headless]` | Launch Chrome bound to the lane |
| `paat page <tabs\|goto\|eval\|text\|click\|fill\|screenshot> --owner <n> --cwd <p>` | Drive the lane's browser (CDP or BiDi, same commands) |
| `paat next [--range 9322-9399]`           | Print the next free port in a range |
| `paat doctor`                             | Audit registry vs. live ports |
| `paat prune [--all] [--older-than 24h]`   | Garbage-collect released lanes |
| `paat config show` / `config init`        | Show / regenerate per-machine config |
| `paat dashboard`                          | Open the live dashboard |
| `paat mcp`                                | Run as an MCP stdio server |

Add `--json` to any command for machine-readable output.

Profile labels and purpose tags are local organizational metadata. They let an
agent find the same immutable PPID across tasks and agent owners, but they do
not claim or verify that any website is currently signed in. If several saved
profiles match, PortPilot returns every candidate and requires an exact PPID
instead of guessing.

### Confirmed saved website logins

After the user explicitly confirms a login in an exact PortPilot profile, use
`remember-login --lane-id <PPID> --website example.com --confirmed` (MCP:
`remember_login` with `confirmed: true`). An optional `accountLabel`, such as
"Work", distinguishes accounts. Never infer confirmation from a purpose tag or
page content. Records contain `website`, `confirmedAt`, and optional
`accountLabel`, and remain tied to the immutable PPID.

For later requests, first use `find-login --cwd /path/to/project --website
example.com --json` (MCP: `find_saved_login`). Lookup crosses agent owners and
matches the exact normalized hostname including port: `example.com:8443` is
distinct from `example.com`, `www.example.com`, and other subdomains. Missing or
unverifiable profiles remain candidates for ambiguity checks and are reported in
`unavailableProfileIds`. On one match with a non-null `reconnect`, use
`open --lane-id <returned-PPID>` (MCP: `open` with `laneId`). If that one profile
is unavailable (`reconnect: null`), stop and ask the user to restore or verify
the exact managed profile; do not create a replacement.
On no matches, stop and report failure; on ambiguity, ask which PPID/account to
use. Never create a replacement profile to satisfy a saved-login request.

This is local metadata exposed to the requesting agent. It contains no
credentials, passwords, cookies, or tokens and does not prove current
authentication. Generic labels/purpose tags remain supported separately.
Choose account labels with that visibility in mind.

Release is permitted and preserves saved-login records. Ordinary lane removal,
registry pruning, and profile pruning protect saved logins. Explicit profile
forgetting is destructive: after profile deletion, matching registry cleanup is
atomic. Use it only when intentionally discarding that saved profile.

## Live dashboard

`paat dashboard` (or the desktop shortcut) opens a native window listing every
live lane: one row per Chrome process, grouped by project, with the owner agent,
debug port, current tabs, and a click-to-confirm **Kill** button that refuses
non-Chrome PIDs. It polls a few times a minute and pauses while minimized, so it
costs nothing when you're not looking. No browser tab, no localhost server.

## Storage layout

```
~/.portpilot/
├── config.json     # per-machine cap, port ranges, default mode + default browser
├── lanes.json      # the lane registry, single source of intent
├── lanes.json.lock # exclusive lock for safe concurrent writes
├── profiles/       # one persistent browser profile per lane
│                   # (--user-data-dir for chrome/edge, -profile for firefox)
└── shots/          # PNGs saved by page_screenshot
```

Override the location with `PORTPILOT_HOME=<path>`.

## Building from source

```powershell
git clone https://github.com/charlesonogwu/port-authority-agent-terminal.git
cd port-authority-agent-terminal
npm install
npm run build      # CLI + MCP + native dashboard (the dashboard needs Rust)
npm link           # exposes paat / port-authority / portpilot on PATH
```

Just want the CLI + MCP without the dashboard? `npm run build:server` (TypeScript
only, no Rust). `npm test` runs the full suite (300+ tests covering the allocator,
registry, lockfile, browser safety verdicts, page-control JS generation, prune
semantics, security validators, and end-to-end CLI integration).

## Architecture

```
src/
  core/        lane types, paths, lockfile, registry, port scanner,
               Chrome safety verdicts + launch planning, allocator, config
  cli/         argument parsing + command dispatch
  dashboard/   live snapshot builder, agent inference, Chrome kill/focus/launch
  mcp/         MCP stdio server exposing the same core lib
gui/           native Tauri dashboard (React + Vite frontend, Rust shell)
scripts/       install.ps1, build helpers, postinstall
tests/         node:test suites
```

## Contributing

Bug reports, ideas, and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
