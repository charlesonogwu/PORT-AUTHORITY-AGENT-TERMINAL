import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { withTempHome } from "./helpers.js";
import { allocateLane, type AllocateOptions } from "../src/core/allocator.js";
import { type Lane, sessionSlug } from "../src/core/lane.js";
import { profilesDir, registryPath } from "../src/core/paths.js";
import { AmbiguousLaneError, findLane, listLanes, resolveLaneSelector, setLaneStatus, updateRegistry } from "../src/core/registry.js";

const CWD = "/tmp/proj";
const STEM = "compare-three-suppliers-for-the-spring-c"; // 40 characters
const LONG_A = `${STEM}atalogue`;
const LONG_B = `${STEM}ampaign`;

const reserve = async (sessionId: string, extra: Partial<AllocateOptions> = {}) => {
  const result = await allocateLane({ owner: "claude", cwd: CWD, sessionId, observations: [], ...extra });
  await mkdir(result.lane.chromeProfileDir, { recursive: true });
  return result;
};
const find = (sessionId: string, includeReleased = false) => resolveLaneSelector({ owner: "claude", cwd: CWD, sessionId, includeReleased });
const profile = (name: string) => join(profilesDir(), name);
const forget = (id: string) => updateRegistry(lanes => lanes.filter(l => l.id !== id));

/** A lane as versions up to 0.4.8 wrote it: names over 40 characters were cut there. */
function oldLane(id: string, sessionId: string, over: Partial<Lane> = {}): Lane {
  return {
    id, owner: "claude", project: "proj", cwd: CWD, sessionId, task: "t",
    appPort: 3000, chromeDebugPort: 9322, chromeProfileDir: profile(`claude-proj-${sessionId}`),
    status: "active", createdAt: "2026-11-03T10:00:00.000Z", lastSeen: new Date().toISOString(), pid: 1234,
    supervisorId: "s", browserState: "active", ...over,
  };
}
async function oldRegistry(...lanes: Lane[]): Promise<void> {
  for (const lane of lanes) await mkdir(lane.chromeProfileDir, { recursive: true });
  await writeFile(registryPath(), JSON.stringify({ version: 1, lanes }, null, 2));
}

test("names up to 40 characters keep the id they always had", () => {
  for (const [name, id] of [["Task #1", "task-1"], [STEM, STEM], [`--${STEM}--`, STEM], ["x".repeat(40), "x".repeat(40)]] as const) {
    assert.equal(sessionSlug(name), id);
  }
});

test("long names get distinct, stable ids that still fit in 40 characters", () => {
  const ids = [LONG_A, LONG_B, `${LONG_A}-2`].map(n => sessionSlug(n));
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) {
    assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(id.length <= 40);
    assert.equal(sessionSlug(id), id, "an id read back from a lane names the same session");
  }
  assert.equal(sessionSlug(LONG_A.toUpperCase().replaceAll("-", " ")), sessionSlug(LONG_A));
});

test("two long names with the same start get their own lanes and profiles", async () => {
  await withTempHome(async () => {
    const a = await reserve(LONG_A);
    const b = await reserve(LONG_B);
    const exact = await reserve(STEM);
    assert.equal(new Set([a, b, exact].map(r => r.lane.id)).size, 3);
    assert.equal(new Set([a, b, exact].map(r => r.lane.chromeProfileDir)).size, 3);
    for (const [name, r] of [[LONG_A, a], [LONG_B, b], [STEM, exact]] as const) {
      assert.equal((await reserve(name)).lane.id, r.lane.id);
      assert.equal((await find(name))?.id, r.lane.id);
      assert.equal((await find(r.lane.sessionId))?.id, r.lane.id);
    }
  });
});

