/**
 * A stand-in for the Bitwarden CLI, used by tests/vault.test.ts.
 *
 * The account's vault lives in the JSON file named by FAKE_BW_STATE. This
 * computer's sign-in (logged in or not, session, server) lives in the data
 * folder named by BITWARDENCLI_APPDATA_DIR, as with the real CLI, so moving
 * that folder moves the sign-in. Every call is appended
 * to FAKE_BW_STATE + ".log" with its arguments, stdin and which secret
 * environment variables were set, so tests can prove secrets never reach argv.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface FakeItem {
  id: string;
  name: string;
  type: number;
  folderId: string | null;
  fields?: Array<{ name: string | null; value: string | null; type: number }> | null;
  login?: { username?: string | null; password?: string | null; autofillOnPageLoad?: boolean; uris?: Array<{ uri: string; match: number | null }> };
}

interface FakeState {
  email: string;
  masterPassword: string;
  clientId: string;
  clientSecret: string;
  items: FakeItem[];
  /** Items that only appear after `bw sync`, as if added on another device. */
  pendingItems?: FakeItem[];
  /** Items another agent's sync brings in just before the next `bw get`. */
  changedBeforeGet?: FakeItem[];
  folders: Array<{ id: string; name: string }>;
  syncCount: number;
  /** When set, `bw sync` fails with this message, like an outage or a revoked key. */
  syncError?: string;
  /** This computer's clock runs ahead, so a plain `bw sync` wrongly decides nothing changed and still reports success. */
  clockAhead?: boolean;
  /** Commands ("list items") that print this text and succeed, instead of their normal output. */
  rawOutput?: Record<string, string>;
  /** Commands that print this text on stderr and fail. */
  rawError?: Record<string, string>;
}

interface FakeAccount {
  status: "unauthenticated" | "locked" | "unlocked";
  session: string | null;
  server: string | null;
}

const statePath = process.env.FAKE_BW_STATE!;
const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeState;
const appDir = process.env.BITWARDENCLI_APPDATA_DIR!;
mkdirSync(appDir, { recursive: true });
const accountPath = join(appDir, "fake-login.json");
const account: FakeAccount = existsSync(accountPath)
  ? JSON.parse(readFileSync(accountPath, "utf8")) as FakeAccount
  : { status: "unauthenticated", session: null, server: null };
const args = process.argv.slice(2);
const stdin = (() => {
  try { return process.stdin.isTTY ? "" : readFileSync(0, "utf8"); } catch { return ""; }
})();

appendFileSync(`${statePath}.log`, JSON.stringify({
  args,
  stdin,
  env: {
    BW_SESSION: process.env.BW_SESSION ?? null,
    BW_PASSWORD: process.env.BW_PASSWORD ?? null,
    BW_CLIENTID: process.env.BW_CLIENTID ?? null,
    BW_CLIENTSECRET: process.env.BW_CLIENTSECRET ?? null,
    BW_NOINTERACTION: process.env.BW_NOINTERACTION ?? null,
    BITWARDENCLI_APPDATA_DIR: process.env.BITWARDENCLI_APPDATA_DIR ?? null,
  },
}) + "\n");

function save(): void {
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(accountPath, JSON.stringify(account));
}
// Written synchronously: pipes are asynchronous on Linux and macOS, so exiting right after
// process.stdout.write cuts off long output. The real CLI flushes before it exits.
function out(value: unknown): never {
  writeFileSync(1, typeof value === "string" ? value : JSON.stringify(value));
  process.exit(0);
}
function fail(message: string): never {
  writeFileSync(2, message);
  process.exit(1);
}
function unlocked(): boolean {
  return account.status !== "unauthenticated" && account.session !== null && process.env.BW_SESSION === account.session;
}
function requireUnlocked(): void {
  if (account.status === "unauthenticated") fail("You are not logged in.");
  if (!unlocked()) fail("Vault is locked.");
}

