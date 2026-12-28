import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CdpClient, browserSocketUrl, listCdpPages } from "./cdp.js";
import { laneBrowser } from "./lane.js";
import { openQuietWindow } from "./mac-app.js";
/**
 * Keeps agent browsers out of the user's way on Windows.
 *
 * Chrome activates the window it starts with, which takes the keyboard from
 * whatever the user is typing in. Starting it with a "don't activate" flag only
 * helps until its last window was a maximized one. What always works is the
 * macOS way: start without a window, then ask for one over CDP in the
 * background. Windows still opens it on top, without the keyboard, so a small
 * helper puts it behind, or off the taskbar if it is an off-screen one.
 */
// tsx runs src/core; the published build runs dist/src/core.
const HELPER_FILE = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../scripts/window-quiet.ps1" : "../../../scripts/window-quiet.ps1", import.meta.url));
const HELPER_START_MS = 3_000;
/**
 * Run the helper. Resolves once it is watching for the window ("list" doesn't
 * watch: once it is done). Without PowerShell the window is just left as it is.
 */
async function runHelper(action, pid) {
    const helper = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER_FILE, "-Action", action, "-ProcessId", String(Math.trunc(pid))], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
    });
    helper.unref();
    await new Promise((resolve) => {
        const timer = setTimeout(resolve, HELPER_START_MS);
        const done = () => { clearTimeout(timer); resolve(); };
        helper.stdout.once("data", done);
        helper.once("error", done);
        helper.once("exit", done);
    });
}
/** Open a browser's first window: behind the user's, or (mode "background") off-screen and off the taskbar. */
export async function openFirstWindow(port, url, launched) {
    if (launched.pid !== undefined)
        await runHelper(launched.mode === "background" ? "unlist" : "behind", launched.pid);
    await openQuietWindow(port, url);
}
/**
 * Open a page for an agent in a window of its own, kept out of the way like the
 * browser's first one. Chrome takes the keyboard for a new tab, and one opened
 * hidden is paused and takes many seconds to screenshot.
 */
export async function openPageWindow(port, pid) {
    const pages = await listCdpPages(port);
    const client = await CdpClient.connect(await browserSocketUrl(port));
    let parked = false;
    try {
        const { userAgent } = (await client.send("Browser.getVersion"));
        if (userAgent.includes("Headless"))
            return String((await client.send("Target.createTarget", { url: "about:blank" })).targetId);
        if (pages[0]) {
            const { bounds } = (await client.send("Browser.getWindowForTarget", { targetId: pages[0].id }));
            parked = isParked(bounds);
        }
    }
    finally {
        client.close();
    }
    if (pid !== undefined)
        await runHelper(parked ? "unlist" : "behind", pid);
    return openQuietWindow(port, "about:blank", parked ? { left: -32_000, top: -32_000, width: 1280, height: 1000 } : {});
}
/** Give a running Chrome or Edge a window if it has none, for the moment between its last window closing and it quitting. */
export async function ensureWindowsWindow(lane, url) {
    if (laneBrowser(lane) === "firefox")
        return false;
    if ((await listCdpPages(lane.chromeDebugPort)).length > 0)
        return false;
    await openQuietWindow(lane.chromeDebugPort, url || "chrome://newtab/");
    return true;
}
/** Windows parks minimized and off-screen windows around -32000; no real monitor is there. */
const PARKED = -10_000;
function isParked(bounds) {
    return bounds.windowState !== "minimized" && (bounds.left ?? 0) <= PARKED;
}
/** Put a browser's off-screen (mode "background") windows on the desktop and the taskbar. Does nothing to ones that are there already. */
export async function bringOnScreen(port, pid) {
    const pages = await listCdpPages(port);
    const client = await CdpClient.connect(await browserSocketUrl(port));
    let moved = 0;
    try {
        for (const page of pages) {
            const { windowId, bounds } = (await client.send("Browser.getWindowForTarget", { targetId: page.id }));
            if (!isParked(bounds))
                continue;
            const place = 60 + 30 * (moved++ % 10);
            await client.send("Browser.setWindowBounds", { windowId, bounds: { left: place, top: place } });
        }
    }
    finally {
        client.close();
    }
    if (moved > 0)
        await runHelper("list", pid);
}
