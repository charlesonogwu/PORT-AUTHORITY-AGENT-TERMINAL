import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { bwFailure, parseBwJson } from "../src/core/bitwarden-cli.js";
import { CdpError } from "../src/core/cdp.js";
import { SecretStoreError } from "../src/core/secure-store.js";
import { VaultError, linkVaultProject, setupVault, signInFromVault, vaultErrorText, type FillTarget } from "../src/core/vault.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { withTempHome } from "./helpers.js";

/** Vault errors use fixed wording: the text is the same whatever the Bitwarden CLI or the page printed. */

const FAKE_BW = fileURLToPath(new URL("./fixtures/fake-bw.js", import.meta.url));
const CLI = fileURLToPath(new URL("../src/cli/index.js", import.meta.url));
/** Made up for these tests; its letter mix can't occur in ordinary wording. */
const MARKER = "Zq7xKv9wQj3zXk8vJq5w";

const UNREADABLE: Record<string, string> = {
  "a bare word": MARKER,
  "a broken list": `[${MARKER}`,
  "a broken object": `{${MARKER}`,
  "an unquoted value": `{"name":${MARKER}}`,
  "text cut off inside a string": `[{"login":{"name":"${MARKER}`,
  "text after the end": `[] ${MARKER}`,
  "a notice, then a broken list": `Update available\n[${MARKER}`,
  "a notice, then a cut-off object": `Update available\n{"name":"${MARKER}\n`,
};

function assertFixedText(text: string, where: string): void {
  for (let i = 0; i + 4 <= MARKER.length; i++) {
    assert.ok(!text.includes(MARKER.slice(i, i + 4)), `${where} depends on the output`);
  }
}

/** Check the message, the stack, every own property and the whole cause chain. */
function assertFixedError(err: unknown, where: string): void {
  assert.ok(err instanceof Error);
  assert.equal(err.cause, undefined, `${where} has no cause`);
  assertFixedText(`${err.message}\n${err.stack}\n${inspect(err, { depth: 10, showHidden: true })}`, where);
}

async function withVault(fn: (ctx: { home: string; change: (part: Record<string, unknown>) => Promise<void> }) => Promise<void>): Promise<void> {
  await withTempHome(async (home) => {
    const statePath = join(home, "fake-bw-state.json");
    await writeFile(statePath, JSON.stringify({
      email: "agents@example.com", masterPassword: "m", clientId: "c", clientSecret: "s", syncCount: 0, folders: [],
      items: [{ id: "i-1", name: "Shop", type: 1, folderId: null, login: { username: "u", password: "p", uris: [{ uri: "https://shop.example", match: null }] } }],
    }));
    const env = { PORTPILOT_BW: FAKE_BW, PORTPILOT_VAULT_STORE: "file", FAKE_BW_STATE: statePath };
    const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      const files = { masterPasswordFile: join(home, "m"), clientIdFile: join(home, "c"), clientSecretFile: join(home, "s") };
      await Promise.all([writeFile(files.masterPasswordFile, "m"), writeFile(files.clientIdFile, "c"), writeFile(files.clientSecretFile, "s")]);
      await setupVault(files);
      await fn({
        home,
        change: async (part) => writeFile(statePath, JSON.stringify({ ...JSON.parse(await readFile(statePath, "utf8")), rawOutput: {}, rawError: {}, ...part })),
      });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

/** Collect what this process writes to its own stdout and stderr while `fn` runs. */
async function captured(fn: () => Promise<void>): Promise<string> {
  let text = "";
  const streams = [process.stdout, process.stderr] as const;
  const originals = streams.map(s => s.write);
  for (const [i, s] of streams.entries()) {
    s.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return (originals[i] as (...a: unknown[]) => boolean).call(s, chunk, ...rest);
    }) as typeof s.write;
  }
  try {
    await fn();
  } finally {
    for (const [i, s] of streams.entries()) s.write = originals[i]!;
  }
  return text;
}

function runCli(args: string[]): Promise<{ text: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: process.env, windowsHide: true });
    let text = "";
    child.stdout.on("data", d => { text += d; });
    child.stderr.on("data", d => { text += d; });
    child.on("error", reject);
    child.on("close", code => resolve({ text, code }));
  });
}

for (const [name, stdout] of Object.entries(UNREADABLE)) {
  test(`unreadable output gives one fixed error: ${name}`, () => {
    assert.throws(() => parseBwJson(stdout), (err: unknown) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, "bw_failed");
      assert.equal(err.message, "the Bitwarden CLI returned output PortPilot couldn't read");
      assertFixedError(err, "the error");
      return true;
    });
  });
}

test("readable output is still parsed, with or without notice lines", () => {
  assert.deepEqual(parseBwJson("[1]"), [1]);
  assert.deepEqual(parseBwJson("Update available\n{\"a\":1}\n"), { a: 1 });
});

