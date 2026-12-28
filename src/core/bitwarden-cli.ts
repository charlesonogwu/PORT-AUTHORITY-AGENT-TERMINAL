import { spawn } from "node:child_process";
import { access, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { platform } from "node:os";
import { LockError, acquireLock, withLock } from "./lockfile.js";
import { portpilotHome } from "./paths.js";

/**
 * Runs the official Bitwarden CLI (`bw`) for the vault feature.
 *
 *   - PortPilot keeps its own Bitwarden data folder (~/.portpilot/vault/bw),
 *     separate from any personal `bw` use on the machine.
 *   - Secrets go in through environment variables or stdin, never argv:
 *     BW_SESSION for the device session, BW_PASSWORD only for `unlock`,
 *     BW_CLIENTID/BW_CLIENTSECRET only for `login --apikey`.
 *   - Calls are serialized with a lock file, because several agents' PortPilot
 *     servers share one Bitwarden data file.
 */

export type VaultErrorCode =
  | "bw_missing"
  | "not_set_up"
  | "locked"
  | "setup_failed"
  | "bw_failed"
  | "offline"
  | "bad_input"
  | "item_not_found"
  | "ambiguous_item"
  | "not_a_login"
  | "no_site"
  | "field_not_usable"
  | "needs_confirmation"
  | "site_mismatch"
  | "no_login_fields"
  | "selector_not_found"
  | "not_a_password_field"
  | "ambiguous_username_field"
  | "page_failed"
  | "duplicate_item";

export class VaultError extends Error {
  constructor(public readonly code: VaultErrorCode, message: string, public readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "VaultError";
  }
}

export function vaultDir(): string {
  return join(portpilotHome(), "vault");
}

/** The Bitwarden CLI's own data folder for PortPilot. */
export function bwDataDir(): string {
  return join(vaultDir(), "bw");
}

const BW_TIMEOUT_MS = 90_000;
/** Secret variables a child must never inherit from whoever started PortPilot. */
const SECRET_ENV = ["BW_SESSION", "BW_PASSWORD", "BW_CLIENTID", "BW_CLIENTSECRET"];

interface BwCommand { command: string; prefix: string[] }

const INSTALL_HINT = "install it with: npm install -g @bitwarden/cli";
const SNAP_MESSAGE = `the Bitwarden CLI from snap can't use PortPilot's folder (~/.portpilot) because snap confines it; ${INSTALL_HINT}, and remove the snap or put npm's bw first on the PATH`;

/** A snap install runs confined and can't reach ~/.portpilot, so it can't be used. */
function isSnap(path: string, real: string): boolean {
  return path.startsWith("/snap/") || real.startsWith("/snap/") || real === "/usr/bin/snap";
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function commandFor(path: string): Promise<BwCommand | "snap" | undefined> {
  if (!(await exists(path))) return undefined;
  // npm's Windows shim (bw.cmd) can't be spawned without a shell, so run its script with Node.
  if (path.toLowerCase().endsWith(".cmd")) {
    const script = join(dirname(path), "node_modules", "@bitwarden", "cli", "build", "bw.js");
    return (await exists(script)) ? { command: process.execPath, prefix: [script] } : undefined;
  }
  // Resolve only to spot a JS entry point. Otherwise run the path as found:
  // snap and Volta shims pick the program from the name they were called by.
  const real = await realpath(path);
  if (isSnap(path, real)) return "snap";
  return /\.[cm]?js$/i.test(real) ? { command: process.execPath, prefix: [real] } : { command: path, prefix: [] };
}

/**
 * Find `bw`: PORTPILOT_BW if set, else the PATH. Undefined if it isn't
 * installed; throws if the only one found is a snap, which can't work.
 */
export async function resolveBw(): Promise<BwCommand | undefined> {
  const override = process.env.PORTPILOT_BW?.trim();
  const candidates = override
    ? [override]
    : (process.env.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir)) // a relative one would be inside the project
      .flatMap(dir => (platform() === "win32" ? ["bw.exe", "bw.cmd"] : ["bw"]).map(name => join(dir, name)));
  let sawSnap = false;
  for (const path of candidates) {
    const found = await commandFor(path);
    if (found === "snap") sawSnap = true;
    else if (found) return found;
  }
  if (sawSnap) throw new VaultError("bw_missing", SNAP_MESSAGE);
  return undefined;
}

export interface BwRun {
  args: string[];
  session?: string;
  /** Extra variables for this one call, such as BW_PASSWORD for unlock. */
  env?: Record<string, string>;
  input?: string;
  /** Bitwarden's data folder for this call; setup signs in to a fresh one first. Defaults to bwDataDir(). */
  dataDir?: string;
}

export interface BwResult { stdout: string; stderr: string; code: number }

function spawnBw(bw: BwCommand, run: BwRun): Promise<BwResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SECRET_ENV) delete env[key];
  Object.assign(env, {
    BITWARDENCLI_APPDATA_DIR: run.dataDir ?? bwDataDir(),
    BW_NOINTERACTION: "true",
    NODE_NO_WARNINGS: "1",
    ...(run.session ? { BW_SESSION: run.session } : {}),
    ...run.env,
  });
  return new Promise((resolve, reject) => {
    const child = spawn(bw.command, [...bw.prefix, ...run.args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new VaultError("bw_failed", `Bitwarden CLI timed out running "${run.args[0]}"`));
    }, BW_TIMEOUT_MS);
    // Decode as a stream, so a character split across chunks isn't corrupted.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => { stdout += d; });
    child.stderr.on("data", (d: string) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new VaultError("bw_missing", `could not start the Bitwarden CLI: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1 });
    });
    child.stdin.end(run.input ?? "", "utf8");
  });
}

/** True if the lock names a process that no longer exists (it crashed mid-call). */
async function holderIsGone(lockFile: string): Promise<boolean> {
  let pid: unknown;
  try {
    pid = (JSON.parse(await readFile(lockFile, "utf8")) as { pid?: unknown }).pid;
  } catch {
    return false;
  }
  if (typeof pid !== "number" || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Remove a crashed holder's lock without waiting for it to go stale. Several
 * waiters can see the same dead holder, so only one at a time may remove it,
 * and it checks again first: by then another waiter may have removed it and a
 * live process taken the lock anew.
 */
async function reclaimDeadLock(lockFile: string): Promise<void> {
  if (!(await holderIsGone(lockFile))) return;
  let release: () => Promise<void>;
  try {
    release = await acquireLock(`${lockFile}.reclaim`, { timeoutMs: 1_000, staleMs: 10_000 });
  } catch {
    return; // Another waiter is reclaiming it; the normal wait handles the rest.
  }
  try {
    if (await holderIsGone(lockFile)) await rm(lockFile, { force: true });
  } finally {
    await release();
  }
}

/** Hold the vault lock, which every `bw` call and the setup folder swap take. Keep `fn` short: it must finish within BW_TIMEOUT_MS. */
export async function withBwLock<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(vaultDir(), { recursive: true, mode: 0o700 });
  const lockFile = join(vaultDir(), "bw.lock");
  await reclaimDeadLock(lockFile);
  // A live holder finishes or times out within BW_TIMEOUT_MS, so the lock goes stale just after that, before waiters give up.
  return withLock(lockFile, fn, { staleMs: BW_TIMEOUT_MS + 5_000, timeoutMs: BW_TIMEOUT_MS + 15_000 });
}

/** Hold a second lock in the vault folder across several `bw` calls. Take it before any `bw` call, never inside withBwLock. */
export async function withVaultLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(vaultDir(), { recursive: true, mode: 0o700 });
  const lockFile = join(vaultDir(), name);
  await reclaimDeadLock(lockFile);
  try {
    return await withLock(lockFile, fn, { staleMs: 300_000, timeoutMs: 60_000 });
  } catch (err) {
    if (err instanceof LockError) throw new VaultError("bw_failed", "another agent is busy with the vault on this computer; try again in a minute");
    throw err;
  }
}

/** Run one `bw` command under the vault lock. */
export async function runBw(run: BwRun): Promise<BwResult> {
  const bw = await resolveBw();
  if (!bw) throw new VaultError("bw_missing", `the Bitwarden CLI isn't installed on this computer; ${INSTALL_HINT}`);
  return withBwLock(() => spawnBw(bw, run));
}

/** Reasons bw gives that are worth passing on. Only the words matched here are ever repeated. */
const KNOWN_REASON = /not found|not logged in|vault is locked|session key is invalid|mac failed|rate limit exceeded|(username or password|client_id or client_secret) is incorrect|invalid master password|error parsing the encoded request data|unauthorized|forbidden/i;

/** A short reason for a failed call: a known phrase from bw's stderr, or the exit code. Everything else bw prints is left out. */
export function bwReason(result: BwResult): string {
  return KNOWN_REASON.exec(result.stderr)?.[0] ?? `exit code ${result.code}`;
}

/** What bw (Node's fetch underneath) prints when it can't reach the server. */
const NETWORK_FAILURE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|fetch failed|failed to fetch|socket hang up|network ?error/i;

/** Map a failed call to the right error: not logged in, locked, offline, or a plain failure. */
export function bwFailure(what: string, result: BwResult): VaultError {
  const reason = bwReason(result);
  const network = NETWORK_FAILURE.exec(result.stderr)?.[0];
  if (network) return new VaultError("offline", `${what}: Bitwarden couldn't be reached (${network})`);
  if (/not logged in/i.test(reason)) return new VaultError("not_set_up", `${what}: this computer isn't connected to the vault yet; run portpilot vault setup`);
  if (/locked/i.test(reason)) return new VaultError("locked", `${what}: this computer's vault is locked; run portpilot vault setup to unlock it again`);
  return new VaultError("bw_failed", `${what}: ${reason}`);
}

/** Parse bw's JSON output, skipping any notice lines it prints first. The error text is the same for all unreadable output. */
export function parseBwJson<T>(stdout: string): T {
  const text = stdout.trim();
  const start = text.search(/^[[{]/m);
  for (const candidate of start > 0 ? [text, text.slice(start)] : [text]) {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // Try the next candidate, or report below.
    }
  }
  throw new VaultError("bw_failed", "the Bitwarden CLI returned output PortPilot couldn't read");
}

/** Encode an object the way `bw create` expects on stdin. */
export function bwEncode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}
