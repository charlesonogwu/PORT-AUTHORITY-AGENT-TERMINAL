import type { ChromeLaunchMode } from "./chrome.js";
import { type Lane } from "./lane.js";
/** Open a browser's first window: behind the user's, or (mode "background") off-screen and off the taskbar. */
export declare function openFirstWindow(port: number, url: string, launched: {
    pid?: number;
    mode: ChromeLaunchMode;
}): Promise<void>;
/** Give a running Chrome or Edge a window if it has none, for the moment between its last window closing and it quitting. */
export declare function ensureWindowsWindow(lane: Lane, url?: string): Promise<boolean>;
/** Put an off-screen (mode "background") window on the desktop and the taskbar. Does nothing to one that is there already. */
export declare function bringOnScreen(port: number, targetId: string, pid: number): Promise<void>;
