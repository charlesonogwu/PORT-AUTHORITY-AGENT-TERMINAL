import { Lane, laneBrowser } from "./lane.js";
import type { ChromeAttachVerdict } from "./chrome.js";

/**
 * Remembers which browser process a full lane check has already verified.
 *
 * A full check reads the listener table and the process list: about 50 ms on
 * macOS, 120 ms on Linux and far longer on Windows. Doing that before every
 * page action made the check cost more than the action. Chrome and Edge give
 * each browser process a random id, in the DevTools address they report at
 * /json/version, that lasts until the process exits. While the port still
 * answers with the id we verified, it is still that process, and a process
 * can't change its profile, so the earlier verdict holds.
 *
 * Anything else (another id, no answer, an edited lane, Firefox, which has no
 * such id) gets the full check again.
 */

const BROWSER_ID = /\/devtools\/browser\/([0-9a-f-]{36})$/i;

/** The random id of the Chromium process serving `port`, or undefined if it doesn't report one. */
export async function chromiumInstanceId(port: number, timeoutMs = 1_000): Promise<string | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: unknown };
    return typeof webSocketDebuggerUrl === "string" ? BROWSER_ID.exec(webSocketDebuggerUrl)?.[1] : undefined;
  } catch {
    return undefined;
  }
}

export interface VerifiedBrowsersDependencies {
  check(lane: Lane): Promise<ChromeAttachVerdict>;
  instanceId?: (port: number) => Promise<string | undefined>;
}

export interface VerifiedBrowsers {
  /** The lane's attach verdict kind, from memory when the same browser process still answers. */
  verdictKind(lane: Lane): Promise<ChromeAttachVerdict["kind"]>;
}

export function createVerifiedBrowsers(deps: VerifiedBrowsersDependencies): VerifiedBrowsers {
  const readId = deps.instanceId ?? chromiumInstanceId;
  /** Lane id → the exact browser, port and profile verified, and its process id. */
  const verified = new Map<string, string>();

  return {
    async verdictKind(lane) {
      const port = lane.chromeDebugPort;
      if (!port || laneBrowser(lane) === "firefox") return (await deps.check(lane)).kind;
      const keyFor = (id: string): string => JSON.stringify([laneBrowser(lane), port, lane.chromeProfileDir, id]);

      const before = await readId(port);
      if (before && verified.get(lane.id) === keyFor(before)) return "safe-attach";
      verified.delete(lane.id);
      const { kind } = await deps.check(lane);
      // The same id on both sides of the check means the checked process is the one that reported it.
      if (kind === "safe-attach" && before && (await readId(port)) === before) verified.set(lane.id, keyFor(before));
      return kind;
    },
  };
}
