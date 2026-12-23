import { test } from "node:test";
import assert from "node:assert/strict";
import { access, chmod, mkdir, readFile, readdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { withTempHome } from "./helpers.js";
import { acquireLock } from "../src/core/lockfile.js";
import {
  VaultError,
  addVaultItem,
  disconnectVault,
  linkVaultProject,
  listVaultItems,
  lockVault,
  connectVault,
  setupVault,
  signInFromVault,
  vaultStatus,
  type FillTarget,
} from "../src/core/vault.js";
import { dpapiSecretStore, fileSecretStore } from "../src/core/secure-store.js";

const FAKE_BW = fileURLToPath(new URL("./fixtures/fake-bw.js", import.meta.url));

const MASTER = "correct horse battery staple";
const CLIENT_ID = "user.11111111-2222";
const CLIENT_SECRET = "client-secret-xyz";
const AMAZON_PW = "amazon-pw-123";
const BANK_PW = "bank-pw-456";

interface LogEntry { args: string[]; stdin: string; env: Record<string, string | null> }

function login(id: string, name: string, uri: string, password: string, folderId: string | null = null) {
  return { id, name, type: 1, folderId, login: { username: `${id}@example.com`, password, uris: [{ uri, match: null }] } };
}

async function withFakeBw<T>(fn: (ctx: { home: string; statePath: string; log: () => Promise<LogEntry[]>; files: Record<string, string> }) => Promise<T>, overrides: Record<string, unknown> = {}): Promise<T> {
  return withTempHome(async (home) => {
    const statePath = join(home, "fake-bw-state.json");
    await writeFile(statePath, JSON.stringify({
      email: "agents@example.com",
      masterPassword: MASTER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      items: [
        login("i-amazon-john", "John's Amazon", "https://www.amazon.com/ap/signin", AMAZON_PW),
        login("i-amazon-tyler", "Tyler's Amazon", "https://www.amazon.com", "tyler-pw"),
        login("i-bank", "Chase", "https://secure.chase.com", BANK_PW, "f-ask"),
      ],
      folders: [{ id: "f-ask", name: "Ask first" }],
      syncCount: 0,
      ...overrides,
    }));
    const files = {
      master: join(home, "master.txt"),
      clientId: join(home, "client-id.txt"),
      clientSecret: join(home, "client-secret.txt"),
    };
    await writeFile(files.master, `${MASTER}\n`);
    await writeFile(files.clientId, `${CLIENT_ID}\n`);
    await writeFile(files.clientSecret, CLIENT_SECRET);
    const saved = { bw: process.env.PORTPILOT_BW, store: process.env.PORTPILOT_VAULT_STORE, state: process.env.FAKE_BW_STATE };
    process.env.PORTPILOT_BW = FAKE_BW;
    process.env.PORTPILOT_VAULT_STORE = "file";
    process.env.FAKE_BW_STATE = statePath;
    const log = async () => (await readFile(`${statePath}.log`, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as LogEntry);
    try {
      return await fn({ home, statePath, log, files });
    } finally {
      for (const [key, value] of [["PORTPILOT_BW", saved.bw], ["PORTPILOT_VAULT_STORE", saved.store], ["FAKE_BW_STATE", saved.state]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

async function setUp(files: Record<string, string>) {
  return setupVault({ masterPasswordFile: files.master!, clientIdFile: files.clientId!, clientSecretFile: files.clientSecret! });
}

/** A page that records what it was asked to run and answers like loginFillExpr would. */
function fakePage(url: string, reply: Record<string, unknown> = { ok: true, filled: ["username", "password"] }): FillTarget & { expressions: string[] } {
  const expressions: string[] = [];
  return {
    expressions,
    async tabs() { return [{ id: "t1", url, title: "Sign in" }]; },
    async evalIsolatedJson(expression: string) { expressions.push(expression); return reply; },
  };
}

function assertNoSecretsInArgv(entries: LogEntry[]) {
  const argv = JSON.stringify(entries.map(e => e.args));
  for (const secret of [MASTER, CLIENT_ID, CLIENT_SECRET, AMAZON_PW, BANK_PW]) {
    assert.ok(!argv.includes(secret), `a secret reached bw's arguments`);
  }
}

// ── status and setup ───────────────────────────────────────────────────────

test("status says not set up before setup", async () => {
  await withFakeBw(async () => {
    const status = await vaultStatus();
    assert.equal(status.state, "not_set_up");
    assert.equal(status.bwInstalled, true);
  });
});

test("status says the Bitwarden CLI is missing when it can't be found", async () => {
  await withFakeBw(async () => {
    process.env.PORTPILOT_BW = join(process.cwd(), "definitely-missing-bw.js");
    const status = await vaultStatus();
    assert.equal(status.bwInstalled, false);
    assert.equal(status.state, "not_set_up");
  });
});

test("setup logs in with the API key, unlocks, and keeps secrets out of argv", async () => {
  await withFakeBw(async ({ home, log, files }) => {
    const status = await setUp(files);
    assert.equal(status.state, "ready");
    assert.equal(status.email, "agents@example.com");
    const entries = await log();
    assertNoSecretsInArgv(entries);
    const loginCall = entries.find(e => e.args[0] === "login")!;
    assert.equal(loginCall.env.BW_CLIENTID, CLIENT_ID);
    assert.equal(loginCall.env.BW_CLIENTSECRET, CLIENT_SECRET);
    const unlockCall = entries.find(e => e.args[0] === "unlock")!;
    assert.equal(unlockCall.env.BW_PASSWORD, MASTER);
    for (const e of entries) {
      assert.equal(e.env.BW_NOINTERACTION, "true");
      assert.ok(e.env.BITWARDENCLI_APPDATA_DIR!.startsWith(join(home, "vault")), "bw only ever uses PortPilot's own folder");
      if (e.args[0] !== "login") assert.equal(e.env.BW_CLIENTSECRET, null, "the API key is only given to login");
      if (e.args[0] !== "unlock") assert.equal(e.env.BW_PASSWORD, null, "the master password is only given to unlock");
    }
  });
});

test("setup does not keep the master password; only the device session", async () => {
  await withFakeBw(async ({ home, files }) => {
    await setUp(files);
    const stored = await fileSecretStore(join(home, "vault", "session.key")).get();
    assert.ok(stored && stored.startsWith("sess"));
    assert.notEqual(stored, MASTER);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(home, "vault", "session.key"))).mode & 0o077, 0, "session file must be private to this user");
    }
  });
});

test("a wrong master password fails setup without echoing it", async () => {
  await withFakeBw(async ({ files }) => {
    await writeFile(files.master!, "wrong-master-pw");
    await assert.rejects(setUp(files), (err: unknown) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, "setup_failed");
      assert.ok(!err.message.includes("wrong-master-pw"));
      return true;
    });
  });
});

// ── signing in ─────────────────────────────────────────────────────────────

test("sign-in fills the named login and returns no secrets", async () => {
  await withFakeBw(async ({ files, log }) => {
    await setUp(files);
    const page = fakePage("https://www.amazon.com/ap/signin");
    const result = await signInFromVault(page, { item: "john's amazon" });
    assert.deepEqual(result, { item: "John's Amazon", site: "www.amazon.com", filled: ["username", "password"] });
    assert.equal(page.expressions.length, 1);
    assert.ok(page.expressions[0]!.includes(JSON.stringify(AMAZON_PW)), "the page receives the password");
    assert.ok(!JSON.stringify(result).includes(AMAZON_PW));
    assertNoSecretsInArgv(await log());
  });
});

test("sign-in refuses a tab on another site before the password leaves the vault", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    const page = fakePage("https://amazon.com.evil.io/login");
    await assert.rejects(signInFromVault(page, { item: "John's Amazon" }), (err: unknown) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, "site_mismatch");
      assert.ok(!err.message.includes(AMAZON_PW));
      return true;
    });
    assert.equal(page.expressions.length, 0);
  });
});

