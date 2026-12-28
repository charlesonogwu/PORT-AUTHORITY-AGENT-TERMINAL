import { spawn } from "node:child_process";
import { isWindows } from "./paths.js";
import { runPowerShellQuery, type PowerShellQuery, type PowerShellRunner } from "./powershell-host.js";
import { systemProgram, windowsProgramOnPath } from "./system-program.js";

/**
 * One observation of a TCP listener on the local machine.
 */
export interface PortObservation {
  port: number;
  pid?: number;
  command?: string;
  commandLine?: string;
  /** OS-reported process creation time when the native scanner can provide it. */
  processStartedAt?: string;
  protocol?: "tcp" | "tcp6";
  source: "sonar" | "native";
  raw?: unknown;
}

export interface ScanOptions {
  preferSonar?: boolean;
  includeIpv6?: boolean;
  signal?: AbortSignal;
  /** Long-lived PowerShell session for the Windows queries. Without it, each
   * query starts its own powershell.exe (fine for one-shot CLI calls). */
  powershell?: PowerShellRunner;
}

export interface ScanResult {
  observations: PortObservation[];
  source: "sonar" | "native" | "empty";
  errors: string[];
}

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runCommand(cmd: string, args: string[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal: opts.signal });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, opts.timeoutMs ?? 8000);
    child.stdout.on("data", (b) => { stdout += b.toString("utf8"); });
    child.stderr.on("data", (b) => { stderr += b.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (timedOut) {
        reject(new Error(`${cmd} timed out after ${opts.timeoutMs ?? 8000}ms`));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

/** Run a PowerShell query in the caller's long-lived session when it has one;
 * otherwise start powershell.exe for just this query. In a session, `signal`
 * is only checked before the query starts; a running query finishes (or hits
 * its timeout) rather than being cancelled. */
async function runPowerShell(
  script: PowerShellQuery,
  opts: { signal?: AbortSignal; timeoutMs: number; powershell?: PowerShellRunner },
): Promise<ExecResult> {
  if (opts.powershell) {
    opts.signal?.throwIfAborted();
    return opts.powershell.run(script, { timeoutMs: opts.timeoutMs });
  }
  opts.signal?.throwIfAborted();
  return runPowerShellQuery(script, opts.timeoutMs, opts.signal);
}

/** lsof exits 1 with no output when there are no matching listeners. A null
 * exit means the process was killed/timed out and must never mean "no ports". */
export function isAuthoritativeLsofResult(result: ExecResult): boolean {
  return result.code === 0
    || (result.code === 1 && !result.stdout.trim() && !result.stderr.trim());
}

function runSonar(args: string[], opts: { signal?: AbortSignal; timeoutMs: number }): Promise<ExecResult> {
  const sonar = isWindows() ? windowsProgramOnPath("sonar.exe") : "sonar";
  if (!sonar) return Promise.reject(new Error("sonar isn't installed"));
  return runCommand(sonar, args, opts);
}

/**
 * Detect whether the user has Sonar installed and on PATH.
 * We probe `sonar --help` rather than `--version` because some builds report a
 * non-zero exit code for `--version`.
 */
export async function hasSonar(): Promise<boolean> {
  try {
    const res = await runSonar(["--help"], { timeoutMs: 3000 });
    return res.code === 0 || res.stdout.length > 0;
  } catch {
    return false;
  }
}

interface SonarEntry {
  port?: number;
  pid?: number;
  process?: string;
  command?: string;
  cmdline?: string;
  cmd?: string;
  protocol?: string;
  proto?: string;
}

function parseSonarOutput(stdout: string): PortObservation[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  // Sonar may output an array, an object with `entries`, or NDJSON.
  let entries: SonarEntry[] = [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) entries = parsed as SonarEntry[];
    else if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.entries)) entries = obj.entries as SonarEntry[];
      else if (Array.isArray(obj.connections)) entries = obj.connections as SonarEntry[];
      else if (Array.isArray(obj.listeners)) entries = obj.listeners as SonarEntry[];
    }
  } catch {
    // NDJSON
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const e = JSON.parse(s) as SonarEntry;
        entries.push(e);
      } catch {
        // ignore unparseable lines
      }
    }
  }
  const out: PortObservation[] = [];
  for (const e of entries) {
    const port = typeof e.port === "number" ? e.port : Number(e.port);
    if (!Number.isInteger(port) || port <= 0) continue;
    const protocolRaw = (e.protocol ?? e.proto ?? "tcp").toString().toLowerCase();
    const protocol: "tcp" | "tcp6" = protocolRaw.includes("6") ? "tcp6" : "tcp";
    const obs: PortObservation = {
      port,
      pid: typeof e.pid === "number" ? e.pid : undefined,
      command: e.command ?? e.process ?? e.cmd,
      commandLine: e.cmdline ?? e.cmd,
      protocol,
      source: "sonar",
      raw: e,
    };
    out.push(obs);
  }
  return out;
}

