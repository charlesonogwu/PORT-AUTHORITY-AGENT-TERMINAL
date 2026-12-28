/**
 * Minimal WebDriver BiDi client for Firefox lanes.
 *
 * Firefox's `--remote-debugging-port` serves BiDi at ws://127.0.0.1:<port>/session.
 * Protocol: JSON commands {id, method, params} → {type:"success"|"error", id, result}.
 * We only need the command/response half — no event subscriptions.
 *
 * Uses Node's built-in WebSocket (Node ≥ 22) — no dependencies.
 */
const COMMAND_TIMEOUT_MS = 20_000;
export class BidiError extends Error {
    constructor(message) {
        super(message);
        this.name = "BidiError";
    }
}
export class BidiClient {
    ws;
    nextId = 1;
    pending = new Map();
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
        };
        ws.onclose = () => this.rejectAll(new BidiError("BiDi connection closed"));
        ws.onerror = () => this.rejectAll(new BidiError("BiDi connection error"));
    }
    rejectAll(err) {
        for (const p of this.pending.values())
            p.reject(err);
        this.pending.clear();
    }
    /** Connect to a Firefox lane's BiDi endpoint and open a session. */
    static async connect(port, timeoutMs = 10_000) {
        const url = `ws://127.0.0.1:${port}/session`;
        const ws = await new Promise((resolve, reject) => {
            const w = new WebSocket(url);
            const t = setTimeout(() => {
                w.close();
                reject(new BidiError(`timed out connecting to ${url} — is the lane's Firefox running?`));
            }, timeoutMs);
            w.onopen = () => {
                clearTimeout(t);
                resolve(w);
            };
            w.onerror = () => {
                clearTimeout(t);
                reject(new BidiError(`could not connect to ${url} — is the lane's Firefox running?`));
            };
        });
        const client = new BidiClient(ws);
        try {
            await client.send("session.new", { capabilities: {} });
        }
        catch (err) {
            client.close();
            const msg = err instanceof Error ? err.message : String(err);
            if (/maximum number of active sessions/i.test(msg)) {
                throw new BidiError("Firefox already has an active BiDi session (a previous controller disconnected without session.end, " +
                    "or another client such as Playwright is attached). Firefox only allows one; relaunch the lane's " +
                    "Firefox (kill it, then 'open'/'launch_browser_lane' again) to reset.");
            }
            throw err;
        }
        return client;
    }
    async send(method, params = {}) {
        const id = this.nextId++;
        const res = await new Promise((resolve, reject) => {
            // The timer must be CLEARED on response and UNREF'd: a lingering timer
            // keeps the Node event loop alive ~20s after every command, which makes
            // one-shot CLI invocations hang long past their useful work.
            const timer = setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new BidiError(`BiDi command ${method} timed out after ${COMMAND_TIMEOUT_MS}ms`));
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
        if (res.type === "error") {
            throw new BidiError(`BiDi ${method} failed: ${res.error ?? "unknown"} — ${res.message ?? ""}`.trim());
        }
        return res.result ?? {};
    }
    /** Top-level browsing contexts (tabs). */
    async listContexts() {
        const result = await this.send("browsingContext.getTree", {});
        const contexts = result.contexts ?? [];
        return contexts.map((c) => ({ id: c.context, url: c.url }));
    }
    /** Open a NEW top-level context (tab) and return its id. */
    async createContext() {
        // Firefox raises its window for a tab opened in the foreground; on macOS that takes the user's screen.
        const result = await this.send("browsingContext.create", { type: "tab", ...(process.platform === "darwin" ? { background: true } : {}) });
        const context = result.context;
        if (!context)
            throw new BidiError("browsingContext.create returned no context id");
        return context;
    }
    /** Make a tab the selected one. Raises Firefox's window too. */
    async activateContext(contextId) {
        await this.send("browsingContext.activate", { context: contextId });
    }
    /** Navigate a context and wait for the load to complete. */
    async navigate(contextId, url) {
        const result = await this.send("browsingContext.navigate", { context: contextId, url, wait: "complete" });
        return { url: result.url ?? url };
    }
    /**
     * Evaluate an expression that RETURNS A JSON STRING (see pagejs.ts) and
     * parse it. Page exceptions surface as BidiError with the page's message.
     */
    async evalJson(contextId, expression, sandbox) {
        const result = await this.send("script.evaluate", {
            expression,
            // A sandbox is a separate realm: the page's scripts can't patch its built-ins.
            target: sandbox ? { context: contextId, sandbox } : { context: contextId },
            awaitPromise: true,
        });
        if (result.type === "exception") {
            const details = result.exceptionDetails;
            throw new BidiError(`page JavaScript threw: ${details?.text ?? JSON.stringify(details ?? {}).slice(0, 300)}`);
        }
        const value = result.result?.value;
        if (typeof value !== "string") {
            throw new BidiError(`expected a JSON string from the page, got ${JSON.stringify(value)?.slice(0, 120)}`);
        }
        return JSON.parse(value);
    }
    /** PNG screenshot of a context, as base64. */
    async screenshot(contextId) {
        const result = await this.send("browsingContext.captureScreenshot", { context: contextId });
        const data = result.data;
        if (!data)
            throw new BidiError("captureScreenshot returned no data");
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
    /**
     * End the BiDi session BEFORE closing the socket. This matters: Firefox
     * allows exactly one active session, and an abruptly-dropped connection
     * leaves that session alive FOREVER — bricking the port for every future
     * controller until Firefox is relaunched. Verified against Firefox 152.
     */
    async closeGracefully() {
        try {
            await this.send("session.end", {});
        }
        catch {
            /* session already gone or socket dead — nothing more we can do */
        }
        this.close();
    }
}
