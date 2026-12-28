import { mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrowserKind, Lane, laneBrowser } from "./lane.js";
import { portpilotHome } from "./paths.js";
import { checkLane } from "./allocator.js";
import { isSafeInitialUrl } from "./chrome.js";
import { BidiClient } from "./bidi.js";
import { type CloseTabResult, closeAgentTab, closeLeftoverAgentTabs, rememberAgentTab, whileSwitching, withAgentTab } from "./agent-tabs.js";
import { CdpClient, CdpError, type CdpTarget, activateCdpTab, createCdpTab, listCdpPages } from "./cdp.js";
import { ensureMacWindow, frontmostMacPid, openQuietWindow, openTabBehind, showMacApp } from "./mac-app.js";
import { bringOnScreen, ensureWindowsWindow, openPageWindow } from "./win-app.js";
import { focusChromeWindow } from "../dashboard/focus.js";
import { clickExpr, evalWrapperExpr, fillExpr, metaExpr, textExpr } from "./pagejs.js";

/**
 * The uniform page-control façade: ONE interface for driving a lane's
 * browser, routed to WebDriver BiDi (Firefox) or CDP (Chrome/Edge). This is
 * what makes Firefox as agent-controllable as Chrome/Edge — the MCP page_*
 * tools and `paat page` CLI both sit on top of this and never care which
 * protocol is underneath.
 *
 * Safety contract: openPageController REFUSES to drive a port unless the
 * lane's attach verdict is safe-attach — i.e. the process on the port is the
 * lane's own browser with the lane's own dedicated profile. PortPilot will
 * never inject JavaScript into a browser it did not launch (in particular,
 * never the user's personal browser).
 */

export const TEXT_CAP_CHARS = 20_000;

/** Name of the isolated world / sandbox PortPilot's own snippets run in. */
const ISOLATED_WORLD = "portpilot-vault";

export interface PageTab {
  id: string;
  url: string;
  title?: string;
}

export class PageControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageControlError";
  }
}

export interface PageController {
  browser: BrowserKind;
  tabs(): Promise<PageTab[]>;
  /** Open a NEW tab in this lane's EXISTING browser (the RAM-friendly
   *  alternative to reserving another lane — a tab costs ~100-200 MB, a whole
   *  extra lane costs ~0.5-1.5 GB). Navigates it when `url` is given. */
  newTab(url?: string): Promise<PageTab>;
  /** Close a tab an agent opened. Refuses any other tab, and one a person has used. */
  closeTab(tabId: string): Promise<CloseTabResult>;
  navigate(url: string, tabId?: string): Promise<{ url: string; title: string }>;
  /** Evaluate a caller-supplied JS EXPRESSION; awaited and JSON round-tripped. */
  evalExpression(expression: string, tabId?: string): Promise<unknown>;
  /** Run one of PortPilot's own JSON-returning snippets (pagejs.ts) in an
   *  isolated world (CDP) or sandbox (BiDi) the page's scripts can't reach.
   *  Internal: never pass agent-supplied code here; use evalExpression for that. */
  evalIsolatedJson(expression: string, tabId?: string): Promise<unknown>;
  text(selector: string | undefined, tabId?: string): Promise<{ found: boolean; truncated?: boolean; text: string }>;
  click(selector: string, tabId?: string): Promise<{ clicked: boolean; error?: string }>;
  fill(selector: string, value: string, tabId?: string): Promise<{ filled: boolean; value?: string; error?: string }>;
  /** Save a PNG screenshot; returns the absolute file path written. */
  screenshot(outFile: string | undefined, tabId?: string): Promise<{ path: string; bytes: number }>;
  /** ALWAYS await this (even on error paths). For Firefox it ends the BiDi
   *  session — skipping it leaves the port unusable until relaunch. */
  close(): Promise<void>;
}

