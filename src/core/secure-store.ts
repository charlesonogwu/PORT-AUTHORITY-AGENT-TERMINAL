import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { platform } from "node:os";
import { systemProgram } from "./system-program.js";

/**
 * Where this computer keeps its vault session key between restarts.
 *
 *   - Windows: encrypted with DPAPI for the signed-in Windows user.
 *   - macOS:   the user's login Keychain.
 *   - Linux:   a file only this user can read (0600). On a headless box
 *              there is no unlocked keyring to lean on, so file permissions
 *              (plus disk encryption, where the machine has it) are the guard.
 *
 * Secrets are passed to helper programs on stdin, never on the command line.
 */

export type SecretStoreKind = "dpapi" | "keychain" | "file";

export interface SecretStore {
  readonly kind: SecretStoreKind;
  get(): Promise<string | undefined>;
  set(value: string): Promise<void>;
  clear(): Promise<void>;
}

export class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretStoreError";
  }
}

interface RunResult { stdout: string; stderr: string; code: number }

function runWithInput(command: string, args: string[], input: string, timeoutMs = 20_000): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new SecretStoreError(`${command} timed out`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => { stdout += d; });
    child.stderr.on("data", (d: string) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new SecretStoreError(`could not run ${command}: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1 });
    });
    child.stdin.end(input, "utf8");
  });
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    const text = (await readFile(path, "utf8")).trim();
    return text.length > 0 ? text : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function writePrivate(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, value, { encoding: "utf8", mode: 0o600 });
  // writeFile's mode only applies on create; tighten an existing file too.
  if (platform() !== "win32") await chmod(path, 0o600);
}

/** A file readable only by this user. */
export function fileSecretStore(path: string): SecretStore {
  return {
    kind: "file",
    get: () => readIfPresent(path),
    set: (value) => writePrivate(path, value),
    clear: () => rm(path, { force: true }),
  };
}

// Extra DPAPI entropy, so an unrelated program can't decrypt the blob by accident.
const DPAPI_PRELUDE =
  "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
  "[Console]::InputEncoding=[Text.Encoding]::UTF8; " +
  "$e=[Text.Encoding]::UTF8.GetBytes('portpilot-vault-v1'); " +
  "$s=[Security.Cryptography.DataProtectionScope]::CurrentUser; $in=[Console]::In.ReadToEnd().Trim(); ";
const DPAPI_PROTECT = DPAPI_PRELUDE +
  "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in),$e,$s)))";
const DPAPI_UNPROTECT = DPAPI_PRELUDE +
  "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in),$e,$s)))";
const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];

/** A file holding the value encrypted with Windows DPAPI for the current user. */
export function dpapiSecretStore(path: string): SecretStore {
  return {
    kind: "dpapi",
    async get() {
      const blob = await readIfPresent(path);
      if (!blob) return undefined;
      const r = await runWithInput(systemProgram("powershell.exe"), [...POWERSHELL_ARGS, DPAPI_UNPROTECT], blob);
      if (r.code !== 0) throw new SecretStoreError("Windows could not decrypt the saved vault session (DPAPI)");
      // Output is base64 so PowerShell's console encoding can't alter the bytes.
      return Buffer.from(r.stdout.trim(), "base64").toString("utf8");
    },
    async set(value) {
      const r = await runWithInput(systemProgram("powershell.exe"), [...POWERSHELL_ARGS, DPAPI_PROTECT], value);
      if (r.code !== 0 || !r.stdout.trim()) throw new SecretStoreError("Windows could not encrypt the vault session (DPAPI)");
      await writePrivate(path, r.stdout.trim());
    },
    clear: () => rm(path, { force: true }),
  };
}

const KEYCHAIN_SAFE = /^[A-Za-z0-9+/=._-]+$/;
const KEYCHAIN_NOT_FOUND = 44;

/** A generic password in the macOS login Keychain. */
export function keychainSecretStore(service: string, account: string): SecretStore {
  return {
    kind: "keychain",
    async get() {
      const r = await runWithInput("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"], "");
      if (r.code === KEYCHAIN_NOT_FOUND) return undefined;
      if (r.code !== 0) throw new SecretStoreError("macOS Keychain could not read the vault session");
      return r.stdout.trim() || undefined;
    },
    async set(value) {
      // `security -i` reads its command from stdin, keeping the value out of the process list.
      if (!KEYCHAIN_SAFE.test(value)) throw new SecretStoreError("refusing to store an unexpected session format in Keychain");
      const r = await runWithInput("/usr/bin/security", ["-i"], `add-generic-password -U -s ${service} -a ${account} -w "${value}"\n`);
      if (r.code !== 0) throw new SecretStoreError("macOS Keychain could not save the vault session");
    },
    async clear() {
      const r = await runWithInput("/usr/bin/security", ["delete-generic-password", "-s", service, "-a", account], "");
      if (r.code !== 0 && r.code !== KEYCHAIN_NOT_FOUND) throw new SecretStoreError("macOS Keychain could not remove the vault session");
    },
  };
}

/** This computer's store. PORTPILOT_VAULT_STORE=file|dpapi|keychain overrides the platform default. */
export function defaultSecretStore(vaultDir: string): SecretStore {
  const forced = process.env.PORTPILOT_VAULT_STORE;
  const kind: SecretStoreKind = forced === "file" || forced === "dpapi" || forced === "keychain"
    ? forced
    : platform() === "win32" ? "dpapi" : platform() === "darwin" ? "keychain" : "file";
  if (kind === "dpapi") return dpapiSecretStore(join(vaultDir, "session.dpapi"));
  if (kind === "keychain") return keychainSecretStore("portpilot-vault", "bitwarden-session");
  return fileSecretStore(join(vaultDir, "session.key"));
}
