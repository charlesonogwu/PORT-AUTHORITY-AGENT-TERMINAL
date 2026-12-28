/** "/Applications/X.app" for "/Applications/X.app/Contents/MacOS/X"; undefined for anything else. */
export declare function macAppBundle(binary: string): string | undefined;
/** Start a new copy of an app without activating it. macOS doesn't report its pid. */
export declare function startMacAppQuietly(bundle: string, args: string[]): Promise<void>;
/** Open a window behind whatever the user is doing, optionally at a given place and size. Returns its tab id. */
export declare function openQuietWindow(port: number, url: string, bounds?: {
    left?: number;
    top?: number;
    width?: number;
    height?: number;
}): Promise<string>;
/** Open a tab without switching the window to it. */
export declare function openTabBehind(port: number): Promise<string>;
/** Pid of the app the user is working in. */
export declare function frontmostMacPid(): Promise<number | undefined>;
/** Bring one running copy of an app to the front, on purpose. True once it is there. */
export declare function showMacApp(pid: number): Promise<boolean>;