/**
 * Resolve a caller's tab reference against the live tab list. Accepts, in
 * order: exact tab id, 0-based index ("0", "1", …), or a case-insensitive
 * url/title substring. Ids alone would be a trap: Firefox BiDi context ids
 * are scoped to the (per-command) session and change between calls, so
 * index/substring are the stable ways to address a Firefox tab.
 */
export function pickTab(tabs: PageTab[], ref: string | undefined): PageTab {
  if (tabs.length === 0) throw new PageControlError("browser has no open tabs");
  if (ref === undefined || ref === "") return tabs[0]!;
  const byId = tabs.find((t) => t.id === ref);
  if (byId) return byId;
  if (/^\d+$/.test(ref)) {
    const i = Number(ref);
    if (i < tabs.length) return tabs[i]!;
    throw new PageControlError(`tab index ${i} out of range — only ${tabs.length} tab(s) open`);
  }
  const q = ref.toLowerCase();
  const hit = tabs.find((t) => t.url.toLowerCase().includes(q) || (t.title ?? "").toLowerCase().includes(q));
  if (hit) return hit;
  throw new PageControlError(`no tab matches "${ref}" by id, index, or url/title substring — list tabs first`);
}

function assertNavigableUrl(url: string): void {
  if (!isSafeInitialUrl(url)) {
    throw new PageControlError(
      `refusing to navigate to "${url}" — URLs must use http/https/about/file/view-source/data scheme and must not begin with "-".`,
    );
  }
}

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Save a screenshot where the agent asked, but never over anything that isn't a PNG already. */
export async function saveShot(path: string, png: Buffer): Promise<void> {
  if (!/\.png$/i.test(path)) throw new PageControlError("the screenshot path must end in .png");
  const existing = await open(path, "r").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw new PageControlError(`can't save the screenshot to ${path}`);
  });
  if (existing) {
    const { buffer } = await existing.read(Buffer.alloc(PNG_START.length), 0, PNG_START.length, 0).finally(() => existing.close());
    if (!buffer.equals(PNG_START)) throw new PageControlError(`${path} exists and isn't a PNG; pick another path`);
  }
  await writeFile(path, png, existing ? {} : { flag: "wx" });
}

async function defaultShotPath(lane: Lane): Promise<string> {
  const dir = join(portpilotHome(), "shots");
  await mkdir(dir, { recursive: true });
  return join(dir, `${lane.id}-${Date.now()}.png`);
}

/** ── Firefox: WebDriver BiDi ─────────────────────────────────────────────── */

class BidiPageController implements PageController {
  readonly browser: BrowserKind = "firefox";
  constructor(
    private client: BidiClient,
    private lane: Lane,
  ) {}

  private async resolveContext(tabId?: string): Promise<string> {
    // Fast path: no ref or an exact context id — no per-tab title fetches.
    const contexts = await this.client.listContexts();
    if (contexts.length === 0) throw new PageControlError("Firefox has no open tabs");
    if (!tabId) return contexts[0]!.id;
    if (contexts.some((c) => c.id === tabId)) return tabId;
    // Index or substring ref — resolve against the full tab list (titles included).
    return pickTab(await this.tabs(), tabId).id;
  }

  async tabs(): Promise<PageTab[]> {
    const contexts = await this.client.listContexts();
    const out: PageTab[] = [];
    for (const c of contexts) {
      let title: string | undefined;
      try {
        const meta = (await this.client.evalJson(c.id, metaExpr())) as { title?: string };
        title = meta.title;
      } catch {
        /* tab may be mid-navigation; url alone is still useful */
      }
      out.push(title === undefined ? { id: c.id, url: c.url } : { id: c.id, url: c.url, title });
    }
    return out;
  }

  async newTab(url?: string): Promise<PageTab> {
    const ctx = await this.client.createContext();
    if (url) {
      const meta = await this.navigate(url, ctx);
      return { id: ctx, url: meta.url, title: meta.title };
    }
    return { id: ctx, url: "about:blank" };
  }

  async closeTab(): Promise<CloseTabResult> {
    // Firefox tab ids change on every connection, so none can be proven to be an agent's.
    return { closed: false, reason: "PortPilot can't tell which Firefox tabs an agent opened, so it doesn't close them" };
  }