test("a long name does not borrow the lane of a new 40-character name", async () => {
  await withTempHome(async () => {
    const exact = await reserve(STEM);
    assert.equal(await find(LONG_A), undefined);
    assert.notEqual((await reserve(LONG_A)).lane.chromeProfileDir, exact.lane.chromeProfileDir);
    await setLaneStatus(exact.lane.id, "released");
    const b = await reserve(LONG_B);
    assert.notEqual(b.lane.chromeProfileDir, exact.lane.chromeProfileDir);
    assert.equal((await reserve(STEM)).lane.chromeProfileDir, exact.lane.chromeProfileDir);
    assert.equal(await find(`${STEM}zzz`), undefined, "still separate after a release and a new reservation");
  });
});

test("lookups accept a name the way it was typed", async () => {
  await withTempHome(async () => {
    const { lane } = await reserve("My Task/One");
    assert.equal((await find("My Task/One"))?.id, lane.id);
    assert.equal((await find("my-task-one"))?.id, lane.id);
    assert.equal((await findLane({ owner: "claude", cwd: CWD, sessionId: "My Task/One" }))?.id, lane.id);
    assert.equal(await find("my-task-two"), undefined);
  });
});

test("an existing lane for a long name keeps its id, session and profile", async () => {
  await withTempHome(async () => {
    const savedLogins = [{ website: "shop.example", confirmedAt: "2026-11-03T10:00:00.000Z" }];
    for (const status of ["active", "reserved", "stale"] as const) {
      const old = oldLane("lane_old", STEM, { status, savedLogins });
      await oldRegistry(old);
      for (const name of [LONG_A, LONG_B, STEM]) {
        assert.equal((await find(name))?.id, "lane_old");
        const { lane, alreadyExisted } = await reserve(name);
        assert.equal(alreadyExisted, true);
        assert.equal(lane.id, "lane_old");
        assert.equal(lane.sessionId, STEM);
        assert.equal(lane.chromeProfileDir, old.chromeProfileDir);
        assert.deepEqual(lane.savedLogins, savedLogins);
      }
      assert.equal((await listLanes()).length, 1);
    }
  });
});

test("an existing lane whose cut name ends in a hyphen is still found", async () => {
  await withTempHome(async () => {
    const cut = `${"y".repeat(39)}-`;
    await oldRegistry(oldLane("lane_old", cut));
    for (const name of [`${cut}more-words`, cut]) {
      assert.equal((await find(name))?.id, "lane_old");
      assert.equal((await reserve(name)).lane.id, "lane_old");
    }
  });
});

test("an existing profile is used again after its lane was released or removed", async () => {
  for (const removed of [false, true]) {
    await withTempHome(async () => {
      const old = oldLane("lane_old", STEM, { status: "released" });
      await oldRegistry(old);
      if (removed) await forget("lane_old");
      const first = await reserve(LONG_A);
      assert.equal(first.lane.chromeProfileDir, old.chromeProfileDir);
      assert.equal((await find(LONG_A))?.id, first.lane.id);
      await setLaneStatus(first.lane.id, "released");
      assert.equal((await reserve(LONG_A)).lane.chromeProfileDir, old.chromeProfileDir, "and again next time");
    });
  }
});

test("an existing profile stays reachable after someone reserves it by its 40-character id", async () => {
  await withTempHome(async () => {
    const old = oldLane("lane_old", STEM, { status: "released" });
    await oldRegistry(old);
    await forget("lane_old");
    const byId = await reserve(STEM);
    assert.equal(byId.lane.chromeProfileDir, old.chromeProfileDir);
    assert.equal((await reserve(LONG_A)).lane.id, byId.lane.id);
  });
});

test("existing Firefox and numbered profiles for a long name are used again", async () => {
  await withTempHome(async () => {
    await mkdir(profile(`claude-proj-${STEM}-firefox`), { recursive: true });
    assert.equal(basename((await reserve(LONG_A, { browser: "firefox" })).lane.chromeProfileDir), `claude-proj-${STEM}-firefox`);
  });
  await withTempHome(async () => {
    // Two folders named "proj": the second one's profile was numbered.
    await oldRegistry(oldLane("lane_other", STEM, { cwd: "/tmp/elsewhere/proj" }));
    await mkdir(profile(`claude-proj-${STEM}-2`), { recursive: true });
    assert.equal(basename((await reserve(LONG_A)).lane.chromeProfileDir), `claude-proj-${STEM}-2`);
  });
});

