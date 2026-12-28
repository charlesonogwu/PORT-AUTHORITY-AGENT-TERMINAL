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
  constructor(message: string) {
    super(message);
    this.name = "CdpError";
  }
}

/** Why evalJsonIsolated gave up before running anything. */
export const PAGE_CHANGED_MESSAGE = "the page changed before anything was typed; nothing was filled, so try again";

export interface CdpTarget {
  id: string;
  url: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

/** List page-type targets on a CDP port. */
export async function listCdpPages(port: number, timeoutMs = 5_000): Promise<CdpTarget[]> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new CdpError(`could not reach CDP on http://127.0.0.1:${port}/json/list — is the lane's browser running?`);
  }
  const targets = (await res.json()) as Array<{ id: string; type: string; url: string; title?: string; webSocketDebuggerUrl?: string }>;
  return targets
    .filter((t) => t.type === "page")
    .map((t) => {
      const out: CdpTarget = { id: t.id, url: t.url };
      if (t.title !== undefined) out.title = t.title;
      if (t.webSocketDebuggerUrl !== undefined) out.webSocketDebuggerUrl = t.webSocketDebuggerUrl;
      return out;
    });
}

/** Open a NEW tab via the HTTP endpoint and return its target descriptor.
 *  Modern Chrome/Edge require PUT for /json/new (GET is rejected). The tab
 *  opens on about:blank; navigation is the caller's job so the wait-for-load
 *  semantics stay identical to every other navigate. */
export async function createCdpTab(port: number, timeoutMs = 5_000): Promise<CdpTarget> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/json/new`, { method: "PUT", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new CdpError(`could not reach CDP on http://127.0.0.1:${port}/json/new — is the lane's browser running?`);
  }
  if (!res.ok) {
    throw new CdpError(`CDP /json/new failed: HTTP ${res.status}`);
  }
  const t = (await res.json()) as { id: string; url: string; title?: string; webSocketDebuggerUrl?: string };
  const out: CdpTarget = { id: t.id, url: t.url };
  if (t.title !== undefined) out.title = t.title;
  if (t.webSocketDebuggerUrl !== undefined) out.webSocketDebuggerUrl = t.webSocketDebuggerUrl;
  return out;
}

/** Make a tab the one showing in its window. */
export async function activateCdpTab(port: number, id: string, timeoutMs = 5_000): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(timeoutMs) })
    .catch(() => { throw new CdpError(`could not reach CDP on http://127.0.0.1:${port} to switch tabs`); });
  if (!res.ok) throw new CdpError(`CDP /json/activate failed: HTTP ${res.status}`);
}

/** The address of the browser itself, rather than of one page. Unique to that run of the browser. */
export async function browserSocketUrl(port: number, timeoutMs = 5_000): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
    .catch(() => { throw new CdpError(`could not reach CDP on http://127.0.0.1:${port} — is the lane's browser running?`); });
  const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!webSocketDebuggerUrl) throw new CdpError("the browser did not report a DevTools address");
  return webSocketDebuggerUrl;
}

/** Close one tab by id. */
export async function closeCdpTab(port: number, id: string, timeoutMs = 5_000): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(timeoutMs) })
    .catch(() => { throw new CdpError(`could not reach CDP on http://127.0.0.1:${port} to close a tab`); });
  if (!res.ok) throw new CdpError(`CDP /json/close failed: HTTP ${res.status}`);
}

