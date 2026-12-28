import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { systemProgram } from "../src/core/system-program.js";

const SOURCE = fileURLToPath(new URL("../../src", import.meta.url));

test("Windows programs are started by full path", () => {
  assert.equal(systemProgram("taskkill.exe", { SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\taskkill.exe");
  for (const env of [{}, { SystemRoot: "." }]) {
    assert.equal(systemProgram("powershell.exe", env), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  }
  if (process.platform === "win32") for (const name of ["powershell.exe", "taskkill.exe", "netstat.exe"] as const) assert.ok(existsSync(systemProgram(name)));
});

test("no source file starts a program by its bare .exe name", async () => {
  const files = (await readdir(SOURCE, { recursive: true })).filter((file) => file.endsWith(".ts"));
  assert.ok(files.length > 20);
  for (const file of files) {
    assert.doesNotMatch(await readFile(join(SOURCE, file), "utf8"), /\b(?:spawn|spawnSync|execFile|execFileSync|run|runCommand|runWithInput)\(\s*"[\w-]+\.exe"/, file);
  }
});

test("a powershell.exe in the project folder never gets the vault session", { skip: process.platform !== "win32" && "Windows only" }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "portpilot-planted-"));
  try {
    await copyFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), join(folder, "powershell.exe"));
    const { NoDefaultCurrentDirectoryInExePath: _off, ...env } = process.env;
    const store = pathToFileURL(fileURLToPath(new URL("../src/core/secure-store.js", import.meta.url))).href;
    const script = `const { dpapiSecretStore } = await import(${JSON.stringify(store)}); const s = dpapiSecretStore("session"); await s.set("dummy"); process.stdout.write(await s.get());`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: folder, env, encoding: "utf8", windowsHide: true });
    assert.equal(result.stdout, "dummy", result.stderr);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