test("a failed command is described in PortPilot's own words", () => {
  const failure = (stderr: string) => bwFailure("reading the vault", { stdout: MARKER, stderr, code: 7 });
  for (const stderr of [MARKER, `Unexpected token in ${MARKER}`, `Not found. ${MARKER}`, `fetch failed ${MARKER}`, `Vault is locked. ${MARKER}`]) {
    assertFixedError(failure(stderr), "the error");
  }
  assert.equal(failure("something new").message, "reading the vault: exit code 7");
  assert.equal(failure("Not found.").message, "reading the vault: Not found");
  assert.equal(failure("Rate limit exceeded. Try again later.").message, "reading the vault: Rate limit exceeded");
  assert.equal(failure("FetchError: getaddrinfo ENOTFOUND api.example").code, "offline");
  assert.match(failure("FetchError: getaddrinfo ENOTFOUND api.example").message, /ENOTFOUND/);
  assert.equal(failure("You are not logged in.").code, "not_set_up");
  assert.equal(failure("Vault is locked.").code, "locked");
});

test("known errors keep their message and anything else gets a fixed one", () => {
  for (const err of [new VaultError("locked", "it is locked"), new SecretStoreError("could not decrypt"), new CdpError("could not attach")]) {
    assert.equal(vaultErrorText(err), err.message);
  }
  const fixed = vaultErrorText(new TypeError("x"));
  for (const err of [new Error(MARKER), new SyntaxError(MARKER), MARKER, undefined]) assert.equal(vaultErrorText(err), fixed);
});

test("MCP vault tools answer with fixed text for unreadable output and failed commands", async () => {
  await withVault(async ({ change }) => {
    const server = buildMcpServer();
    const client = new Client({ name: "vault-error-text", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const project = { item: "Shop", project: "demo" };
    const cases: Array<[tool: string, args: Record<string, unknown>, command: string]> = [
      ["vault_status", {}, "status"],
      ["vault_list", {}, "status"],
      ["vault_list", {}, "list items"],
      ["vault_list", {}, "list folders"],
      ["vault_link_project", project, "list items"],
      ["vault_link_project", project, "get item"],
    ];
    try {
      const logs = await captured(async () => {
        for (const [tool, args, command] of cases) {
          for (const part of [
            { rawOutput: { [command]: UNREADABLE["a notice, then a broken list"] } },
            { rawOutput: { [command]: UNREADABLE["text cut off inside a string"] } },
            { rawError: { [command]: `Error: ${MARKER}` } },
          ]) {
            await change(part);
            const result = await client.callTool({ name: tool, arguments: args });
            assertFixedText(JSON.stringify(result), `${tool} (${command})`);
            const body = result.structuredContent as { ok: boolean; code: string };
            assert.equal(body.ok, false, `${tool} (${command}) fails`);
            assert.equal(body.code, "bw_failed");
          }
        }
        // Valid JSON of the wrong shape is an unexpected error, not a VaultError.
        await change({ rawOutput: { "list items": JSON.stringify({ name: MARKER }) } });
        const result = await client.callTool({ name: "vault_list", arguments: {} });
        assertFixedText(JSON.stringify(result), "vault_list");
        assert.deepEqual(result.structuredContent, { ok: false, error: vaultErrorText(new Error("any")) });
      });
      assertFixedText(logs, "what was logged");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

test("the vault commands print fixed text for unreadable output and failed commands", async () => {
  await withVault(async ({ change }) => {
    const wrongShape = JSON.stringify({ name: MARKER });
    for (const part of [
      { rawOutput: { "list items": UNREADABLE["a notice, then a broken list"] } },
      { rawOutput: { "list items": wrongShape } },
      { rawError: { "list items": `Error: ${MARKER}` } },
    ]) {
      await change(part);
      for (const flags of [[], ["--json"]]) {
        const { text, code } = await runCli(["vault", "list", ...flags]);
        assert.notEqual(code, 0);
        assert.ok(text.trim().length > 0, "it says something");
        assertFixedText(text, "what was printed");
      }
    }
  });
});

test("a page that fails while a login is typed gives a fixed error", async () => {
  await withVault(async () => {
    const page = (err: Error): FillTarget => ({
      async tabs() { return [{ id: "t1", url: "https://shop.example/login" }]; },
      async evalIsolatedJson() { throw err; },
    });
    for (const err of [new CdpError(`page JavaScript threw: ${MARKER}`), new SyntaxError(MARKER)]) {
      await assert.rejects(signInFromVault(page(err), { item: "Shop" }), (e: unknown) => {
        assert.ok(e instanceof VaultError);
        assert.equal(e.code, "page_failed");
        assertFixedError(e, "the error");
        return true;
      });
    }
  });
});

test("saving a project after unreadable output leaves the login as it was", async () => {
  await withVault(async ({ change }) => {
    await change({ rawOutput: { "get item": UNREADABLE["a broken object"] } });
    await assert.rejects(linkVaultProject({ item: "Shop", project: "demo" }), (err: unknown) => {
      assertFixedError(err, "the error");
      return true;
    });
    await change({});
    assert.equal((await linkVaultProject({ item: "Shop", project: "other" })).projects?.join(), "other");
  });
});
