import type { ChromeLaunchMode } from "./chrome.js";
import { type Lane } from "./lane.js";
/** Open a browser's first window: behind the user's, or (mode "background") off-screen and off the taskbar. */
export declare function openFirstWindow(port: number, url: string, launched: {
    pid?: number;
    mode: ChromeLaunchMode;
}): Promise<void>;
/**
 * Open a page for an agent in a window of its own, kept out of the way like the
 * browser's first one. Chrome takes the keyboard for a new tab, and one opened
 * hidden is paused and takes many seconds to screenshot.
 */
export declare function openPageWindow(port: number, pid: number | undefined): Promise<string>;
/** Give a running Chrome or Edge a window if it has none, for the moment between its last window closing and it quitting. */
export declare function ensureWindowsWindow(lane: Lane, url?: string): Promise<boolean>;
/** Put a browser's off-screen (mode "background") windows on the desktop and the taskbar. Leaves the place of ones that are there already. */
export declare function bringOnScreen(port: number, pid: number): Promise<void>;