test("Ask first items need the user's yes", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    const page = fakePage("https://secure.chase.com/web/auth");
    await assert.rejects(signInFromVault(page, { item: "Chase" }), (err: unknown) => err instanceof VaultError && err.code === "needs_confirmation");
    assert.equal(page.expressions.length, 0);
    const result = await signInFromVault(page, { item: "Chase", userConfirmed: true });
    assert.deepEqual(result.filled, ["username", "password"]);
  });
});

test("a login added on another device is found after one sync", async () => {
  await withFakeBw(async ({ files, statePath }) => {
    await setUp(files);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.pendingItems = [login("i-netflix", "Mom's Netflix", "https://www.netflix.com", "nf-pw")];
    await writeFile(statePath, JSON.stringify(state));
    const result = await signInFromVault(fakePage("https://www.netflix.com/login"), { item: "Mom's Netflix" });
    assert.equal(result.item, "Mom's Netflix");
  });
});

test("an unknown name lists the close ones instead of guessing", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    await assert.rejects(signInFromVault(fakePage("https://www.amazon.com/"), { item: "Amazon" }), (err: unknown) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, "item_not_found");
      assert.deepEqual(err.details?.similar, ["John's Amazon", "Tyler's Amazon"]);
      return true;
    });
  });
});

test("two items with the same name are reported, not guessed", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    await assert.rejects(signInFromVault(fakePage("https://www.amazon.com/"), { item: "John's Amazon" }), (err: unknown) => err instanceof VaultError && err.code === "ambiguous_item");
  }, { pendingItems: [], items: [
    login("a", "John's Amazon", "https://www.amazon.com", "one"),
    login("b", "John's Amazon", "https://www.amazon.com", "two"),
  ] });
});

