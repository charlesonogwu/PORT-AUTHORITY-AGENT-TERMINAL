/**
 * Pure rules for vault sign-in: which saved login a request names, which
 * websites that login may be typed into, and which logins need the user's
 * yes first. No I/O here, so every rule is unit-tested directly.
 */
/** Logins in a Bitwarden folder with this name need the user's yes each time. */
export declare const ASK_FIRST_FOLDER = "Ask first";
export interface VaultUri {
    uri: string;
    match: number | null;
}
/** The parts of a Bitwarden login item the rules need. */
export interface VaultItem {
    id: string;
    name: string;
    folderId: string | null;
    uris: VaultUri[];
}
export interface VaultFolder {
    id: string;
    name: string;
}
export type ItemSelection<T extends VaultItem> = {
    kind: "one";
    item: T;
} | {
    kind: "many";
    items: T[];
} | {
    kind: "none";
    similar: string[];
};
/** Fold case, runs of spaces and curly apostrophes, so "John’s  amazon" names "John's Amazon". */
export declare function normalizeItemName(name: string): string;
/**
 * Pick the item whose name exactly matches the request. Never guesses: a
 * partial name returns the similar names so the agent can ask the user.
 */
export declare function selectVaultItem<T extends VaultItem>(items: T[], requested: string): ItemSelection<T>;
/** Hosts this item may be typed into, from its http(s) URIs. Regex and "never" URIs are skipped. */
export declare function allowedHostsFor(item: VaultItem): string[];
/**
 * A saved host covers itself and its subdomains. A leading "www." is dropped
 * first, so www.amazon.com also covers amazon.com and signin.amazon.com.
 */
export declare function hostBase(host: string): string;
/** May an item saved for `allowedHosts` be typed into the page at `pageUrl`? */
export declare function hostAllowed(pageUrl: string, allowedHosts: string[]): boolean;
/** True when the item sits in the Ask first folder. */
export declare function needsConfirmation(item: VaultItem, folders: VaultFolder[]): boolean;
