/**
 * Tiny argument parser. We deliberately avoid yargs/commander to keep the
 * dependency surface zero — agents installing portpilot get a 1-MB binary,
 * not a 30-MB CLI framework.
 */
import type { SavedLoginScope } from "../core/saved-logins.js";
export interface ParsedArgs {
    command: string;
    positional: string[];
    flags: Record<string, string | boolean | string[]>;
}
export declare function parseArgs(argv: string[]): ParsedArgs;
export declare function flagString(args: ParsedArgs, name: string, fallback?: string): string | undefined;
export declare function flagStrings(args: ParsedArgs, name: string): string[];
export declare function flagBool(args: ParsedArgs, name: string, fallback?: boolean): boolean;
/**
 * Saved-login scope from `--global` and `--scope workspace|global`; undefined
 * when neither is given. Throws on an invalid `--scope`, a `--global` that
 * swallowed a value, or the two flags disagreeing.
 */
export declare function flagLoginScope(args: ParsedArgs): SavedLoginScope | undefined;
export declare function flagInt(args: ParsedArgs, name: string): number | undefined;
export declare function parsePortRange(spec: string | undefined): {
    start: number;
    end: number;
} | undefined;
/**
 * Parse a human-readable duration string into milliseconds.
 *   "30s"   →    30_000
 *   "5m"    →   300_000
 *   "1h"    → 3_600_000
 *   "7d"    → 604_800_000
 * Returns undefined for unparseable input.
 */
export declare function parseDurationMs(spec: string | undefined): number | undefined;