test("the page's own refusal comes back as a vault error", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    const page = fakePage("https://www.amazon.com/", { ok: false, code: "no_login_fields" });
    await assert.rejects(signInFromVault(page, { item: "John's Amazon" }), (err: unknown) => err instanceof VaultError && err.code === "no_login_fields");
  });
});

test("sign-in before setup says so", async () => {
  await withFakeBw(async () => {
    await assert.rejects(signInFromVault(fakePage("https://www.amazon.com/"), { item: "John's Amazon" }), (err: unknown) => err instanceof VaultError && err.code === "not_set_up");
  });
});

test("a login moved into Ask first on another device is gated at once", async () => {
  await withFakeBw(async ({ files, statePath }) => {
    await setUp(files);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.pendingItems = [login("i-amazon-tyler", "Tyler's Amazon", "https://www.amazon.com", "tyler-pw", "f-ask")];
    await writeFile(statePath, JSON.stringify(state));
    await assert.rejects(signInFromVault(fakePage("https://www.amazon.com/"), { item: "Tyler's Amazon" }), (err: unknown) => err instanceof VaultError && err.code === "needs_confirmation");
  });
});

test("setup with a new API key replaces the old sign-in", async () => {
  await withFakeBw(async ({ home, files, statePath }) => {
    await setUp(files);
    const before = await fileSecretStore(join(home, "vault", "session.key")).get();
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.clientSecret = "rotated-secret";
    await writeFile(statePath, JSON.stringify(state));
    await writeFile(files.clientSecret!, "rotated-secret");
    const status = await setUp(files);
    assert.equal(status.state, "ready");
    assert.notEqual(await fileSecretStore(join(home, "vault", "session.key")).get(), before);
    assert.equal((await signInFromVault(fakePage("https://www.amazon.com/"), { item: "John's Amazon" })).item, "John's Amazon");
  });
});

test("a failed setup leaves a working connection alone", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    await writeFile(files.master!, "typo-master-pw");
    await assert.rejects(setUp(files), (err: unknown) => err instanceof VaultError && err.code === "setup_failed");
    await writeFile(files.clientSecret!, "typo-secret");
    await assert.rejects(setUp(files), (err: unknown) => err instanceof VaultError && err.code === "setup_failed");
    assert.equal((await vaultStatus()).state, "ready");
    assert.equal((await signInFromVault(fakePage("https://www.amazon.com/"), { item: "John's Amazon" })).item, "John's Amazon");
  });
});

test("setup uses the given server, and goes back to bitwarden.com without one", async () => {
  await withFakeBw(async ({ home, files }) => {
    const server = async () => (JSON.parse(await readFile(join(home, "vault", "bw", "fake-login.json"), "utf8")) as { server: string | null }).server;
    await setupVault({ masterPasswordFile: files.master!, clientIdFile: files.clientId!, clientSecretFile: files.clientSecret!, serverUrl: "https://vault.bitwarden.eu" });
    assert.equal(await server(), "https://vault.bitwarden.eu");
    await setUp(files);
    assert.equal(await server(), null);
  });
});

