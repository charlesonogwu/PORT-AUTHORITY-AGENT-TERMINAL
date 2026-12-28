import { type PowerShellRunner } from "./powershell-host.js";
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
/** lsof exits 1 with no output when there are no matching listeners. A null
 * exit means the process was killed/timed out and must never mean "no ports". */
export declare function isAuthoritativeLsofResult(result: ExecResult): boolean;
/**
 * Detect whether the user has Sonar installed and on PATH.
 * We probe `sonar --help` rather than `--version` because some builds report a
 * non-zero exit code for `--version`.
 */
export declare function hasSonar(): Promise<boolean>;
export declare function scanWithSonar(opts?: ScanOptions): Promise<PortObservation[]>;
/** Parse `ps -o pid= -o command=` output without invoking a shell. The command
 * column deliberately stays intact: browser profile flags are what make an
 * attachment safe, so truncating it would be worse than returning nothing. */
export declare function parseUnixPsOutput(stdout: string): Map<number, {
    command?: string;
    commandLine?: string;
}>;
type CommandRunner = (cmd: string, args: string[], opts?: {
    signal?: AbortSignal;
    timeoutMs?: number;
}) => Promise<ExecResult>;
/** Parse the listening rows of `netstat -ano`. Windows translates the state
 * column, so listeners are recognised by their remote port, which is always 0. */
export declare function parseNetstatListeners(stdout: string): PortObservation[];
/** Exported with an injectable command runner so it can be tested on any OS. Callers use scanNative. */
export declare function scanWindowsNative(opts: ScanOptions, run?: CommandRunner): Promise<PortObservation[]>;
/** Exported with an injectable command runner so the lsof and ss branches can
 * be tested on any OS. Callers use scanNative. */
export declare function scanUnixNative(opts: ScanOptions, run?: CommandRunner): Promise<PortObservation[]>;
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
export declare function listDebugPortProcesses(opts?: {
    signal?: AbortSignal;
    powershell?: PowerShellRunner;
}): Promise<ProcessRecord[]>;
/** Parse `Get-CimInstance Win32_Process | ConvertTo-Json`: one object for a single match, an array otherwise. */
export declare function parseWindowsProcessJson(stdout: string): ProcessRecord[];
/** Keep the `ps -o pid= -o command=` rows whose command line names a debug port. */
export declare function parseUnixDebugPortProcesses(stdout: string): ProcessRecord[];
export declare function scanNative(opts?: ScanOptions): Promise<PortObservation[]>;
/**
 * Run a port scan, preferring sonar when available and falling back to
 * platform-native tooling otherwise. Errors from one backend do not abort the
 * other — we always return the best observation set we could gather.
 */
export declare function scanPorts(opts?: ScanOptions): Promise<ScanResult>;
/**
 * True if any observation occupies the requested port.
 */
export declare function isPortInUse(observations: PortObservation[], port: number): boolean;
export declare function observationsForPort(observations: PortObservation[], port: number): PortObservation[];
export {};
