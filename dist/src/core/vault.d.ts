import { type PageTab } from "./pagecontrol.js";
import { type SecretStoreKind } from "./secure-store.js";
/**
 * Vault sign-in: logins live in Bitwarden, and PortPilot types them into a
 * lane's browser so the agent never sees the password.
 *
 * Each computer is connected once with `setupVault`. That logs in with the
 * account's API key, unlocks with the master password, and keeps the
 * resulting device session key in this computer's secure store, so the vault
 * reopens by itself after a restart. Setup signs in to a fresh Bitwarden
 * data folder and swaps it in only once that worked, so a typo or an outage
 * never disconnects a computer that was working. PortPilot never stores the master
 * password. The Bitwarden CLI itself keeps the API key in its data file
 * (~/.portpilot/vault/bw/data.json, readable by this user) because it needs
 * it to renew its sign-in; `disconnectVault` logs out and removes it.
 */
export { VaultError } from "./bitwarden-cli.js";
export type { VaultErrorCode } from "./bitwarden-cli.js";
/** What to tell the caller when a vault request fails: our own errors as they are, one fixed sentence for anything else. */
export declare function vaultErrorText(err: unknown): string;
export type VaultState = "not_set_up" | "locked" | "ready";
export interface VaultStatus {
    bwInstalled: boolean;
    state: VaultState;
    store: SecretStoreKind;
    email?: string;
    lastSync?: string;
    /** Why the Bitwarden CLI can't be used, when it is found but unusable. */
    problem?: string;
}
/** What an agent may know about a saved login. */
export interface VaultEntry {
    name: string;
    sites: string[];
    askFirst: boolean;
    /** Left out for Ask first logins. */
    username?: string;
    /** Projects this account is used for; left out when none are saved. */
    projects?: string[];
}
/** The two page abilities sign-in needs; PageController provides both. */
export interface FillTarget {
    tabs(): Promise<PageTab[]>;
    evalIsolatedJson(expression: string, tabId?: string): Promise<unknown>;
}
export declare function vaultStatus(): Promise<VaultStatus>;
export interface SetupInput {
    masterPasswordFile: string;
    clientIdFile: string;
    clientSecretFile: string;
    /** Only for a self-hosted or EU server; omit for bitwarden.com. */
    serverUrl?: string;
}
/** Connect this computer to the vault. The files are read once and nothing in them is kept. */
export declare function setupVault(input: SetupInput): Promise<VaultStatus>;
export interface SetupSecrets {
    masterPassword: string;
    clientId: string;
    clientSecret: string;
    serverUrl?: string;
}
/** Connect this computer with secrets already in memory, such as from a hidden terminal prompt. Nothing is kept but the session. */
export declare function connectVault(input: SetupSecrets): Promise<VaultStatus>;
export declare function listVaultItems(): Promise<VaultEntry[]>;
export interface SignInInput {
    item: string;
    tab?: string;
    /** Required for Ask first logins: the user said yes to this sign-in. */
    userConfirmed?: boolean;
    usernameSelector?: string;
    passwordSelector?: string;
}
/** Type a saved login into the page. Returns which fields were filled; never a secret. */
export interface SignInResult {
    item: string;
    site: string;
    filled: string[];
    /** Projects this account is used for; left out when none are saved. */
    projects?: string[];
    /** Set when Bitwarden could not be reached and the last synced copy was used. */
    stale?: true;
    lastSync?: string;
}
export declare function signInFromVault(page: FillTarget, input: SignInInput): Promise<SignInResult>;
export interface AddItemInput {
    name: string;
    url: string;
    folder?: string;
    usernameFile: string;
    passwordFile: string;
}
/** Save a new login. Username and password come from files and reach bw only on stdin. */
export declare function addVaultItem(input: AddItemInput): Promise<VaultEntry>;
export interface LinkProjectInput {
    item: string;
    project: string;
    /** Take the project off the list instead of adding it. */
    remove?: boolean;
}
/** Add a project to, or remove one from, the list saved with a login. Nothing else on the login changes. */
export declare function linkVaultProject(input: LinkProjectInput): Promise<VaultEntry>;
/**
 * Disconnect this computer: forget the session, and delete Bitwarden's data
 * folder, which holds the saved API key. Deleting it is what counts, so this
 * works even if the Bitwarden CLI has been uninstalled or can't sign out.
 */
export declare function disconnectVault(): Promise<void>;
/** Forget this computer's session so it stays locked until setup runs again. */
export declare function lockVault(): Promise<void>;
