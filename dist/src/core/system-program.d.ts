declare const FOLDERS: {
    readonly "powershell.exe": readonly ["System32", "WindowsPowerShell", "v1.0"];
    readonly "taskkill.exe": readonly ["System32"];
    readonly "netstat.exe": readonly ["System32"];
};
/**
 * Full path of a program that comes with Windows. Given only a name, Windows
 * looks in the current folder first, and an agent's current folder is a project
 * that may hold a program with that name.
 */
export declare function systemProgram(name: keyof typeof FOLDERS, env?: NodeJS.ProcessEnv): string;
export {};
