import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { withTempHome } from "./helpers.js";

const FAKE_BW = fileURLToPath(new URL("./fixtures/fake-bw.js", import.meta.url));

test("MCP vault tools report state and errors with codes, never secrets", async () => {
  await withTempHome(async (home) => {
    const statePath = join(home, "fake-bw-state.json");
    await writeFile(statePath, JSON.stringify({
      status: "unauthenticated", email: "agents@example.com", masterPassword: "m", clientId: "c", clientSecret: "s",
      session: null, items: [], folders: [], syncCount: 0,
    }));
    const saved = { bw: process.env.PORTPILOT_BW, store: process.env.PORTPILOT_VAULT_STORE, state: process.env.FAKE_BW_STATE };
    process.env.PORTPILOT_BW = FAKE_BW;
    process.env.PORTPILOT_VAULT_STORE = "file";
    process.env.FAKE_BW_STATE = statePath;
    const server = buildMcpServer();
    const client = new Client({ name: "vault-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    };
    try {
      await server.connect(b);
      await client.connect(a);
      const names = (await client.listTools()).tools.map(t => t.name);
      for (const tool of ["vault_status", "vault_list", "vault_sign_in", "vault_link_project"]) assert.ok(names.includes(tool), `${tool} is registered`);
      const status = await call("vault_status", {});
      assert.equal(status.ok, true);
      assert.equal(status.state, "not_set_up");
      const list = await call("vault_list", {});
      assert.equal(list.ok, false);
      assert.equal(list.code, "not_set_up");
      const signIn = await call("vault_sign_in", { laneId: "lane_missing", item: "John's Amazon" });
      assert.equal(signIn.ok, false);
      assert.match(signIn.error, /no lane found/);
    } finally {
      await client.close();
      await server.close();
      for (const [key, value] of [["PORTPILOT_BW", saved.bw], ["PORTPILOT_VAULT_STORE", saved.store], ["FAKE_BW_STATE", saved.state]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
