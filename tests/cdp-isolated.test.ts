import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { CdpClient } from "../src/core/cdp.js";

/**
 * A stand-in for Chrome's DevTools socket. Context ids are per-process
 * numbers, so after a navigation the same number can name the new page's own
 * script world. Object ids name one world for good.
 */
class FakeChrome {
  static navigateAfter: string | null = null;
  static sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  loader = "loader-1";
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(_url: string) { setTimeout(() => this.onopen?.(), 0); }
  close(): void { /* nothing to release */ }

  send(raw: string): void {
    const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
    FakeChrome.sent.push({ method, params });
    const reply = this.answer(method, params);
    if (FakeChrome.navigateAfter === method) this.loader = "loader-2";
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id, ...reply }) }), 0);
  }

  private answer(method: string, params: Record<string, unknown>): Record<string, unknown> {
    switch (method) {
      case "Page.getFrameTree":
        return { result: { frameTree: { frame: { id: "frame-1", loaderId: this.loader } } } };
      case "Page.createIsolatedWorld":
        return { result: { executionContextId: 7 } };
      case "Runtime.evaluate":
        // Id 7 resolves in whatever page is there now, as in the reviewed attack.
        return params.returnByValue
          ? { result: { result: { type: "string", value: "{\"ok\":true}" } } }
          : { result: { result: { type: "object", objectId: `${this.loader}:7:1` } } };
      case "Runtime.callFunctionOn":
        return String(params.objectId).startsWith(`${this.loader}:`)
          ? { result: { result: { type: "string", value: "{\"ok\":true}" } } }
          : { error: { message: "Cannot find context with specified id" } };
      default:
        return { result: {} };
    }
  }
}

const EXPRESSION = "JSON.stringify({ ok: true, note: 'SECRET-IN-SOURCE' })";
const RealWebSocket = globalThis.WebSocket;

afterEach(() => { globalThis.WebSocket = RealWebSocket; });

async function runIsolated(navigateAfter: string | null): Promise<unknown> {
  FakeChrome.navigateAfter = navigateAfter;
  FakeChrome.sent = [];
  globalThis.WebSocket = FakeChrome as unknown as typeof WebSocket;
  const client = await CdpClient.connect("ws://fake");
  return client.evalJsonIsolated(EXPRESSION, "test-world");
}

const callsWithSecret = () => FakeChrome.sent.filter(c => JSON.stringify(c.params).includes("SECRET-IN-SOURCE"));

test("runs the expression in the isolated world and returns its JSON", async () => {
  assert.deepEqual(await runIsolated(null), { ok: true });
  assert.deepEqual(callsWithSecret().map(c => c.method), ["Runtime.callFunctionOn"], "the source is only sent bound to one exact world");
  assert.ok(!FakeChrome.sent.some(c => c.method === "Runtime.enable"), "Runtime.enable is visible to bot checks");
});

for (const step of ["Page.createIsolatedWorld", "Runtime.evaluate"]) {
  test(`a navigation right after ${step} gets nothing`, async () => {
    await assert.rejects(runIsolated(step), /page changed/);
    assert.deepEqual(callsWithSecret(), [], "the expression must never be sent to the new page");
  });
}

test("a navigation just before the call is refused by the old object id", async () => {
  // The second getFrameTree still sees the old page; the navigation lands right after it.
  FakeChrome.sent = [];
  globalThis.WebSocket = class extends FakeChrome {
    private trees = 0;
    override send(raw: string): void {
      super.send(raw);
      if (raw.includes("Page.getFrameTree") && ++this.trees === 2) this.loader = "loader-2";
    }
  } as unknown as typeof WebSocket;
  FakeChrome.navigateAfter = null;
  const client = await CdpClient.connect("ws://fake");
  await assert.rejects(client.evalJsonIsolated(EXPRESSION, "test-world"), /page changed/);
});
