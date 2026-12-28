import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HARDENING_ARGS, buildLaunchPlan, macOsChromeCandidates, quietMacPlan, quietWindowsPlan, type LaunchChromeOptions } from "../src/core/chrome.js";
import { frontmostMacPid, macAppBundle } from "../src/core/mac-app.js";
import { nowIso, type Lane } from "../src/core/lane.js";

const lane: Lane = {
  id: "lane_q", owner: "claude", project: "p", cwd: "/tmp/p", sessionId: "default", chromeDebugPort: 9400,
  chromeProfileDir: "/pp/profiles/q", status: "active", createdAt: nowIso(), lastSeen: nowIso(),
};
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const URL = "https://example.com/";

test("Linux launch arguments are exactly what they were", () => {
  const base = ["--remote-debugging-port=9400", "--user-data-dir=/pp/profiles/q", "--no-first-run", "--no-default-browser-check", ...HARDENING_ARGS];
  const extra = { visible: [], background: ["--window-position=-32000,-32000", "--window-size=1280,1000"], headless: ["--headless=new"] };
  for (const mode of ["visible", "background", "headless"] as const) {
    const opts: LaunchChromeOptions = { platform: "linux", mode, binaryPath: "chrome", initialUrl: URL };
    const plan = buildLaunchPlan(lane, opts);
    assert.deepEqual(plan.args, [...base, ...extra[mode], URL]);
    assert.equal(quietMacPlan({ ...plan, binary: CHROME }, opts), undefined);
    assert.equal(quietWindowsPlan(plan, opts), undefined);
  }
});

test("on macOS Chrome starts through its app, without a window, and the URL waits for one", () => {
  for (const mode of ["visible", "background"] as const) {
    const opts: LaunchChromeOptions = { platform: "darwin", mode, binaryPath: CHROME, initialUrl: URL };
    const quiet = quietMacPlan(buildLaunchPlan(lane, opts), opts)!;
    assert.equal(quiet.bundle, "/Applications/Google Chrome.app");
    assert.equal(quiet.windowUrl, URL);
    assert.ok(quiet.args.includes("--no-startup-window") && !quiet.args.includes(URL));
    assert.ok(!quiet.args.some((arg) => arg.includes("-32000")), "macOS moves such a window back on screen");
  }
  const noUrl: LaunchChromeOptions = { platform: "darwin", binaryPath: CHROME };
  const quiet = quietMacPlan(buildLaunchPlan(lane, noUrl), noUrl)!;
  assert.equal(quiet.windowUrl, "chrome://newtab/");
  assert.ok(quiet.args.includes("--disable-default-apps"));
  const headless: LaunchChromeOptions = { ...noUrl, mode: "headless" };
  assert.equal(quietMacPlan(buildLaunchPlan(lane, headless), headless), undefined);
});

test("macAppBundle finds the app around a binary", () => {
  assert.equal(macAppBundle(CHROME), "/Applications/Google Chrome.app");
  assert.equal(macAppBundle("/usr/local/bin/chrome"), undefined);
});

/**
 * The real thing: agent tools on a throwaway Chrome, watching which app is in
 * front the whole time. It never calls show_browser, which takes the screen.
 */
const chrome = process.platform === "darwin" ? macOsChromeCandidates().find((path) => existsSync(path)) : undefined;
const cleanups: Array<() => unknown> = [];
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

