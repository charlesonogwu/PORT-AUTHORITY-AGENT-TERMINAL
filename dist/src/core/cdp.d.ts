/**
 * Minimal Chrome DevTools Protocol client for Chrome/Edge lanes.
 *
 * Targets come from http://127.0.0.1:<port>/json/list; each page target has a
 * webSocketDebuggerUrl we attach to. Same command/response discipline as the
 * BiDi client, and the same pagejs.ts snippets — so Chrome, Edge, and Firefox
 * behave identically from the caller's point of view.
 *
 * Uses Node's built-in fetch + WebSocket — no dependencies.
 */
export declare class CdpError extends Error {
    constructor(message: string);
}
export interface CdpTarget {
    id: string;
    url: string;
    title?: string;
    webSocketDebuggerUrl?: string;
}
/** List page-type targets on a CDP port. */
export declare function listCdpPages(port: number, timeoutMs?: number): Promise<CdpTarget[]>;
/** Open a NEW tab via the HTTP endpoint and return its target descriptor.
 *  Modern Chrome/Edge require PUT for /json/new (GET is rejected). The tab
 *  opens on about:blank; navigation is the caller's job so the wait-for-load
 *  semantics stay identical to every other navigate. */
export declare function createCdpTab(port: number, timeoutMs?: number): Promise<CdpTarget>;
export declare class CdpClient {
    private ws;
    private nextId;
    private pending;
    private constructor();
    private rejectAll;
    /** Attach to one page target's websocket. */
    static connect(wsUrl: string, timeoutMs?: number): Promise<CdpClient>;
    send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
    /** Navigate and poll until document.readyState === "complete". */
    navigate(url: string): Promise<{
        url: string;
    }>;
    /** Runtime.evaluate returning the raw returnByValue value, in the page's world or the given context. */
    private evalRaw;
    /** Evaluate an expression that RETURNS A JSON STRING (see pagejs.ts). */
    evalJson(expression: string): Promise<unknown>;
    /**
     * Evaluate a JSON-string expression in a fresh isolated world on the main
     * frame. The page's own scripts share the DOM but not the globals, so they
     * can't patch the built-ins the expression uses or read its source. If the
     * frame navigates first, the world is gone and the evaluate fails.
     *
     * This addresses the world by its numeric id rather than the uniqueContextId
     * from Runtime.executionContextCreated, because getting that event needs
     * Runtime.enable, which sign-in pages' bot checks detect. If a navigation in
     * the moment between the two calls let a new page reuse the id, the
     * expression still re-checks the site before typing anything.
     */
    evalJsonIsolated(expression: string, worldName: string): Promise<unknown>;
    /** PNG screenshot of this page, as base64. */
    screenshot(): Promise<string>;
    close(): void;
}