  async navigate(url: string, tabId?: string): Promise<{ url: string; title: string }> {
    assertNavigableUrl(url);
    const ctx = await this.resolveContext(tabId);
    await this.client.navigate(ctx, url);
    const meta = (await this.client.evalJson(ctx, metaExpr())) as { url: string; title: string };
    return { url: meta.url, title: meta.title };
  }

  async evalExpression(expression: string, tabId?: string): Promise<unknown> {
    const ctx = await this.resolveContext(tabId);
    return this.client.evalJson(ctx, evalWrapperExpr(expression));
  }

  async evalIsolatedJson(expression: string, tabId?: string): Promise<unknown> {
    const ctx = await this.resolveContext(tabId);
    return this.client.evalJson(ctx, expression, ISOLATED_WORLD);
  }

  async text(selector: string | undefined, tabId?: string): Promise<{ found: boolean; truncated?: boolean; text: string }> {
    const ctx = await this.resolveContext(tabId);
    return (await this.client.evalJson(ctx, textExpr(selector, TEXT_CAP_CHARS))) as {
      found: boolean;
      truncated?: boolean;
      text: string;
    };
  }

  async click(selector: string, tabId?: string): Promise<{ clicked: boolean; error?: string }> {
    const ctx = await this.resolveContext(tabId);
    return (await this.client.evalJson(ctx, clickExpr(selector))) as { clicked: boolean; error?: string };
  }

  async fill(selector: string, value: string, tabId?: string): Promise<{ filled: boolean; value?: string; error?: string }> {
    const ctx = await this.resolveContext(tabId);
    return (await this.client.evalJson(ctx, fillExpr(selector, value))) as { filled: boolean; value?: string; error?: string };
  }

  async screenshot(outFile: string | undefined, tabId?: string): Promise<{ path: string; bytes: number }> {
    const ctx = await this.resolveContext(tabId);
    const b64 = await this.client.screenshot(ctx);
    const path = outFile ?? (await defaultShotPath(this.lane));
    const buf = Buffer.from(b64, "base64");
    await saveShot(path, buf);
    return { path, bytes: buf.length };
  }

  async close(): Promise<void> {
    await this.client.closeGracefully();
  }
}

/** ── Chrome / Edge: CDP ──────────────────────────────────────────────────── */

class CdpPageController implements PageController {
  readonly browser: BrowserKind;
  /** One attached client per target, opened lazily and reused. */
  private clients = new Map<string, CdpClient>();

  constructor(
    private port: number,
    private lane: Lane,
    browser: BrowserKind,
    /** Pid of the browser verified on the port. */
    private pid: number | undefined,
  ) {
    this.browser = browser;
  }

  private async resolveTarget(tabId?: string): Promise<CdpTarget & { webSocketDebuggerUrl: string }> {
    const pages = await listCdpPages(this.port);
    if (pages.length === 0) throw new PageControlError("browser has no open page tabs");
    const picked = pickTab(
      pages.map((p) => (p.title === undefined ? { id: p.id, url: p.url } : { id: p.id, url: p.url, title: p.title })),
      tabId,
    );
    const page = pages.find((p) => p.id === picked.id)!;
    if (!page.webSocketDebuggerUrl) {
      throw new PageControlError(`tab ${page.id} has no webSocketDebuggerUrl — another client may hold its debugger`);
    }
    return { ...page, webSocketDebuggerUrl: page.webSocketDebuggerUrl };
  }

  /** Run one action on a tab, keeping its agent-tab record current. */
  private async onTab<T>(tabId: string | undefined, kind: "read" | "goto" | "act", fn: (client: CdpClient) => Promise<T>): Promise<T> {
    const target = await this.resolveTarget(tabId);
    let client = this.clients.get(target.id);
    if (!client) {
      client = await CdpClient.connect(target.webSocketDebuggerUrl);
      this.clients.set(target.id, client);
    }
    const connected = client;
    return withAgentTab(this.lane, target, kind, () => fn(connected), () => connected.requestedLoaderId);
  }

