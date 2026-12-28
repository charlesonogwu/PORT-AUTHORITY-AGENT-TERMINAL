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
/** Why evalJsonIsolated gave up before running anything. */
export declare const PAGE_CHANGED_MESSAGE = "the page changed before anything was typed; nothing was filled, so try again";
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
/** Make a tab the one showing in its window. */
export declare function activateCdpTab(port: number, id: string, timeoutMs?: number): Promise<void>;
/** The address of the browser itself, rather than of one page. Unique to that run of the browser. */
export declare function browserSocketUrl(port: number, timeoutMs?: number): Promise<string>;
/** Close one tab by id. */
export declare function closeCdpTab(port: number, id: string, timeoutMs?: number): Promise<void>;
export declare class CdpClient {
    private ws;
    private nextId;
    /** Loader id of the document the last navigate() asked for. */
    requestedLoaderId: string | undefined;
    private pending;
    /** Called for each event the browser sends; none come unless a command turned them on. */
    onEvent?: (method: string) => void;
    /** Resolves when the connection ends, from either side. */
    readonly closed: Promise<void>;
    private constructor();
    private rejectAll;
    /** Attach to one page target's websocket. */
    static connect(wsUrl: string, timeoutMs?: number): Promise<CdpClient>;
    send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
    /** Navigate and poll until document.readyState === "complete". */
    navigate(url: string): Promise<{
        url: string;
    }>;
    /** Runtime.evaluate in the page's own world, returning the raw returnByValue value. */
    private evalRaw;
    /** The value of a Runtime result, or the page's exception as a CdpError. */
    private resultValue;
    /** Evaluate an expression that RETURNS A JSON STRING (see pagejs.ts). */
    evalJson(expression: string): Promise<unknown>;
    /** The main frame's id, and the loader id that changes with every new document. */
    mainFrame(): Promise<{
        id: string;
        loaderId: string;
    }>;
    /**
     * Evaluate a JSON-string expression in a fresh isolated world on the main
     * frame. The page's own scripts share the DOM but not the globals, so they
     * can't patch the built-ins the expression uses or read its source.
     *
     * The world's numeric id is not enough to address it: after a navigation the
     * same number can name the new page's own script world, which could then read
     * the expression and any secret in it. So the id is only used to fetch the
     * world's `globalThis`, whose object id names that one world for good. If the
     * document hasn't changed by then, the object is ours, and calling on it fails
     * once its page is gone. (Runtime.enable would give a unique context id, but
     * sign-in pages' bot checks can detect it.)
     */
    evalJsonIsolated(expression: string, worldName: string): Promise<unknown>;
    /** PNG screenshot of this page, as base64. */
    screenshot(): Promise<string>;
    close(): void;
}
