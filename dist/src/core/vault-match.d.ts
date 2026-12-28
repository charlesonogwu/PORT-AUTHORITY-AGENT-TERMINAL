/**
 * Pure rules for vault sign-in: which saved login a request names, which
 * pages that login may be typed into, and which logins need the user's yes
 * first. No I/O here, so every rule is unit-tested directly.
 */
/** Logins in a Bitwarden folder with this name (or nested under it) need the user's yes each time. */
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
    /** Bitwarden's "master password re-prompt". */
    reprompt?: boolean;
    uris: VaultUri[];
}
export interface VaultFolder {
    id: string;
    name: string;
}
/**
 * Where a login may be typed, from one saved URI:
 *   domain: the base domain and its subdomains (Bitwarden's default)
 *   host:   exactly this host and port
 *   prefix: URLs starting with this one; exact: only this URL
 * Every rule also needs https, except on this computer.
 */
export type LoginRule = {
    type: "domain";
    base: string;
} | {
    type: "host";
    host: string;
} | {
    type: "prefix";
    url: string;
} | {
    type: "exact";
    url: string;
};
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
/** The rules a login item's URIs allow. Regex, "never" and non-web URIs give none. */
export declare function loginRulesFor(item: VaultItem): LoginRule[];
/** Hosts an item is saved for, for showing to agents. */
export declare function allowedHostsFor(item: VaultItem): string[];
/** Does one rule allow this page? Shared with the in-page check in pagejs.ts, which mirrors it. */
export declare function ruleAllows(rule: LoginRule, page: {
    href: string;
    host: string;
    hostname: string;
}): boolean;
/** May a login with these rules be typed into the page at `pageUrl`? */
export declare function urlAllowed(pageUrl: string, rules: LoginRule[]): boolean;
/** True when the item asks for the master password again, or sits in Ask first, a folder nested in it, or a folder this computer can't see. */
export declare function needsConfirmation(item: VaultItem, folders: VaultFolder[]): boolean;