  async tabs(): Promise<PageTab[]> {
    const pages = await listCdpPages(this.port);
    return pages.map((p) => (p.title === undefined ? { id: p.id, url: p.url } : { id: p.id, url: p.url, title: p.title }));
  }

  async newTab(url?: string): Promise<PageTab> {
    if (process.platform === "darwin") await closeLeftoverAgentTabs(this.lane);
    const target = await whileSwitching(this.lane, () => this.openTab());
    await rememberAgentTab(this.lane, target.id);
    if (url) {
      const meta = await this.navigate(url, target.id);
      return { id: target.id, url: meta.url, title: meta.title };
    }
    return { id: target.id, url: target.url };
  }

  /** Never take the user's screen or keyboard: not with a new window, nor by switching tabs in a browser they are using. */
  private async openTab(): Promise<{ id: string; url: string }> {
    if (process.platform === "win32") return { id: await openPageWindow(this.port, this.pid), url: "about:blank" };
    if (process.platform === "darwin") {
      if ((await listCdpPages(this.port)).length === 0) return { id: await openQuietWindow(this.port, "about:blank"), url: "about:blank" };
      const front = await frontmostMacPid();
      if (front === undefined || front === this.pid) return { id: await openTabBehind(this.port), url: "about:blank" };
    }
    return createCdpTab(this.port);
  }

  async closeTab(tabId: string): Promise<CloseTabResult> {
    return closeAgentTab(this.lane, await this.resolveTarget(tabId));
  }

  async navigate(url: string, tabId?: string): Promise<{ url: string; title: string }> {
    assertNavigableUrl(url);
    const meta = await this.onTab(tabId, "goto", async (client) => {
      await client.navigate(url);
      return (await client.evalJson(metaExpr())) as { url: string; title: string };
    });
    return { url: meta.url, title: meta.title };
  }

  async evalExpression(expression: string, tabId?: string): Promise<unknown> {
    return this.onTab(tabId, "act", (client) => client.evalJson(evalWrapperExpr(expression)));
  }

  async evalIsolatedJson(expression: string, tabId?: string): Promise<unknown> {
    return this.onTab(tabId, "act", (client) => client.evalJsonIsolated(expression, ISOLATED_WORLD));
  }

  async text(selector: string | undefined, tabId?: string): Promise<{ found: boolean; truncated?: boolean; text: string }> {
    return (await this.onTab(tabId, "read", (client) => client.evalJson(textExpr(selector, TEXT_CAP_CHARS)))) as { found: boolean; truncated?: boolean; text: string };
  }

  async click(selector: string, tabId?: string): Promise<{ clicked: boolean; error?: string }> {
    return (await this.onTab(tabId, "act", (client) => client.evalJson(clickExpr(selector)))) as { clicked: boolean; error?: string };
  }

  async fill(selector: string, value: string, tabId?: string): Promise<{ filled: boolean; value?: string; error?: string }> {
    return (await this.onTab(tabId, "act", (client) => client.evalJson(fillExpr(selector, value)))) as { filled: boolean; value?: string; error?: string };
  }

  async screenshot(outFile: string | undefined, tabId?: string): Promise<{ path: string; bytes: number }> {
    const b64 = await this.onTab(tabId, "read", (client) => client.screenshot());
    const path = outFile ?? (await defaultShotPath(this.lane));
    const buf = Buffer.from(b64, "base64");
    await saveShot(path, buf);
    return { path, bytes: buf.length };
  }

  async close(): Promise<void> {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
  }
}

/**
 * Open a controller for a lane's browser. Enforces the safety contract:
 * the port must hold OUR browser with OUR profile (verdict safe-attach).
 */
