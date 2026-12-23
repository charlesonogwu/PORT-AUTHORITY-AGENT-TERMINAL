import { ParsedArgs } from "./args.js";
/**
 * `portpilot vault <status|list|setup|add|sign-in|project|lock|disconnect>`.
 * Secrets are read from files named by flags, or for setup typed into a
 * hidden prompt; never from flag values, which shells keep in their history.
 */
export declare const VAULT_USAGE: string;
interface VaultCliContext {
    args: ParsedArgs;
    json: boolean;
    stdout: NodeJS.WriteStream;
    stderr: NodeJS.WriteStream;
}
export declare function cmdVault(ctx: VaultCliContext): Promise<void>;
export {};
