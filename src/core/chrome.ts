import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { isWindows } from "./paths.js";
import { Lane, normalizeCwd } from "./lane.js";
import { macAppBundle, startMacAppQuietly } from "./mac-app.js";
import { macWindowArgs } from "./mac-window.js";
import { PortObservation, observationsForPort } from "./scanner.js";

/**
 * Decision returned by the Chrome safety check.
 *
 * - `safe-free`           — port is free; lane may launch its own Chrome.
 * - `safe-attach`         — port is occupied by Chrome whose --user-data-dir
 *                           matches the lane's profile, so the lane may attach.
 * - `unsafe-foreign-chrome` — port is occupied by Chrome but the profile does
 *                           not match this lane.
 * - `unsafe-unknown`      — port is occupied by a non-Chrome process, or by a
 *                           process we cannot identify.
 */
export type ChromeAttachVerdict =
  | { kind: "safe-free"; port: number }
  | { kind: "safe-attach"; port: number; observation: PortObservation }
  | { kind: "unsafe-foreign-chrome"; port: number; observation: PortObservation; foundProfile?: string }
  | { kind: "unsafe-unknown"; port: number; observation: PortObservation };

export function isChromeProcess(o: PortObservation): boolean {
  const cmd = (o.command ?? "").toLowerCase();
  if (!cmd) return false;
  return (
    cmd.includes("chrome") ||
    cmd.includes("chromium") ||
    cmd.includes("brave") ||
    cmd.includes("msedge") ||
    cmd === "edge.exe"
  );
}

/**
 * Extract --user-data-dir from a process command line. Supports
 *   --user-data-dir=value
 *   --user-data-dir="value with spaces"
 *   --user-data-dir value
 */
export function extractUserDataDir(commandLine: string | undefined): string | undefined {
  if (!commandLine) return undefined;
  const eq = /--user-data-dir=("([^"]+)"|'([^']+)'|([^\s"']+))/.exec(commandLine);
  if (eq) return eq[2] ?? eq[3] ?? eq[4];
  const sp = /--user-data-dir\s+("([^"]+)"|'([^']+)'|([^\s"']+))/.exec(commandLine);
  if (sp) return sp[2] ?? sp[3] ?? sp[4];
  return undefined;
}

function profilesMatch(expected: string, found: string): boolean {
  return normalizeCwd(expected).toLowerCase() === normalizeCwd(found).toLowerCase();
}

/**
 * Decide whether `lane` may safely attach to its Chrome debug port given the
 * current set of port observations. The rule mirrors the safety contract:
 *
 *   - free port                              → safe-free
 *   - Chrome with matching --user-data-dir   → safe-attach
 *   - Chrome with different --user-data-dir  → unsafe-foreign-chrome
 *   - non-Chrome / unidentifiable owner      → unsafe-unknown
 *
 * If the lane has no Chrome debug port assigned, it is treated as safe-free
 * for port `0` so callers can branch cleanly.
 */
export function evaluateChromeAttach(lane: Lane, observations: PortObservation[]): ChromeAttachVerdict {
  const port = lane.chromeDebugPort ?? 0;
  if (!port) return { kind: "safe-free", port: 0 };
  const matches = observationsForPort(observations, port);
  if (matches.length === 0) return { kind: "safe-free", port };
  // Prefer the most informative observation (one with a command line).
  const obs = matches.find((m) => m.commandLine) ?? matches[0]!;
  if (!isChromeProcess(obs)) return { kind: "unsafe-unknown", port, observation: obs };
  const found = extractUserDataDir(obs.commandLine);
  if (!found) {
    // Chrome process whose profile is unknown — refuse rather than attach blindly.
    return { kind: "unsafe-foreign-chrome", port, observation: obs };
  }
  if (profilesMatch(lane.chromeProfileDir, found)) {
    return { kind: "safe-attach", port, observation: obs };
  }
  return { kind: "unsafe-foreign-chrome", port, observation: obs, foundProfile: found };
}

