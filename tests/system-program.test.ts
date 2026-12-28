import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { systemProgram, windowsProgramOnPath } from "../src/core/system-program.js";

const SOURCE = fileURLToPath(new URL("../../src", import.meta.url));

test("Windows programs are started by full path", () => {
  assert.equal(systemProgram("taskkill.exe", { SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\taskkill.exe");
  for (const env of [{}, { SystemRoot: "." }]) {
    assert.equal(systemProgram("powershell.exe", env), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  }
  if (process.platform === "win32") for (const name of ["powershell.exe", "taskkill.exe", "netstat.exe"] as const) assert.ok(existsSync(systemProgram(name)));
});

test("no source file starts a Windows program by its bare name", async () => {
  const files = (await readdir(SOURCE, { recursive: true })).filter((file) => file.endsWith(".ts"));
  assert.ok(files.length > 20);
  for (const file of files) {
    const names = [...(await readFile(join(SOURCE, file), "utf8")).matchAll(/(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|run|runCommand|runWithInput)\(\s*"([\w.-]+)"/g)].map((match) => match[1]!);
    // These exist on macOS and Linux, which don't look in the current folder.
    assert.deepEqual(names.filter((name) => !["ps", "lsof", "ss"].includes(name)), [], file);
  }
});

test("an optional program is only looked up in absolute PATH folders", { skip: process.platform !== "win32" && "Windows only" }, () => {
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  assert.equal(windowsProgramOnPath("whoami.exe", `.;;bin;${system}`), join(system, "whoami.exe"));
  assert.equal(windowsProgramOnPath("whoami.exe", ".;;bin"), undefined);
});

test("programs planted in the project folder never run", { skip: process.platform !== "win32" && "Windows only" }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "portpilot-planted-"));
  try {
    // tar answers --help, which is how PortPilot tells that Sonar is installed.
    for (const [real, planted] of [["whoami.exe", "powershell.exe"], ["tar.exe", "sonar.exe"]] as const) {
      await copyFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", real), join(folder, planted));
    }
    const { NoDefaultCurrentDirectoryInExePath: _off, ...env } = process.env;
    env.PATH = `.;${process.env.SystemRoot ?? "C:\\Windows"}\\System32`;
    const scanner = pathToFileURL(fileURLToPath(new URL("../src/core/scanner.js", import.meta.url))).href;
    const store = pathToFileURL(fileURLToPath(new URL("../src/core/secure-store.js", import.meta.url))).href;
    const script = `const { dpapiSecretStore } = await import(${JSON.stringify(store)}); const s = dpapiSecretStore("session"); await s.set("dummy"); process.stdout.write(await s.get()); const { hasSonar } = await import(${JSON.stringify(scanner)}); process.stdout.write(" " + await hasSonar());`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: folder, env, encoding: "utf8", windowsHide: true });
    assert.equal(result.stdout, "dummy false", result.stderr);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
