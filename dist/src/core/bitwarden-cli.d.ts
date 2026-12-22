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
export type VaultErrorCode = "bw_missing" | "not_set_up" | "locked" | "setup_failed" | "bw_failed" | "bad_input" | "item_not_found" | "ambiguous_item" | "not_a_login" | "no_site" | "needs_confirmation" | "site_mismatch" | "no_login_fields" | "selector_not_found" | "not_a_password_field" | "ambiguous_username_field" | "duplicate_item";
export declare class VaultError extends Error {
    readonly code: VaultErrorCode;
    readonly details?: Record<string, unknown> | undefined;
    constructor(code: VaultErrorCode, message: string, details?: Record<string, unknown> | undefined);
}
export declare function vaultDir(): string;
interface BwCommand {
    command: string;
    prefix: string[];
}
/** Find `bw`: PORTPILOT_BW if set, else the PATH. */
export declare function resolveBw(): Promise<BwCommand | undefined>;
export interface BwRun {
    args: string[];
    session?: string;
    /** Extra variables for this one call, such as BW_PASSWORD for unlock. */
    env?: Record<string, string>;
    input?: string;
}
export interface BwResult {
    stdout: string;
    stderr: string;
    code: number;
}
/** Run one `bw` command under the vault lock. */
export declare function runBw(run: BwRun): Promise<BwResult>;
/** A short, secret-free reason from bw's stderr. Never include stdout: it can hold vault data. */
export declare function bwReason(result: BwResult): string;
/** Map a failed call to the right error: not logged in, locked, or a plain failure. */
export declare function bwFailure(what: string, result: BwResult): VaultError;
/** Parse bw's JSON output, skipping any notice lines it prints first. */
export declare function parseBwJson<T>(stdout: string): T;
/** Encode an object the way `bw create` expects on stdin. */
export declare function bwEncode(value: unknown): string;
export {};
