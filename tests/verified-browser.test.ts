import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { nowIso, type Lane } from "../src/core/lane.js";
import type { ChromeAttachVerdict } from "../src/core/chrome.js";
import { chromiumInstanceId, createVerifiedBrowsers } from "../src/core/verified-browser.js";

const ID_A = "2f1c9c1e-0a51-4f0e-9a37-6f7d3c1b0a11";
const ID_B = "9b7d2a40-55c3-4a0b-8d0e-1c2b3a4d5e6f";

function lane(overrides: Partial<Lane> = {}): Lane {
  return {
    id: "lane_vb", owner: "claude", project: "p", cwd: "/tmp/p", sessionId: "default",
    chromeDebugPort: 9322, chromeProfileDir: "/pp/profiles/a", status: "active",
    createdAt: nowIso(), lastSeen: nowIso(), ...overrides,
  };
}

const verdict = (kind: ChromeAttachVerdict["kind"]) => ({ kind, port: 9322 }) as ChromeAttachVerdict;

/** A port whose browser id and owner the test controls, counting full checks. */
function setup(kind: ChromeAttachVerdict["kind"] = "safe-attach") {
  const state = { id: ID_A as string | undefined, kind, checks: 0, duringCheck: () => {} };
  const browsers = createVerifiedBrowsers({
    check: async () => { state.checks += 1; const found = verdict(state.kind); state.duringCheck(); return found; },
    instanceId: async () => state.id,
  });
  return { state, browsers };
}

test("the same browser process is fully checked once", async () => {
  const { state, browsers } = setup();
  for (let i = 0; i < 5; i += 1) assert.equal(await browsers.verdictKind(lane()), "safe-attach");
  assert.equal(state.checks, 1);
});

test("a different browser on the port is checked again and refused", async () => {
  const { state, browsers } = setup();
  await browsers.verdictKind(lane());
  state.id = ID_B;
  state.kind = "unsafe-foreign-chrome";
  assert.equal(await browsers.verdictKind(lane()), "unsafe-foreign-chrome");
  assert.equal(await browsers.verdictKind(lane()), "unsafe-foreign-chrome", "a refusal is never remembered as safe");
  assert.equal(state.checks, 3);
});

test("a browser that stopped answering is checked again", async () => {
  const { state, browsers } = setup();
  await browsers.verdictKind(lane());
  state.id = undefined;
  state.kind = "safe-free";
  assert.equal(await browsers.verdictKind(lane()), "safe-free");
  assert.equal(state.checks, 2);
});

test("a browser swapped in during the check is not remembered", async () => {
  const { state, browsers } = setup();
  state.duringCheck = () => { state.id = ID_B; };
  await browsers.verdictKind(lane());
  await browsers.verdictKind(lane());
  assert.equal(state.checks, 2);
});

test("a lane whose profile, port or browser changed is checked again", async () => {
  const { state, browsers } = setup();
  await browsers.verdictKind(lane());
  await browsers.verdictKind(lane({ chromeProfileDir: "/pp/profiles/b" }));
  await browsers.verdictKind(lane({ chromeDebugPort: 9323 }));
  await browsers.verdictKind(lane({ browser: "edge" }));
  assert.equal(state.checks, 4);
});

test("Firefox lanes always get the full check", async () => {
  const { state, browsers } = setup();
  await browsers.verdictKind(lane({ browser: "firefox" }));
  await browsers.verdictKind(lane({ browser: "firefox" }));
  assert.equal(state.checks, 2);
});

let server: Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined; });

async function serve(body: string): Promise<number> {
  server = createServer((_req, res) => res.end(body));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

test("chromiumInstanceId reads the id from /json/version", async () => {
  const port = await serve(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:9322/devtools/browser/${ID_A}` }));
  assert.equal(await chromiumInstanceId(port), ID_A);
});

test("chromiumInstanceId is undefined without a per-process id", async () => {
  assert.equal(await chromiumInstanceId(await serve(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9322/devtools/browser" }))), undefined);
  server!.close();
  assert.equal(await chromiumInstanceId(await serve("not json")), undefined);
});

test("chromiumInstanceId is undefined when nothing answers", async () => {
  const port = await serve("");
  server!.closeAllConnections();
  await new Promise((resolve) => server!.close(resolve));
  assert.equal(await chromiumInstanceId(port), undefined);
});