test("setup can take the secrets directly, for the hidden prompt", async () => {
  await withFakeBw(async ({ log }) => {
    const status = await connectVault({ masterPassword: MASTER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    assert.equal(status.state, "ready");
    assertNoSecretsInArgv(await log());
  });
});

test("with Bitwarden unreachable, sign-in uses the last copy and says so", async () => {
  await withFakeBw(async ({ files, statePath }) => {
    await setUp(files);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.syncError = "fetch failed: getaddrinfo ENOTFOUND api.bitwarden.com";
    await writeFile(statePath, JSON.stringify(state));
    const result = await signInFromVault(fakePage("https://www.amazon.com/"), { item: "John's Amazon" });
    assert.equal(result.stale, true);
    assert.ok(result.lastSync && !Number.isNaN(Date.parse(result.lastSync)));
  });
});

test("a sync failure that isn't a network problem stops sign-in", async () => {
  await withFakeBw(async ({ files, statePath }) => {
    await setUp(files);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.syncError = "Invalid API key: the key was revoked.";
    await writeFile(statePath, JSON.stringify(state));
    const page = fakePage("https://www.amazon.com/");
    await assert.rejects(signInFromVault(page, { item: "John's Amazon" }), (err: unknown) => err instanceof VaultError && err.code === "bw_failed");
    assert.equal(page.expressions.length, 0, "nothing is typed from a copy that may be out of date");
  });
});

test("a move into Ask first is seen even when this computer's clock is ahead", async () => {
  await withFakeBw(async ({ files, statePath }) => {
    await setUp(files);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.clockAhead = true;
    state.pendingItems = [login("i-amazon-tyler", "Tyler's Amazon", "https://www.amazon.com", "tyler-pw", "f-ask")];
    await writeFile(statePath, JSON.stringify(state));
    const page = fakePage("https://www.amazon.com/");
    await assert.rejects(signInFromVault(page, { item: "Tyler's Amazon" }), (err: unknown) => err instanceof VaultError && err.code === "needs_confirmation");
    assert.equal(page.expressions.length, 0);
  });
});

test("setup that can't save the new session keeps the old connection", { skip: process.getuid?.() === 0 ? "root ignores file modes" : false }, async () => {
  await withFakeBw(async ({ home, files }) => {
    await setUp(files);
    const sessionFile = join(home, "vault", "session.key");
    await chmod(sessionFile, 0o444);
    try {
      await assert.rejects(setUp(files), (err: unknown) => err instanceof VaultError && err.code === "setup_failed");
      assert.equal((await vaultStatus()).state, "ready");
      assert.deepEqual((await readdir(join(home, "vault"))).filter(n => n.startsWith("bw") && n !== "bw"), [], "no spare data folder is left behind");
    } finally {
      await chmod(sessionFile, 0o600);
    }
  });
});

test("disconnect removes the saved API key even when bw is gone", async () => {
  await withFakeBw(async ({ home, files }) => {
    await setUp(files);
    const leftover = join(home, "vault", "bw.old-123");
    await mkdir(leftover);
    process.env.PORTPILOT_BW = join(home, "uninstalled-bw.js");
    await disconnectVault();
    for (const dir of [join(home, "vault", "bw"), leftover]) {
      assert.equal(await access(dir).then(() => true, () => false), false, `${dir} must be gone`);
    }
  });
});

test("disconnect signs out and forgets this computer", async () => {
  await withFakeBw(async ({ files, log }) => {
    await setUp(files);
    await disconnectVault();
    assert.equal((await vaultStatus()).state, "not_set_up");
    assert.ok((await log()).some(e => e.args[0] === "logout"));
  });
});

test("large vaults with non-ASCII names come through intact", async () => {
  // 3-byte characters, so 64 KB pipe chunks are bound to split one.
  const big = "’".repeat(200_000);
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    const items = await listVaultItems();
    assert.ok(items.some(i => i.name === big), "a name split across output chunks must not be corrupted");
  }, { items: [login("i-big", big, "https://example.com", "pw")] });
});

// ── listing, adding and locking ────────────────────────────────────────────

test("list shows names, sites and Ask first, never passwords or Ask first usernames", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    const items = await listVaultItems();
    assert.deepEqual(items.find(i => i.name === "Chase"), { name: "Chase", sites: ["secure.chase.com"], askFirst: true });
    assert.deepEqual(items.find(i => i.name === "John's Amazon"), { name: "John's Amazon", sites: ["www.amazon.com"], askFirst: false, username: "i-amazon-john@example.com" });
    const text = JSON.stringify(items);
    assert.ok(!text.includes(AMAZON_PW) && !text.includes(BANK_PW));
  });
});

