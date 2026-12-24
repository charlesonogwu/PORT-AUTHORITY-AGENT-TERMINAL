import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { withTempHome } from "./helpers.js";
import { allocateLane, type AllocateResult } from "../src/core/allocator.js";
import { findLane, listLanes, pruneReleasedLanes, setLaneStatus } from "../src/core/registry.js";
import { DEFAULT_SESSION_ID } from "../src/core/lane.js";
import { profilesDir } from "../src/core/paths.js";
import { findSavedLogins, rememberSavedLogin } from "../src/core/saved-logins.js";

/** Reserve a lane against an empty port scan, so no real port is ever looked at. */
function reserve(cwd: string, sessionId?: string, owner = "claude"): Promise<AllocateResult> {
  return allocateLane({ owner, cwd, sessionId, observations: [] });
}

test("a released session's lane is not handed to another session", async () => {
  await withTempHome(async (home) => {
    const cwd = join(home, "demo-project");
    const first = await reserve(cwd, "session-a");
    await setLaneStatus(first.lane.id, "released");

    const other = await reserve(cwd, "session-b");
    assert.equal(other.alreadyExisted, false);
    assert.notEqual(other.lane.id, first.lane.id);
    assert.notEqual(other.lane.chromeProfileDir, first.lane.chromeProfileDir);

    // The released lane still belongs to session-a, and only shows up when asked for.
    assert.equal(await findLane({ owner: "claude", cwd, sessionId: "session-a" }), undefined);
    const kept = await findLane({ owner: "claude", cwd, sessionId: "session-a", includeReleased: true });
    assert.equal(kept?.id, first.lane.id);
    assert.equal(kept?.status, "released");
  });
});

test("a session that returns after release gets a new lane on its own profile folder", async () => {
  await withTempHome(async (home) => {
    const cwd = join(home, "demo-project");
    const first = await reserve(cwd, "session-a");
    await setLaneStatus(first.lane.id, "released");
    const neighbour = await reserve(cwd, "session-b");

    const again = await reserve(cwd, "session-a");
    assert.equal(again.alreadyExisted, false);
    assert.notEqual(again.lane.id, first.lane.id);
    assert.equal(again.lane.chromeProfileDir, first.lane.chromeProfileDir);
    assert.notEqual(again.lane.appPort, neighbour.lane.appPort);
    assert.notEqual(again.lane.chromeDebugPort, neighbour.lane.chromeDebugPort);
  });
});

test("missing, blank and symbol-only session ids share the project's default lane", async () => {
  await withTempHome(async (home) => {
    const cwd = join(home, "demo-project");
    const base = await reserve(cwd);
    assert.equal(base.lane.sessionId, DEFAULT_SESSION_ID);
    for (const sessionId of ["", "   ", "\t\n", "---", "!!!", "../.."]) {
      const again = await reserve(cwd, sessionId);
      assert.equal(again.alreadyExisted, true, `session id ${JSON.stringify(sessionId)}`);
      assert.equal(again.lane.id, base.lane.id);
      assert.equal(again.lane.sessionId, DEFAULT_SESSION_ID);
    }
    assert.equal((await listLanes()).length, 1);
  });
});

test("a blank session id falls back to the owner's suffix, not to the default lane", async () => {
  await withTempHome(async (home) => {
    const cwd = join(home, "demo-project");
    const plain = await reserve(cwd, undefined, "codex");
    const suffixed = await reserve(cwd, "   ", "codex-alpha");
    assert.equal(suffixed.lane.owner, "codex");
    assert.equal(suffixed.lane.sessionId, "alpha");
    assert.notEqual(suffixed.lane.id, plain.lane.id);

    // Naming the same session outright leads back to the same lane.
    const named = await reserve(cwd, "alpha", "codex");
    assert.equal(named.alreadyExisted, true);
    assert.equal(named.lane.id, suffixed.lane.id);
  });
});