/**
 * Chrome launch visibility mode.
 *
 *   - "visible"    — normal headed Chrome on the active desktop (default;
 *                    unchanged historical behaviour). Use for tasks that need
 *                    a human (login, captcha).
 *                    On macOS it opens behind the user's windows; see mac-app.ts.
 *   - "background" — a REAL headed Chrome that renders fully off-screen and
 *                    never appears on the visible desktop. Cookies, extensions
 *                    and anti-bot fingerprint stay identical to a normal
 *                    browser (unlike headless, which many sites block), but no
 *                    window disturbs the user. Ideal for non-interactive CDP
 *                    automation. macOS moves off-screen windows back on screen,
 *                    so there it is a normal window behind the user's.
 *   - "headless"   — `--headless=new`; no window at all. Lowest footprint, but
 *                    many sites (eBay, etc.) detect and block headless Chrome.
 */
export type ChromeLaunchMode = "visible" | "background" | "headless";

export const DEFAULT_CHROME_MODE: ChromeLaunchMode = "visible";

/**
 * Flags that push a headed Chrome window fully off the visible desktop.
 * -32000 is the position Windows itself parks minimized windows at, so it is
 * guaranteed to sit outside every real monitor on any multi-monitor layout.
 * The explicit size keeps the off-screen viewport big enough that responsive
 * layouts and lazy-loaded content render as they would on a normal display.
 */
export const OFFSCREEN_WINDOW_ARGS: readonly string[] = [
  "--window-position=-32000,-32000",
  "--window-size=1280,1000",
];

/**
 * Flags that harden a lane against Windows shell "URL-hijack" scenarios where
 * a URL the user clicks in an external app (Terminal, chat window, PDF) could
 * be routed to a PortPilot lane instead of a fresh default-profile browser.
 *
 * A dedicated --user-data-dir already gives per-profile isolation (Chromium's
 * process singleton is a file lock inside the user-data-dir), and in every
 * scenario we reproduced on Windows 11 with Edge 150 an external URL correctly
 * spawned a fresh default-profile browser rather than joining a PortPilot
 * lane. These flags are belt-and-suspenders on top of that:
 *
 *   --no-default-browser-check          (already set) suppresses the "make me
 *                                       default" prompt on first run.
 *   --disable-default-apps              stops Chrome/Edge from auto-installing
 *                                       the built-in "default web apps" pack
 *                                       (Adblock Plus in Edge, Docs offline in
 *                                       Chrome, etc.) into the lane's profile
 *                                       — those install pages showing up in
 *                                       the CDP tab list is the visible
 *                                       symptom that looks like a "URL joined
 *                                       my lane" report.
 *   --no-service-autorun                opts out of Windows Service Autorun
 *                                       registration (Chromium may otherwise
 *                                       register a background updater/handler
 *                                       under the running profile).
 *   --disable-background-networking     stops the Google Update / Edge
 *                                       Autofill background pings that also
 *                                       touch the profile's cookie jar.
 *
 * We do NOT touch tools/probes (--enable-automation stays off; agents may
 * want it and can pass it via extraArgs).
 */
export const HARDENING_ARGS: readonly string[] = [
  "--disable-default-apps",
  "--no-service-autorun",
  "--disable-background-networking",
];

/** Coerce an arbitrary value into a ChromeLaunchMode, or undefined if it is
 *  not one of the three recognised modes (case-insensitive, trimmed). */
export function normalizeChromeMode(value: unknown): ChromeLaunchMode | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (v === "visible" || v === "background" || v === "headless") return v;
  return undefined;
}

/**
 * Resolve the effective launch mode using the precedence:
 *
 *   per-call argument  >  PORTPILOT_CHROME_MODE env var  >  config  >  visible
 *
 * The env var lets a user flip every launch on a machine to background mode
 * without touching config, and a per-call `mode` always wins so an agent can
 * still force a visible window for a login step even when the global default
 * is background. `envMode` is injectable for tests.
 */
export function resolveChromeMode(
  perCall?: unknown,
  configMode?: unknown,
  envMode: string | undefined = process.env.PORTPILOT_CHROME_MODE,
): ChromeLaunchMode {
  return (
    normalizeChromeMode(perCall) ??
    normalizeChromeMode(envMode) ??
    normalizeChromeMode(configMode) ??
    DEFAULT_CHROME_MODE
  );
}

