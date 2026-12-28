import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CdpClient, browserSocketUrl, listCdpPages } from "./cdp.js";
import type { ChromeLaunchMode } from "./chrome.js";
import { type Lane, laneBrowser } from "./lane.js";
import { withLock } from "./lockfile.js";
import { openQuietWindow } from "./mac-app.js";
import { portpilotHome } from "./paths.js";
import { systemProgram } from "./system-program.js";

/**
 * Keeps agent browsers out of the user's way on Windows.
 *
 * Chrome activates the window it starts with, which takes the keyboard from
 * whatever the user is typing in. Starting it with a "don't activate" flag only
 * helps until its last window was a maximized one. What always works is the
 * macOS way: start without a window, then ask for one over CDP in the
 * background. Windows still opens it on top, without the keyboard, so a small
 * helper puts it behind, or off the taskbar if it is an off-screen one.
 */

// tsx runs src/core; the published build runs dist/src/core.
const HELPER_FILE = fileURLToPath(new URL(
  import.meta.url.endsWith(".ts") ? "../../scripts/window-quiet.ps1" : "../../../scripts/window-quiet.ps1",
  import.meta.url,
));
const HELPER_START_MS = 10_000;
/** The helper gives up on a window after 10 s. */
const HELPER_TOTAL_MS = 25_000;

/**
 * Run the helper. Resolves once it is watching for the window ("list" doesn't
 * watch: once it is done), with a way to wait until it has handled it. Without
 * PowerShell the window is just left as it is.
 */
async function runHelper(action: "behind" | "unlist" | "list", pid: number): Promise<{ handled: () => Promise<void> }> {
  const helper = spawn(systemProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER_FILE, "-Action", action, "-ProcessId", String(Math.trunc(pid))], {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  helper.unref();
  const finished = new Promise<void>((resolve) => {
    helper.once("error", () => resolve());
    helper.once("exit", () => resolve());
  });
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, HELPER_START_MS);
    const done = (): void => { clearTimeout(timer); resolve(); };
    helper.stdout.once("data", done);
    void finished.then(done);
  });
  return {
    handled: async () => {
      let timer: NodeJS.Timeout | undefined;
      // This timer also keeps a CLI process alive while it waits.
      await Promise.race([finished, new Promise<void>((resolve) => { timer = setTimeout(resolve, HELPER_TOTAL_MS); })]);
      clearTimeout(timer);
    },
  };
}

/** Open a browser's first window: behind the user's, or (mode "background") off-screen and off the taskbar. */
export async function openFirstWindow(port: number, url: string, launched: { pid?: number; mode: ChromeLaunchMode }): Promise<void> {
  if (launched.pid !== undefined) await runHelper(launched.mode === "background" ? "unlist" : "behind", launched.pid);
  await openQuietWindow(port, url);
}

/**
 * Open a page for an agent in a window of its own, kept out of the way like the
 * browser's first one. Chrome takes the keyboard for a new tab, and one opened
 * hidden is paused and takes many seconds to screenshot.
 */
export async function openPageWindow(port: number, pid: number | undefined): Promise<string> {
  const pages = await listCdpPages(port);
  const client = await CdpClient.connect(await browserSocketUrl(port));
  let parked = false;
  try {
    const { userAgent } = (await client.send("Browser.getVersion")) as { userAgent: string };
    if (userAgent.includes("Headless")) return String((await client.send("Target.createTarget", { url: "about:blank" })).targetId);
    if (pages[0]) {
      const { bounds } = (await client.send("Browser.getWindowForTarget", { targetId: pages[0].id })) as { bounds: WindowBounds };
      parked = isParked(bounds);
    }
  } finally {
    client.close();
  }
  const place = parked ? { left: -32_000, top: -32_000, width: 1280, height: 1000 } : {};
  if (pid === undefined) return openQuietWindow(port, "about:blank", place);
  // The helper takes the next new window, so agents opening pages at the same time take turns.
  return withLock(join(portpilotHome(), `window-${port}.lock`), async () => {
    const { handled } = await runHelper(parked ? "unlist" : "behind", pid);
    const id = await openQuietWindow(port, "about:blank", place);
    await handled();
    return id;
  }, { staleMs: HELPER_START_MS + HELPER_TOTAL_MS, timeoutMs: 120_000 });
}

/** Give a running Chrome or Edge a window if it has none, for the moment between its last window closing and it quitting. */
export async function ensureWindowsWindow(lane: Lane, url?: string): Promise<boolean> {
  if (laneBrowser(lane) === "firefox") return false;
  if ((await listCdpPages(lane.chromeDebugPort!)).length > 0) return false;
  await openQuietWindow(lane.chromeDebugPort!, url || "chrome://newtab/");
  return true;
}

/** Windows parks minimized and off-screen windows around -32000; no real monitor is there. */
const PARKED = -10_000;

interface WindowBounds { left?: number; windowState?: string }

function isParked(bounds: WindowBounds): boolean {
  return bounds.windowState !== "minimized" && (bounds.left ?? 0) <= PARKED;
}

/** Put a browser's off-screen (mode "background") windows on the desktop and the taskbar. Leaves the place of ones that are there already. */
export async function bringOnScreen(port: number, pid: number): Promise<void> {
  const pages = await listCdpPages(port);
  const client = await CdpClient.connect(await browserSocketUrl(port));
  let moved = 0;
  try {
    for (const page of pages) {
      const { windowId, bounds } = (await client.send("Browser.getWindowForTarget", { targetId: page.id })) as { windowId: number; bounds: WindowBounds };
      if (!isParked(bounds)) continue;
      const place = 60 + 30 * (moved++ % 10);
      await client.send("Browser.setWindowBounds", { windowId, bounds: { left: place, top: place } });
    }
  } finally {
    client.close();
  }
  await runHelper("list", pid); // also for one the dashboard moved
}
