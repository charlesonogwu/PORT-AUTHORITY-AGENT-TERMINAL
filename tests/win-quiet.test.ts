import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { OFFSCREEN_WINDOW_ARGS, buildLaunchPlan, quietWindowsPlan, resolveChromeBinary, type LaunchChromeOptions } from "../src/core/chrome.js";
import { CdpClient, browserSocketUrl, listCdpPages } from "../src/core/cdp.js";
import { nowIso, type Lane } from "../src/core/lane.js";

const lane: Lane = {
  id: "lane_w", owner: "claude", project: "p", cwd: "/tmp/p", sessionId: "default", chromeDebugPort: 9401,
  chromeProfileDir: "/pp/profiles/w", status: "active", createdAt: nowIso(), lastSeen: nowIso(),
};
const PAGE = "https://example.com/";

test("on Windows Chrome starts without a window, and the URL waits for one", () => {
  for (const mode of ["visible", "background"] as const) {
    const opts: LaunchChromeOptions = { platform: "win32", mode, binaryPath: "chrome.exe", initialUrl: PAGE };
    const quiet = quietWindowsPlan(buildLaunchPlan(lane, opts), opts)!;
    assert.equal(quiet.windowUrl, PAGE);
    assert.ok(quiet.args.includes("--no-startup-window") && !quiet.args.includes(PAGE));
    assert.equal(OFFSCREEN_WINDOW_ARGS.every((arg) => quiet.args.includes(arg)), mode === "background");
  }
  const noUrl: LaunchChromeOptions = { platform: "win32", binaryPath: "chrome.exe" };
  assert.equal(quietWindowsPlan(buildLaunchPlan(lane, noUrl), noUrl)!.windowUrl, "chrome://newtab/");
  for (const headless of [{ mode: "headless" }, { extraArgs: ["--headless=new"] }] as LaunchChromeOptions[]) {
    const opts = { ...noUrl, ...headless };
    assert.equal(quietWindowsPlan(buildLaunchPlan(lane, opts), opts), undefined);
  }
});

test("the window helper is packaged and takes nothing but a fixed action and a process id", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  assert.ok(JSON.parse(await readFile(join(root, "package.json"), "utf8")).files.includes("scripts/window-quiet.ps1"));
  const script = await readFile(join(root, "scripts/window-quiet.ps1"), "utf8");
  assert.match(script, /\[ValidateSet\('behind', 'unlist', 'list'\)\]\[string\]\$Action/);
  assert.match(script, /\[Parameter\(Mandatory = \$true\)\]\[ValidateRange\(1, 2147483647\)\]\[int\]\$ProcessId/);
  assert.doesNotMatch(script, /Invoke-Expression|\biex\b|keybd_event|SetForegroundWindow/i);
});

