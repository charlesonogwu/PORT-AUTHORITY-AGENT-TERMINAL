import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CdpClient, closeCdpTab, listCdpPages, type CdpTarget } from "./cdp.js";
import type { Lane } from "./lane.js";
import { portpilotHome } from "./paths.js";

/**
 * Remembers which tabs agents opened, so those (and only those) can be closed.
 *
 * page_newtab writes one small file per tab, named after Chrome's random tab
 * id. A tab without a file was not opened by an agent and is never closed. The
 * id changes when Chrome restarts, so restored tabs are left alone too.
 *
 * The file also holds what the page looked like after the agent's last action.
 * Any difference PortPilot didn't cause may be a person using the tab:
 *   - a real click or key press (scripts can't fake navigator.userActivation);
 *   - a new document, unless page_goto loaded it or an agent's click opened it in
 *     a hidden tab. In a visible tab a person's click looks the same as an
 *     agent's, so that tab is given up;
 *   - the tab being switched to or away from.
 */

export const IDLE_TAB_MS = 30 * 60 * 1000;
/** A page an agent's click opens starts loading within this time. */
const NAVIGATION_GRACE_MS = 5_000;
/** Chrome stops recording visibility changes at 50; past that nothing is provable. */
const MAX_TRAIL = 50;
const READ_TIMEOUT_MS = 2_000;
const TARGET_ID = /^[A-Za-z0-9-]{8,64}$/;
/** This process. An agent's MCP server lives as long as its session. */
const SELF = randomUUID();

/** One page's state. `doc` is Chrome's loader id, new for every document. `trail` has a letter per visibility change: v(isible) or h(idden). */
export interface TabState { doc: string; startedAt: number; input: boolean; trail: string }

export interface AgentTab {
  id: string;
  openedBy: string;
  lastUsedAt: number;
  state: TabState;
  /** The last action could have started a navigation (click, fill, eval). */
  mayNavigate?: boolean;
  /** Someone may have looked at it. Never closed automatically again. */
  looked?: boolean;
}

export type TabUse = "untouched" | "looked" | "used";
/** What PortPilot did between two states; "none" means nothing at all. */
export type TabCause = "none" | "action" | "navigation" | "switch";

const STATE_EXPRESSION = `JSON.stringify({
  startedAt: performance.timeOrigin,
  input: navigator.userActivation.hasBeenActive,
  trail: performance.getEntriesByType("visibility-state").map((e) => e.name[0]).join("")
})`;

