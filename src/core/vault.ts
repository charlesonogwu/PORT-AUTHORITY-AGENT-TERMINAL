import { access, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { VaultError, bwDataDir, bwEncode, bwFailure, parseBwJson, resolveBw, runBw, vaultDir, withBwLock, withVaultLock } from "./bitwarden-cli.js";
import { BidiError } from "./bidi.js";
import { CdpError, PAGE_CHANGED_MESSAGE } from "./cdp.js";
import { LockError, renameWithRetry } from "./lockfile.js";
import { type LoginFillInput, loginFillExpr } from "./pagejs.js";
import { PageControlError, type PageTab, pickTab } from "./pagecontrol.js";
import { SecretStoreError, defaultSecretStore, type SecretStoreKind } from "./secure-store.js";
import { type VaultField, changeProjects, checkProjectName, projectsOf, withProjects } from "./vault-projects.js";
import {
  type VaultFolder,
  type VaultItem,
  allowedHostsFor,
  loginRulesFor,
  needsConfirmation,
  normalizeItemName,
  selectVaultItem,
  urlAllowed,
} from "./vault-match.js";

/**
 * Vault sign-in: logins live in Bitwarden, and PortPilot types them into a
 * lane's browser so the agent never sees the password.
 *
 * Each computer is connected once with `setupVault`. That logs in with the
 * account's API key, unlocks with the master password, and keeps the
 * resulting device session key in this computer's secure store, so the vault
 * reopens by itself after a restart. Setup signs in to a fresh Bitwarden
 * data folder and swaps it in only once that worked, so a typo or an outage
 * never disconnects a computer that was working. PortPilot never stores the master
 * password. The Bitwarden CLI itself keeps the API key in its data file
 * (~/.portpilot/vault/bw/data.json, readable by this user) because it needs
 * it to renew its sign-in; `disconnectVault` logs out and removes it.
 */

export { VaultError } from "./bitwarden-cli.js";
export type { VaultErrorCode } from "./bitwarden-cli.js";

/** PortPilot's own errors, whose messages are written for the reader. */
const KNOWN_ERRORS = [VaultError, SecretStoreError, PageControlError, CdpError, BidiError, LockError];

/** What to tell the caller when a vault request fails: our own errors as they are, one fixed sentence for anything else. */
export function vaultErrorText(err: unknown): string {
  return KNOWN_ERRORS.some(known => err instanceof known)
    ? (err as Error).message
    : "the vault request failed unexpectedly; check `portpilot vault status`, then try again";
}

/** Pull new logins from Bitwarden at most this often, unless a name isn't found. */
const SYNC_MAX_AGE_MS = 10 * 60_000;
const SESSION_FORMAT = /^[A-Za-z0-9+/=]+$/;
const BW_TYPE_LOGIN = 1;

export type VaultState = "not_set_up" | "locked" | "ready";

export interface VaultStatus {
  bwInstalled: boolean;
  state: VaultState;
  store: SecretStoreKind;
  email?: string;
  lastSync?: string;
  /** Why the Bitwarden CLI can't be used, when it is found but unusable. */
  problem?: string;
}

/** What an agent may know about a saved login. */
export interface VaultEntry {
  name: string;
  sites: string[];
  askFirst: boolean;
  /** Left out for Ask first logins. */
  username?: string;
  /** Projects this account is used for; left out when none are saved. */
  projects?: string[];
}

/** The two page abilities sign-in needs; PageController provides both. */
export interface FillTarget {
  tabs(): Promise<PageTab[]>;
  evalIsolatedJson(expression: string, tabId?: string): Promise<unknown>;
}

interface FullItem extends VaultItem {
  type: number;
  username: string;
  password: string;
  projects: string[];
}

interface BwItem {
  id: string;
  name: string;
  type: number;
  folderId: string | null;
  /** 1 when the login asks for the master password again before use. */
  reprompt?: number;
  fields?: VaultField[] | null;
  login?: { username?: string | null; password?: string | null; uris?: Array<{ uri?: string | null; match?: number | null }> | null } | null;
}

const store = () => defaultSecretStore(vaultDir());
const statePath = () => join(vaultDir(), "state.json");

async function readSecretFile(path: string, label: string, trimAll: boolean): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new VaultError("bad_input", `could not read the ${label} file`);
  }
  // Keep a password's own spaces; drop only the line break an editor or `echo` adds.
  const value = trimAll ? text.trim() : text.replace(/\r?\n$/, "");
  if (!value) throw new VaultError("bad_input", `the ${label} file is empty`);
  return value;
}

