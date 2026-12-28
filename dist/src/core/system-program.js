import { win32 } from "node:path";
const FOLDERS = {
    "powershell.exe": ["System32", "WindowsPowerShell", "v1.0"],
    "taskkill.exe": ["System32"],
    "netstat.exe": ["System32"],
};
/**
 * Full path of a program that comes with Windows. Given only a name, Windows
 * looks in the current folder first, and an agent's current folder is a project
 * that may hold a program with that name.
 */
export function systemProgram(name, env = process.env) {
    const root = env.SystemRoot ?? env.windir ?? "";
    return win32.join(win32.isAbsolute(root) ? root : "C:\\Windows", ...FOLDERS[name], name);
}