test("add stores a login from files, through stdin, into a new folder if needed", async () => {
  await withFakeBw(async ({ home, files, log, statePath }) => {
    await setUp(files);
    const userFile = join(home, "u.txt");
    const passFile = join(home, "p.txt");
    await writeFile(userFile, "tyler@example.com\n");
    await writeFile(passFile, "new-secret-pw\n");
    const added = await addVaultItem({ name: "Tyler's Costco", url: "https://www.costco.com", folder: "Shopping", usernameFile: userFile, passwordFile: passFile });
    assert.deepEqual(added, { name: "Tyler's Costco", sites: ["www.costco.com"], askFirst: false, username: "tyler@example.com" });
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const stored = state.items.find((i: { name: string }) => i.name === "Tyler's Costco");
    assert.equal(stored.login.password, "new-secret-pw");
    assert.equal(stored.folderId, state.folders.find((f: { name: string }) => f.name === "Shopping").id);
    const argv = JSON.stringify((await log()).map(e => e.args));
    assert.ok(!argv.includes("new-secret-pw"));
  });
});

test("add refuses a name that already exists", async () => {
  await withFakeBw(async ({ home, files }) => {
    await setUp(files);
    const f = join(home, "x.txt");
    await writeFile(f, "x");
    await assert.rejects(addVaultItem({ name: "john's amazon", url: "https://amazon.com", usernameFile: f, passwordFile: f }), (err: unknown) => err instanceof VaultError && err.code === "duplicate_item");
  });
});

test("lock forgets this computer's session", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    await lockVault();
    assert.equal((await vaultStatus()).state, "locked");
    await assert.rejects(signInFromVault(fakePage("https://www.amazon.com/"), { item: "John's Amazon" }), (err: unknown) => err instanceof VaultError && err.code === "locked");
  });
});

// ── secure storage ─────────────────────────────────────────────────────────

test("file store round-trips and clears", async () => {
  await withTempHome(async (home) => {
    const store = fileSecretStore(join(home, "vault", "session.key"));
    assert.equal(await store.get(), undefined);
    await store.set("abc+/=");
    assert.equal(await store.get(), "abc+/=");
    await store.clear();
    assert.equal(await store.get(), undefined);
  });
});

test("Windows store encrypts with DPAPI", { skip: process.platform !== "win32" }, async () => {
  await withTempHome(async (home) => {
    const path = join(home, "vault", "session.dpapi");
    const store = dpapiSecretStore(path);
    await store.set("dpapi-session+/=");
    assert.ok(!(await readFile(path, "utf8")).includes("dpapi-session"), "stored bytes must be encrypted");
    assert.equal(await store.get(), "dpapi-session+/=");
    await store.clear();
    assert.equal(await store.get(), undefined);
  });
});

const SUPABASE_PW = "supabase-pw-789";
const supabase = (extra: Record<string, unknown> = {}) => ({
  ...login("i-supa-tyler", "Tyler's Supabase", "https://supabase.com", SUPABASE_PW, "f-ask"),
  login: { username: "i-supa-tyler@example.com", password: SUPABASE_PW, autofillOnPageLoad: false, uris: [{ uri: "https://supabase.com", match: null }] },
  notes: "keep me",
  favorite: true,
  fields: [{ name: "PIN", value: "4321", type: 1 }],
  ...extra,
});

test("a project is saved with the login, listed, and changes nothing else on it", async () => {
  await withFakeBw(async ({ statePath, log, files }) => {
    await setUp(files);
    const first = await linkVaultProject({ item: "tyler\u2019s supabase", project: " lash-booking " });
    assert.deepEqual(first.projects, ["lash-booking"]);
    await linkVaultProject({ item: "Tyler's Supabase", project: "address-tool" });
    const listed = (await listVaultItems()).find(i => i.name === "Tyler's Supabase");
    assert.deepEqual(listed, { name: "Tyler's Supabase", sites: ["supabase.com"], askFirst: true, projects: ["lash-booking", "address-tool"] });
    const saved = JSON.parse(await readFile(statePath, "utf8")).items.find((i: { id: string }) => i.id === "i-supa-tyler");
    assert.deepEqual(saved, supabase({ fields: [{ name: "PIN", value: "4321", type: 1 }, { name: "Projects", value: "lash-booking, address-tool", type: 0 }] }));
    const entries = await log();
    assertNoSecretsInArgv(entries);
    assert.ok(entries.every(e => !e.args.join(" ").includes(SUPABASE_PW)));
    assert.doesNotMatch(JSON.stringify([first, listed]), /supabase-pw|4321/);
  }, { items: [supabase()] });
});