test("asking for a second browser leaves an existing lane the default for its name", async () => {
  await withTempHome(async () => {
    await oldRegistry(oldLane("lane_old", STEM));
    const second = await reserve(LONG_A, { browser: "firefox" });
    assert.notEqual(second.lane.id, "lane_old");
    assert.equal((await reserve(LONG_A)).lane.id, "lane_old");
    assert.equal((await reserve(LONG_A, { browser: "firefox" })).lane.id, second.lane.id);
  });
});

test("a released lane in another browser does not hide the lane on an existing profile", async () => {
  await withTempHome(async () => {
    const dir = profile(`claude-proj-${STEM}`);
    await mkdir(dir, { recursive: true });
    const firefox = await reserve(LONG_A, { browser: "firefox" });
    const chrome = await reserve(LONG_A, { browser: "chrome" });
    assert.equal(chrome.lane.chromeProfileDir, dir);

    // Both open: a lookup asks which one, and a reservation takes the default browser's.
    await assert.rejects(find(LONG_A), AmbiguousLaneError);
    assert.equal((await reserve(LONG_A)).lane.id, chrome.lane.id);
    assert.equal((await reserve(LONG_A, { browser: "firefox" })).lane.id, firefox.lane.id);

    await setLaneStatus(firefox.lane.id, "released");
    assert.equal((await find(LONG_A))?.id, chrome.lane.id);
    assert.equal((await reserve(LONG_A)).lane.id, chrome.lane.id);

    // With both released, the existing profile is still the one that comes back.
    await setLaneStatus(chrome.lane.id, "released");
    assert.equal((await reserve(LONG_A)).lane.chromeProfileDir, dir);
  });
});

test("an open lane stored under exactly the given name wins over a released one", async () => {
  await withTempHome(async () => {
    const whole = "y".repeat(39);
    await oldRegistry(oldLane("lane_released", whole, { status: "released" }), oldLane("lane_old", `${whole}-`));
    assert.equal((await find(`${whole}-`))?.id, "lane_old");
    assert.equal((await reserve(`${whole}-`)).lane.id, "lane_old");
  });
});

test("a cut name that ends in a hyphen is not mistaken for the shorter name", async () => {
  const short = "fix-authentication-token-refresh-on-the"; // 39 characters
  for (const browser of ["chrome", undefined] as const) {
    await withTempHome(async () => {
      await oldRegistry(oldLane("lane_short", short));
      await mkdir(profile(`claude-proj-${short}-`), { recursive: true });
      const { lane } = await reserve(`${short}-dashboard`, browser ? { browser } : {});
      assert.notEqual(lane.id, "lane_short");
      assert.equal(basename(lane.chromeProfileDir), `claude-proj-${short}-`);
      assert.equal((await listLanes()).find(l => l.id === "lane_short")?.sessionId, short);
      assert.equal((await reserve(`${short}-dashboard`, browser ? { browser } : {})).lane.id, lane.id);
      assert.equal((await reserve(short)).lane.id, "lane_short");
    });
  }
});

test("an existing profile stays with its long name when another browser has the 40-character name", async () => {
  for (const defaultBrowser of ["chrome", "firefox"]) {
    await withTempHome(async (home) => {
      const dir = profile(`claude-proj-${STEM}`);
      await mkdir(dir, { recursive: true });
      const firefox = await reserve(STEM, { browser: "firefox" });
      const chrome = await reserve(LONG_A, { browser: "chrome" });
      assert.equal(chrome.lane.chromeProfileDir, dir);
      assert.equal(chrome.lane.sessionIdWhole, undefined);
      await writeFile(join(home, "config.json"), JSON.stringify({ defaultBrowser }));
      assert.equal((await find(LONG_A))?.id, chrome.lane.id);
      assert.equal((await reserve(LONG_A)).lane.id, chrome.lane.id);
      assert.equal((await reserve(STEM, { browser: "firefox" })).lane.id, firefox.lane.id);
    });
  }
});

