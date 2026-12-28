/**
 * On Windows, Chrome quits when its last window closes, unless it was started
 * without one (see win-app.ts): then it stays, with nothing on screen and its
 * profile still locked. This gives such a browser the usual behaviour back.
 */
/** Marks a browser that needs this. */
export declare const WINDOWLESS_START = "--no-startup-window";
/**
 * Quit the browser on `port` once it has had no page for `graceMs`. Resolves
 * when it is gone or `signal` aborts. Everything after the first lookup goes
 * through that one browser's own address, so another browser that later gets
 * the same port is never touched.
 */
export declare function quitWithLastWindow(port: number, options?: {
    signal?: AbortSignal;
    graceMs?: number;
}): Promise<void>;