export async function openPageController(lane: Lane): Promise<PageController> {
  const port = lane.chromeDebugPort;
  if (typeof port !== "number" || port <= 0) {
    throw new PageControlError(`lane ${lane.id} has no debug port — reserve it with a browser port first`);
  }
  const check = await checkLane(lane);
  if (check.verdict.kind === "safe-free") {
    throw new PageControlError(
      `lane ${lane.id} has no browser running on port ${port}. Launch it first (open / launch_browser_lane).`,
    );
  }
  if (check.verdict.kind !== "safe-attach") {
    throw new PageControlError(
      `refusing to control port ${port}: ${check.verdict.kind} — the process there is not this lane's browser/profile.`,
    );
  }
  const browser = laneBrowser(lane);
  if (browser === "firefox") {
    const client = await BidiClient.connect(port);
    return new BidiPageController(client, lane);
  }
  try {
    return new CdpPageController(port, lane, browser, check.verdict.observation.pid);
  } catch (err) {
    if (err instanceof CdpError) throw new PageControlError(err.message);
    throw err;
  }
}

/** Bring a lane's browser to the front, because the user has to do something in it. False when the system refused. */
export async function showBrowser(lane: Lane, tabRef?: string): Promise<boolean> {
  return process.platform === "win32" ? showWindowsBrowser(lane, tabRef) : showMacBrowser(lane, tabRef);
}

async function showWindowsBrowser(lane: Lane, tabRef?: string): Promise<boolean> {
  if (laneBrowser(lane) === "firefox") throw new PageControlError("showing Firefox on purpose isn't supported on Windows; its window is already on the desktop");
  const { verdict } = await checkLane(lane);
  if (verdict.kind !== "safe-attach" || !verdict.observation.pid) {
    throw new PageControlError(`lane ${lane.id} has no browser of its own running (${verdict.kind}). Open it first.`);
  }
  const port = lane.chromeDebugPort!;
  await ensureWindowsWindow(lane);
  const pages = await listCdpPages(port);
  const tab = tabRef ? pickTab(pages, tabRef) : pages[0];
  if (tab) {
    await bringOnScreen(port, verdict.observation.pid);
  }
  const shown = await focusChromeWindow(verdict.observation.pid);
  if (!shown.ok && shown.error) throw new PageControlError(shown.error);
  // Each page may have its own window. Windows lets Chrome raise one only while Chrome is in front.
  if (tab && pages.length > 1) await activateCdpTab(port, tab.id);
  return shown.ok;
}

/** Bring a lane's browser to the front on macOS. */
export async function showMacBrowser(lane: Lane, tabRef?: string): Promise<boolean> {
  if (process.platform !== "darwin") throw new PageControlError("showing a browser on purpose is only needed on macOS and Windows; here its window is already on the desktop");
  const { verdict } = await checkLane(lane);
  if (verdict.kind !== "safe-attach" || !verdict.observation.pid) {
    throw new PageControlError(`lane ${lane.id} has no browser of its own running (${verdict.kind}). Open it first.`);
  }
  const port = lane.chromeDebugPort!;
  if (laneBrowser(lane) === "firefox") {
    if (tabRef) {
      const client = await BidiClient.connect(port);
      const page = new BidiPageController(client, lane);
      try {
        await client.activateContext(pickTab(await page.tabs(), tabRef).id);
      } finally {
        await page.close();
      }
    }
  } else {
    if (!(await ensureMacWindow(lane)) && tabRef) await activateCdpTab(port, pickTab(await listCdpPages(port), tabRef).id);
  }
  return showMacApp(verdict.observation.pid);
}

/** Close leftover agent tabs on macOS; see closeLeftoverAgentTabs. Other systems keep every tab. */
export async function tidyMacTabs(lane: Lane, options: { finished?: boolean } = {}): Promise<number> {
  if (process.platform !== "darwin" || laneBrowser(lane) === "firefox") return 0;
  const verdict = await checkLane(lane).then((check) => check.verdict, () => undefined);
  return verdict?.kind === "safe-attach" ? closeLeftoverAgentTabs(lane, options) : 0;
}