async function bwStatus(session?: string): Promise<{ status: string; userEmail?: string; lastSync?: string | null }> {
  const r = await runBw({ args: ["status"], ...(session ? { session } : {}) });
  if (r.code !== 0) throw bwFailure("checking the vault", r);
  return parseBwJson(r.stdout);
}

async function lastSyncAt(): Promise<number> {
  try {
    const state = JSON.parse(await readFile(statePath(), "utf8")) as { lastSyncAt?: number };
    return typeof state.lastSyncAt === "number" ? state.lastSyncAt : 0;
  } catch {
    return 0;
  }
}

interface Freshness {
  stale?: true;
  lastSync?: string;
}

/**
 * Sync, but if Bitwarden can't be reached, carry on with the last synced copy
 * and say so. Any other failure (a revoked key, a broken CLI) stops here:
 * the local copy may be out of date in ways that matter, such as a login
 * moved into Ask first on another device.
 */
async function syncIfReachable(session: string, force: boolean): Promise<Freshness> {
  try {
    await sync(session, force);
    return {};
  } catch (err) {
    if (!(err instanceof VaultError) || err.code !== "offline") throw err;
    const last = await lastSyncAt();
    return { stale: true, ...(last ? { lastSync: new Date(last).toISOString() } : {}) };
  }
}

async function sync(session: string, force: boolean): Promise<void> {
  if (!force && Date.now() - (await lastSyncAt()) < SYNC_MAX_AGE_MS) return;
  // Without --force, bw compares the server's revision date with this computer's clock. If the
  // clock runs ahead, it skips real changes, such as a move into Ask first, and reports success.
  const r = await runBw({ args: ["sync", "--force"], session });
  if (r.code !== 0) throw bwFailure("syncing the vault", r);
  await writeFile(statePath(), JSON.stringify({ lastSyncAt: Date.now() }), { mode: 0o600 });
}

/** The stored session for this computer, or the reason there isn't a usable one. */
async function requireSession(): Promise<string> {
  if (!(await resolveBw())) throw new VaultError("bw_missing", "the Bitwarden CLI isn't installed on this computer; install it with: npm install -g @bitwarden/cli");
  const session = await store().get();
  const status = await bwStatus(session);
  if (status.status === "unauthenticated") throw new VaultError("not_set_up", "this computer isn't connected to the vault yet; run portpilot vault setup");
  if (!session || status.status !== "unlocked") throw new VaultError("locked", "this computer's vault is locked; run portpilot vault setup to unlock it again");
  return session;
}

function toFullItem(raw: BwItem): FullItem {
  const uris = (raw.login?.uris ?? []).filter(u => typeof u.uri === "string").map(u => ({ uri: u.uri as string, match: u.match ?? null }));
  return {
    id: raw.id,
    name: raw.name,
    type: raw.type,
    folderId: raw.folderId ?? null,
    reprompt: raw.reprompt === 1,
    uris,
    username: raw.login?.username ?? "",
    password: raw.login?.password ?? "",
    projects: projectsOf(raw.fields),
  };
}

async function loadItems(session: string): Promise<FullItem[]> {
  const r = await runBw({ args: ["list", "items"], session });
  if (r.code !== 0) throw bwFailure("reading the vault", r);
  return parseBwJson<BwItem[]>(r.stdout).map(toFullItem);
}

