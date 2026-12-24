import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { connectVault, lockVault } from "../src/core/vault.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { withTempHome } from "./helpers.js";

const FAKE_BW = fileURLToPath(new URL("./fixtures/fake-bw.js", import.meta.url));

const MASTER = "invented master phrase";
const CLIENT_ID = "user.00000000-demo";
const CLIENT_SECRET = "invented-client-secret";
const EXAMPLE_PW = "invented-example-pw";
const GUARDED_PW = "invented-guarded-pw";
const HIDDEN_FIELD = "invented-hidden-field";
const NOTE = "invented-private-note";
const SECRETS = [MASTER, CLIENT_ID, CLIENT_SECRET, EXAMPLE_PW, GUARDED_PW, HIDDEN_FIELD, NOTE];

const EXAMPLE_ENTRY = { name: "Example Login", sites: ["www.example.com"], askFirst: false, username: "demo-user" };

interface Reply { isError: boolean; text: string; json: () => Record<string, any> }

interface Context {
  home: string;
  statePath: string;
  call: (name: string, args?: Record<string, unknown>) => Promise<Reply>;
  /** The Bitwarden commands run so far, in order, such as "status" or "list items". */
  bwCommands: () => Promise<string[]>;
}

/** An MCP client and server on a temporary PORTPILOT_HOME, with the stand-in Bitwarden program from fixtures. */
async function withVaultServer(fn: (ctx: Context) => Promise<void>): Promise<void> {
  await withTempHome(async (home) => {
    const statePath = join(home, "fake-bw-state.json");
    await writeFile(statePath, JSON.stringify({
      email: "vault@example.com",
      masterPassword: MASTER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      items: [
        {
          id: "i-example", name: "Example Login", type: 1, folderId: null, notes: NOTE,
          fields: [{ name: "PIN", value: HIDDEN_FIELD, type: 1 }],
          login: { username: "demo-user", password: EXAMPLE_PW, uris: [{ uri: "https://www.example.com/login", match: null }] },
        },
        {
          id: "i-guarded", name: "Guarded Login", type: 1, folderId: "f-ask",
          login: { username: "guarded-user", password: GUARDED_PW, uris: [{ uri: "https://guarded.example.com", match: null }] },
        },
      ],
      folders: [{ id: "f-ask", name: "Ask first" }],
      syncCount: 0,
    }));
    const env: Record<string, string> = { PORTPILOT_BW: FAKE_BW, PORTPILOT_VAULT_STORE: "file", FAKE_BW_STATE: statePath };
    const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    const server = buildMcpServer();
    const client = new Client({ name: "vault-tools-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      await fn({
        home,
        statePath,
        call: async (name, args = {}) => {
          const result = await client.callTool({ name, arguments: args });
          const text = (result.content as Array<{ text: string }>)[0]!.text;
          return { isError: result.isError === true, text, json: () => JSON.parse(text) };
        },
        bwCommands: async () => (await readFile(`${statePath}.log`, "utf8").catch(() => ""))
          .split("\n").filter(Boolean)
          .map(line => (JSON.parse(line) as { args: string[] }).args.slice(0, 2).join(" ")),
      });
    } finally {
      await client.close();
      await server.close();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

const connect = () => connectVault({ masterPassword: MASTER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });

function assertNoSecrets(text: string, extra: string[] = []): void {
  for (const secret of [...SECRETS, ...extra]) assert.ok(!text.includes(secret), "a secret reached the agent");
}

// ── vault not usable ───────────────────────────────────────────────────────

test("without the Bitwarden CLI, vault_status says so and the other vault tools say how to install it", async () => {
  await withVaultServer(async ({ home, call }) => {
    process.env.PORTPILOT_BW = join(home, "missing-bw.js");
    assert.deepEqual((await call("vault_status")).json(), { ok: true, bwInstalled: false, state: "not_set_up", store: "file" });
    for (const [tool, args] of [["vault_list", {}], ["vault_link_project", { item: "Example Login", project: "demo-project" }]] as const) {
      const reply = (await call(tool, args)).json();
      assert.equal(reply.ok, false, tool);
      assert.equal(reply.code, "bw_missing", tool);
      assert.match(reply.error, /npm install -g @bitwarden\/cli/, tool);
    }
  });
});

test("vault_link_project on a computer that isn't connected points to setup and stops there", async () => {
  await withVaultServer(async ({ call, bwCommands }) => {
    const reply = (await call("vault_link_project", { item: "Example Login", project: "demo-project" })).json();
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "not_set_up");
    assert.match(reply.error, /portpilot vault setup/);
    assert.deepEqual(await bwCommands(), ["status"]);
  });
});

test("a locked vault is reported by vault_status and refused by vault_list and vault_link_project", async () => {
  await withVaultServer(async ({ call, bwCommands }) => {
    await connect();
    await lockVault();
    const before = (await bwCommands()).length;
    const status = (await call("vault_status")).json();
    assert.equal(status.ok, true);
    assert.equal(status.state, "locked");
    for (const [tool, args] of [["vault_list", {}], ["vault_link_project", { item: "Example Login", project: "demo-project" }]] as const) {
      const reply = await call(tool, args);
      assert.equal(reply.json().ok, false, tool);
      assert.equal(reply.json().code, "locked", tool);
      assert.match(reply.json().error, /portpilot vault setup/, tool);
      assertNoSecrets(reply.text);
    }
    assert.deepEqual((await bwCommands()).slice(before), ["status", "status", "status"], "nothing is read from a locked vault");
  });
});

test("with Bitwarden unreachable, vault_list answers from the last copy and vault_link_project saves nothing", async () => {
  await withVaultServer(async ({ home, statePath, call, bwCommands }) => {
    await connect();
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, syncError: "FetchError: request failed, reason: getaddrinfo ENOTFOUND vault.example.com" }));
    // Forget the last sync, so that listing tries to sync again.
    await writeFile(join(home, "vault", "state.json"), "{}");
    const before = (await bwCommands()).length;
    const list = (await call("vault_list")).json();
    assert.equal(list.ok, true);
    assert.deepEqual(list.items[0], EXAMPLE_ENTRY);
    assert.ok((await bwCommands()).slice(before).includes("sync --force"), "listing tried to sync");
    const link = (await call("vault_link_project", { item: "Example Login", project: "demo-project" })).json();
    assert.equal(link.ok, false);
    assert.equal(link.code, "offline");
    assert.ok(!(await bwCommands()).includes("edit item"), "nothing was saved");
  });
});

