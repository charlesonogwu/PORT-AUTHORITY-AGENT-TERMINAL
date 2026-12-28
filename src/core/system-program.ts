import { existsSync } from "node:fs";
import { win32 } from "node:path";

const FOLDERS = {
  "powershell.exe": ["System32", "WindowsPowerShell", "v1.0"],
  "taskkill.exe": ["System32"],
  "netstat.exe": ["System32"],
} as const;

/**
 * Full path of a program that comes with Windows. Given only a name, Windows
 * looks in the current folder first, and an agent's current folder is a project
 * that may hold a program with that name.
 */
export function systemProgram(name: keyof typeof FOLDERS, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.windir ?? "";
  return win32.join(win32.isAbsolute(root) ? root : "C:\\Windows", ...FOLDERS[name], name);
}

/** Makes Windows, cmd.exe included, skip the current folder when it looks for a program. Programs started with it pass it on. */
export const SKIP_CURRENT_FOLDER = { NoDefaultCurrentDirectoryInExePath: "1" } as const;

/** Full path of an optional program, from the PATH's absolute folders only. Undefined when it isn't installed. Windows only. */
export function windowsProgramOnPath(name: string, pathEnv: string | undefined = process.env.PATH): string | undefined {
  return (pathEnv ?? "").split(win32.delimiter)
    .filter((folder) => win32.isAbsolute(folder))
    .map((folder) => win32.join(folder, name))
    .find((file) => existsSync(file));
}