test("adding a known project or removing an unknown one edits nothing", async () => {
  await withFakeBw(async ({ log, files }) => {
    await setUp(files);
    assert.deepEqual((await linkVaultProject({ item: "Tyler's Supabase", project: "Lash-Booking" })).projects, ["lash-booking"]);
    assert.deepEqual((await linkVaultProject({ item: "Tyler's Supabase", project: "other", remove: true })).projects, ["lash-booking"]);
    assert.ok((await log()).every(e => e.args[0] !== "edit"));
    assert.equal((await linkVaultProject({ item: "Tyler's Supabase", project: "LASH-booking", remove: true })).projects, undefined);
  }, { items: [supabase({ fields: [{ name: "projects", value: "lash-booking", type: 0 }] })] });
});

test("a project waits for another agent's change to finish before reading the login", async () => {
  await withFakeBw(async ({ home, log, files }) => {
    await setUp(files);
    const release = await acquireLock(join(home, "vault", "projects.lock"));
    const before = (await log()).length;
    const linking = linkVaultProject({ item: "Tyler's Supabase", project: "one" });
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.ok((await log()).slice(before).every(e => e.args[0] === "status"), "nothing is read or saved while another agent holds the lock");
    await release();
    assert.deepEqual((await linking).projects, ["one"]);
  }, { items: [supabase()] });
});

test("a crashed agent's lock doesn't block saving a project", async () => {
  await withFakeBw(async ({ home, files }) => {
    await setUp(files);
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(join(home, "vault", "projects.lock"), JSON.stringify({ pid: gone, acquiredAt: new Date().toISOString() }));
    const started = Date.now();
    assert.deepEqual((await linkVaultProject({ item: "Tyler's Supabase", project: "one" })).projects, ["one"]);
    assert.ok(Date.now() - started < 30_000);
  }, { items: [supabase()] });
});

test("a project added on another computer meanwhile is kept", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    assert.deepEqual((await linkVaultProject({ item: "Tyler's Supabase", project: "beta" })).projects, ["alpha", "from-laptop", "beta"]);
    assert.deepEqual((await listVaultItems())[0]!.projects, ["alpha", "from-laptop", "beta"]);
  }, {
    items: [supabase({ fields: [{ name: "Projects", value: "alpha", type: 0 }] })],
    changedBeforeGet: [supabase({ fields: [{ name: "Projects", value: "alpha, from-laptop", type: 0 }] })],
  });
});

test("sign-in says which projects the account has", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    const result = await signInFromVault(fakePage("https://supabase.com/dashboard/sign-in"), { item: "Tyler's Supabase", userConfirmed: true });
    assert.deepEqual(result.projects, ["lash-booking"]);
  }, { items: [supabase({ fields: [{ name: "Projects", value: "lash-booking", type: 0 }] })] });
});

test("a hidden Projects field is never read, and bad names are refused", async () => {
  await withFakeBw(async ({ files }) => {
    await setUp(files);
    assert.equal((await listVaultItems())[0]!.projects, undefined);
    for (const project of ["", "a,b", "a\nb", "x".repeat(101)]) {
      await assert.rejects(linkVaultProject({ item: "Tyler's Supabase", project }), (e: VaultError) => e.code === "bad_input");
    }
  }, { items: [supabase({ fields: [{ name: "Projects", value: "secret", type: 1 }] })] });
});

test("a project isn't saved over an out-of-date copy when Bitwarden can't be reached", async () => {
  await withFakeBw(async ({ statePath, log, files }) => {
    await setUp(files);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, syncError: "FetchError: getaddrinfo ENOTFOUND api.bitwarden.com" }));
    await assert.rejects(linkVaultProject({ item: "Tyler's Supabase", project: "lash-booking" }), (e: VaultError) => e.code === "offline");
    assert.ok((await log()).every(e => e.args[0] !== "edit"));
  }, { items: [supabase()] });
});
