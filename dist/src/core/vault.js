import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { VaultError, bwEncode, bwFailure, parseBwJson, resolveBw, runBw, vaultDir } from "./bitwarden-cli.js";
import { loginFillExpr } from "./pagejs.js";
import { pickTab } from "./pagecontrol.js";
import { defaultSecretStore } from "./secure-store.js";
import { allowedHostsFor, loginRulesFor, needsConfirmation, normalizeItemName, selectVaultItem, urlAllowed, } from "./vault-match.js";
/**
 * Vault sign-in: logins live in Bitwarden, and PortPilot types them into a
 * lane's browser so the agent never sees the password.
 *
 * Each computer is connected once with `setupVault`. That logs in with the
 * account's API key, unlocks with the master password, and keeps the
 * resulting device session key in this computer's secure store, so the vault
 * reopens by itself after a restart. PortPilot never stores the master
 * password. The Bitwarden CLI itself keeps the API key in its data file
 * (~/.portpilot/vault/bw/data.json, readable by this user) because it needs
 * it to renew its sign-in; `disconnectVault` logs out and removes it.
 */
export { VaultError } from "./bitwarden-cli.js";
/** Pull new logins from Bitwarden at most this often, unless a name isn't found. */
const SYNC_MAX_AGE_MS = 10 * 60_000;
const SESSION_FORMAT = /^[A-Za-z0-9+/=]+$/;
const BW_TYPE_LOGIN = 1;
const store = () => defaultSecretStore(vaultDir());
const statePath = () => join(vaultDir(), "state.json");
async function readSecretFile(path, label, trimAll) {
    let text;
    try {
        text = await readFile(path, "utf8");
    }
    catch {
        throw new VaultError("bad_input", `could not read the ${label} file`);
    }
    // Keep a password's own spaces; drop only the line break an editor or `echo` adds.
    const value = trimAll ? text.trim() : text.replace(/\r?\n$/, "");
    if (!value)
        throw new VaultError("bad_input", `the ${label} file is empty`);
    return value;
}
async function bwStatus(session) {
    const r = await runBw({ args: ["status"], ...(session ? { session } : {}) });
    if (r.code !== 0)
        throw bwFailure("checking the vault", r);
    return parseBwJson(r.stdout);
}
async function lastSyncAt() {
    try {
        const state = JSON.parse(await readFile(statePath(), "utf8"));
        return typeof state.lastSyncAt === "number" ? state.lastSyncAt : 0;
    }
    catch {
        return 0;
    }
}
/** Sync, but carry on with the last copy if Bitwarden can't be reached. */
async function syncIfReachable(session) {
    try {
        await sync(session, true);
    }
    catch (err) {
        if (err instanceof VaultError && (err.code === "not_set_up" || err.code === "locked"))
            throw err;
    }
}
async function sync(session, force) {
    if (!force && Date.now() - (await lastSyncAt()) < SYNC_MAX_AGE_MS)
        return;
    const r = await runBw({ args: ["sync"], session });
    if (r.code !== 0)
        throw bwFailure("syncing the vault", r);
    await writeFile(statePath(), JSON.stringify({ lastSyncAt: Date.now() }), { mode: 0o600 });
}
/** The stored session for this computer, or the reason there isn't a usable one. */
async function requireSession() {
    if (!(await resolveBw()))
        throw new VaultError("bw_missing", "the Bitwarden CLI isn't installed on this computer; install it with: npm install -g @bitwarden/cli");
    const session = await store().get();
    const status = await bwStatus(session);
    if (status.status === "unauthenticated")
        throw new VaultError("not_set_up", "this computer isn't connected to the vault yet; run portpilot vault setup");
    if (!session || status.status !== "unlocked")
        throw new VaultError("locked", "this computer's vault is locked; run portpilot vault setup to unlock it again");
    return session;
}
function toFullItem(raw) {
    const uris = (raw.login?.uris ?? []).filter(u => typeof u.uri === "string").map(u => ({ uri: u.uri, match: u.match ?? null }));
    return {
        id: raw.id,
        name: raw.name,
        type: raw.type,
        folderId: raw.folderId ?? null,
        uris,
        username: raw.login?.username ?? "",
        password: raw.login?.password ?? "",
    };
}
async function loadItems(session) {
    const r = await runBw({ args: ["list", "items"], session });
    if (r.code !== 0)
        throw bwFailure("reading the vault", r);
    return parseBwJson(r.stdout).map(toFullItem);
}
async function loadFolders(session) {
    const r = await runBw({ args: ["list", "folders"], session });
    if (r.code !== 0)
        throw bwFailure("reading vault folders", r);
    return parseBwJson(r.stdout).filter(f => f.id);
}
function toEntry(item, folders) {
    const askFirst = needsConfirmation(item, folders);
    return {
        name: item.name,
        sites: allowedHostsFor(item),
        askFirst,
        ...(!askFirst && item.username ? { username: item.username } : {}),
    };
}
export async function vaultStatus() {
    const kind = store().kind;
    if (!(await resolveBw()))
        return { bwInstalled: false, state: "not_set_up", store: kind };
    const session = await store().get();
    const status = await bwStatus(session);
    const state = status.status === "unauthenticated" ? "not_set_up" : session && status.status === "unlocked" ? "ready" : "locked";
    const last = await lastSyncAt();
    return {
        bwInstalled: true,
        state,
        store: kind,
        ...(status.userEmail ? { email: status.userEmail } : {}),
        ...(last ? { lastSync: new Date(last).toISOString() } : {}),
    };
}
/** Connect this computer to the vault. The files are read once and nothing in them is kept. */
export async function setupVault(input) {
    const master = await readSecretFile(input.masterPasswordFile, "master password", false);
    const clientId = await readSecretFile(input.clientIdFile, "API key client_id", true);
    const clientSecret = await readSecretFile(input.clientSecretFile, "API key client_secret", true);
    // Start from a clean sign-in, so a new API key, another account or a new server all take effect.
    if ((await bwStatus()).status !== "unauthenticated")
        await logOut();
    if (input.serverUrl) {
        const c = await runBw({ args: ["config", "server", input.serverUrl] });
        if (c.code !== 0)
            throw new VaultError("setup_failed", "Bitwarden didn't accept that server address");
    }
    const login = await runBw({ args: ["login", "--apikey"], env: { BW_CLIENTID: clientId, BW_CLIENTSECRET: clientSecret } });
    if (login.code !== 0)
        throw new VaultError("setup_failed", "Bitwarden rejected the API key; copy client_id and client_secret again from Settings > Security > Keys");
    const unlock = await runBw({ args: ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], env: { BW_PASSWORD: master } });
    const session = unlock.stdout.trim();
    if (unlock.code !== 0 || !SESSION_FORMAT.test(session))
        throw new VaultError("setup_failed", "Bitwarden rejected the master password");
    await store().set(session);
    await sync(session, true);
    return vaultStatus();
}
export async function listVaultItems() {
    const session = await requireSession();
    await sync(session, false);
    const [items, folders] = [await loadItems(session), await loadFolders(session)];
    return items.filter(i => i.type === BW_TYPE_LOGIN).map(i => toEntry(i, folders)).sort((a, b) => a.name.localeCompare(b.name));
}
async function findItem(session, name) {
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
const PAGE_CODES = new Set(["site_mismatch", "no_login_fields", "selector_not_found", "not_a_password_field", "ambiguous_username_field"]);
/** Type a saved login into the page. Returns which fields were filled; never a secret. */
export async function signInFromVault(page, input) {
    const session = await requireSession();
    // Always sync first: the login may be new, or just moved into Ask first on another device.
    await syncIfReachable(session);
    const item = await findItem(session, input.item);
    if (item.type !== BW_TYPE_LOGIN)
        throw new VaultError("not_a_login", `"${item.name}" isn't a login item`);
    const rules = loginRulesFor(item);
    const hosts = allowedHostsFor(item);
    if (rules.length === 0)
        throw new VaultError("no_site", `"${item.name}" has no website PortPilot can use; add one in Bitwarden (regex and "never" match settings are not used)`);
    if (needsConfirmation(item, await loadFolders(session)) && input.userConfirmed !== true) {
        throw new VaultError("needs_confirmation", `"${item.name}" is in the Ask first folder; ask the user, then retry with userConfirmed`);
    }
    const tab = pickTab(await page.tabs(), input.tab);
    if (!urlAllowed(tab.url, rules)) {
        let site = tab.url;
        try {
            site = new URL(tab.url).host;
        }
        catch { /* keep the raw text */ }
        throw new VaultError("site_mismatch", `the tab is on ${site}, but "${item.name}" is saved for ${hosts.join(", ")}`, { site, allowed: hosts });
    }
    const result = (await page.evalIsolatedJson(loginFillExpr({
        rules,
        username: item.username,
        password: item.password,
        ...(input.usernameSelector ? { usernameSelector: input.usernameSelector } : {}),
        ...(input.passwordSelector ? { passwordSelector: input.passwordSelector } : {}),
    }), tab.id));
    if (result?.ok !== true) {
        const code = PAGE_CODES.has(String(result?.code)) ? result.code : "no_login_fields";
        const why = {
            site_mismatch: `the page moved to ${result?.site ?? "another site"} before typing; nothing was filled`,
            no_login_fields: "no visible username or password field on this page; pass usernameSelector/passwordSelector if the form is unusual",
            selector_not_found: `the ${result?.field ?? "given"} selector matched nothing`,
            not_a_password_field: "passwordSelector must point at an <input type=\"password\">",
            ambiguous_username_field: "more than one field could be the username; pass usernameSelector",
        };
        throw new VaultError(code, why[code]);
    }
    return { item: item.name, site: new URL(tab.url).hostname, filled: result.filled ?? [] };
}
async function folderIdFor(session, name) {
    const found = (await loadFolders(session)).find(f => normalizeItemName(f.name) === normalizeItemName(name));
    if (found)
        return found.id;
    const r = await runBw({ args: ["create", "folder"], session, input: bwEncode({ name: name.trim() }) });
    if (r.code !== 0)
        throw bwFailure("creating the folder", r);
    return parseBwJson(r.stdout).id;
}
/** Save a new login. Username and password come from files and reach bw only on stdin. */
export async function addVaultItem(input) {
    const name = input.name.trim();
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name))
        throw new VaultError("bad_input", "give the login a name of 1-100 characters, like \"John's Amazon\"");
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
    if (r.code !== 0)
        throw bwFailure("saving the login", r);
    const created = toFullItem(parseBwJson(r.stdout));
    await sync(session, true);
    return toEntry(created, await loadFolders(session));
}
async function logOut() {
    await store().clear();
    const r = await runBw({ args: ["logout"] });
    if (r.code !== 0 && !/not logged in/i.test(r.stderr))
        throw bwFailure("signing out of the vault", r);
}
/** Disconnect this computer: sign out of Bitwarden, which also removes its saved API key, and forget the session. */
export async function disconnectVault() {
    if (await resolveBw())
        await logOut();
    else
        await store().clear();
    await writeFile(statePath(), "{}", { mode: 0o600 }).catch(() => undefined);
}
/** Forget this computer's session so it stays locked until setup runs again. */
export async function lockVault() {
    const session = await store().get();
    await store().clear();
    if (session && (await resolveBw()))
        await runBw({ args: ["lock"], session }).catch(() => undefined);
}