test("an agent's browser never comes to the front on macOS", { skip: chrome ? false : "needs macOS with Chrome", timeout: 90_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "portpilot-focus-"));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  // Its own ports: other test files reserve from the default range at the same time.
  await writeFile(join(home, "config.json"), JSON.stringify({ version: 1, chromeDebugRange: { start: 9700, end: 9749 } }));
  const env = { ...process.env, PORTPILOT_HOME: home, PORTPILOT_CHROME_BIN: chrome! } as Record<string, string>;
  const cli = fileURLToPath(new globalThis.URL("../src/cli/index.js", import.meta.url));
  const supervisor: ChildProcess = spawn(process.execPath, [cli, "supervisor", "serve"], { env, stdio: "ignore" });
  cleanups.push(() => supervisor.kill());
  const client = new Client({ name: "focus-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env, stderr: "ignore" }));
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> =>
    (await client.callTool({ name, arguments: args })).structuredContent as Record<string, any>;

  // A tab shows its address until the page has loaded, which takes a moment on a slow Mac.
  const titlesOnce = async (laneId: string, loaded: string): Promise<string[]> => {
    for (let i = 0; ; i += 1) {
      const titles = (await call("page_tabs", { laneId })).tabs.map((tab: { title: string }) => tab.title) as string[];
      if (titles.includes(loaded) || i === 50) return titles;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  // Every app that was in front, and the step it was seen in.
  const seen: Array<{ pid: number | undefined; step: string }> = [];
  let step = "start";
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      seen.push({ pid: await frontmostMacPid(), step });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  const during = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    step = name;
    const result = await fn();
    await new Promise((resolve) => setTimeout(resolve, 500)); // activation can come a moment later
    return result;
  };
  const html = (title: string) => `data:text/html,<title>${title}</title><input id=i><button id=b>b</button>`;
  const browserPids = new Set<number>();

  for (let i = 0; i < 40 && !existsSync(join(home, "supervisor.sock")); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    for (const mode of ["visible", "background"]) {
      const opened = await during(`open ${mode}`, () => call("open", { owner: "claude", cwd: home, sessionId: mode, mode, url: html("one") }));
      const laneId = opened.lane?.id as string;
      cleanups.push(() => call("close_browser", { laneId }).catch(() => {}));
      assert.equal(opened.ok, true, JSON.stringify(opened));
      browserPids.add(opened.pid as number);
      const port = opened.lane.chromeDebugPort as number;
      assert.ok(port >= 9700 && port <= 9749, `uses its own ports, got ${port}`);
      assert.deepEqual(await titlesOnce(laneId, "one"), ["one"], "one window, on the asked page");
      const { tab } = await during("page_newtab", () => call("page_newtab", { laneId, url: html("two") }));
      await during("page_goto", () => call("page_goto", { laneId, tab: tab.id, url: html("three") }));
      await during("page_click", () => call("page_click", { laneId, tab: tab.id, selector: "#b" }));
      const filled = await during("page_fill", () => call("page_fill", { laneId, tab: tab.id, selector: "#i", value: "x" }));
      assert.equal(filled.result?.filled, true);
      const drawn = await during("page_eval", () => call("page_eval", { laneId, tab: tab.id, expression: "Promise.race([new Promise(r => requestAnimationFrame(() => r('drawn'))), new Promise(r => setTimeout(() => r('paused'), 2000))])" }));
      // GitHub's virtual Macs report "paused" here; real ones draw.
      if (!process.env.GITHUB_ACTIONS) assert.equal(drawn.value, "drawn", "the page keeps running behind the user's windows");
      const shot = await during("page_screenshot", () => call("page_screenshot", { laneId, tab: tab.id }));
      assert.ok(shot.screenshot?.bytes > 0);
      await during("page_text", () => call("page_text", { laneId, tab: tab.id }));
      await during("new tab with no window left", async () => {
        for (const open of (await call("page_tabs", { laneId })).tabs) await fetch(`http://127.0.0.1:${port}/json/close/${open.id}`);
        assert.equal((await call("page_newtab", { laneId, url: html("back") })).tab?.title, "back");
      });
      await during("open again", async () => assert.equal((await call("open", { laneId, url: html("one") })).reopenedWindow, undefined));
      await during("open with no window left", async () => {
        for (const open of (await call("page_tabs", { laneId })).tabs) await fetch(`http://127.0.0.1:${port}/json/close/${open.id}`);
        assert.equal((await call("open", { laneId, url: html("again") })).reopenedWindow, true);
      });
      assert.deepEqual(await titlesOnce(laneId, "again"), ["again"]);
      await during("close_browser", () => call("close_browser", { laneId }));
    }
    if (existsSync("/Applications/Firefox.app")) {
      // Headless, so choosing the tab can be checked without taking the user's screen.
      const hidden = await during("open headless firefox", () => call("open", { owner: "claude", cwd: home, sessionId: "ffh", browser: "firefox", mode: "headless", url: html("one") }));
      const hiddenLane = hidden.lane?.id as string;
      cleanups.push(() => call("close_browser", { laneId: hiddenLane }).catch(() => {}));
      assert.equal(hidden.ok, true, JSON.stringify(hidden));
      await call("page_newtab", { laneId: hiddenLane, url: html("two") });
      const visible = async (tab: string) => (await call("page_eval", { laneId: hiddenLane, tab, expression: "document.visibilityState" })).value;
      assert.equal(await visible("two"), "hidden", "a new tab opens behind the current one");
      const shown = await during("show headless firefox", () => call("show_browser", { laneId: hiddenLane, tab: "two" }));
      assert.equal(shown.shown, false, "a headless browser has nothing to bring to the front");
      assert.deepEqual([await visible("0"), await visible("two")], ["hidden", "visible"], "the asked tab is the selected one");
      await call("close_browser", { laneId: hiddenLane });
      const opened = await during("open firefox", () => call("open", { owner: "claude", cwd: home, sessionId: "ff", browser: "firefox", mode: "visible", url: html("one") }));
      const laneId = opened.lane?.id as string;
      cleanups.push(() => call("close_browser", { laneId }).catch(() => {}));
      assert.equal(opened.ok, true, JSON.stringify(opened));
      browserPids.add(opened.pid as number);
      const added = await during("firefox page_newtab", () => call("page_newtab", { laneId, url: html("two") }));
      assert.equal(added.tab?.title, "two", JSON.stringify(added));
      await during("firefox page_screenshot", () => call("page_screenshot", { laneId, tab: "two" }));
      const drawn = await during("firefox page_eval", () => call("page_eval", { laneId, tab: "two", expression: "Promise.race([new Promise(r => requestAnimationFrame(() => r('drawn'))), new Promise(r => setTimeout(() => r('paused'), 2000))])" }));
      t.diagnostic(`animation in a new Firefox tab: ${drawn.value}`);
      await during("close firefox", () => call("close_browser", { laneId }));
    }
  } finally {
    watching = false;
    await watcher;
  }
  assert.ok(seen.filter((entry) => entry.pid !== undefined).length > 50, "the front app was actually watched");
  const stolen = [...new Set(seen.filter((entry) => entry.pid !== undefined && browserPids.has(entry.pid)).map((entry) => entry.step))];
  assert.deepEqual(stolen, [], "steps where the agent's browser was in front");
  t.diagnostic(`${seen.length} looks at the front app`);
});