test("session ids with path characters cannot leave the profiles folder", async () => {
  await withTempHome(async (home) => {
    const cwd = join(home, "demo-project");
    const oddIds = [
      "../../outside",
      "..\\..\\outside-b",
      "/etc/demo",
      "C:\\temp\\demo",
      "nested/child",
      "null\0byte",
      "line\nbreak",
      "%2e%2e%2fencoded",
      "$(demo)",
    ];
    const laneIds = new Set<string>();
    for (const sessionId of oddIds) {
      const { lane } = await reserve(cwd, sessionId);
      const label = `session id ${JSON.stringify(sessionId)}`;
      assert.equal(dirname(lane.chromeProfileDir), profilesDir(), label);
      assert.match(basename(lane.chromeProfileDir), /^claude-demo-project-[a-z0-9-]+$/, label);
      laneIds.add(lane.id);
    }
    assert.equal(laneIds.size, oddIds.length, "each odd id still gets a lane of its own");
  });
});

test("a very long session id is shortened and still leads back to its own lane", async () => {
  await withTempHome(async (home) => {
    const cwd = join(home, "demo-project");
    const longId = `session-${"x".repeat(5000)}`;
    const first = await reserve(cwd, longId);
    assert.ok(first.lane.sessionId.length <= 40);
    assert.ok(basename(first.lane.chromeProfileDir).length <= 128);

    const again = await reserve(cwd, longId);
    assert.equal(again.alreadyExisted, true);
    assert.equal(again.lane.id, first.lane.id);
  });
});

test("a session's profile folder is not shared with a project of the same combined name", async () => {
  await withTempHome(async (home) => {
    // Project "demo" with session "api" and project "demo-api" both want "claude-demo-api".
    const session = await reserve(join(home, "demo"), "api");
    const project = await reserve(join(home, "demo-api"));
    assert.equal(basename(session.lane.chromeProfileDir), "claude-demo-api");
    assert.equal(basename(project.lane.chromeProfileDir), "claude-demo-api-2");

    // Both keep their own folder when they come back.
    assert.equal((await reserve(join(home, "demo"), "api")).lane.chromeProfileDir, session.lane.chromeProfileDir);
    assert.equal((await reserve(join(home, "demo-api"))).lane.chromeProfileDir, project.lane.chromeProfileDir);
  });
});

test("a new session finds a finished session's saved login and reopens that exact lane", async () => {
  await withTempHome(async (home) => {
    const cwd = join(home, "demo-project");
    const old = (await reserve(cwd, "session-a")).lane;
    await mkdir(old.chromeProfileDir, { recursive: true });
    await rememberSavedLogin(old.id, { website: "https://example.com/account", confirmed: true });
    await setLaneStatus(old.id, "released");
    await pruneReleasedLanes({ all: true });

    // The new session does not inherit the login; it has to look it up by website.
    const fresh = (await reserve(cwd, "session-b")).lane;
    assert.notEqual(fresh.chromeProfileDir, old.chromeProfileDir);
    assert.equal(fresh.savedLogins, undefined);
    const found = await findSavedLogins({ cwd, website: "example.com" });
    assert.deepEqual(found.lanes.map((lane) => lane.id), [old.id]);
    assert.equal(found.reconnect?.laneId, old.id);

    const reopened = await allocateLane({
      owner: "claude",
      cwd,
      sessionId: "session-b",
      laneId: found.reconnect!.laneId,
      observations: [],
    });
    assert.equal(reopened.alreadyExisted, true);
    assert.equal(reopened.lane.id, old.id);
    assert.equal(reopened.lane.sessionId, "session-a");
    assert.equal(reopened.lane.chromeProfileDir, old.chromeProfileDir);
    assert.equal(reopened.lane.status, "active");
    assert.equal(reopened.lane.savedLogins?.[0]?.website, "example.com");
    assert.notEqual(reopened.lane.chromeDebugPort, fresh.chromeDebugPort);

    // Reopening it leaves session-b's own lane in place.
    assert.equal((await reserve(cwd, "session-b")).lane.id, fresh.id);
  });
});
