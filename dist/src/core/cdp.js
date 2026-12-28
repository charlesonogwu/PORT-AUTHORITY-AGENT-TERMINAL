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
const COMMAND_TIMEOUT_MS = 20_000;
const NAV_POLL_INTERVAL_MS = 250;
const NAV_TIMEOUT_MS = 20_000;
export class CdpError extends Error {
    constructor(message) {
        super(message);
        this.name = "CdpError";
    }
}
/** Why evalJsonIsolated gave up before running anything. */
export const PAGE_CHANGED_MESSAGE = "the page changed before anything was typed; nothing was filled, so try again";
/** List page-type targets on a CDP port. */
export async function listCdpPages(port, timeoutMs = 5_000) {
    let res;
    try {
        res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    }
    catch {
        throw new CdpError(`could not reach CDP on http://127.0.0.1:${port}/json/list — is the lane's browser running?`);
    }
    const targets = (await res.json());
    return targets
        .filter((t) => t.type === "page")
        .map((t) => {
        const out = { id: t.id, url: t.url };
        if (t.title !== undefined)
            out.title = t.title;
        if (t.webSocketDebuggerUrl !== undefined)
            out.webSocketDebuggerUrl = t.webSocketDebuggerUrl;
        return out;
    });
}
/** Open a NEW tab via the HTTP endpoint and return its target descriptor.
 *  Modern Chrome/Edge require PUT for /json/new (GET is rejected). The tab
 *  opens on about:blank; navigation is the caller's job so the wait-for-load
 *  semantics stay identical to every other navigate. */
