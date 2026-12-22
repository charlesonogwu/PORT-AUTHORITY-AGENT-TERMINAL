import { ParsedArgs } from "./args.js";
/**
 * `portpilot vault <status|list|setup|add|sign-in|lock>`.
 * Secrets are only ever read from files named by flags, never from flag values.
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
