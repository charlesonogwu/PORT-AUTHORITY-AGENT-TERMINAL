import { type CdpTarget } from "./cdp.js";
import type { Lane } from "./lane.js";
/**
 * Remembers which tabs agents opened, so those (and only those) can be closed.
 *
 * page_newtab writes one small file per tab, named after Chrome's random tab
 * id. A tab without a file was not opened by an agent and is never closed. The
 * id changes when Chrome restarts, so restored tabs are left alone too.
 *
 * The file also holds what the page looked like after the agent's last action.
 * Any difference PortPilot didn't cause may be a person using the tab:
 *   - a real click or key press (scripts can't fake navigator.userActivation);
 *   - a new document, unless page_goto loaded it or an agent's click opened it in
 *     a hidden tab. In a visible tab a person's click looks the same as an
 *     agent's, so that tab is given up;
 *   - the tab being switched to or away from. That includes PortPilot covering a
 *     showing tab with a new one, because a person may have been reading it.
 */
export declare const IDLE_TAB_MS: number;
/** One page's state. `doc` is Chrome's loader id, new for every document. `trail` has a letter per visibility change: v(isible) or h(idden). */
export interface TabState {
    doc: string;
    startedAt: number;
    input: boolean;
    trail: string;
}
export interface AgentTab {
    id: string;
    openedBy: string;
    lastUsedAt: number;
    /** When the last action began; a page it opens starts after this. */
    actedAt?: number;
    state: TabState;
    /** The last action could have started a navigation (click, fill, eval). */
    mayNavigate?: boolean;
    /** Someone may have looked at it. Never closed automatically again. */
    looked?: boolean;
}
export type TabUse = "untouched" | "looked" | "used";
/** What PortPilot did between two states; "none" means nothing at all. */
export type TabCause = "none" | "action" | "navigation" | "switch";
/** Has anyone but PortPilot used the tab between two states? */
export declare function tabUse(before: TabState, now: TabState, cause: TabCause, agent?: {
    actedAt?: number;
    loaded?: string;
}): TabUse;
/** Run something that opens or closes a tab, without its tab switch looking like a person's. */
export declare function whileSwitching<T>(lane: Lane, fn: () => Promise<T>): Promise<T>;
/** Record a tab PortPilot has just opened for an agent. */
export declare function rememberAgentTab(lane: Lane, id: string): Promise<void>;
/** Run one page action, keeping the tab's record (if it has one) up to date. */
export declare function withAgentTab<T>(lane: Lane, page: CdpTarget, kind: "read" | "goto" | "act", fn: () => Promise<T>, loaded?: () => string | undefined): Promise<T>;
export type CloseTabResult = {
    closed: true;
} | {
    closed: false;
    reason: string;
};
/** Close one tab because its agent asked. Only a tab an agent opened, and that nobody else has used. */
export declare function closeAgentTab(lane: Lane, page: CdpTarget): Promise<CloseTabResult>;
/**
 * Close leftover agent tabs. A tab goes only if an agent opened it, nobody has
 * looked at or used it since, it isn't the tab showing in its window, and it is
 * either idle or (`finished`) was opened by this very agent.
 *
 * Chrome may still call a covered tab visible while its window is off screen,
 * as it can be behind a full-screen app. Such a tab stays open: nothing macOS
 * reports proves that nobody has looked at it.
 */
export declare function closeLeftoverAgentTabs(lane: Lane, options?: {
    finished?: boolean;
    now?: number;
}): Promise<number>;