export async function scanWithSonar(opts: ScanOptions = {}): Promise<PortObservation[]> {
  const res = await runSonar(["list", "-a", "--json"], { signal: opts.signal, timeoutMs: 8000 });
  if (res.code !== 0 && !res.stdout.trim()) {
    throw new Error(`sonar list failed (code ${res.code}): ${res.stderr.trim()}`);
  }
  return parseSonarOutput(res.stdout);
}

interface ProcessLookup {
  byPid: Map<number, { command?: string; commandLine?: string; processStartedAt?: string }>;
}

/** Parse `ps -o pid= -o command=` output without invoking a shell. The command
 * column deliberately stays intact: browser profile flags are what make an
 * attachment safe, so truncating it would be worse than returning nothing. */
export function parseUnixPsOutput(stdout: string): Map<number, { command?: string; commandLine?: string }> {
  const byPid = new Map<number, { command?: string; commandLine?: string }>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const commandLine = match[2];
    if (!Number.isInteger(pid) || pid <= 0 || !commandLine) continue;
    // lsof already supplies the process name. `command` can begin with an
    // unquoted path containing spaces on macOS, so only trust ps for the full
    // command line used by profile verification.
    byPid.set(pid, { commandLine });
  }
  return byPid;
}

async function lookupUnixProcesses(pids: Iterable<number>, run: UnixCommandRunner, signal?: AbortSignal): Promise<ProcessLookup> {
  const byPid = new Map<number, { command?: string; commandLine?: string }>();
  const wanted = Array.from(new Set(Array.from(pids).filter((pid) => Number.isInteger(pid) && pid > 0)));
  // Keep argv small on hosts with many listeners. Values are numeric PIDs only;
  // runCommand uses spawn(cmd, args), never a shell.
  for (let start = 0; start < wanted.length; start += 100) {
    const batch = wanted.slice(start, start + 100);
    try {
      const res = await run("ps", ["-ww", "-p", batch.join(","), "-o", "pid=", "-o", "command="], { signal, timeoutMs: 8_000 });
      for (const [pid, meta] of parseUnixPsOutput(res.stdout)) byPid.set(pid, meta);
    } catch {
      // Best effort only. Callers refuse browser attachment without a profile
      // command line, so an unavailable ps can never cause a blind attach.
    }
  }
  return { byPid };
}

async function lookupWindowsProcesses(pids: Iterable<number>, signal?: AbortSignal, powershell?: PowerShellRunner): Promise<ProcessLookup> {
  const byPid = new Map<number, { command?: string; commandLine?: string; processStartedAt?: string }>();
  const wanted = Array.from(new Set(Array.from(pids).filter((p) => Number.isInteger(p) && p > 0)));
  if (wanted.length === 0) return { byPid };
  try {
    const res = await runPowerShell("owners", { signal, timeoutMs: 8000, powershell });
    if (!res.stdout.trim()) return { byPid };
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return { byPid };
    }
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const o = item as { ProcessId?: number; Name?: string; CommandLine?: string; CreationDate?: string };
      if (typeof o.ProcessId === "number") {
        byPid.set(o.ProcessId, {
          command: o.Name,
          commandLine: o.CommandLine ?? undefined,
          processStartedAt: typeof o.CreationDate === "string" ? o.CreationDate : undefined,
        });
      }
    }
  } catch {
    // Best effort — we can still return port/PID without command names.
  }
  return { byPid };
}