/** Has anyone but PortPilot used the tab between two states? */
export function tabUse(before: TabState, now: TabState, cause: TabCause, agent: { actedAt?: number; loaded?: string } = {}): TabUse {
  if (now.input) return "used";
  const last = before.trail.at(-1);
  if (now.doc !== before.doc) {
    if (cause !== "navigation") return "used";
    if (now.doc !== agent.loaded) {
      const { actedAt } = agent;
      if (last !== "h" || !actedAt || now.startedAt < actedAt || now.startedAt > actedAt + NAVIGATION_GRACE_MS) return "used";
    }
    return now.trail === last ? "untouched" : "looked";
  }
  if (now.trail.length >= MAX_TRAIL || !now.trail || !now.trail.startsWith(before.trail)) return "looked";
  const added = now.trail.slice(before.trail.length);
  if (!added) return "untouched";
  if (cause === "switch" && added === (last === "v" ? "h" : "v")) return "untouched";
  // Screenshots of a hidden tab record extra "hidden" entries.
  if ((cause === "action" || cause === "navigation") && last === "h" && /^h+$/.test(added)) return "untouched";
  return "looked";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const tabsDir = (laneId: string): string => join(portpilotHome(), "agent-tabs", encodeURIComponent(laneId));
const tabFile = (laneId: string, id: string): string => join(tabsDir(laneId), `${id}.json`);

async function save(laneId: string, tab: AgentTab): Promise<void> {
  const file = tabFile(laneId, tab.id);
  const temp = `${file}.${randomUUID()}.tmp`;
  await mkdir(tabsDir(laneId), { recursive: true });
  await writeFile(temp, JSON.stringify(tab));
  await rename(temp, file);
}

async function load(laneId: string, id: string): Promise<AgentTab | undefined> {
  if (!TARGET_ID.test(id)) return undefined;
  try {
    const tab = JSON.parse(await readFile(tabFile(laneId, id), "utf8")) as AgentTab;
    return tab.id === id && typeof tab.state?.trail === "string" ? tab : undefined;
  } catch {
    return undefined;
  }
}

async function forget(laneId: string, id: string): Promise<void> {
  await rm(tabFile(laneId, id), { force: true }).catch(() => {});
}

/** `awaitHide`: PortPilot just opened a tab over this one, and Chrome records that a moment later. */
async function readState(page: CdpTarget, awaitHide?: TabState): Promise<TabState> {
  if (!page.webSocketDebuggerUrl) throw new Error("tab cannot be inspected");
  const connecting = CdpClient.connect(page.webSocketDebuggerUrl, READ_TIMEOUT_MS);
  const reading = connecting.then(async (client) => {
    const read = async (): Promise<TabState> => {
      const doc = (await client.mainFrame()).loaderId;
      return { ...((await client.evalJsonIsolated(STATE_EXPRESSION, "portpilot-tabs")) as Omit<TabState, "doc">), doc };
    };
    // A page that is just navigating can't be read for a moment.
    let state = await read().catch(async () => { await sleep(300); return read(); });
    for (let i = 0; awaitHide && i < 4 && state.doc === awaitHide.doc && state.trail === awaitHide.trail; i += 1) {
      await sleep(50);
      state = await read();
    }
    return state;
  });
  // A page stuck on a dialog or a busy script never answers: this limit covers everything above.
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("tab did not answer")), READ_TIMEOUT_MS); });
  try {
    return await Promise.race([reading, limit]);
  } finally {
    clearTimeout(timer);
    reading.catch(() => {});
    connecting.then((client) => client.close(), () => {});
  }
}

/** Compare a tab with its record and store the outcome. Undefined = not (or no longer) an agent's tab. */
async function refresh(lane: Lane, page: CdpTarget, tab: AgentTab, cause: TabCause, touch?: { mayNavigate: boolean; actedAt: number; loaded?: string }): Promise<AgentTab | undefined> {
  try {
    const now = await readState(page, cause === "switch" && tab.state.trail.at(-1) === "v" ? tab.state : undefined);
    const settling = cause === "none" && tab.mayNavigate;
    const use = tabUse(tab.state, now, settling ? "navigation" : cause, settling ? { actedAt: tab.lastUsedAt } : touch);
    if (use !== "used") {
      const next: AgentTab = {
        ...tab,
        state: now,
        ...(use === "looked" ? { looked: true } : {}),
        ...(touch ? { lastUsedAt: Date.now(), mayNavigate: touch.mayNavigate } : {}),
      };
      await save(lane.id, next);
      return next;
    }
  } catch {
    // Can't be read, so nothing can be proven: treat it as the user's.
  }
  await forget(lane.id, tab.id);
  return undefined;
}

async function trackedPages(lane: Lane): Promise<{ pages: CdpTarget[]; tracked: { page: CdpTarget; tab: AgentTab }[] }> {
  const pages = await listCdpPages(lane.chromeDebugPort!);
  const tracked: { page: CdpTarget; tab: AgentTab }[] = [];
  const files = await readdir(tabsDir(lane.id)).catch(() => [] as string[]);
  await Promise.all(files.filter((file) => file.endsWith(".json")).map(async (file) => {
    const id = file.slice(0, -5);
    const page = pages.find((candidate) => candidate.id === id);
    const tab = await load(lane.id, id);
    if (page && tab) tracked.push({ page, tab });
    else await forget(lane.id, id);
  }));
  return { pages, tracked };
}

/** Run something that opens or closes a tab, without its tab switch looking like a person's. */
export async function whileSwitching<T>(lane: Lane, fn: () => Promise<T>): Promise<T> {
  const check = async (cause: TabCause): Promise<void> => {
    const found = await trackedPages(lane).catch(() => undefined);
    await Promise.all((found?.tracked ?? []).map(({ page, tab }) => refresh(lane, page, tab, cause)));
  };
  await check("none");
  try {
    return await fn();
  } finally {
    await check("switch");
  }
}