async function loadFolders(session: string): Promise<VaultFolder[]> {
  const r = await runBw({ args: ["list", "folders"], session });
  if (r.code !== 0) throw bwFailure("reading vault folders", r);
  return parseBwJson<VaultFolder[]>(r.stdout).filter(f => f.id);
}

function toEntry(item: FullItem, folders: VaultFolder[]): VaultEntry {
  const askFirst = needsConfirmation(item, folders);
  return {
    name: item.name,
    sites: allowedHostsFor(item),
    askFirst,
    ...(!askFirst && item.username ? { username: item.username } : {}),
    ...(item.projects.length > 0 ? { projects: item.projects } : {}),
  };
}

export async function vaultStatus(): Promise<VaultStatus> {
  const kind = store().kind;
  try {
    if (!(await resolveBw())) return { bwInstalled: false, state: "not_set_up", store: kind };
  } catch (err) {
    if (err instanceof VaultError && err.code === "bw_missing") return { bwInstalled: false, state: "not_set_up", store: kind, problem: err.message };
    throw err;
  }
  const session = await store().get();
  const status = await bwStatus(session);
  const state: VaultState = status.status === "unauthenticated" ? "not_set_up" : session && status.status === "unlocked" ? "ready" : "locked";
  const last = await lastSyncAt();
  return {
    bwInstalled: true,
    state,
    store: kind,
    ...(status.userEmail ? { email: status.userEmail } : {}),
    ...(last ? { lastSync: new Date(last).toISOString() } : {}),
  };
}

export interface SetupInput {
  masterPasswordFile: string;
  clientIdFile: string;
  clientSecretFile: string;
  /** Only for a self-hosted or EU server; omit for bitwarden.com. */
  serverUrl?: string;
}

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** Put a freshly signed-in data folder and its session in place of the live ones. If either can't be saved, both live ones stay. */
async function switchTo(fresh: string, session: string): Promise<void> {
  const live = bwDataDir();
  const old = `${live}.old-${process.pid}`;
  await withBwLock(async () => {
    await rm(old, { recursive: true, force: true });
    const hadLive = await pathExists(live);
    // An unreadable old session can't be put back, but it shouldn't block a new setup either.
    const oldSession = await store().get().catch(() => undefined);
    if (hadLive) await renameWithRetry(live, old);
    try {
      await renameWithRetry(fresh, live);
      await store().set(session);
    } catch (err) {
      await rm(live, { recursive: true, force: true }).catch(() => undefined);
      if (hadLive) await renameWithRetry(old, live).catch(() => undefined);
      if (oldSession) await store().set(oldSession).catch(() => undefined);
      const reason = err instanceof Error ? err.message : String(err);
      throw new VaultError("setup_failed", `couldn't save the new sign-in on this computer, so nothing was changed: ${reason}`);
    }
  });
  await rm(old, { recursive: true, force: true }).catch(() => undefined);
}

function setupFailure(step: string, result: { stdout: string; stderr: string; code: number }, rejected: string): VaultError {
  const failure = bwFailure(step, result);
  return failure.code === "offline"
    ? new VaultError("setup_failed", `Bitwarden couldn't be reached, so nothing changed on this computer; check the internet connection and try again`)
    : new VaultError("setup_failed", rejected);
}

/** Connect this computer to the vault. The files are read once and nothing in them is kept. */
export async function setupVault(input: SetupInput): Promise<VaultStatus> {
  return connectVault({
    masterPassword: await readSecretFile(input.masterPasswordFile, "master password", false),
    clientId: await readSecretFile(input.clientIdFile, "API key client_id", true),
    clientSecret: await readSecretFile(input.clientSecretFile, "API key client_secret", true),
    ...(input.serverUrl ? { serverUrl: input.serverUrl } : {}),
  });
}

export interface SetupSecrets {
  masterPassword: string;
  clientId: string;
  clientSecret: string;
  serverUrl?: string;
}