/** The extra Chrome flags implied by a launch mode. */
export function modeLaunchArgs(mode: ChromeLaunchMode, platform: NodeJS.Platform = process.platform): string[] {
  if ((platform === "darwin" && mode !== "headless") || (platform === "win32" && mode === "visible")) {
    // Pages must keep running while their window is covered or in another Space.
    return ["--disable-backgrounding-occluded-windows"];
  }
  switch (mode) {
    case "headless":
      return ["--headless=new"];
    case "background":
      return [...OFFSCREEN_WINDOW_ARGS];
    case "visible":
    default:
      return [];
  }
}

export interface LaunchChromeOptions {
  detached?: boolean;
  extraArgs?: string[];
  binaryPath?: string;
  /** When true, skip launching and just return the resolved command + args. */
  dryRun?: boolean;
  /** Defaults to this computer's; tests pass one. */
  platform?: NodeJS.Platform;
  /**
   * Launch visibility. Defaults to "visible". See ChromeLaunchMode. The mode's
   * flags are injected ahead of `extraArgs` (and always before `initialUrl`).
   */
  mode?: ChromeLaunchMode;
  /**
   * Optional URL to open as the first tab. Passed as the trailing positional
   * argument to chrome.exe so Chrome navigates immediately on startup —
   * avoiding a separate CDP round-trip.
   */
  initialUrl?: string;
}

export interface LaunchPlan {
  binary: string;
  args: string[];
  profileDir: string;
  port: number;
}

const DEFAULT_CHROME_BINARIES: Record<string, string[]> = {
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
  darwin: macOsChromeCandidates(),
  linux: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"],
};

/**
 * Acceptable binary basenames for spawning. Anything outside this set is
 * refused by `resolveChromeBinary` when caller-supplied. Env-var paths
 * (PORTPILOT_CHROME_BIN / CHROME_PATH) bypass this check because they are
 * user-controlled at the OS level — if an attacker can set your env vars
 * they already have shell access to your account.
 */
const CHROMIUM_FAMILY_BASENAMES = new Set<string>([
  "chrome.exe",
  "chrome",
  "google chrome", // macOS .app bundle binary
  "google chrome beta",
  "google chrome dev",
  "google chrome canary",
  "chromium.exe",
  "chromium",
  "chromium-browser",
  "msedge.exe",
  "msedge",
  "microsoft edge",
  "microsoft-edge",
  "microsoft-edge-stable",
  "microsoft-edge-beta",
  "microsoft-edge-dev",
  "brave.exe",
  "brave",
  "brave-browser",
  "google-chrome",
  "google-chrome-stable",
]);

/** Candidate Chrome-family binaries on macOS. Kept pure so discovery can be
 * tested without inspecting a developer's actual Applications folders. */
export function macOsChromeCandidates(home = homedir()): string[] {
  const apps = ["/Applications", posix.join(home, "Applications")];
  const bundles: Array<[string, string]> = [
    ["Google Chrome.app", "Google Chrome"],
    ["Google Chrome Beta.app", "Google Chrome Beta"],
    ["Google Chrome Dev.app", "Google Chrome Dev"],
    ["Google Chrome Canary.app", "Google Chrome Canary"],
    ["Chromium.app", "Chromium"],
  ];
  return apps.flatMap((appDir) => bundles.map(([bundle, binary]) => posix.join(appDir, bundle, "Contents", "MacOS", binary)));
}

function basenameLower(p: string): string {
  return (p.split(/[\\/]+/).pop() ?? "").toLowerCase();
}

/**
 * Returns true iff `p` looks like a Chromium-family browser binary by its
 * basename (case-insensitive). Used to gate caller-supplied `binaryPath`
 * values that come in via the MCP `launch_chrome_lane` / `open` tools.
 */
export function isChromeBinaryPath(p: string | undefined): boolean {
  if (!p) return false;
  return CHROMIUM_FAMILY_BASENAMES.has(basenameLower(p));
}

/**
 * Returns true iff `url` is a value safe to pass as Chrome's startup URL
 * positional argument. Refuses anything starting with `-` (Chrome treats
 * `-flag` and `--flag` as flags regardless of argv position) or any scheme
 * not in the explicit allowlist. This blocks injection like
 *   url = "--load-extension=C:\evil"
 *   url = "--proxy-server=http://attacker"
 *   url = "--disable-web-security"
 * which a malicious MCP agent could otherwise smuggle through the `open`
 * tool to subvert the launched Chrome.
 */
export function isSafeInitialUrl(url: string | undefined): boolean {
  if (!url || url.length === 0) return false;
  if (url.startsWith("-")) return false;
  return /^(https?:|about:|file:|chrome:|view-source:|data:)/i.test(url);
}

