import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CdpClient, browserSocketUrl, listCdpPages } from "./cdp.js";
import type { ChromeLaunchMode } from "./chrome.js";
import { type Lane, laneBrowser } from "./lane.js";
import { openQuietWindow } from "./mac-app.js";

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
const HELPER_START_MS = 3_000;

/**
 * Run the helper. Resolves once it is watching for the window ("show" doesn't
 * watch: once it is done). Without PowerShell the window is just left as it is.
 */
async function runHelper(action: "behind" | "hide" | "show", pid: number): Promise<void> {
  const helper = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER_FILE, "-Action", action, "-ProcessId", String(Math.trunc(pid))], {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  helper.unref();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, HELPER_START_MS);
    const done = (): void => { clearTimeout(timer); resolve(); };
    helper.stdout.once("data", done);
    helper.once("error", done);
    helper.once("exit", done);
  });
}

/** Open a browser's first window: behind the user's, or (mode "background") off-screen and off the taskbar. */
export async function openFirstWindow(port: number, url: string, launched: { pid?: number; mode: ChromeLaunchMode }): Promise<void> {
  if (launched.pid !== undefined) await runHelper(launched.mode === "background" ? "hide" : "behind", launched.pid);
  await openQuietWindow(port, url);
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

/** Put an off-screen (mode "background") window on the desktop and the taskbar. Does nothing to one that is there already. */
export async function bringOnScreen(port: number, targetId: string, pid: number): Promise<void> {
  const client = await CdpClient.connect(await browserSocketUrl(port));
  try {
    const { windowId, bounds } = (await client.send("Browser.getWindowForTarget", { targetId })) as { windowId: number; bounds: { left?: number; windowState?: string } };
    if (bounds.windowState === "minimized" || (bounds.left ?? 0) > PARKED) return;
    await client.send("Browser.setWindowBounds", { windowId, bounds: { left: 60, top: 60 } });
    await runHelper("show", pid);
  } finally {
    client.close();
  }
}