/** Connect this computer with secrets already in memory, such as from a hidden terminal prompt. Nothing is kept but the session. */
export async function connectVault(input: SetupSecrets): Promise<VaultStatus> {
  const master = input.masterPassword;
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  if (!master || !clientId || !clientSecret) throw new VaultError("bad_input", "setup needs the master password, client_id and client_secret");
  if (!(await resolveBw())) throw new VaultError("bw_missing", "the Bitwarden CLI isn't installed on this computer; install it with: npm install -g @bitwarden/cli");
  // A fresh data folder starts on bitwarden.com with nobody signed in, so a new
  // API key, another account, or dropping --server all take effect.
  const fresh = join(vaultDir(), `bw-setup-${process.pid}-${Date.now().toString(36)}`);
  let session: string;
  try {
    await mkdir(fresh, { recursive: true, mode: 0o700 });
    if (input.serverUrl) {
      const c = await runBw({ args: ["config", "server", input.serverUrl], dataDir: fresh });
      if (c.code !== 0) throw new VaultError("setup_failed", "Bitwarden didn't accept that server address");
    }
    const login = await runBw({ args: ["login", "--apikey"], env: { BW_CLIENTID: clientId, BW_CLIENTSECRET: clientSecret }, dataDir: fresh });
    if (login.code !== 0) throw setupFailure("signing in", login, "Bitwarden rejected the API key; copy client_id and client_secret again from Settings > Security > Keys");
    const unlock = await runBw({ args: ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], env: { BW_PASSWORD: master }, dataDir: fresh });
    session = unlock.stdout.trim();
    if (unlock.code !== 0 || !SESSION_FORMAT.test(session)) throw setupFailure("unlocking", unlock, "Bitwarden rejected the master password");
    await switchTo(fresh, session);
  } finally {
    await rm(fresh, { recursive: true, force: true }).catch(() => undefined);
  }
  await sync(session, true);
  return vaultStatus();
}

export async function listVaultItems(): Promise<VaultEntry[]> {
  const session = await requireSession();
  await syncIfReachable(session, false);
  const [items, folders] = [await loadItems(session), await loadFolders(session)];
  return items.filter(i => i.type === BW_TYPE_LOGIN).map(i => toEntry(i, folders)).sort((a, b) => a.name.localeCompare(b.name));
}

export interface SignInInput {
  item: string;
  tab?: string;
  /** Required for Ask first logins: the user said yes to this sign-in. */
  userConfirmed?: boolean;
  usernameSelector?: string;
  passwordSelector?: string;
}

async function findItem(session: string, name: string): Promise<FullItem> {
  const selection = selectVaultItem(await loadItems(session), name);
  if (selection.kind === "none") {
    throw new VaultError("item_not_found", `no vault login is named "${name}"`, { similar: selection.similar });
  }
  if (selection.kind === "many") {
    throw new VaultError("ambiguous_item", `${selection.items.length} vault logins are named "${name}"; rename them in Bitwarden so each name is unique`, {
      sites: selection.items.map(i => allowedHostsFor(i)),
    });
  }
  return selection.item;
}

const PAGE_CODES = new Set(["site_mismatch", "no_login_fields", "selector_not_found", "not_a_password_field", "field_not_usable", "ambiguous_username_field"]);

/** Type a saved login into the page. Returns which fields were filled; never a secret. */
export interface SignInResult {
  item: string;
  site: string;
  filled: string[];
  /** Projects this account is used for; left out when none are saved. */
  projects?: string[];
  /** Set when Bitwarden could not be reached and the last synced copy was used. */
  stale?: true;
  lastSync?: string;
}

/** Run the fill in the page. Whatever goes wrong there is reported in fixed words. */
async function typeLogin(page: FillTarget, input: LoginFillInput, tabId: string): Promise<unknown> {
  try {
    return await page.evalIsolatedJson(loginFillExpr(input), tabId);
  } catch (err) {
    if (err instanceof CdpError && err.message === PAGE_CHANGED_MESSAGE) throw err;
    throw new VaultError("page_failed", "the browser couldn't finish typing the login; check what the page shows and any selectors you passed, then try again");
  }
}