const [command, sub] = args;
for (const name of [command ?? "", `${command} ${sub}`]) {
  if (state.rawError?.[name] !== undefined) fail(state.rawError[name]);
  if (state.rawOutput?.[name] !== undefined) out(state.rawOutput[name]);
}
switch (command) {
  case "status":
    out({ serverUrl: account.server, lastSync: null, userEmail: account.status === "unauthenticated" ? undefined : state.email, status: account.status === "unauthenticated" ? "unauthenticated" : unlocked() ? "unlocked" : "locked" });
    break;
  case "config":
    if (sub !== "server" || !args[2]) fail("only config server <url> is faked");
    if (account.status !== "unauthenticated") fail("Logout required before server config update.");
    account.server = args[2];
    save();
    out("Saved setting `config`.");
    break;
  case "login":
    if (!args.includes("--apikey")) fail("only --apikey login is faked");
    if (process.env.BW_CLIENTID !== state.clientId || process.env.BW_CLIENTSECRET !== state.clientSecret) fail("client_id or client_secret is incorrect. Try again.");
    account.status = "locked";
    save();
    out("You are logged in!");
    break;
  case "unlock": {
    if (account.status === "unauthenticated") fail("You are not logged in.");
    if (!args.includes("--passwordenv") || process.env.BW_PASSWORD !== state.masterPassword) fail("Invalid master password.");
    account.session = `sess${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}+/=`;
    account.status = "unlocked";
    save();
    out(account.session);
    break;
  }
  case "logout":
    if (account.status === "unauthenticated") fail("You are not logged in.");
    account.status = "unauthenticated";
    account.session = null;
    save();
    out("You have logged out.");
    break;
  case "lock":
    account.session = null;
    account.status = "locked";
    save();
    out("Your vault is locked.");
    break;
  case "sync":
    requireUnlocked();
    if (state.syncError) fail(state.syncError);
    if (state.clockAhead && !args.includes("--force")) out("Syncing complete.");
    state.syncCount += 1;
    for (const pending of state.pendingItems ?? []) {
      // An item edited elsewhere replaces the local copy; a new one is added.
      state.items = [...state.items.filter(it => it.id !== pending.id), pending];
    }
    state.pendingItems = [];
    save();
    out("Syncing complete.");
    break;
  case "list":
    requireUnlocked();
    if (sub === "folders") out(state.folders);
    if (sub === "items") {
      const i = args.indexOf("--search");
      const q = i >= 0 ? String(args[i + 1]).toLowerCase() : "";
      out(state.items.filter(it => it.name.toLowerCase().includes(q)));
    }
    fail(`unknown list ${sub}`);
    break;
  case "get": {
    requireUnlocked();
    for (const changed of state.changedBeforeGet ?? []) state.items = state.items.map(it => (it.id === changed.id ? changed : it));
    delete state.changedBeforeGet;
    save();
    const found = sub === "item" ? state.items.find(it => it.id === args[2]) : undefined;
    if (!found) fail("Not found.");
    // The real CLI's export leaves this setting out.
    const { autofillOnPageLoad: _hidden, ...login } = found!.login ?? {};
    out({ ...found, login });
    break;
  }
  case "edit": {
    requireUnlocked();
    const at = sub === "item" ? state.items.findIndex(it => it.id === args[2]) : -1;
    if (at < 0) fail("Not found.");
    const sent = JSON.parse(Buffer.from(stdin.trim(), "base64").toString("utf8")) as FakeItem;
    // Like the real CLI: a login that is sent replaces the saved one whole; one left out is kept.
    const edited: FakeItem = { ...sent, id: args[2]!, login: sent.login ?? state.items[at]!.login };
    state.items[at] = edited;
    save();
    out(edited);
    break;
  }
  case "create": {
    requireUnlocked();
    const raw = args[2] ?? stdin.trim();
    const obj = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    if (sub === "folder") {
      const folder = { id: `f-${state.folders.length + 1}`, name: obj.name };
      state.folders.push(folder);
      save();
      out(folder);
    }
    if (sub === "item") {
      const created = { ...obj, id: `i-${state.items.length + 1}` };
      state.items.push(created);
      save();
      out(created);
    }
    fail(`unknown create ${sub}`);
    break;
  }
  default:
    fail(`unknown command ${command}`);
}