async function scanWindowsNative(opts: ScanOptions): Promise<PortObservation[]> {
  // Get-NetTCPConnection is the modern API; fall back to netstat if missing.
  let stdout = "";
  let primaryAvailable = false;
  try {
    const res = await runPowerShell("ports", { signal: opts.signal, timeoutMs: 8000, powershell: opts.powershell });
    if (res.code === 0) {
      primaryAvailable = true;
      stdout = res.stdout;
    }
  } catch {
    opts.signal?.throwIfAborted();
    // fall through to netstat
  }
  const seen = new Map<string, PortObservation>();
  if (stdout.trim()) {
    try {
      const parsed = JSON.parse(stdout) as unknown;
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of arr) {
        if (!item || typeof item !== "object") continue;
        const o = item as { LocalPort?: number; OwningProcess?: number; LocalAddress?: string };
        if (typeof o.LocalPort !== "number") continue;
        const protocol: "tcp" | "tcp6" = o.LocalAddress && o.LocalAddress.includes(":") ? "tcp6" : "tcp";
        const key = `${o.LocalPort}:${protocol}:${o.OwningProcess ?? 0}`;
        if (seen.has(key)) continue;
        const obs: PortObservation = { port: o.LocalPort, pid: o.OwningProcess, protocol, source: "native" };
        seen.set(key, obs);
      }
    } catch {
      // fall through
    }
  }
  let fallbackAvailable = false;
  if (seen.size === 0) {
    try {
      const res = await runCommand(systemProgram("netstat.exe"), ["-ano", "-p", "TCP"], { signal: opts.signal, timeoutMs: 6000 });
      fallbackAvailable = res.code === 0;
      if (!fallbackAvailable) throw new Error(`netstat exited with code ${res.code}`);
      for (const line of res.stdout.split(/\r?\n/)) {
        const s = line.trim();
        if (!s.toUpperCase().includes("LISTENING")) continue;
        const parts = s.split(/\s+/);
        if (parts.length < 5) continue;
        const local = parts[1] ?? "";
        const pidStr = parts[parts.length - 1] ?? "";
        const pid = Number(pidStr);
        const portStr = local.split(":").pop();
        const port = portStr ? Number(portStr) : NaN;
        if (!Number.isInteger(port) || port <= 0) continue;
        const protocol: "tcp" | "tcp6" = local.startsWith("[") ? "tcp6" : "tcp";
        const key = `${port}:${protocol}:${Number.isInteger(pid) ? pid : 0}`;
        if (seen.has(key)) continue;
        const obs: PortObservation = { port, pid: Number.isInteger(pid) ? pid : undefined, protocol, source: "native" };
        seen.set(key, obs);
      }
    } catch {
      opts.signal?.throwIfAborted();
      // give up — return whatever we have
    }
  }
  if (!primaryAvailable && !fallbackAvailable) {
    throw new Error("PortPilot native scanner unavailable: both Get-NetTCPConnection and netstat failed");
  }
  const observations = Array.from(seen.values());
  const lookup = await lookupWindowsProcesses(observations.map((o) => o.pid).filter((p): p is number => typeof p === "number"), opts.signal, opts.powershell);
  for (const obs of observations) {
    if (typeof obs.pid !== "number") continue;
    const meta = lookup.byPid.get(obs.pid);
    if (meta) {
      obs.command = meta.command;
      obs.commandLine = meta.commandLine;
      obs.processStartedAt = meta.processStartedAt;
    }
  }
  return observations;
}

