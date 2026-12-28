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
/** Makes Windows, cmd.exe included, skip the current folder when it looks for a program. Programs started with it pass it on. */
export declare const SKIP_CURRENT_FOLDER: {
    readonly NoDefaultCurrentDirectoryInExePath: "1";
};
/** Full path of an optional program, from the PATH's absolute folders only. Undefined when it isn't installed. Windows only. */
export declare function windowsProgramOnPath(name: string, pathEnv?: string | undefined): string | undefined;
export {};
