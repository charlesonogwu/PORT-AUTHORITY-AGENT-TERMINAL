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
export type VaultErrorCode = "bw_missing" | "not_set_up" | "locked" | "setup_failed" | "bw_failed" | "offline" | "bad_input" | "item_not_found" | "ambiguous_item" | "not_a_login" | "no_site" | "field_not_usable" | "needs_confirmation" | "site_mismatch" | "no_login_fields" | "selector_not_found" | "not_a_password_field" | "ambiguous_username_field" | "page_failed" | "duplicate_item";
export declare class VaultError extends Error {
    readonly code: VaultErrorCode;
    readonly details?: Record<string, unknown> | undefined;
    constructor(code: VaultErrorCode, message: string, details?: Record<string, unknown> | undefined);
}
export declare function vaultDir(): string;
/** The Bitwarden CLI's own data folder for PortPilot. */
export declare function bwDataDir(): string;
interface BwCommand {
    command: string;
    prefix: string[];
}
/**
 * Find `bw`: PORTPILOT_BW if set, else the PATH. Undefined if it isn't
 * installed; throws if the only one found is a snap, which can't work.
 */
export declare function resolveBw(): Promise<BwCommand | undefined>;
export interface BwRun {
    args: string[];
    session?: string;
    /** Extra variables for this one call, such as BW_PASSWORD for unlock. */
    env?: Record<string, string>;
    input?: string;
    /** Bitwarden's data folder for this call; setup signs in to a fresh one first. Defaults to bwDataDir(). */
    dataDir?: string;
}
export interface BwResult {
    stdout: string;
    stderr: string;
    code: number;
}
/** Hold the vault lock, which every `bw` call and the setup folder swap take. Keep `fn` short: it must finish within BW_TIMEOUT_MS. */
export declare function withBwLock<T>(fn: () => Promise<T>): Promise<T>;
/** Hold a second lock in the vault folder across several `bw` calls. Take it before any `bw` call, never inside withBwLock. */
export declare function withVaultLock<T>(name: string, fn: () => Promise<T>): Promise<T>;
/** Run one `bw` command under the vault lock. */
export declare function runBw(run: BwRun): Promise<BwResult>;
/** A short reason for a failed call: a known phrase from bw's stderr, or the exit code. Everything else bw prints is left out. */
export declare function bwReason(result: BwResult): string;
/** Map a failed call to the right error: not logged in, locked, offline, or a plain failure. */
export declare function bwFailure(what: string, result: BwResult): VaultError;
/** Parse bw's JSON output, skipping any notice lines it prints first. The error text is the same for all unreadable output. */
export declare function parseBwJson<T>(stdout: string): T;
/** Encode an object the way `bw create` expects on stdin. */
export declare function bwEncode(value: unknown): string;
export {};