export class UnsafeChromeArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeChromeArgError";
  }
}

export class BrowserBinaryNotFoundError extends Error {
  constructor(browser: string, candidates: string[]) {
    super(`${browser} was not found. Checked: ${candidates.join(", ")}. Install ${browser}, place it in /Applications or ~/Applications, or set the documented PORTPILOT_*_BIN override.`);
    this.name = "BrowserBinaryNotFoundError";
  }
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * First of `names` that is an executable file in a directory of a POSIX `PATH`.
 * Returns the bare name, which spawn resolves through that same PATH. The PATH
 * string and the file check are parameters so tests need no real browser.
 */
export function findBinaryOnPath(
  names: readonly string[],
  pathEnv: string | undefined = process.env.PATH,
  isExecutable: (file: string) => boolean = isExecutableFile,
): string | undefined {
  const dirs = (pathEnv ?? "").split(posix.delimiter).filter(Boolean);
  return names.find((name) => dirs.some((dir) => isExecutable(posix.join(dir, name))));
}

export function resolveChromeBinary(
  explicit?: string,
  host: { platform: NodeJS.Platform; findOnPath: (names: readonly string[]) => string | undefined } = { platform: process.platform, findOnPath: findBinaryOnPath },
): string {
  if (explicit && explicit.length > 0) {
    if (!isChromeBinaryPath(explicit)) {
      throw new UnsafeChromeArgError(
        `Refusing to launch "${explicit}" — basename is not a recognised Chromium-family binary. ` +
          `Allowed basenames: ${Array.from(CHROMIUM_FAMILY_BASENAMES).sort().join(", ")}`,
      );
    }
    return explicit;
  }
  const envBin = process.env.PORTPILOT_CHROME_BIN ?? process.env.CHROME_PATH;
  if (envBin && envBin.length > 0) return envBin;
  const candidates = DEFAULT_CHROME_BINARIES[host.platform] ?? DEFAULT_CHROME_BINARIES.linux!;
  if (host.platform === "darwin") {
    const found = candidates.find((candidate) => existsSync(candidate));
    if (found) return found;
    throw new BrowserBinaryNotFoundError("Chrome", candidates);
  }
  // Debian ships Chromium as `chromium`, not `google-chrome`: use whichever is
  // installed. With none on PATH the first name is kept, as before.
  if (host.platform === "linux") return host.findOnPath(candidates) ?? candidates[0]!;
  return candidates[0]!;
}

/**
 * Build the Chrome launch command for a lane. We always pass:
 *   --remote-debugging-port=<port>
 *   --user-data-dir=<profile>
 *   --no-first-run --no-default-browser-check
 * which together guarantee an isolated, attachable browser instance.
 *
 * If `initialUrl` is supplied it MUST pass `isSafeInitialUrl`, otherwise we
 * throw `UnsafeChromeArgError`. This is what stops an MCP agent from
 * smuggling `--load-extension=...` into the launch by labelling it as a
 * URL.
 */
export function buildLaunchPlan(lane: Lane, opts: LaunchChromeOptions = {}): LaunchPlan {
  if (typeof lane.chromeDebugPort !== "number") {
    throw new Error("Lane has no chromeDebugPort assigned");
  }
  const binary = resolveChromeBinary(opts.binaryPath);
  const mode = opts.mode ?? DEFAULT_CHROME_MODE;
  const args = [
    `--remote-debugging-port=${lane.chromeDebugPort}`,
    `--user-data-dir=${lane.chromeProfileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Defensive hardening against Windows shell URL-hijack scenarios (see
    // HARDENING_ARGS docstring). Safe to apply to every launch mode.
    ...HARDENING_ARGS,
    // Mode flags (off-screen for background, --headless=new for headless,
    // nothing for visible) go before any caller extraArgs and the URL.
    ...modeLaunchArgs(mode, opts.platform),
    ...((opts.platform ?? process.platform) === "darwin" && mode !== "headless" ? macWindowArgs(lane) : []),
  ];
  if (opts.extraArgs) args.push(...opts.extraArgs);
  // initialUrl must be the LAST positional arg — Chrome treats trailing
  // non-flag arguments as start-up URLs. Validate the value first so a
  // crafted "--load-extension=..." can't pose as a URL.
  if (opts.initialUrl && opts.initialUrl.length > 0) {
    if (!isSafeInitialUrl(opts.initialUrl)) {
      throw new UnsafeChromeArgError(
        `Refusing to pass "${opts.initialUrl}" as Chrome's startup URL. ` +
          `URLs must use http/https/about/file/chrome/view-source/data scheme and must not begin with "-".`,
      );
    }
    args.push(opts.initialUrl);
  }
  return { binary, args, profileDir: lane.chromeProfileDir, port: lane.chromeDebugPort };
}

