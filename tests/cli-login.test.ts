import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flagBool, flagLoginScope, parseArgs } from "../src/cli/args.js";

test("only purpose accumulates; repeated dry-run uses its final scalar", () => {
  const args = parseArgs(["open", "--dry-run=false", "--dry-run=true", "--purpose=a", "--purpose=b"]);
  assert.equal(flagBool(args, "dry-run"), true);
  assert.equal(args.flags["dry-run"], "true");
  assert.deepEqual(args.flags.purpose, ["a", "b"]);
});

test("CLI saved login confirmation, discovery, ambiguity and list safety", async () => {
  const home = await mkdtemp(join(tmpdir(), "pp-cli-login-"));
  const cwd = join(home, "project");
  const id = "lane_immutable_ppid_long_enough_to_never_truncate_12345";
  const lane = { id, owner: "codex", cwd, project: "project", status: "released", chromeProfileDir: join(home, "profiles", id), createdAt: new Date().toISOString(), lastSeen: new Date().toISOString() };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli/index.ts", ...args], { cwd: process.cwd(), env: { ...process.env, PORTPILOT_HOME: home }, encoding: "utf8" });
  try {
    await mkdir(lane.chromeProfileDir, { recursive: true });
    await mkdir(lane.chromeProfileDir + "_two", { recursive: true });
    await writeFile(join(home, "lanes.json"), JSON.stringify({ version: 1, lanes: [lane, { ...lane, id: id + "_two", chromeProfileDir: lane.chromeProfileDir + "_two" }] }));
    assert.ok(run("list").stdout.includes(id));
    for (const blank of ["", "   "]) assert.notEqual(run("list", "--cwd=" + blank, "--json").status, 0);
    const missing = run("remember-login", "--lane-id", id, "--website", "example.com", "--json");
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout, /confirm/i);
    const saved = run("remember-login", "--lane-id", id, "--website", "https://Example.com:8443/path", "--confirmed", "--account-label", "Work", "--json");
    assert.equal(saved.status, 0, saved.stdout + saved.stderr);
    assert.equal(JSON.parse(saved.stdout).lane.savedLogins[0].website, "example.com:8443");
    const found = run("find-login", "--cwd", cwd, "--website", "example.com:8443", "--json");
    assert.equal(found.status, 0, found.stdout + found.stderr);
    assert.equal(JSON.parse(found.stdout).reconnect.laneId, id);
    assert.notEqual(run("find-login", "--cwd", cwd, "--website", "absent.example", "--json").status, 0);
    assert.equal(run("remember-login", "--lane-id", id + "_two", "--website", "example.com:8443", "--confirmed", "--json").status, 0);
    const ambiguous = JSON.parse(run("find-login", "--cwd", cwd, "--website", "example.com:8443", "--json").stdout);
    assert.equal(ambiguous.reconnect, null);
    assert.equal(ambiguous.lanes.length, 2);
    assert.equal(ambiguous.ok, false);
    // A missing synthetic profile must remain a candidate, never select its sibling.
    await rm(lane.chromeProfileDir, { recursive: true });
    const unavailableRun = run("find-login", "--cwd", cwd, "--website", "example.com:8443", "--account-label", "Work", "--json");
    const unavailable = JSON.parse(unavailableRun.stdout);
    assert.notEqual(unavailableRun.status, 0);
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.lanes.length, 1);
    assert.equal(unavailable.reconnect, null);
    assert.deepEqual(unavailable.unavailableProfileIds, [id]);
    assert.match(unavailable.error, /saved profile unavailable/i);
    assert.match(unavailable.error, /do not create a replacement/i);
    const stillAmbiguous = JSON.parse(run("find-login", "--cwd", cwd, "--website", "example.com:8443", "--json").stdout);
    assert.equal(stillAmbiguous.lanes.length, 2);
    assert.equal(stillAmbiguous.reconnect, null);
    assert.equal(stillAmbiguous.ok, false);
    assert.match(stillAmbiguous.error, /multiple/i);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("--global and --scope resolve to one saved-login scope or fail cleanly", () => {
  const scope = (...argv: string[]) => flagLoginScope(parseArgs(["find-login", ...argv]));
  assert.equal(scope("--website", "amazon.com"), undefined);
  assert.equal(scope("--global", "--website", "amazon.com"), "global");
  assert.equal(scope("--scope", "global"), "global");
  assert.equal(scope("--scope=workspace"), "workspace");
  assert.equal(scope("--global", "--scope", "global"), "global");
  assert.throws(() => scope("--global", "--scope", "workspace"), /conflicts/);
  assert.throws(() => scope("--scope", "everywhere"), /workspace or global/);
  assert.throws(() => scope("--scope"), /workspace or global/);
  // `--global amazon.com` would otherwise swallow the website as the flag's value.
  assert.throws(() => scope("--global", "amazon.com"), /takes no value/);
});

test("CLI global saved logins: one PPID, found without --cwd and from another folder", async () => {
  const home = await mkdtemp(join(tmpdir(), "pp-cli-global-"));
  const id = "lane_global_ppid";
  const lane = { id, owner: "codex", cwd: join(home, "project"), project: "project", status: "released", chromeProfileDir: join(home, "profiles", id), createdAt: new Date().toISOString(), lastSeen: new Date().toISOString() };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli/index.ts", ...args, "--json"], { cwd: process.cwd(), env: { ...process.env, PORTPILOT_HOME: home }, encoding: "utf8" });
  const elsewhere = join(home, "elsewhere");
  try {
    await mkdir(lane.chromeProfileDir, { recursive: true });
    await writeFile(join(home, "lanes.json"), JSON.stringify({ version: 1, lanes: [lane] }));
    for (const bad of [["--global", "--scope", "workspace"], ["--scope", "everywhere"]]) {
      const refused = run("remember-login", "--lane-id", id, "--website", "amazon.com", "--confirmed", ...bad);
      assert.equal(refused.status, 2, refused.stdout + refused.stderr);
      assert.equal(JSON.parse(refused.stdout).ok, false);
    }
    const amazon = run("remember-login", "--lane-id", id, "--website", "amazon.com", "--confirmed", "--global");
    assert.equal(amazon.status, 0, amazon.stdout + amazon.stderr);
    const ebay = run("remember-login", "--lane-id", id, "--website", "ebay.com", "--confirmed", "--scope", "global");
    assert.deepEqual(JSON.parse(ebay.stdout).lane.savedLogins.map((l: { website: string; scope?: string }) => [l.website, l.scope]), [["amazon.com", "global"], ["ebay.com", "global"]]);

    const noCwd = run("find-login", "--global", "--website", "amazon.com");
    assert.equal(noCwd.status, 0, noCwd.stdout + noCwd.stderr);
    assert.equal(JSON.parse(noCwd.stdout).reconnect.laneId, id);
    const otherFolder = run("find-login", "--cwd", elsewhere, "--website", "ebay.com");
    assert.equal(otherFolder.status, 0, otherFolder.stdout + otherFolder.stderr);
    assert.equal(JSON.parse(otherFolder.stdout).reconnect.laneId, id);
    const workspaceOnly = run("find-login", "--cwd", elsewhere, "--website", "ebay.com", "--scope", "workspace");
    assert.equal(workspaceOnly.status, 2);
    assert.equal(JSON.parse(workspaceOnly.stdout).lanes.length, 0);

    for (const bad of [[], ["--global", "--cwd="], ["--global", "--scope", "workspace", "--cwd", elsewhere], ["--scope", "everywhere", "--cwd", elsewhere]]) {
      const refused = run("find-login", "--website", "amazon.com", ...bad);
      assert.equal(refused.status, 2, bad.join(" ") + refused.stdout + refused.stderr);
      assert.equal(JSON.parse(refused.stdout).ok, false);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});