test("Bitwarden output that can't be read is reported without repeating it", async () => {
  await withVaultServer(async ({ home, call }) => {
    const broken = join(home, "broken-bw.mjs");
    await writeFile(broken, `process.stdout.write(${JSON.stringify(`unexpected ${EXAMPLE_PW}`)});`);
    process.env.PORTPILOT_BW = broken;
    for (const [tool, args] of [["vault_status", {}], ["vault_list", {}], ["vault_link_project", { item: "Example Login", project: "demo-project" }]] as const) {
      const reply = await call(tool, args);
      assert.equal(reply.json().ok, false, tool);
      assert.equal(reply.json().code, "bw_failed", tool);
      assertNoSecrets(reply.text);
    }
  });
});

// ── what an agent may see ──────────────────────────────────────────────────

test("vault_status on a connected computer returns no password, API key or session", async () => {
  await withVaultServer(async ({ home, call }) => {
    await connect();
    const reply = await call("vault_status");
    const { lastSync, ...status } = reply.json();
    assert.deepEqual(status, { ok: true, bwInstalled: true, state: "ready", store: "file", email: "vault@example.com" });
    assert.ok(!Number.isNaN(Date.parse(lastSync)), "lastSync is a date");
    const session = (await readFile(join(home, "vault", "session.key"), "utf8")).trim();
    assert.ok(session.length > 0);
    assertNoSecrets(reply.text, [session]);
  });
});

test("vault_list returns names, sites and Ask first, never a password, hidden field, note or Ask first username", async () => {
  await withVaultServer(async ({ call }) => {
    await connect();
    const reply = await call("vault_list");
    assert.deepEqual(reply.json(), {
      ok: true,
      items: [EXAMPLE_ENTRY, { name: "Guarded Login", sites: ["guarded.example.com"], askFirst: true }],
    });
    assertNoSecrets(reply.text, ["guarded-user"]);
  });
});

// ── linking a project ──────────────────────────────────────────────────────

test("vault_link_project adds and removes a project, returns no secret and keeps the password", async () => {
  await withVaultServer(async ({ statePath, call }) => {
    await connect();
    const added = await call("vault_link_project", { item: "Example Login", project: "demo-project" });
    assert.deepEqual(added.json(), { ok: true, item: { ...EXAMPLE_ENTRY, projects: ["demo-project"] } });
    assert.deepEqual((await call("vault_list")).json().items[0].projects, ["demo-project"]);
    const removed = await call("vault_link_project", { item: "Example Login", project: "demo-project", remove: true });
    assert.deepEqual(removed.json(), { ok: true, item: EXAMPLE_ENTRY });
    const guarded = await call("vault_link_project", { item: "Guarded Login", project: "demo-project" });
    assert.deepEqual(guarded.json().item, { name: "Guarded Login", sites: ["guarded.example.com"], askFirst: true, projects: ["demo-project"] });
    assertNoSecrets(added.text + removed.text + guarded.text, ["guarded-user"]);
    const item = JSON.parse(await readFile(statePath, "utf8")).items.find((i: { id: string }) => i.id === "i-example");
    assert.equal(item.login.password, EXAMPLE_PW);
    assert.deepEqual(item.fields, [{ name: "PIN", value: HIDDEN_FIELD, type: 1 }]);
  });
});