test("reserving an existing profile by its 40-character id leaves it to the long name too", async () => {
  await withTempHome(async () => {
    const dir = profile(`claude-proj-${STEM}`);
    await mkdir(dir, { recursive: true });
    await reserve(STEM, { browser: "firefox" });
    const chrome = await reserve(STEM, { browser: "chrome" });
    assert.equal(chrome.lane.chromeProfileDir, dir);
    assert.equal((await reserve(LONG_A, { browser: "chrome" })).lane.id, chrome.lane.id);
  });
});

test("a stored id that ends in a hyphen never finds the shorter name's lane", async () => {
  await withTempHome(async () => {
    const short = "fix-authentication-token-refresh-on-the"; // 39 characters
    await oldRegistry(oldLane("lane_old", `${short}-`, { status: "released" }), oldLane("lane_short", short));
    assert.equal(await find(`${short}-`), undefined);
    assert.equal((await find(`${short}-`, true))?.id, "lane_old");
    assert.equal((await find(short))?.id, "lane_short");
  });
});

test("a 40-character name open in another browser does not hide a long name's existing profile", async () => {
  await withTempHome(async () => {
    const dir = profile(`claude-proj-${STEM}`);
    await mkdir(dir, { recursive: true });
    const firefox = await reserve(STEM, { browser: "firefox" });
    assert.equal(firefox.lane.sessionIdWhole, true);
    const { lane } = await reserve(LONG_A);
    assert.equal(lane.chromeProfileDir, dir);
    assert.equal((await reserve(LONG_A)).lane.id, lane.id);
  });
});

test("a registry of ordinary lanes resolves exactly as before and is not rewritten", async () => {
  await withTempHome(async () => {
    const lanes = [
      oldLane("lane_a", "default", { chromeProfileDir: profile("claude-proj"), chromeDebugPort: 9322, appPort: 3000 }),
      oldLane("lane_b", "t3-9f3a1c2b-search", { chromeDebugPort: 9323, appPort: 3001 }),
      oldLane("lane_c", "t3-9f3a1c2b-search", { cwd: "/tmp/other", chromeProfileDir: profile("claude-other-t3-9f3a1c2b-search"), chromeDebugPort: 9324, appPort: 3002 }),
      oldLane("lane_d", "x".repeat(39), { status: "stale", chromeDebugPort: 9325, appPort: 3003 }),
      oldLane("lane_e", STEM, { chromeDebugPort: 9326, appPort: 3004, browser: "firefox", chromeProfileDir: profile(`claude-proj-${STEM}-firefox`) }),
    ];
    await oldRegistry(...lanes);
    for (const lane of lanes) {
      const { lane: got, alreadyExisted } = await reserve(lane.sessionId, { cwd: lane.cwd });
      assert.equal(alreadyExisted, true);
      const { lastSeen: _a, status: _b, ...rest } = got;
      const { lastSeen: _c, status: _d, cwd, ...want } = lane;
      assert.deepEqual(rest, { ...want, cwd });
    }
    const after = JSON.parse(await readFile(registryPath(), "utf8")) as { lanes: Lane[] };
    assert.deepEqual(after.lanes.map(l => [l.id, l.sessionId, l.chromeProfileDir]), lanes.map(l => [l.id, l.sessionId, l.chromeProfileDir]));
  });
});

test("adopting an existing profile under a long name keeps that profile for the name", async () => {
  await withTempHome(async () => {
    const dir = profile(`claude-proj-${STEM}`);
    await mkdir(dir, { recursive: true });
    const { lane } = await reserve(LONG_A, { profileDir: dir });
    await setLaneStatus(lane.id, "released");
    assert.equal((await reserve(LONG_A)).lane.chromeProfileDir, dir);
  });
});
