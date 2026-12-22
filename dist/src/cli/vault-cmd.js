import { flagBool, flagString } from "./args.js";
import { openPageController } from "../core/pagecontrol.js";
import { resolveLaneSelector } from "../core/registry.js";
import { VaultError, addVaultItem, disconnectVault, listVaultItems, lockVault, setupVault, signInFromVault, vaultStatus } from "../core/vault.js";
/**
 * `portpilot vault <status|list|setup|add|sign-in|lock>`.
 * Secrets are only ever read from files named by flags, never from flag values.
 */
export const VAULT_USAGE = "usage: portpilot vault <status|list|setup|add|sign-in|lock|disconnect>\n" +
    "  setup   --master-password-file <f> --client-id-file <f> --client-secret-file <f> [--server <url>]\n" +
    "  add     --name \"John's Amazon\" --url <https://site> --username-file <f> --password-file <f> [--folder \"Ask first\"]\n" +
    "  sign-in --lane-id <PPID> --item \"John's Amazon\" [--tab <ref>] [--user-confirmed] [--username-selector <css>] [--password-selector <css>]\n";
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
        page = await openPageController(lane);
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
        print(ctx, result, `Filled ${result.filled.join(" and ")} for "${result.item}" on ${result.site}.`);
    }
    finally {
        await page?.close();
    }
}
async function run(ctx, sub) {
    switch (sub) {
        case "status": {
            const s = await vaultStatus();
            print(ctx, { ...s }, `Vault: ${s.state}${s.email ? ` (${s.email})` : ""}; Bitwarden CLI ${s.bwInstalled ? "installed" : "missing"}; session kept in ${s.store}${s.lastSync ? `; last sync ${s.lastSync}` : ""}`);
            return;
        }
        case "list": {
            const items = await listVaultItems();
            print(ctx, { items }, items.length === 0 ? "No logins in the vault yet." : items.map(i => `${i.name}  [${i.sites.join(", ")}]${i.askFirst ? "  (Ask first)" : ""}`).join("\n"));
            return;
        }
        case "setup": {
            const server = flagString(ctx.args, "server");
            const s = await setupVault({
                masterPasswordFile: required(ctx, "master-password-file"),
                clientIdFile: required(ctx, "client-id-file"),
                clientSecretFile: required(ctx, "client-secret-file"),
                ...(server ? { serverUrl: server } : {}),
            });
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
            throw err;
        if (ctx.json)
            ctx.stdout.write(JSON.stringify({ ok: false, code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) }, null, 2) + "\n");
        else
            ctx.stderr.write(`portpilot vault: ${err.message}\n`);
        process.exitCode = 2;
    }
}