type UnixCommandRunner = (cmd: string, args: string[], opts?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<ExecResult>;

/** Add each listener's full command line from ps. lsof and ss report only the
 * process name; the argv is what proves a Chromium --user-data-dir or Firefox
 * -profile belongs to a lane. */
async function withUnixCommandLines(observations: PortObservation[], run: UnixCommandRunner, signal?: AbortSignal): Promise<PortObservation[]> {
  const lookup = await lookupUnixProcesses(observations.map((observation) => observation.pid).filter((pid): pid is number => typeof pid === "number"), run, signal);
  for (const observation of observations) {
    if (typeof observation.pid !== "number") continue;
    const meta = lookup.byPid.get(observation.pid);
    if (!meta) continue;
    observation.command ??= meta.command;
    observation.commandLine = meta.commandLine;
  }
  return observations;
}

/** Exported with an injectable command runner so the lsof and ss branches can
 * be tested on any OS. Callers use scanNative. */
export async function scanUnixNative(opts: ScanOptions, run: UnixCommandRunner = runCommand): Promise<PortObservation[]> {
  let lsofAvailable = false;
  try {
    const res = await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"], { signal: opts.signal, timeoutMs: 6000 });
    lsofAvailable = isAuthoritativeLsofResult(res);
    if (res.stdout.trim()) return await withUnixCommandLines(parseLsofOutput(res.stdout), run, opts.signal);
  } catch {
    opts.signal?.throwIfAborted();
    // fall through to ss
  }
  let ssAvailable = false;
  try {
    const res = await run("ss", ["-tlnp"], { signal: opts.signal, timeoutMs: 6000 });
    ssAvailable = res.code === 0;
    if (!ssAvailable) throw new Error(`ss exited with code ${res.code}`);
    // Debian has ss (iproute2) but no lsof by default.
    return await withUnixCommandLines(parseSsOutput(res.stdout), run, opts.signal);
  } catch {
    opts.signal?.throwIfAborted();
    if (lsofAvailable) return [];
    throw new Error("PortPilot native scanner unavailable: both lsof and ss failed");
  }
}

function parseLsofOutput(stdout: string): PortObservation[] {
  const out: PortObservation[] = [];
  let pid: number | undefined;
  let command: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      pid = Number(value);
      command = undefined;
    } else if (tag === "c") {
      command = value;
    } else if (tag === "n") {
      const m = /:(\d+)(?:\s|$)/.exec(value);
      if (!m) continue;
      const port = Number(m[1]);
      if (!Number.isInteger(port) || port <= 0) continue;
      const protocol: "tcp" | "tcp6" = value.startsWith("[") ? "tcp6" : "tcp";
      out.push({ port, pid, command, protocol, source: "native" });
    }
  }
  return out;
}

function parseSsOutput(stdout: string): PortObservation[] {
  const out: PortObservation[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("State") || s.startsWith("Netid")) continue;
    const cols = s.split(/\s+/);
    if (cols.length < 5) continue;
    const local = cols[3] ?? "";
    const portStr = local.split(":").pop();
    const port = portStr ? Number(portStr) : NaN;
    if (!Number.isInteger(port) || port <= 0) continue;
    const protocol: "tcp" | "tcp6" = local.startsWith("[") || local.includes("::") ? "tcp6" : "tcp";
    let pid: number | undefined;
    let command: string | undefined;
    const procCol = cols.slice(5).join(" ");
    const procMatch = /users:\(\("([^"]+)",pid=(\d+)/.exec(procCol);
    if (procMatch) {
      command = procMatch[1] ?? undefined;
      const parsedPid = Number(procMatch[2]);
      pid = Number.isInteger(parsedPid) ? parsedPid : undefined;
    }
    out.push({ port, pid, command, protocol, source: "native" });
  }
  return out;
}

/** One running process, as the OS process list reports it. */
export interface ProcessRecord {
  pid: number;
  /** Executable name when the OS reports it separately (Windows). */
  name?: string;
  commandLine: string;
  /** OS-reported creation time (ISO-8601 UTC), in the same format as PortObservation.processStartedAt. */
  startedAt?: string;
}

