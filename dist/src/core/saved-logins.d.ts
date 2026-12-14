import { Lane } from "./lane.js";
/** Where a saved login can be found: from its own workspace only (the default), or from every workspace. */
export type SavedLoginScope = "workspace" | "global";
/** Retain only the exact site host; never store URL paths, queries or credentials. */
export declare function normalizeLoginWebsite(value: string): string;
export declare function rememberSavedLogin(laneId: string, input: {
    website: string;
    confirmed: boolean;
    accountLabel?: string;
    scope?: SavedLoginScope;
}): Promise<Lane>;
/**
 * Find the lanes holding a saved login for `website`.
 *
 *   - scope omitted:     logins saved in `cwd`, plus global logins from any workspace.
 *   - scope "workspace": only logins saved in `cwd` that are not global.
 *   - scope "global":    only global logins; `cwd` is optional and not used to filter.
 *
 * Several matching lanes are all returned with `reconnect: null`; the caller asks the user.
 */
export declare function findSavedLogins(input: {
    cwd?: string;
    website: string;
    accountLabel?: string;
    scope?: SavedLoginScope;
}): Promise<{
    lanes: Lane[];
    unavailableProfileIds: string[];
    reconnect: {
        laneId: string;
        command: string;
    } | null;
}>;
