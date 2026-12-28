import { Lane } from "./lane.js";
import type { ChromeAttachVerdict } from "./chrome.js";
/** The random id of the Chromium process serving `port`, or undefined if it doesn't report one. */
export declare function chromiumInstanceId(port: number, timeoutMs?: number): Promise<string | undefined>;
export interface VerifiedBrowsersDependencies {
    check(lane: Lane): Promise<ChromeAttachVerdict>;
    instanceId?: (port: number) => Promise<string | undefined>;
}
export interface VerifiedBrowsers {
    /** The lane's attach verdict kind, from memory when the same browser process still answers. */
    verdictKind(lane: Lane): Promise<ChromeAttachVerdict["kind"]>;
}
export declare function createVerifiedBrowsers(deps: VerifiedBrowsersDependencies): VerifiedBrowsers;