export interface LaunchResult {
  pid?: number;
  binary: string;
  args: string[];
  spawned: boolean;
  /** The visibility mode the lane was launched with. */
  mode: ChromeLaunchMode;
  /** Set when the browser was started without a window: open one on this URL (openQuietWindow) once its port answers. */
  windowUrl?: string;
}

/** The macOS start that doesn't take the focus: through the app bundle, with no window yet. */
export function quietMacPlan(plan: LaunchPlan, opts: LaunchChromeOptions): { bundle: string; args: string[]; windowUrl: string } | undefined {
  const bundle = macAppBundle(plan.binary);
  if ((opts.platform ?? process.platform) !== "darwin" || opts.mode === "headless" || !bundle) return undefined;
  return { bundle, ...withoutWindow(plan, opts) };
}

function withoutWindow(plan: LaunchPlan, opts: LaunchChromeOptions): { args: string[]; windowUrl: string } {
  const args = opts.initialUrl ? plan.args.slice(0, -1) : plan.args;
  return { args: [...args, "--no-startup-window"], windowUrl: opts.initialUrl || "chrome://newtab/" };
}

/** The Windows start that doesn't take the keyboard: the usual one, with no window yet (see win-app.ts). */
export function quietWindowsPlan(plan: LaunchPlan, opts: LaunchChromeOptions): { args: string[]; windowUrl: string } | undefined {
  if ((opts.platform ?? process.platform) !== "win32" || plan.args.some((arg) => arg.startsWith("--headless"))) return undefined;
  return withoutWindow(plan, opts);
}

/**
 * Launch Chrome for the lane. Caller must ensure `evaluateChromeAttach`
 * returned `safe-free` first. We do not enforce that here because callers may
 * have already decided to attach to a `safe-attach` instance instead.
 *
 * Hybrid background strategy: we spawn Chrome directly (so the returned pid is
 * the real Chrome pid the dashboard + kill button can use), without a window
 * where the platform has a quiet start, and the caller opens `windowUrl` once
 * the port answers. The off-screen `--window-position` flags still place the
 * window of a background browser. No `cmd /c start /min` shim — that would
 * hand us the shim's short-lived pid instead of Chrome's.
 */
export async function launchChromeForLane(lane: Lane, opts: LaunchChromeOptions = {}): Promise<LaunchResult> {
  const mode = opts.mode ?? DEFAULT_CHROME_MODE;
  const plan = buildLaunchPlan(lane, opts);
  await mkdir(plan.profileDir, { recursive: true });
  const mac = quietMacPlan(plan, opts);
  const quiet = mac ?? quietWindowsPlan(plan, opts);
  if (opts.dryRun) {
    return { binary: plan.binary, args: quiet?.args ?? plan.args, spawned: false, mode, ...(quiet ? { windowUrl: quiet.windowUrl } : {}) };
  }
  if (mac) {
    await startMacAppQuietly(mac.bundle, mac.args);
    return { binary: plan.binary, args: mac.args, spawned: true, mode, windowUrl: mac.windowUrl };
  }
  const args = quiet?.args ?? plan.args;
  const detached = opts.detached !== false;
  const child = spawn(plan.binary, args, {
    detached,
    stdio: "ignore",
    // For non-visible modes there is never a console we want, so hide it.
    // (windowsHide only affects the console window, never Chrome's GUI — the
    // off-screen flags handle the GUI for background mode.)
    windowsHide: mode !== "visible",
    shell: false,
  });
  if (detached) child.unref();
  return { pid: child.pid, binary: plan.binary, args, spawned: true, mode, ...(quiet ? { windowUrl: quiet.windowUrl } : {}) };
}

void isWindows; // satisfy isolatedModules for unused exports