interface CdpResponse {
  id?: number;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  /** Loader id of the document the last navigate() asked for. */
  requestedLoaderId: string | undefined;
  private pending = new Map<number, { resolve: (r: CdpResponse) => void; reject: (e: Error) => void }>();
  /** Called for each event the browser sends; none come unless a command turned them on. */
  onEvent?: (method: string) => void;
  /** Resolves when the connection ends, from either side. */
  readonly closed: Promise<void>;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev: MessageEvent) => {
      let msg: CdpResponse;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!.resolve(msg);
        this.pending.delete(msg.id);
      } else if (typeof msg.method === "string") {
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

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  /** Attach to one page target's websocket. */
  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
    const ws = await new Promise<WebSocket>((resolve, reject) => {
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

  async send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const res = await new Promise<CdpResponse>((resolve, reject) => {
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
  async navigate(url: string): Promise<{ url: string }> {
    const nav = await this.send("Page.navigate", { url });
    this.requestedLoaderId = typeof nav.loaderId === "string" ? nav.loaderId : undefined;
    if (typeof nav.errorText === "string" && nav.errorText.length > 0) {
      throw new CdpError(`navigation failed: ${nav.errorText}`);
    }
    const deadline = Date.now() + NAV_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const state = (await this.evalRaw("document.readyState")) as string;
      if (state === "complete") {
        const finalUrl = (await this.evalRaw("location.href")) as string;
        return { url: finalUrl };
      }
      await new Promise((r) => setTimeout(r, NAV_POLL_INTERVAL_MS));
    }
    throw new CdpError(`navigation to ${url} did not reach readyState=complete within ${NAV_TIMEOUT_MS}ms`);
  }

  /** Runtime.evaluate in the page's own world, returning the raw returnByValue value. */
  private async evalRaw(expression: string): Promise<unknown> {
    return this.resultValue(await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }));
  }

  /** The value of a Runtime result, or the page's exception as a CdpError. */
  private resultValue(result: Record<string, unknown>): unknown {
    const details = result.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (details) {
      throw new CdpError(`page JavaScript threw: ${details.exception?.description ?? details.text ?? "unknown error"}`);
    }
    return (result.result as { value?: unknown } | undefined)?.value;
  }

  /** Evaluate an expression that RETURNS A JSON STRING (see pagejs.ts). */
  async evalJson(expression: string): Promise<unknown> {
    const value = await this.evalRaw(expression);
    if (typeof value !== "string") {
      throw new CdpError(`expected a JSON string from the page, got ${JSON.stringify(value)?.slice(0, 120)}`);
    }
    return JSON.parse(value);
  }

  /** The main frame's id, and the loader id that changes with every new document. */
  async mainFrame(): Promise<{ id: string; loaderId: string }> {
    const tree = await this.send("Page.getFrameTree");
    const frame = (tree.frameTree as { frame?: { id?: string; loaderId?: string } } | undefined)?.frame;
    if (!frame?.id || !frame.loaderId) throw new CdpError("could not find the page's main frame");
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
  async evalJsonIsolated(expression: string, worldName: string): Promise<unknown> {
    const moved = () => new CdpError(PAGE_CHANGED_MESSAGE);
    const frame = await this.mainFrame();
    const world = await this.send("Page.createIsolatedWorld", { frameId: frame.id, worldName, grantUniveralAccess: false });
    const contextId = world.executionContextId;
    if (typeof contextId !== "number") throw new CdpError("Chrome did not create an isolated world");
    const handle = await this.send("Runtime.evaluate", { expression: "globalThis", contextId }).catch(() => { throw moved(); });
    const objectId = (handle.result as { objectId?: string } | undefined)?.objectId;
    if (!objectId || (await this.mainFrame()).loaderId !== frame.loaderId) throw moved();
    let result: Record<string, unknown>;
    try {
      result = await this.send("Runtime.callFunctionOn", { objectId, functionDeclaration: `function () { return (${expression}); }`, awaitPromise: true, returnByValue: true });
    } catch (err) {
      if (err instanceof CdpError && /(cannot|could not) find|invalid remote object/i.test(err.message)) throw moved();
      throw err;
    }
    const value = this.resultValue(result);
    if (typeof value !== "string") throw new CdpError("expected a JSON string from the isolated world");
    return JSON.parse(value);
  }

  /** PNG screenshot of this page, as base64. */
  async screenshot(): Promise<string> {
    const result = await this.send("Page.captureScreenshot", { format: "png" });
    const data = result.data as string | undefined;
    if (!data) throw new CdpError("captureScreenshot returned no data");
    return data;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}