export async function signInFromVault(page: FillTarget, input: SignInInput): Promise<SignInResult> {
  const session = await requireSession();
  // Always sync first: the login may be new, or just moved into Ask first on another device.
  const freshness = await syncIfReachable(session, true);
  const item = await findItem(session, input.item);
  if (item.type !== BW_TYPE_LOGIN) throw new VaultError("not_a_login", `"${item.name}" isn't a login item`);
  const rules = loginRulesFor(item);
  const hosts = allowedHostsFor(item);
  if (rules.length === 0) throw new VaultError("no_site", `"${item.name}" has no website PortPilot can use; add one in Bitwarden (regex and "never" match settings are not used)`);
  if (needsConfirmation(item, await loadFolders(session)) && input.userConfirmed !== true) {
    throw new VaultError("needs_confirmation", `"${item.name}" needs the user's yes (it is in the Ask first folder, or asks for the master password again); ask the user, then retry with userConfirmed`);
  }
  const tab = pickTab(await page.tabs(), input.tab);
  if (!urlAllowed(tab.url, rules)) {
    let site = tab.url;
    try { site = new URL(tab.url).host; } catch { /* keep the raw text */ }
    throw new VaultError("site_mismatch", `the tab is on ${site}, but "${item.name}" is saved for ${hosts.join(", ")}`, { site, allowed: hosts });
  }
  const result = (await typeLogin(page, {
    rules,
    username: item.username,
    password: item.password,
    ...(input.usernameSelector ? { usernameSelector: input.usernameSelector } : {}),
    ...(input.passwordSelector ? { passwordSelector: input.passwordSelector } : {}),
  }, tab.id)) as { ok?: boolean; filled?: string[]; code?: string; site?: string; field?: string };
  if (result?.ok !== true) {
    const code = PAGE_CODES.has(String(result?.code)) ? (result.code as "site_mismatch") : "no_login_fields";
    const why: Record<string, string> = {
      site_mismatch: `the page moved to ${result?.site ?? "another site"} before typing; nothing was filled`,
      no_login_fields: "no visible username or password field on this page; pass usernameSelector/passwordSelector if the form is unusual",
      selector_not_found: `the ${result?.field ?? "given"} selector matched nothing`,
      not_a_password_field: "the password field isn't an <input type=\"password\">, or stopped being one when it got the focus",
      field_not_usable: `the ${result?.field ?? "given"} selector must point at a visible, editable text field`,
      ambiguous_username_field: "more than one field could be the username; pass usernameSelector",
    };
    throw new VaultError(code, why[code]!);
  }
  return { item: item.name, site: new URL(tab.url).hostname, filled: result.filled ?? [], ...(item.projects.length > 0 ? { projects: item.projects } : {}), ...freshness };
}

export interface AddItemInput {
  name: string;
  url: string;
  folder?: string;
  usernameFile: string;
  passwordFile: string;
}

async function folderIdFor(session: string, name: string): Promise<string> {
  const found = (await loadFolders(session)).find(f => normalizeItemName(f.name) === normalizeItemName(name));
  if (found) return found.id;
  const r = await runBw({ args: ["create", "folder"], session, input: bwEncode({ name: name.trim() }) });
  if (r.code !== 0) throw bwFailure("creating the folder", r);
  return parseBwJson<VaultFolder>(r.stdout).id;
}

