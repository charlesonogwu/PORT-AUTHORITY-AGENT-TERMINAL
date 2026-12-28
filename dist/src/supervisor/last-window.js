import { CdpClient, browserSocketUrl } from "../core/cdp.js";
/**
 * On Windows, Chrome quits when its last window closes, unless it was started
 * without one (see win-app.ts): then it stays, with nothing on screen and its
 * profile still locked. This gives such a browser the usual behaviour back.
 */
/** Marks a browser that needs this. */
export const WINDOWLESS_START = "--no-startup-window";
const GRACE_MS = 1_000;
/** A busy browser can miss one answer; only this many in a row mean it is gone. */
const TRIES = 3;
const PAGES = [{ type: "page" }];
/**
 * Quit the browser on `port` once it has had no page for `graceMs`. Resolves
 * when it is gone or `signal` aborts. Everything after the first lookup goes
 * through that one browser's own address, so another browser that later gets
 * the same port is never touched.
 */
export async function quitWithLastWindow(port, options = {}) {
    const { signal, graceMs = GRACE_MS } = options;
    const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });
    const attempt = async (get) => {
        for (let tries = 0; tries < TRIES && !signal?.aborted; tries++) {
            if (tries > 0)
                await pause(graceMs);
            try {
                return await get();
            }
            catch { /* try again */ }
        }
        return undefined;
    };
    const url = await attempt(() => browserSocketUrl(port));
    if (!url)
        return;
    while (!signal?.aborted) {
        const client = await attempt(() => CdpClient.connect(url));
        if (!client)
            return;
        if (signal?.aborted)
            return client.close();
        const stop = () => client.close();
        signal?.addEventListener("abort", stop, { once: true });
        try {
            if (await quitWhenEmpty(client, graceMs, pause))
                return;
        }
        catch {
            // The connection dropped: look again, and stop if the browser is gone.
        }
        finally {
            signal?.removeEventListener("abort", stop);
            client.close();
        }
        if (!signal?.aborted)
            await pause(graceMs);
    }
}
/** True once the browser was told to quit; false when the connection ended first. */
async function quitWhenEmpty(client, graceMs, pause) {
    let pageClosed = () => { };
    client.onEvent = (method) => { if (method === "Target.targetDestroyed")
        pageClosed(); };
    const empty = async () => (await client.send("Target.getTargets", { filter: PAGES })).targetInfos.length === 0;
    await client.send("Target.setDiscoverTargets", { discover: true, filter: PAGES });
    for (;;) {
        const next = new Promise((resolve) => { pageClosed = resolve; });
        if (!(await empty())) {
            if (await Promise.race([next.then(() => false), client.closed.then(() => true)]))
                return false;
            continue;
        }
        // A page can be replaced by another one; only quit if none came.
        await pause(graceMs);
        if (!(await empty()))
            continue;
        await client.send("Browser.close").catch(() => { }); // it may hang up before answering
        return true;
    }
}