/**
 * List processes whose command line names a remote-debugging port.
 *
 * The process list is a different OS source from the TCP listener table, and
 * every browser PortPilot launches carries `--remote-debugging-port` on its
 * command line, so this can name the browser behind a port even when the
 * listener table leaves that port out. Throws when the list is unavailable.
 */
export async function listDebugPortProcesses(opts: { signal?: AbortSignal; powershell?: PowerShellRunner } = {}): Promise<ProcessRecord[]> {
  if (isWindows()) {
    const res = await runPowerShell("debug-processes", { signal: opts.signal, timeoutMs: 8000, powershell: opts.powershell });
    if (res.code !== 0) throw new Error(`process list failed (code ${res.code}): ${res.stderr.trim()}`);
    return parseWindowsProcessJson(res.stdout);
  }
  const res = await runCommand("ps", ["-ww", "-A", "-o", "pid=", "-o", "command="], { signal: opts.signal, timeoutMs: 8_000 });
  if (res.code !== 0) throw new Error(`ps failed (code ${res.code}): ${res.stderr.trim()}`);
  return parseUnixDebugPortProcesses(res.stdout);
}

/** Parse `Get-CimInstance Win32_Process | ConvertTo-Json`: one object for a single match, an array otherwise. */
export function parseWindowsProcessJson(stdout: string): ProcessRecord[] {
  if (!stdout.trim()) return [];
  const parsed = JSON.parse(stdout) as unknown;
  const records: ProcessRecord[] = [];
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!item || typeof item !== "object") continue;
    const o = item as { ProcessId?: unknown; Name?: unknown; CommandLine?: unknown; CreationDate?: unknown };
    if (typeof o.ProcessId !== "number" || typeof o.CommandLine !== "string") continue;
    records.push({
      pid: o.ProcessId,
      ...(typeof o.Name === "string" ? { name: o.Name } : {}),
      commandLine: o.CommandLine,
      ...(typeof o.CreationDate === "string" ? { startedAt: o.CreationDate } : {}),
    });
  }
  return records;
}

/** Keep the `ps -o pid= -o command=` rows whose command line names a debug port. */
export function parseUnixDebugPortProcesses(stdout: string): ProcessRecord[] {
  const records: ProcessRecord[] = [];
  for (const [pid, meta] of parseUnixPsOutput(stdout)) {
    if (meta.commandLine?.includes("remote-debugging-port")) records.push({ pid, commandLine: meta.commandLine });
  }
  return records;
}

export async function scanNative(opts: ScanOptions = {}): Promise<PortObservation[]> {
  opts.signal?.throwIfAborted();
  if (isWindows()) return scanWindowsNative(opts);
  return scanUnixNative(opts);
}

/**
 * Run a port scan, preferring sonar when available and falling back to
 * platform-native tooling otherwise. Errors from one backend do not abort the
 * other — we always return the best observation set we could gather.
 */
export async function scanPorts(opts: ScanOptions = {}): Promise<ScanResult> {
  const errors: string[] = [];
  const tryOrder: ("sonar" | "native")[] = opts.preferSonar === false ? ["native"] : ["sonar", "native"];
  for (const backend of tryOrder) {
    try {
      if (backend === "sonar") {
        if (!(await hasSonar())) continue;
        const observations = await scanWithSonar(opts);
        return { observations, source: "sonar", errors };
      }
      const observations = await scanNative(opts);
      return { observations, source: "native", errors };
    } catch (err) {
      errors.push(`${backend}: ${(err as Error).message}`);
    }
  }
  return { observations: [], source: "empty", errors };
}

/**
 * True if any observation occupies the requested port.
 */
export function isPortInUse(observations: PortObservation[], port: number): boolean {
  return observations.some((o) => o.port === port);
}

export function observationsForPort(observations: PortObservation[], port: number): PortObservation[] {
  return observations.filter((o) => o.port === port);
}