/** Save a new login. Username and password come from files and reach bw only on stdin. */
export async function addVaultItem(input: AddItemInput): Promise<VaultEntry> {
  const name = input.name.trim();
  if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new VaultError("bad_input", "give the login a name of 1-100 characters, like \"John's Amazon\"");
  if (allowedHostsFor({ id: "", name, folderId: null, uris: [{ uri: input.url, match: null }] }).length === 0) {
    throw new VaultError("bad_input", "give the website as an http(s) address or domain, like https://www.amazon.com");
  }
  const username = await readSecretFile(input.usernameFile, "username", true);
  const password = await readSecretFile(input.passwordFile, "password", false);
  const session = await requireSession();
  await sync(session, true);
  const existing = await loadItems(session);
  if (existing.some(i => normalizeItemName(i.name) === normalizeItemName(name))) {
    throw new VaultError("duplicate_item", `a vault login named "${name}" already exists; pick another name or change it in Bitwarden`);
  }
  const folderId = input.folder?.trim() ? await folderIdFor(session, input.folder) : null;
  const r = await runBw({
    args: ["create", "item"],
    session,
    input: bwEncode({
      type: BW_TYPE_LOGIN,
      name,
      folderId,
      organizationId: null,
      collectionIds: null,
      notes: null,
      favorite: false,
      reprompt: 0,
      fields: [],
      login: { username, password, totp: null, uris: [{ uri: input.url.trim(), match: null }] },
    }),
  });
  if (r.code !== 0) throw bwFailure("saving the login", r);
  const created = toFullItem(parseBwJson<BwItem>(r.stdout));
  await sync(session, true);
  return toEntry(created, await loadFolders(session));
}

export interface LinkProjectInput {
  item: string;
  project: string;
  /** Take the project off the list instead of adding it. */
  remove?: boolean;
}

/** Add a project to, or remove one from, the list saved with a login. Nothing else on the login changes. */
export async function linkVaultProject(input: LinkProjectInput): Promise<VaultEntry> {
  const project = checkProjectName(input.project);
  const session = await requireSession();
  // One change at a time on this computer, so two agents can't overwrite each other's project.
  return withVaultLock("projects.lock", async () => {
    // Edit the newest copy only: saving over an old one could undo a change made elsewhere.
    await sync(session, true);
    const { id, name, type } = await findItem(session, input.item);
    if (type !== BW_TYPE_LOGIN) throw new VaultError("not_a_login", `"${name}" isn't a login item`);
    const folders = await loadFolders(session);
    const current = await runBw({ args: ["get", "item", id], session });
    if (current.code !== 0) throw bwFailure("reading the login", current);
    // Work from this copy, not findItem's: another agent's sign-in may have synced a newer one in between.
    const { login, ...raw } = parseBwJson<BwItem>(current.stdout);
    const item = toFullItem({ ...raw, login });
    const projects = changeProjects(item.projects, project, input.remove === true);
    if (projects === item.projects) return toEntry(item, folders);
    // Leaving the login part out makes bw keep it exactly as it is, including settings its export doesn't show.
    const r = await runBw({ args: ["edit", "item", id], session, input: bwEncode({ ...raw, fields: withProjects(raw.fields, projects) }) });
    if (r.code !== 0) throw bwFailure("saving the project", r);
    return toEntry({ ...item, projects }, folders);
  });
}

/**
 * Disconnect this computer: forget the session, and delete Bitwarden's data
 * folder, which holds the saved API key. Deleting it is what counts, so this
 * works even if the Bitwarden CLI has been uninstalled or can't sign out.
 */
export async function disconnectVault(): Promise<void> {
  await store().clear();
  await runBw({ args: ["logout"] }).catch(() => undefined);
  const live = basename(bwDataDir());
  await withBwLock(async () => {
    // Also any copy an interrupted setup left behind.
    const names = (await readdir(vaultDir())).filter(n => n === live || n.startsWith(`${live}.old-`) || n.startsWith("bw-setup-"));
    for (const name of names) await rm(join(vaultDir(), name), { recursive: true, force: true, maxRetries: 5 });
  });
  await writeFile(statePath(), "{}", { mode: 0o600 }).catch(() => undefined);
}

/** Forget this computer's session so it stays locked until setup runs again. */
export async function lockVault(): Promise<void> {
  const session = await store().get();
  await store().clear();
  if (session && (await resolveBw())) await runBw({ args: ["lock"], session }).catch(() => undefined);
}
