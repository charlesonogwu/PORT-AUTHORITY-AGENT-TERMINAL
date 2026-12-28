import assert from "node:assert/strict";
import test from "node:test";
import type { PowerShellRunner } from "../src/core/powershell-host.js";
import { hasSonar, scanWindowsNative } from "../src/core/scanner.js";
import { collectProcessSnapshot } from "../src/dashboard/process-info.js";
import { buildSnapshot } from "../src/dashboard/snapshot.js";
import { withTempHome } from "./helpers.js";

const windowsOnly = { skip: process.platform !== "win32" ? "PowerShell queries only run on Windows" : false };
// With the optional `sonar` scanner installed, a snapshot scans ports with it
// instead, so the two-query expectation below doesn't apply.
const windowsWithoutSonar = {
  skip: process.platform !== "win32"
    ? "PowerShell queries only run on Windows"
    : (await hasSonar()) ? "sonar is installed, so listeners are not looked up with PowerShell" : false,
};

const LISTENER = { LocalPort: 45123, OwningProcess: 777, LocalAddress: "127.0.0.1" };
const LISTENER_PROCESS = { ProcessId: 777, Name: "node.exe", CommandLine: "node server.js", CreationDate: "2026-11-02T00:00:00.0000000Z" };
const PROCESS_TABLE = {
  processes: [{ pid: 777, ppid: 1, name: "node.exe", commandLine: "node server.js", memoryBytes: 1_048_576 }],
  connections: [],
};

/** Stands in for the dashboard's long-lived PowerShell session and records every script it was asked to run. */
function recordingRunner(): PowerShellRunner & { scripts: string[] } {
  const scripts: string[] = [];
  return {
    scripts,
    run: async (script) => {
      scripts.push(script);
      if (script === "ports") return { stdout: JSON.stringify([LISTENER]), stderr: "", code: 0 };
      if (script === "owners") return { stdout: JSON.stringify(LISTENER_PROCESS), stderr: "", code: 0 };
      return { stdout: JSON.stringify(PROCESS_TABLE), stderr: "", code: 0 };
    },
  };
}

test("process snapshot reuses the dashboard's PowerShell session", windowsOnly, async () => {
  const runner = recordingRunner();
  const snapshot = await collectProcessSnapshot({ powershell: runner });
  assert.equal(runner.scripts.length, 1);
  assert.equal(runner.scripts[0], "processes");
  assert.equal(snapshot.processes.get(777)?.name, "node.exe");
});

const NETSTAT_V4 = [
  "",
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    127.0.0.1:45123        0.0.0.0:0              LISTENING       777",
  "  TCP    127.0.0.1:45123        127.0.0.1:50001        ESTABLISHED     777",
  "  TCP    127.0.0.1:50001        127.0.0.1:45123        ESTABLISHED     888",
].join("\r\n");
// A German Windows translates the state column.
const NETSTAT_V6 = "  TCP    [::1]:45124            [::]:0                 ABH\u00d6REN         777\r\n";

test("Windows port scan reads listeners from netstat and asks PowerShell only who owns them", async () => {
  const runner = recordingRunner();
  const commands: string[] = [];
  const observations = await scanWindowsNative({ powershell: runner }, async (cmd, args) => {
    commands.push([cmd, ...args].join(" "));
    return { stdout: args.includes("TCPv6") ? NETSTAT_V6 : NETSTAT_V4, stderr: "", code: 0 };
  });
  assert.deepEqual(commands, ["netstat.exe -ano -p TCP", "netstat.exe -ano -p TCPv6"]);
  assert.deepEqual(runner.scripts, ["owners"]);
  assert.deepEqual(
    observations.map((o) => [o.port, o.protocol, o.pid, o.command, o.commandLine]),
    [[45123, "tcp", 777, "node.exe", "node server.js"], [45124, "tcp6", 777, "node.exe", "node server.js"]],
  );
});

for (const [name, result] of [
  ["fails", { stdout: "", stderr: "denied", code: 1 }],
  ["lists nothing", { stdout: "", stderr: "", code: 0 }],
] as const) {
  test(`Windows port scan falls back to the shared PowerShell session when netstat ${name}`, async () => {
    const runner = recordingRunner();
    const observations = await scanWindowsNative({ powershell: runner }, async () => result);
    assert.deepEqual(runner.scripts, ["ports", "owners"]);
    assert.deepEqual(observations.map((o) => [o.port, o.pid, o.command]), [[LISTENER.LocalPort, 777, "node.exe"]]);
  });
}

test("Windows port scan fails when neither source works, instead of reporting no listeners", async () => {
  const runner: PowerShellRunner = { run: async () => { throw new Error("no powershell"); } };
  await assert.rejects(scanWindowsNative({ powershell: runner }, async () => { throw new Error("no netstat"); }), /native scanner unavailable/);
});

test("dashboard snapshot runs every PowerShell query through the shared session", windowsWithoutSonar, async () => {
  await withTempHome(async () => {
    const runner = recordingRunner();
    const snapshot = await buildSnapshot({ powershell: runner });
    assert.deepEqual([...runner.scripts].sort(), ["owners", "processes"], "a dashboard refresh started its own powershell.exe");
    assert.ok(Array.isArray(snapshot.liveSessions));
  });
});