export async function createCdpTab(port, timeoutMs = 5_000) {
    let res;
    try {
        res = await fetch(`http://127.0.0.1:${port}/json/new`, { method: "PUT", signal: AbortSignal.timeout(timeoutMs) });
    }
    catch {
        throw new CdpError(`could not reach CDP on http://127.0.0.1:${port}/json/new — is the lane's browser running?`);
    }
    if (!res.ok) {
        throw new CdpError(`CDP /json/new failed: HTTP ${res.status}`);
    }
    const t = (await res.json());
    const out = { id: t.id, url: t.url };
    if (t.title !== undefined)
        out.title = t.title;
    if (t.webSocketDebuggerUrl !== undefined)
        out.webSocketDebuggerUrl = t.webSocketDebuggerUrl;
    return out;
}
/** Make a tab the one showing in its window. */
export async function activateCdpTab(port, id, timeoutMs = 5_000) {
    const res = await fetch(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(timeoutMs) })
        .catch(() => { throw new CdpError(`could not reach CDP on http://127.0.0.1:${port} to switch tabs`); });
    if (!res.ok)
        throw new CdpError(`CDP /json/activate failed: HTTP ${res.status}`);
}
/** The address of the browser itself, rather than of one page. Unique to that run of the browser. */
export async function browserSocketUrl(port, timeoutMs = 5_000) {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
        .catch(() => { throw new CdpError(`could not reach CDP on http://127.0.0.1:${port} — is the lane's browser running?`); });
    const { webSocketDebuggerUrl } = (await res.json());
    if (!webSocketDebuggerUrl)
        throw new CdpError("the browser did not report a DevTools address");
    return webSocketDebuggerUrl;
}
/** Close one tab by id. */
export async function closeCdpTab(port, id, timeoutMs = 5_000) {
    const res = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(timeoutMs) })
        .catch(() => { throw new CdpError(`could not reach CDP on http://127.0.0.1:${port} to close a tab`); });
    if (!res.ok)
        throw new CdpError(`CDP /json/close failed: HTTP ${res.status}`);
}
export class CdpClient {
    ws;
    nextId = 1;
    /** Loader id of the document the last navigate() asked for. */
    requestedLoaderId;
    pending = new Map();
    /** Called for each event the browser sends; none come unless a command turned them on. */
    onEvent;
    /** Resolves when the connection ends, from either side. */
    closed;
    constructor(ws) {
        this.ws = ws;
        ws.onmessage = (ev) => {
            let msg;
            try {
                msg = JSON.parse(String(ev.data));
            }
            catch {
                return;
            }
            if (typeof msg.id === "number" && this.pending.has(msg.id)) {
                this.pending.get(msg.id).resolve(msg);
                this.pending.delete(msg.id);
            }
            else if (typeof msg.method === "string") {
                this.onEvent?.(msg.method);
            }
        };
        this.closed = new Promise((resolve) => {
            ws.onclose = () => {
                this.rejectAll(new CdpError("CDP connection closed"));
                resolve();
            };
        });
        ws.onerror = () => this.rejectAll(new CdpError("CDP connection error"));
    }
    rejectAll(err) {
        for (const p of this.pending.values())
            p.reject(err);
        this.pending.clear();
    }
    /** Attach to one page target's websocket. */
    static async connect(wsUrl, timeoutMs = 10_000) {
        const ws = await new Promise((resolve, reject) => {
            const w = new WebSocket(wsUrl);
            const t = setTimeout(() => {
                w.close();
                reject(new CdpError(`timed out attaching to ${wsUrl}`));
            }, timeoutMs);
            w.onopen = () => {
                clearTimeout(t);
                resolve(w);
            };
            w.onerror = () => {
                clearTimeout(t);
                reject(new CdpError(`could not attach to ${wsUrl}`));
            };
        });
        return new CdpClient(ws);
    }
    async send(method, params = {}) {
        const id = this.nextId++;
        const res = await new Promise((resolve, reject) => {
            // Cleared on response + unref'd — a lingering timer would keep one-shot
            // CLI processes alive ~20s after the work is done.
            const timer = setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new CdpError(`CDP command ${method} timed out after ${COMMAND_TIMEOUT_MS}ms`));
                }
            }, COMMAND_TIMEOUT_MS);
            timer.unref?.();
            this.pending.set(id, {
                resolve: (r) => {
                    clearTimeout(timer);
                    resolve(r);
                },
                reject: (e) => {
                    clearTimeout(timer);
                    reject(e);
                },
            });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
        if (res.error) {
            throw new CdpError(`CDP ${method} failed: ${res.error.message ?? "unknown error"}`);
        }
        return res.result ?? {};
    }
    /** Navigate and poll until document.readyState === "complete". */
    async navigate(url) {
        const nav = await this.send("Page.navigate", { url });
        this.requestedLoaderId = typeof nav.loaderId === "string" ? nav.loaderId : undefined;
        if (typeof nav.errorText === "string" && nav.errorText.length > 0) {
            throw new CdpError(`navigation failed: ${nav.errorText}`);
        }
        const deadline = Date.now() + NAV_TIMEOUT_MS;
        while (Date.now() < deadline) {
            const state = (await this.evalRaw("document.readyState"));
            if (state === "complete") {
                const finalUrl = (await this.evalRaw("location.href"));
                return { url: finalUrl };
            }
            await new Promise((r) => setTimeout(r, NAV_POLL_INTERVAL_MS));
        }
        throw new CdpError(`navigation to ${url} did not reach readyState=complete within ${NAV_TIMEOUT_MS}ms`);
    }
    /** Runtime.evaluate in the page's own world, returning the raw returnByValue value. */
    async evalRaw(expression) {
        return this.resultValue(await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }));
    }
    /** The value of a Runtime result, or the page's exception as a CdpError. */
    resultValue(result) {
        const details = result.exceptionDetails;
        if (details) {
            throw new CdpError(`page JavaScript threw: ${details.exception?.description ?? details.text ?? "unknown error"}`);
        }
        return result.result?.value;
    }
    /** Evaluate an expression that RETURNS A JSON STRING (see pagejs.ts). */
    async evalJson(expression) {
        const value = await this.evalRaw(expression);
        if (typeof value !== "string") {
            throw new CdpError(`expected a JSON string from the page, got ${JSON.stringify(value)?.slice(0, 120)}`);
        }
        return JSON.parse(value);
    }
    /** The main frame's id, and the loader id that changes with every new document. */
    async mainFrame() {
        const tree = await this.send("Page.getFrameTree");
        const frame = tree.frameTree?.frame;
        if (!frame?.id || !frame.loaderId)
            throw new CdpError("could not find the page's main frame");
        return { id: frame.id, loaderId: frame.loaderId };
    }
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
    async evalJsonIsolated(expression, worldName) {
        const moved = () => new CdpError(PAGE_CHANGED_MESSAGE);
        const frame = await this.mainFrame();
        const world = await this.send("Page.createIsolatedWorld", { frameId: frame.id, worldName, grantUniveralAccess: false });
        const contextId = world.executionContextId;
        if (typeof contextId !== "number")
            throw new CdpError("Chrome did not create an isolated world");
        const handle = await this.send("Runtime.evaluate", { expression: "globalThis", contextId }).catch(() => { throw moved(); });
        const objectId = handle.result?.objectId;
        if (!objectId || (await this.mainFrame()).loaderId !== frame.loaderId)
            throw moved();
        let result;
        try {
            result = await this.send("Runtime.callFunctionOn", { objectId, functionDeclaration: `function () { return (${expression}); }`, awaitPromise: true, returnByValue: true });
        }
        catch (err) {
            if (err instanceof CdpError && /(cannot|could not) find|invalid remote object/i.test(err.message))
                throw moved();
            throw err;
        }
        const value = this.resultValue(result);
        if (typeof value !== "string")
            throw new CdpError("expected a JSON string from the isolated world");
        return JSON.parse(value);
    }
    /** PNG screenshot of this page, as base64. */
    async screenshot() {
        const result = await this.send("Page.captureScreenshot", { format: "png" });
        const data = result.data;
        if (!data)
            throw new CdpError("captureScreenshot returned no data");
        return data;
    }
    close() {
        try {
            this.ws.close();
        }
        catch {
            /* already closed */
        }
    }
}
