/**
 * Ask for a secret in the terminal without showing what is typed, the way
 * `sudo` does. Used by `portpilot vault setup` when no files are given, so a
 * person can connect a computer without the secret passing through anyone
 * else, a file, or the shell history.
 */
export declare class PromptError extends Error {
    constructor(message: string);
}
interface RawInput extends NodeJS.ReadableStream {
    isTTY?: boolean;
    setRawMode?(mode: boolean): unknown;
}
/** Read one line from a terminal with echo off. Rejects if input isn't a terminal, is cancelled, or is empty. */
export declare function readHidden(question: string, input: RawInput, output: NodeJS.WritableStream): Promise<string>;
export {};
