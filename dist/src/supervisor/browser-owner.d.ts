import type { ChromeAttachVerdict, LaunchResult } from "../core/chrome.js";
import type { Lane } from "../core/lane.js";
import type { SupervisorHandlers, SupervisorLaunchRequest } from "./protocol.js";
export interface BrowserOwnerDependencies {
    supervisorId: string;
    getLane(id: string): Promise<Lane | undefined>;
    check(lane: Lane, signal?: AbortSignal): Promise<ChromeAttachVerdict>;
    launch(lane: Lane, request: SupervisorLaunchRequest): Promise<LaunchResult>;
    /** Open the first window of a browser that was started without one. */
    openWindow?(lane: Lane, url: string, launched: {
        pid?: number;
        mode: LaunchResult["mode"];
    }): Promise<void>;
    /** Called for a browser that was started without a window, once it has one or failed to get it. */
    afterWindow?(lane: Lane): void;
    /** Give a running browser a window if it has none. True if it opened one. */
    ensureWindow?(lane: Lane, url?: string): Promise<boolean>;
    persist(lane: Lane): Promise<void>;
    close(lane: Lane): Promise<boolean>;
    verifyAttempts?: number;
    verifyDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    operationTimeoutMs?: number;
}
export declare function createBrowserOwner(deps: BrowserOwnerDependencies): SupervisorHandlers;
