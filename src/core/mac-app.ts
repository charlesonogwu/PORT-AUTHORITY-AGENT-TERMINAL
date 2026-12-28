import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CdpClient, CdpError, listCdpPages } from "./cdp.js";
import { type Lane, laneBrowser } from "./lane.js";

/**
 * Keeps agent browsers out of the user's way on macOS.
 *
 * Chrome brings itself to the front whenever it starts with a window, and that
 * also pulls the user to another Space if they are working full screen. `open
 * -g` alone doesn't prevent it. What does: start Chrome through macOS without a
 * window, then ask for the window over CDP as a background one. After that no
 * CDP command takes the focus (Page.bringToFront included), so showing a window
 * is a separate, deliberate step: showMacApp.
 */

const run = promisify(execFile);

/** "/Applications/X.app" for "/Applications/X.app/Contents/MacOS/X"; undefined for anything else. */
export function macAppBundle(binary: string): string | undefined {
  return /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(binary)?.[1];
}

/** Start a new copy of an app without activating it. macOS doesn't report its pid. */
export async function startMacAppQuietly(bundle: string, args: string[]): Promise<void> {
  await run("/usr/bin/open", ["-g", "-n", "-a", bundle, "--args", ...args], { timeout: 10_000 });
}

async function createTarget(port: number, params: Record<string, unknown>): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5_000) })
    .catch(() => { throw new CdpError(`could not reach CDP on http://127.0.0.1:${port} — is the lane's browser running?`); });
  const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!webSocketDebuggerUrl) throw new CdpError("the browser did not report a DevTools address");
  const client = await CdpClient.connect(webSocketDebuggerUrl);
  try {
    return String((await client.send("Target.createTarget", params)).targetId);
  } finally {
    client.close();
  }
}

/** Open a window behind whatever the user is doing, optionally at a given place and size. Returns its tab id. */
export async function openQuietWindow(port: number, url: string, bounds: { left?: number; top?: number; width?: number; height?: number } = {}): Promise<string> {
  return createTarget(port, { ...bounds, url, newWindow: true, background: true });
}

/**
 * A browser on macOS keeps running without a window: after its last one is
 * closed, or if a start was cut short before its window opened.
 */
export async function ensureMacWindow(lane: Lane, url?: string): Promise<boolean> {
  if (process.platform !== "darwin" || laneBrowser(lane) === "firefox") return false;
  if ((await listCdpPages(lane.chromeDebugPort!)).length > 0) return false;
  await openQuietWindow(lane.chromeDebugPort!, url || "chrome://newtab/");
  return true;
}

/** Open a tab without switching the window to it. */
export async function openTabBehind(port: number): Promise<string> {
  return createTarget(port, { url: "about:blank", background: true });
}

/** Pid of the app the user is working in. */
export async function frontmostMacPid(): Promise<number | undefined> {
  try {
    const { stdout: app } = await run("/usr/bin/lsappinfo", ["front"], { timeout: 2_000 });
    const { stdout } = await run("/usr/bin/lsappinfo", ["info", "-only", "pid", app.trim()], { timeout: 2_000 });
    const pid = /=\s*(\d+)/.exec(stdout)?.[1];
    return pid ? Number(pid) : undefined;
  } catch {
    return undefined;
  }
}

/** Bring one running copy of an app to the front, on purpose. True once it is there. */
export async function showMacApp(pid: number): Promise<boolean> {
  const script = `ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Math.trunc(pid)}).activateWithOptions($.NSApplicationActivateAllWindows)`;
  // Fails for a browser without a window of its own (headless); the check below then says no.
  await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 10_000 }).catch(() => undefined);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if ((await frontmostMacPid()) === pid) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
