import assert from "node:assert/strict";
import test from "node:test";
import { isAuthoritativeLsofResult, scanNative, scanUnixNative } from "../src/core/scanner.js";
import { evaluateChromeAttach } from "../src/core/chrome.js";
import type { Lane } from "../src/core/lane.js";

test("lsof no-match is authoritative but a killed/timed-out command is not", () => {
  assert.equal(isAuthoritativeLsofResult({ stdout: "", stderr: "", code: 1 }), true);
  assert.equal(isAuthoritativeLsofResult({ stdout: "", stderr: "", code: null }), false);
});

test("an aborted native scan fails closed instead of reporting an authoritative empty port set", async () => {
  const reason = new Error("scanner deadline expired");
  await assert.rejects(
    scanNative({ signal: AbortSignal.abort(reason) }),
    /scanner deadline expired/,
  );
});

const SS_OUTPUT = [
  "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
  'LISTEN 0      10         127.0.0.1:9322      0.0.0.0:*     users:(("chromium",pid=4242,fd=57))',
  "LISTEN 0      128          0.0.0.0:22        0.0.0.0:*",
].join("\n");
const CHROMIUM_ARGV = "/usr/lib/chromium/chromium --remote-debugging-port=9322 --user-data-dir=/home/dev/.portpilot/profiles/codex-shop";

/** A Debian host without lsof: only `ss` and `ps` exist. */
function debianWithoutLsof(ps: () => string) {
  const calls: string[] = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "ss") return { stdout: SS_OUTPUT, stderr: "", code: 0 };
    if (cmd === "ps") return { stdout: ps(), stderr: "", code: 0 };
    throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
  };
  return { run, calls };
}

test("without lsof, the ss fallback still reports each listener's full command line", async () => {
  const host = debianWithoutLsof(() => `   4242 ${CHROMIUM_ARGV}\n`);
  const observations = await scanUnixNative({}, host.run);
  assert.deepEqual(observations.map((o) => [o.port, o.pid, o.command]), [[9322, 4242, "chromium"], [22, undefined, undefined]]);
  assert.equal(observations[0]!.commandLine, CHROMIUM_ARGV);
  assert.deepEqual(host.calls.map((call) => call.split(" ")[0]), ["lsof", "ss", "ps"]);
  assert.ok(host.calls[2]!.includes("-p 4242"), host.calls[2]);
  // This is what lets a lane prove the browser on its debug port is its own.
  const lane: Lane = { id: "lane_a", owner: "codex", project: "shop", cwd: "/home/dev/shop", sessionId: "default", chromeDebugPort: 9322,
    chromeProfileDir: "/home/dev/.portpilot/profiles/codex-shop", status: "active", createdAt: "2026-01-01T00:00:00.000Z", lastSeen: "2026-01-01T00:00:00.000Z" };
  assert.equal(evaluateChromeAttach(lane, observations).kind, "safe-attach");
});

test("the ss fallback keeps its listeners when ps is unavailable", async () => {
  const host = debianWithoutLsof(() => { throw new Error("spawn ps ENOENT"); });
  const observations = await scanUnixNative({}, host.run);
  assert.deepEqual(observations.map((o) => [o.port, o.commandLine]), [[9322, undefined], [22, undefined]]);
});
