/**
 * A stand-in for the Bitwarden CLI, used by tests/vault.test.ts.
 *
 * State lives in the JSON file named by FAKE_BW_STATE. Every call is appended
 * to FAKE_BW_STATE + ".log" with its arguments, stdin and which secret
 * environment variables were set, so tests can prove secrets never reach argv.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

interface FakeItem {
  id: string;
  name: string;
  type: number;
  folderId: string | null;
  login?: { username?: string | null; password?: string | null; uris?: Array<{ uri: string; match: number | null }> };
}

interface FakeState {
  status: "unauthenticated" | "locked" | "unlocked";
  email: string;
  masterPassword: string;
  clientId: string;
  clientSecret: string;
  session: string | null;
  items: FakeItem[];
  /** Items that only appear after `bw sync`, as if added on another device. */
  pendingItems?: FakeItem[];
  folders: Array<{ id: string; name: string }>;
  syncCount: number;
}

const statePath = process.env.FAKE_BW_STATE!;
const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeState;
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

function save(): void { writeFileSync(statePath, JSON.stringify(state)); }
function out(value: unknown): never {
  process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
  process.exit(0);
}
function fail(message: string): never {
  process.stderr.write(message);
  process.exit(1);
}
function unlocked(): boolean {
  return state.status !== "unauthenticated" && state.session !== null && process.env.BW_SESSION === state.session;
}
function requireUnlocked(): void {
  if (state.status === "unauthenticated") fail("You are not logged in.");
  if (!unlocked()) fail("Vault is locked.");
}

const [command, sub] = args;
switch (command) {
  case "status":
    out({ serverUrl: null, lastSync: null, userEmail: state.status === "unauthenticated" ? undefined : state.email, status: state.status === "unauthenticated" ? "unauthenticated" : unlocked() ? "unlocked" : "locked" });
    break;
  case "login":
    if (!args.includes("--apikey")) fail("only --apikey login is faked");
    if (process.env.BW_CLIENTID !== state.clientId || process.env.BW_CLIENTSECRET !== state.clientSecret) fail("client_id or client_secret is incorrect. Try again.");
    state.status = "locked";
    save();
    out("You are logged in!");
    break;
  case "unlock": {
    if (state.status === "unauthenticated") fail("You are not logged in.");
    if (!args.includes("--passwordenv") || process.env.BW_PASSWORD !== state.masterPassword) fail("Invalid master password.");
    state.session = `sess${Date.now().toString(36)}+/=`;
    state.status = "unlocked";
    save();
    out(state.session);
    break;
  }
  case "logout":
    if (state.status === "unauthenticated") fail("You are not logged in.");
    state.status = "unauthenticated";
    state.session = null;
    save();
    out("You have logged out.");
    break;
  case "lock":
    state.session = null;
    state.status = "locked";
    save();
    out("Your vault is locked.");
    break;
  case "sync":
    requireUnlocked();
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
