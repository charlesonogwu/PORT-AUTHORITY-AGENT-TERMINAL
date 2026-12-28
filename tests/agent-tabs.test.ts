import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { IDLE_TAB_MS, closeAgentTab, closeLeftoverAgentTabs, rememberAgentTab, tabUse, whileSwitching, withAgentTab, type TabState } from "../src/core/agent-tabs.js";
import { listCdpPages } from "../src/core/cdp.js";
import { nowIso, type Lane } from "../src/core/lane.js";
import { withTempHome } from "./helpers.js";

/** A stand-in for Chrome: tabs with a state, /json/list and /json/close over HTTP, page reads over a fake socket. */
const tabs = new Map<string, TabState>();
const RealWebSocket = globalThis.WebSocket;
let server: Server | undefined;

class FakePage {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(private url: string) { setTimeout(() => this.onopen?.(), 0); }
  close(): void { this.onclose?.(); }
  send(raw: string): void {
    const { id, method } = JSON.parse(raw) as { id: number; method: string };
    const state = tabs.get(this.url.split("/").pop()!);
    const results: Record<string, unknown> = {
      "Page.getFrameTree": { frameTree: { frame: { id: "f", loaderId: state?.doc } } },
      "Page.createIsolatedWorld": { executionContextId: 1 },
      "Runtime.evaluate": { result: { objectId: "o" } },
      "Runtime.callFunctionOn": { result: { value: JSON.stringify(state) } },
    };
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id, result: results[method] ?? {} }) }), 0);
  }
}

async function withBrowser(fn: (lane: Lane) => Promise<void>): Promise<void> {
  tabs.clear();
  server = createServer((req, res) => {
    const closing = /^\/json\/close\/(.+)$/.exec(req.url ?? "");
    if (closing) { tabs.delete(closing[1]!); res.end("Target is closing"); return; }
    res.end(JSON.stringify([...tabs.keys()].map((id) => ({ id, type: "page", url: "about:blank", webSocketDebuggerUrl: `ws://fake/${id}` }))));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  globalThis.WebSocket = FakePage as unknown as typeof WebSocket;
  const port = (server.address() as AddressInfo).port;
  await withTempHome(() => fn({
    id: "lane_at", owner: "claude", project: "p", cwd: "/tmp/p", sessionId: "default", chromeDebugPort: port,
    chromeProfileDir: "/pp/profiles/a", status: "active", createdAt: nowIso(), lastSeen: nowIso(),
  }));
}
afterEach(() => { globalThis.WebSocket = RealWebSocket; server?.closeAllConnections(); server?.close(); server = undefined; });

const PERSON = "person-tab", AGENT = "agent-tab-1", FRONT = "front-tab";
const page = async (lane: Lane, id: string) => (await listCdpPages(lane.chromeDebugPort!)).find((tab) => tab.id === id)!;
const change = (id: string, next: Partial<TabState>) => tabs.set(id, { ...tabs.get(id)!, ...next });
/** One tab a person opened, one hidden agent tab, one agent tab showing. */
async function setUp(lane: Lane): Promise<void> {
  tabs.set(PERSON, { doc: "1", startedAt: 0, input: false, trail: "vh" });
  tabs.set(AGENT, { doc: "2", startedAt: 0, input: false, trail: "vh" });
  tabs.set(FRONT, { doc: "3", startedAt: 0, input: false, trail: "v" });
  await rememberAgentTab(lane, AGENT);
  await rememberAgentTab(lane, FRONT);
}
const later = () => ({ now: Date.now() + IDLE_TAB_MS + 1 });

test("a tab no agent opened is never closed", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    assert.equal(await closeLeftoverAgentTabs(lane, { finished: true, ...later() }), 1);
    assert.deepEqual([...tabs.keys()], [PERSON, FRONT], "only the hidden agent tab goes");
    assert.equal((await closeAgentTab(lane, await page(lane, PERSON))).closed, false);
    assert.ok(tabs.has(PERSON));
  });
});

test("an agent's tab stays while its agent is working, and goes once idle", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    assert.equal(await closeLeftoverAgentTabs(lane), 0);
    assert.equal(await closeLeftoverAgentTabs(lane, later()), 1);
  });
});

const PERSON_DID: Record<string, Partial<TabState>> = {
  "clicked or typed in it": { input: true },
  "opened another page in it": { doc: "99" },
  "switched to it and away again": { trail: "vhvh" },
};
for (const [what, next] of Object.entries(PERSON_DID)) {
  test(`an agent's tab stays open after a person ${what}`, async () => {
    await withBrowser(async (lane) => {
      await setUp(lane);
      change(AGENT, next);
      assert.equal(await closeLeftoverAgentTabs(lane, { finished: true, ...later() }), 0);
      // The agent using it afterwards doesn't make it the agent's again.
      await withAgentTab(lane, await page(lane, AGENT), "read", async () => {});
      assert.equal(await closeLeftoverAgentTabs(lane, { finished: true, ...later() }), 0);
      assert.ok(tabs.has(AGENT));
    });
  });
}

test("page_closetab closes the agent's own tab, but not one a person typed in or the last one", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    assert.deepEqual(await closeAgentTab(lane, await page(lane, FRONT)), { closed: true });
    change(AGENT, { input: true });
    assert.equal((await closeAgentTab(lane, await page(lane, AGENT))).closed, false);
    tabs.clear();
    tabs.set(FRONT, { doc: "4", startedAt: 0, input: false, trail: "v" });
    await rememberAgentTab(lane, FRONT);
    assert.equal((await closeAgentTab(lane, await page(lane, FRONT))).closed, false);
    assert.ok(tabs.has(FRONT));
  });
});

