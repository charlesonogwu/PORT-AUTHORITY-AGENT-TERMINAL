import { flagBool, flagString } from "./args.js";
import { openPageController } from "../core/pagecontrol.js";
import { resolveLaneSelector } from "../core/registry.js";
import { VaultError, addVaultItem, connectVault, disconnectVault, linkVaultProject, listVaultItems, lockVault, setupVault, signInFromVault, vaultErrorText, vaultStatus } from "../core/vault.js";
import { PromptError, readHidden } from "./prompt.js";
/**
 * `portpilot vault <status|list|setup|add|sign-in|project|lock|disconnect>`.
 * Secrets are read from files named by flags, or for setup typed into a
 * hidden prompt; never from flag values, which shells keep in their history.
 */
export const VAULT_USAGE = "usage: portpilot vault <status|list|setup|add|sign-in|project|lock|disconnect>\n" +
    "  setup   [--server <url>]   (asks for the API key and master password; typing is hidden)\n" +
    "  setup   --master-password-file <f> --client-id-file <f> --client-secret-file <f> [--server <url>]\n" +
    "  add     --name \"John's Amazon\" --url <https://site> --username-file <f> --password-file <f> [--folder \"Ask first\"]\n" +
    "  sign-in --lane-id <PPID> --item \"John's Amazon\" [--tab <ref>] [--user-confirmed] [--username-selector <css>] [--password-selector <css>]\n" +
    "  project --item \"Tyler's Supabase\" --name lash-booking [--remove]\n";
function required(ctx, name) {
    const value = flagString(ctx.args, name)?.trim();
    if (!value)
        throw new VaultError("bad_input", `missing required --${name}`);
    return value;
}
function print(ctx, payload, text) {
    if (ctx.json)
        ctx.stdout.write(JSON.stringify({ ok: true, ...payload }, null, 2) + "\n");
    else
        ctx.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}
async function signIn(ctx) {
    const laneId = required(ctx, "lane-id");
    const lane = await resolveLaneSelector({ laneId });
    if (!lane)
        throw new VaultError("bad_input", `no lane found for immutable PPID ${laneId}`);
    let page;
    try {
        page = await openPageController(lane, { recheck: true });
        const tab = flagString(ctx.args, "tab");
        const usernameSelector = flagString(ctx.args, "username-selector");
        const passwordSelector = flagString(ctx.args, "password-selector");
        const result = await signInFromVault(page, {
            item: required(ctx, "item"),
            userConfirmed: flagBool(ctx.args, "user-confirmed"),
            ...(tab ? { tab } : {}),
            ...(usernameSelector ? { usernameSelector } : {}),
            ...(passwordSelector ? { passwordSelector } : {}),
        });
        print(ctx, { ...result }, `Filled ${result.filled.join(" and ")} for "${result.item}" on ${result.site}.`);
    }
    finally {
        await page?.close();
    }
}
const SETUP_FILE_FLAGS = ["master-password-file", "client-id-file", "client-secret-file"];
/** Setup from files when they're given, otherwise from a hidden prompt in this terminal. */
async function setup(ctx) {
    const server = flagString(ctx.args, "server")?.trim();
    const serverUrl = server ? { serverUrl: server } : {};
    if (SETUP_FILE_FLAGS.some(flag => flagString(ctx.args, flag) !== undefined)) {
        return setupVault({
            masterPasswordFile: required(ctx, "master-password-file"),
            clientIdFile: required(ctx, "client-id-file"),
            clientSecretFile: required(ctx, "client-secret-file"),
            ...serverUrl,
        });
    }
    if (!process.stdin.isTTY) {
        throw new VaultError("bad_input", "setup asks for the API key and master password, so run it in a terminal window, or pass --master-password-file, --client-id-file and --client-secret-file");
    }
    const ask = (question) => readHidden(question, process.stdin, ctx.stderr);
    try {
        ctx.stderr.write("Connect this computer to the PortPilot vault.\n" +
            "The API key is in the Bitwarden web vault: Settings > Security > Keys > View API key.\n" +
            "Nothing you type is shown or saved; paste with right-click or Ctrl+V, then press Enter.\n\n");
        const clientId = await ask("client_id: ");
        const clientSecret = await ask("client_secret: ");
        const masterPassword = await ask("Master password: ");
        ctx.stderr.write("Connecting...\n");
        return await connectVault({ clientId, clientSecret, masterPassword, ...serverUrl });
    }
    catch (err) {
        if (err instanceof PromptError)
            throw new VaultError("bad_input", err.message);
        throw err;
    }
}
async function run(ctx, sub) {
    switch (sub) {
        case "status": {
            const s = await vaultStatus();
            print(ctx, { ...s }, `Vault: ${s.state}${s.email ? ` (${s.email})` : ""}; Bitwarden CLI ${s.bwInstalled ? "installed" : s.problem ? "unusable" : "missing"}; session kept in ${s.store}${s.lastSync ? `; last sync ${s.lastSync}` : ""}${s.problem ? `\n${s.problem}` : ""}`);
            return;
        }
        case "list": {
            const items = await listVaultItems();
            print(ctx, { items }, items.length === 0 ? "No logins in the vault yet." : items.map(i => `${i.name}  [${i.sites.join(", ")}]${i.askFirst ? "  (Ask first)" : ""}${i.projects ? `  projects: ${i.projects.join(", ")}` : ""}`).join("\n"));
            return;
        }
        case "setup": {
            const s = await setup(ctx);
            print(ctx, { ...s }, `This computer is connected to the vault${s.email ? ` as ${s.email}` : ""}. It will reopen by itself after restarts.`);
            return;
        }
        case "add": {
            const folder = flagString(ctx.args, "folder");
            const entry = await addVaultItem({
                name: required(ctx, "name"),
                url: required(ctx, "url"),
                usernameFile: required(ctx, "username-file"),
                passwordFile: required(ctx, "password-file"),
                ...(folder ? { folder } : {}),
            });
            print(ctx, { item: entry }, `Saved "${entry.name}" for ${entry.sites.join(", ")}${entry.askFirst ? " (Ask first)" : ""}.`);
            return;
        }
        case "project": {
            const entry = await linkVaultProject({ item: required(ctx, "item"), project: required(ctx, "name"), remove: flagBool(ctx.args, "remove") });
            print(ctx, { item: entry }, `"${entry.name}" projects: ${entry.projects?.join(", ") ?? "none"}.`);
            return;
        }
        case "sign-in":
            return signIn(ctx);
        case "disconnect":
            await disconnectVault();
            print(ctx, {}, "This computer is signed out of the vault, and the Bitwarden CLI's saved API key is removed.");
            return;
        case "lock":
            await lockVault();
            print(ctx, {}, "This computer's vault is locked. Run portpilot vault setup to reconnect it.");
            return;
        default:
            throw new VaultError("bad_input", VAULT_USAGE.trimEnd());
    }
}
export async function cmdVault(ctx) {
    try {
        await run(ctx, ctx.args.positional[0]);
    }
    catch (err) {
        if (!(err instanceof VaultError))
            throw new Error(vaultErrorText(err));
        if (ctx.json)
            ctx.stdout.write(JSON.stringify({ ok: false, code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) }, null, 2) + "\n");
        else
            ctx.stderr.write(`portpilot vault: ${err.message}\n`);
        process.exitCode = 2;
    }
}