/** The user is being shown this browser: whatever tab they see is theirs to close. */
export async function markShownToUser(lane: Lane): Promise<void> {
  const found = await trackedPages(lane).catch(() => undefined);
  await Promise.all((found?.tracked ?? []).map(async ({ page, tab }) => {
    const now = await refresh(lane, page, tab, "none");
    if (now?.state.trail.at(-1) === "v") await save(lane.id, { ...now, looked: true });
  }));
}

/** Record a tab PortPilot has just opened for an agent. */
export async function rememberAgentTab(lane: Lane, id: string): Promise<void> {
  if (!TARGET_ID.test(id)) return;
  try {
    const page = (await listCdpPages(lane.chromeDebugPort!)).find((candidate) => candidate.id === id);
    if (!page) return;
    const state = await readState(page);
    if (!state.input) await save(lane.id, { id, openedBy: SELF, lastUsedAt: Date.now(), state });
  } catch {
    // Not recorded, so it will simply never be closed for the agent.
  }
}

/** Run one page action, keeping the tab's record (if it has one) up to date. */
export async function withAgentTab<T>(lane: Lane, page: CdpTarget, kind: "read" | "goto" | "act", fn: () => Promise<T>, loaded?: () => string | undefined): Promise<T> {
  const tab = await load(lane.id, page.id);
  const before = tab && (await refresh(lane, page, tab, "none"));
  if (!before) return fn();
  const actedAt = Date.now();
  try {
    return await fn();
  } finally {
    await refresh(lane, page, before, kind === "read" ? "action" : "navigation", { mayNavigate: kind === "act", actedAt, loaded: loaded?.() });
  }
}

export type CloseTabResult = { closed: true } | { closed: false; reason: string };

/** Close one tab because its agent asked. Only a tab an agent opened, and that nobody else has used. */
export async function closeAgentTab(lane: Lane, page: CdpTarget): Promise<CloseTabResult> {
  const { pages, tracked } = await trackedPages(lane);
  const found = tracked.find(({ tab }) => tab.id === page.id);
  if (!found) return { closed: false, reason: "PortPilot can't prove an agent opened this tab and nobody else used it, so it stays open" };
  if (pages.length <= 1) return { closed: false, reason: "this is the browser's only tab; use close_browser to close the browser" };
  return whileSwitching(lane, async () => {
    if (!(await load(lane.id, page.id))) return { closed: false, reason: "someone may have used this tab since the agent did, so it stays open" };
    await closeCdpTab(lane.chromeDebugPort!, page.id);
    await forget(lane.id, page.id);
    return { closed: true };
  });
}

/**
 * Close leftover agent tabs. A tab goes only if an agent opened it, nobody has
 * looked at or used it since, it isn't the tab showing in its window, and it is
 * either idle or (`finished`) was opened by this very agent.
 *
 * Chrome may still call a covered tab visible while its window is off screen,
 * as it can be behind a full-screen app. Such a tab stays open: nothing macOS
 * reports proves that nobody has looked at it.
 */
export async function closeLeftoverAgentTabs(lane: Lane, options: { finished?: boolean; now?: number } = {}): Promise<number> {
  if (!lane.chromeDebugPort) return 0;
  try {
    const { pages, tracked } = await trackedPages(lane);
    let open = pages.length;
    let closed = 0;
    for (const { page, tab } of tracked) {
      const done = (options.finished && tab.openedBy === SELF) || (options.now ?? Date.now()) - tab.lastUsedAt >= IDLE_TAB_MS;
      if (!done || open <= 1) continue;
      const current = await refresh(lane, page, tab, "none");
      if (!current || current.looked) continue;
      if (current.state.trail.at(-1) !== "h") continue;
      await closeCdpTab(lane.chromeDebugPort, page.id);
      await forget(lane.id, page.id);
      open -= 1;
      closed += 1;
    }
    return closed;
  } catch {
    return 0; // tidying up must never fail the agent's own request
  }
}
