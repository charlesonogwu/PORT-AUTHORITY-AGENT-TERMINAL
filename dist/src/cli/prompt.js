/**
 * Ask for a secret in the terminal without showing what is typed, the way
 * `sudo` does. Used by `portpilot vault setup` when no files are given, so a
 * person can connect a computer without the secret passing through anyone
 * else, a file, or the shell history.
 */
export class PromptError extends Error {
    constructor(message) {
        super(message);
        this.name = "PromptError";
    }
}
const ENTER = new Set(["\r", "\n"]);
const BACKSPACE = new Set(["\x7f", "\b"]);
const CANCEL = new Set(["\x03", "\x04"]);
/** Read one line from a terminal with echo off. Rejects if input isn't a terminal, is cancelled, or is empty. */
export function readHidden(question, input, output) {
    if (!input.isTTY || typeof input.setRawMode !== "function") {
        return Promise.reject(new PromptError("this needs a terminal to type into; run it in a terminal window, or pass the file flags"));
    }
    const setRaw = (mode) => input.setRawMode(mode);
    output.write(question);
    return new Promise((resolve, reject) => {
        let value = "";
        const finish = (err) => {
            input.removeListener("data", onData);
            setRaw(false);
            input.pause();
            output.write("\n");
            if (err)
                reject(err);
            else
                resolve(value);
        };
        const onData = (chunk) => {
            for (const ch of String(chunk)) {
                if (ENTER.has(ch))
                    return finish(value ? null : new PromptError("nothing was typed; the answer can't be empty"));
                if (CANCEL.has(ch))
                    return finish(new PromptError("setup was cancelled"));
                if (BACKSPACE.has(ch))
                    value = Array.from(value).slice(0, -1).join("");
                else if (ch >= " ")
                    value += ch;
            }
        };
        setRaw(true);
        input.setEncoding?.("utf8");
        input.on("data", onData);
        input.resume();
    });
}