/** Prints the pid of the foreground window's process each time it changes. */
const WATCHER = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class Front { [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); public static uint Pid() { uint p; GetWindowThreadProcessId(GetForegroundWindow(), out p); return p; } }'
$last = -1
while ($true) { $now = [Front]::Pid(); if ($now -ne $last) { $last = $now; [Console]::Out.WriteLine("$now") }; [Threading.Thread]::Sleep(5) }`;

/** How many windows of a browser Windows gives a taskbar button. */
const LISTED = `param([int]$ProcessId)
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public static class Listed { delegate bool Visit(IntPtr h, IntPtr l); [DllImport("user32.dll")] static extern bool EnumWindows(Visit v, IntPtr l); [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint r); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr Style(IntPtr h, int i); [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n); public static int Count(uint pid) { int n = 0; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var s = new StringBuilder(64); GetClassName(h, s, 64); if (p == pid && IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero && s.ToString() == "Chrome_WidgetWin_1" && ((long)Style(h, -20) & 0x80) == 0) n++; return true; }, IntPtr.Zero); return n; } }'
[Listed]::Count($ProcessId)`;

const cleanups: Array<() => unknown> = [];
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, check: () => unknown, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await pause(50)) if (await check()) return;
  assert.fail(`timed out waiting: ${what}`);
}

/** The real thing: agent tools on a throwaway Chrome, watching who has the keyboard. */
const chrome = process.platform === "win32" && existsSync(resolveChromeBinary()) ? resolveChromeBinary() : undefined;
test("an agent's browser never takes the keyboard on Windows, and quits with its last window", { skip: chrome ? false : "needs Windows with Chrome", timeout: 120_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "portpilot-focus-"));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  const env = { ...process.env, PORTPILOT_HOME: home, PORTPILOT_CHROME_BIN: chrome! } as Record<string, string>;
  const cli = fileURLToPath(new URL("../src/cli/index.js", import.meta.url));
  let supervisor: ChildProcess;
  const startSupervisor = async (): Promise<void> => {
    supervisor = spawn(process.execPath, [cli, "supervisor", "serve"], { env, stdio: "ignore", windowsHide: true });
    await pause(1_500);
  };
  await startSupervisor();
  cleanups.push(() => supervisor.kill());
  const client = new Client({ name: "focus-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env, stderr: "ignore" }));
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> =>
    (await client.callTool({ name, arguments: args })).structuredContent as Record<string, any>;

  const watcherFile = join(home, "front.ps1");
  await writeFile(watcherFile, WATCHER);
  const watcher = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", watcherFile], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  cleanups.push(() => watcher.kill());
  const listedFile = join(home, "listed.ps1");
  await writeFile(listedFile, LISTED);
  const listedWindows = async (pid: number): Promise<number> => Number((await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", listedFile, "-ProcessId", String(pid)], { windowsHide: true })).stdout);
  const front: Array<{ pid: number; step: string }> = [];
  let step = "start";
  watcher.stdout.on("data", (chunk: Buffer) => { for (const line of chunk.toString().split(/\r?\n/)) if (line) front.push({ pid: Number(line), step }); });
  await until("the front window is being watched", () => front.length > 0);

  const html = (title: string): string => `data:text/html,<title>${title}</title><input id=i>`;
  const running = (port: number): Promise<boolean> => browserSocketUrl(port, 1_000).then(() => true, () => false);
  const closeTabs = async (port: number): Promise<void> => {
    for (const tab of await listCdpPages(port)) await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`);
  };
  const browserPids = new Set<number>();
  const open = async (mode: string): Promise<{ laneId: string; port: number; pid: number }> => {
    step = `open ${mode}`;
    const opened = await call("open", { owner: "claude", cwd: home, sessionId: "one", mode, url: html("one") });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const laneId = opened.lane.id as string;
    cleanups.push(() => call("close_browser", { laneId }).catch(() => {}));
    browserPids.add(opened.pid as number);
    const port = opened.lane.chromeDebugPort as number;
    await until("one window, on the asked page", async () => (await listCdpPages(port)).map((tab) => tab.title).join() === "one");
    return { laneId, port, pid: opened.pid as number };
  };

  const visible = await open("visible");
  step = "page tools";
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "page", "newtab", "--lane-id", visible.laneId, "--url", html("cli"), "--json"], { env, windowsHide: true });
  const fromCli = JSON.parse(stdout).tab;
  assert.equal(fromCli.title, "cli");
  assert.equal((await call("page_closetab", { laneId: visible.laneId, tab: fromCli.id })).result?.closed, true);
  const { tab } = await call("page_newtab", { laneId: visible.laneId, url: html("two") });
  assert.equal((await call("page_fill", { laneId: visible.laneId, tab: tab.id, selector: "#i", value: "x" })).result?.filled, true);
  const drawn = await call("page_eval", { laneId: visible.laneId, tab: tab.id, expression: "Promise.race([new Promise(r => requestAnimationFrame(() => r('drawn'))), new Promise(r => setTimeout(() => r('paused'), 2000))])" });
  assert.equal(drawn.value, "drawn", "the page keeps running behind the user's windows");
  assert.ok((await call("page_screenshot", { laneId: visible.laneId, tab: tab.id })).screenshot?.bytes > 0);

  // Chrome reopens the way its last window was, and a maximized one is the hardest to keep quiet.
  // Maximizing takes the keyboard, so don't do it on a computer someone is using.
  if (process.env.CI) {
    const browser = await CdpClient.connect(await browserSocketUrl(visible.port));
    const { windowId } = await browser.send("Browser.getWindowForTarget", { targetId: tab.id });
    await browser.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "maximized" } });
    browser.close();
    await pause(500);
  }
  step = "one tab left";
  await fetch(`http://127.0.0.1:${visible.port}/json/close/${tab.id}`);
  await pause(2_000);
  assert.equal(await running(visible.port), true, "closing one of two tabs keeps the browser");
  await closeTabs(visible.port);
  await until("Chrome quits with its last window", async () => !(await running(visible.port)));

  const maximized = await open("visible");
  step = "after a supervisor restart";
  supervisor!.kill();
  await pause(500);
  await startSupervisor();
  assert.equal(await running(maximized.port), true, "browsers outlive the supervisor");
  await closeTabs(maximized.port);
  await until("a new supervisor picks the browser up", async () => !(await running(maximized.port)), 20_000);

  const background = await open("background");
  // Agents make parallel calls; the helper must handle every window, not one of them twice.
  const [extra] = (await Promise.all(["two", "three", "four"].map((title) => call("page_newtab", { laneId: background.laneId, url: html(title) })))).map((result) => result.tab);
  assert.equal(await listedWindows(background.pid), 0, "off-screen windows have no taskbar button");
  const asked = Date.now();
  for (const tab of ["one", extra.id]) assert.ok((await call("page_screenshot", { laneId: background.laneId, tab })).screenshot?.bytes > 0);
  assert.ok(Date.now() - asked < 8_000, `the first off-screen screenshots took ${Date.now() - asked} ms; a hidden window takes about 20 s`);
  // Showing a browser takes the keyboard on purpose, so that is only tried on CI too.
  if (process.env.CI) {
    step = "show";
    assert.equal((await call("show_browser", { laneId: background.laneId, tab: extra.id })).shown, true);
    const where = async (): Promise<string> => (await Promise.all([extra.id, "one"].map(async (tab) =>
      (await call("page_eval", { laneId: background.laneId, tab, expression: "[document.hasFocus() ? 'front' : 'behind', screenX > -10000 ? 'on screen' : 'off screen'].join(' ')" })).value))).join(", ");
    await pause(1_000);
    assert.equal(await where(), "front on screen, behind on screen", "the asked page, then the other one");
  }
  await call("close_browser", { laneId: background.laneId });
  await pause(500);
  const stolen = [...new Set(front.filter((entry) => browserPids.has(entry.pid)).map((entry) => entry.step))];
  // On CI these steps maximize the window, which is what a user would do, and show it.
  assert.deepEqual(stolen.filter((name) => !process.env.CI || !["page tools", "show"].includes(name)), [], "steps where the agent's browser had the keyboard");
});
