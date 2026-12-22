import { spawn } from "node:child_process";
import { access, mkdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { platform } from "node:os";
import { withLock } from "./lockfile.js";
import { portpilotHome } from "./paths.js";
export class VaultError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.code = code;
        this.details = details;
        this.name = "VaultError";
    }
}
export function vaultDir() {
    return join(portpilotHome(), "vault");
}
const BW_TIMEOUT_MS = 90_000;
/** Secret variables a child must never inherit from whoever started PortPilot. */
const SECRET_ENV = ["BW_SESSION", "BW_PASSWORD", "BW_CLIENTID", "BW_CLIENTSECRET"];
async function exists(path) {
    try {
        await access(path, constants.F_OK);
        return true;
    }
    catch {
        return false;
    }
}
async function commandFor(path) {
    if (!(await exists(path)))
        return undefined;
    // npm's Windows shim (bw.cmd) can't be spawned without a shell, so run its script with Node.
    if (path.toLowerCase().endsWith(".cmd")) {
        const script = join(dirname(path), "node_modules", "@bitwarden", "cli", "build", "bw.js");
        return (await exists(script)) ? { command: process.execPath, prefix: [script] } : undefined;
    }
    const real = await realpath(path);
    return /\.[cm]?js$/i.test(real) ? { command: process.execPath, prefix: [real] } : { command: real, prefix: [] };
}
/** Find `bw`: PORTPILOT_BW if set, else the PATH. */
export async function resolveBw() {
    const override = process.env.PORTPILOT_BW?.trim();
    if (override)
        return commandFor(override);
    const names = platform() === "win32" ? ["bw.exe", "bw.cmd"] : ["bw"];
    for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
        for (const name of names) {
            const found = await commandFor(join(dir, name));
            if (found)
                return found;
        }
    }
    return undefined;
}
function spawnBw(bw, run) {
    const env = { ...process.env };
    for (const key of SECRET_ENV)
        delete env[key];
    Object.assign(env, {
        BITWARDENCLI_APPDATA_DIR: join(vaultDir(), "bw"),
        BW_NOINTERACTION: "true",
        NODE_NO_WARNINGS: "1",
        ...(run.session ? { BW_SESSION: run.session } : {}),
        ...run.env,
    });
    return new Promise((resolve, reject) => {
        const child = spawn(bw.command, [...bw.prefix, ...run.args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
            child.kill();
            reject(new VaultError("bw_failed", `Bitwarden CLI timed out running "${run.args[0]}"`));
        }, BW_TIMEOUT_MS);
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("error", (err) => {
            clearTimeout(timer);
            reject(new VaultError("bw_missing", `could not start the Bitwarden CLI: ${err.message}`));
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ stdout, stderr, code: code ?? 1 });
        });
        child.stdin.end(run.input ?? "", "utf8");
    });
}
/** Run one `bw` command under the vault lock. */
export async function runBw(run) {
    const bw = await resolveBw();
    if (!bw)
        throw new VaultError("bw_missing", "the Bitwarden CLI isn't installed on this computer; install it with: npm install -g @bitwarden/cli");
    await mkdir(vaultDir(), { recursive: true, mode: 0o700 });
    return withLock(join(vaultDir(), "bw.lock"), () => spawnBw(bw, run), { staleMs: 2 * BW_TIMEOUT_MS, timeoutMs: BW_TIMEOUT_MS });
}
/** A short, secret-free reason from bw's stderr. Never include stdout: it can hold vault data. */
export function bwReason(result) {
    const line = result.stderr.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? `exit code ${result.code}`;
    return line.slice(0, 200);
}
/** Map a failed call to the right error: not logged in, locked, or a plain failure. */
export function bwFailure(what, result) {
    const reason = bwReason(result);
    if (/not logged in/i.test(reason))
        return new VaultError("not_set_up", `${what}: this computer isn't connected to the vault yet; run portpilot vault setup`);
    if (/locked/i.test(reason))
        return new VaultError("locked", `${what}: this computer's vault is locked; run portpilot vault setup to unlock it again`);
    return new VaultError("bw_failed", `${what}: ${reason}`);
}
/** Parse bw's JSON output, skipping any notice lines it prints first. */
export function parseBwJson(stdout) {
    const text = stdout.trim();
    try {
        return JSON.parse(text);
    }
    catch {
        const start = text.search(/^[[{]/m);
        if (start >= 0)
            return JSON.parse(text.slice(start));
        throw new VaultError("bw_failed", "the Bitwarden CLI returned output PortPilot couldn't read");
    }
}
/** Encode an object the way `bw create` expects on stdin. */
export function bwEncode(value) {
    return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}