test("vault_link_project never guesses: unknown and repeated names come back with a code and details", async () => {
  await withVaultServer(async ({ statePath, call, bwCommands }) => {
    await connect();
    const unknown = await call("vault_link_project", { item: "Example", project: "demo-project" });
    assert.equal(unknown.json().ok, false);
    assert.equal(unknown.json().code, "item_not_found");
    assert.deepEqual(unknown.json().details, { similar: ["Example Login"] });

    const state = JSON.parse(await readFile(statePath, "utf8"));
    const twin = { ...state.items[0], id: "i-twin", login: { ...state.items[0].login, uris: [{ uri: "https://other.example.com", match: null }] } };
    await writeFile(statePath, JSON.stringify({ ...state, items: [...state.items, twin] }));
    const repeated = await call("vault_link_project", { item: "Example Login", project: "demo-project" });
    assert.equal(repeated.json().ok, false);
    assert.equal(repeated.json().code, "ambiguous_item");
    assert.deepEqual(repeated.json().details, { sites: [["www.example.com"], ["other.example.com"]] });

    assertNoSecrets(unknown.text + repeated.text);
    assert.ok(!(await bwCommands()).includes("edit item"), "nothing was saved");
  });
});

test("vault_link_project refuses a project name it can't store before running Bitwarden", async () => {
  await withVaultServer(async ({ call, bwCommands }) => {
    for (const project of ["   ", "demo,project", "demo\nproject", "demo\u0000project"]) {
      const reply = (await call("vault_link_project", { item: "Example Login", project })).json();
      assert.equal(reply.ok, false, JSON.stringify(project));
      assert.equal(reply.code, "bad_input", JSON.stringify(project));
      assert.match(reply.error, /without commas/);
    }
    assert.deepEqual(await bwCommands(), []);
  });
});

// ── bad arguments and lanes ────────────────────────────────────────────────

test("arguments that don't fit a vault tool's schema are rejected before Bitwarden runs", async () => {
  await withVaultServer(async ({ call, bwCommands }) => {
    const item = "Example Login";
    const project = "demo-project";
    const laneId = "lane_demo";
    const cases: Array<[tool: string, args: Record<string, unknown>, field: string]> = [
      ["vault_link_project", { project }, "item"],
      ["vault_link_project", { item: "", project }, "item"],
      ["vault_link_project", { item }, "project"],
      ["vault_link_project", { item, project: "" }, "project"],
      ["vault_link_project", { item, project: "x".repeat(101) }, "project"],
      ["vault_link_project", { item, project, remove: "yes" }, "remove"],
      ["vault_sign_in", { item }, "laneId"],
      ["vault_sign_in", { laneId: "", item }, "laneId"],
      ["vault_sign_in", { laneId }, "item"],
      ["vault_sign_in", { laneId, item: "" }, "item"],
      ["vault_sign_in", { laneId, item, userConfirmed: "yes" }, "userConfirmed"],
    ];
    for (const [tool, args, field] of cases) {
      const reply = await call(tool, args);
      const label = `${tool} ${JSON.stringify(args).slice(0, 80)}`;
      assert.equal(reply.isError, true, label);
      assert.match(reply.text, /Input validation error/, label);
      assert.match(reply.text, new RegExp(`\\b${field}\\b`), `${label} names ${field}`);
    }
    assert.deepEqual(await bwCommands(), []);
  });
});

test("vault_sign_in refuses a released lane and a lane without a browser before Bitwarden runs", async () => {
  await withVaultServer(async ({ home, call, bwCommands }) => {
    await connect();
    const now = new Date().toISOString();
    const lane = { owner: "demo-agent", cwd: join(home, "demo-project"), project: "demo-project", createdAt: now, lastSeen: now };
    await writeFile(join(home, "lanes.json"), JSON.stringify({
      version: 1,
      lanes: [{ ...lane, id: "lane_released", status: "released" }, { ...lane, id: "lane_no_browser", sessionId: "two", status: "reserved" }],
    }));
    const before = (await bwCommands()).length;
    for (const [laneId, reason] of [["lane_released", /no lane found/], ["lane_no_browser", /no debug port/]] as const) {
      const reply = await call("vault_sign_in", { laneId, item: "Example Login" });
      assert.equal(reply.json().ok, false, laneId);
      assert.match(reply.json().error, reason, laneId);
      assertNoSecrets(reply.text);
    }
    assert.equal((await bwCommands()).length, before, "the login is never read");
  });
});