test("a page PortPilot loads, or uncovers by closing a tab, still counts as unused", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    await withAgentTab(lane, await page(lane, AGENT), "goto", async () => change(AGENT, { doc: "50", trail: "h" }), () => "50");
    await whileSwitching(lane, async () => change(AGENT, { trail: "hv" }));
    assert.equal(await closeLeftoverAgentTabs(lane, { finished: true }), 0, "now it is the one showing");
    assert.deepEqual(await closeAgentTab(lane, await page(lane, AGENT)), { closed: true });
  });
});

test("a tab that was showing may have been read, so it stays after a new tab covers it", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    await whileSwitching(lane, async () => { setTimeout(() => change(FRONT, { trail: "vh" }), 80); });
    await new Promise((resolve) => setTimeout(resolve, 120)); // Chrome records the switch a moment later
    assert.equal(await closeLeftoverAgentTabs(lane, { finished: true, ...later() }), 1);
    assert.deepEqual([...tabs.keys()], [PERSON, FRONT]);
    assert.deepEqual(await closeAgentTab(lane, await page(lane, FRONT)), { closed: true }, "its agent can still close it");
  });
});

test("a page an agent's click opens slowly in a hidden tab stays the agent's", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    let clickedAt = 0;
    await withAgentTab(lane, await page(lane, AGENT), "act", async () => { clickedAt = Date.now(); });
    change(AGENT, { doc: "60", startedAt: clickedAt, trail: "h" });
    assert.equal(await closeLeftoverAgentTabs(lane, { finished: true, ...later() }), 0, "a person could have opened that page");
    assert.deepEqual(await closeAgentTab(lane, await page(lane, AGENT)), { closed: true });
  });
});

test("a covered tab Chrome still calls visible stays open", async () => {
  await withBrowser(async (lane) => {
    tabs.set(FRONT, { doc: "3", startedAt: 0, input: false, trail: "v" });
    tabs.set(AGENT, { doc: "2", startedAt: 0, input: false, trail: "v" });
    await rememberAgentTab(lane, FRONT);
    await rememberAgentTab(lane, AGENT);
    assert.equal(await closeLeftoverAgentTabs(lane, { finished: true }), 0);
  });
});

test("a page that can't be read is left open", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    globalThis.WebSocket = class { constructor() { throw new Error("no"); } } as unknown as typeof WebSocket;
    assert.equal(await closeLeftoverAgentTabs(lane, { finished: true }), 0);
    assert.equal(tabs.size, 3);
  });
});

test("tabUse: a new page is the agent's only if page_goto loaded it, or its click did in a hidden tab", () => {
  const showing: TabState = { doc: "a", startedAt: 1_000, input: false, trail: "v" };
  const next = (startedAt: number, trail = "v"): TabState => ({ doc: "b", startedAt, input: false, trail });
  assert.equal(tabUse(showing, next(11_000), "navigation", { actedAt: 10_000, loaded: "b" }), "untouched");
  assert.equal(tabUse(showing, next(11_000), "navigation", { actedAt: 10_000 }), "used", "could be a person's click");
  assert.equal(tabUse(showing, next(11_000), "navigation", { actedAt: 10_000, loaded: "c" }), "used");
  const hidden: TabState = { ...showing, trail: "vh" };
  assert.equal(tabUse(hidden, next(11_000, "h"), "navigation", { actedAt: 10_000 }), "looked", "the agent may close it, cleanup may not");
  assert.equal(tabUse(hidden, next(16_000, "h"), "navigation", { actedAt: 10_000 }), "used");
  assert.equal(tabUse(hidden, next(9_000, "h"), "navigation", { actedAt: 10_000 }), "used");
  assert.equal(tabUse(hidden, next(11_000, "h"), "none"), "used");
});

test("a person's click between two agent reads makes the tab theirs", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    await withAgentTab(lane, await page(lane, FRONT), "act", async () => {});
    change(FRONT, { doc: "signed-in", startedAt: Date.now() + 100 });
    await withAgentTab(lane, await page(lane, FRONT), "act", async () => {});
    assert.equal((await closeAgentTab(lane, await page(lane, FRONT))).closed, false);
    assert.ok(tabs.has(FRONT));
  });
});

test("a page that never answers delays an action by seconds, not the full command timeout", async () => {
  await withBrowser(async (lane) => {
    await setUp(lane);
    const target = await page(lane, AGENT);
    const started = Date.now();
    const result = await withAgentTab(lane, target, "act", async () => {
      globalThis.WebSocket = class extends FakePage { override send(): void { /* silent */ } } as unknown as typeof WebSocket;
      return "done";
    });
    assert.equal(result, "done");
    assert.ok(Date.now() - started < 4_000);
    assert.equal(await closeLeftoverAgentTabs(lane, { finished: true, ...later() }), 0);
    assert.ok(tabs.has(AGENT));
  });
});

test("tabUse: a full visibility record proves nothing", () => {
  const full: TabState = { doc: "1", startedAt: 0, input: false, trail: "vh".repeat(25) };
  assert.equal(tabUse(full, full, "none"), "looked");
});
