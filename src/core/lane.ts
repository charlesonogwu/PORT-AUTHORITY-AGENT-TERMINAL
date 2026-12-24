/**
 * Core domain types for portpilot.
 *
 * A "lane" is one agent's reserved working slot: an app port, a Chrome debug port,
 * a Chrome profile directory, and metadata identifying who owns it.
 */

import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import type { SavedLoginScope } from "./saved-logins.js";

export type LaneStatus = "reserved" | "active" | "stale" | "released";

/** Browser-process state, separate from the lane's allocation status. */
export type BrowserLifecycleState =
  | "starting"
  | "active"
  | "disconnected"
  | "recoverable"
  | "crashed"
  | "closed";

/**
 * Which browser backend a lane launches/coordinates.
 *
 *   - "chrome"  — Chromium family via CDP (--remote-debugging-port). Default.
 *   - "edge"    — Microsoft Edge. Also Chromium, so it speaks real CDP and
 *                 supports every Chrome launch mode; it only differs in binary
 *                 location and process identity.
 *   - "firefox" — Firefox with a dedicated -profile dir. Its debug port serves
 *                 WebDriver BiDi (ws://127.0.0.1:<port>/session), NOT Chrome
 *                 CDP — agents must use a BiDi-capable client (Playwright,
 *                 WebDriver). PortPilot launches + coordinates; it does not
 *                 drive any browser.
 */
export type BrowserKind = "chrome" | "firefox" | "edge";

/** Read a lane's browser defensively: lanes written before the field existed
 *  (or by older versions) are Chrome lanes. */
export function laneBrowser(lane: { browser?: string }): BrowserKind {
  if (lane.browser === "firefox") return "firefox";
  if (lane.browser === "edge") return "edge";
  return "chrome";
}

export interface Lane {
  id: string;
  owner: string;
  project: string;
  cwd: string;
  /**
   * Optional session identifier so the same agent can hold multiple
   * concurrent lanes in the same project (e.g. parallel tasks). Lanes are
   * keyed by (owner, cwd, sessionId); when omitted, the implicit value is
   * `DEFAULT_SESSION_ID` and the lane behaves the same as before.
   */
  sessionId: string;
  /** Set when a 40-character sessionId is known to be a whole name or a
   *  digest. Absent, it may be a longer name cut short by an older version. */
  sessionIdWhole?: true;
  task?: string;
  /** Historical user confirmation only; never proof of current authentication.
   *  `scope` absent = "workspace" (every record written before the field existed). */
  savedLogins?: { website: string; confirmedAt: string; accountLabel?: string; scope?: SavedLoginScope }[];
  /** User-facing name for the intended saved browser account/profile. */
  profileLabel?: string;
  /** Normalized purpose tags used to rediscover this PPID across agents. */
  profilePurposes?: string[];
  appPort?: number;
  /**
   * Remote-debugging port. For Chrome lanes this is the CDP port; for Firefox
   * lanes the same port serves WebDriver BiDi. Field name kept for
   * backwards compatibility with existing registries and callers.
   */
  chromeDebugPort?: number;
  /** Dedicated browser profile dir (--user-data-dir for Chrome, -profile for
   *  Firefox). Field name kept for backwards compatibility. */
  chromeProfileDir: string;
  /** Browser backend. Absent = "chrome" (pre-0.3.7 lanes). */
  browser?: BrowserKind;
  browserScript?: string;
  status: LaneStatus;
  createdAt: string;
  lastSeen: string;
  pid?: number;
  /** Verified browser root pid. `pid` remains for registry compatibility. */
  browserPid?: number;
  /** Supervisor instance that last verified or launched the browser. */
  supervisorId?: string;
  /** Browser process lifecycle, independent of lane reservation status. */
  browserState?: BrowserLifecycleState;
  /** Time the supervisor launched or first verified this browser identity. */
  browserStartedAt?: string;
  notes?: string;
}

/**
 * The implicit session id used when a caller does not supply one. Lanes
 * stored before sessionId existed are read back as if they had this id, so
 * the model is fully backwards compatible.
 */
export const DEFAULT_SESSION_ID = "default";

export interface RegistryFile {
  version: 1;
  lanes: Lane[];
}

export const REGISTRY_VERSION = 1 as const;

export interface PortRange {
  start: number;
  end: number;
}

export class PortRangeError extends Error {
  constructor(label: string, range: PortRange) {
    super(
      `Invalid ${label} port range ${String(range.start)}-${String(range.end)}. ` +
        "Ports must be integers from 1 through 65535 and start must not exceed end.",
    );
    this.name = "PortRangeError";
  }
}

export function validatePortRange(range: PortRange, label = "network"): PortRange {
  if (
    !Number.isInteger(range.start) ||
    !Number.isInteger(range.end) ||
    range.start < 1 ||
    range.end > 65_535 ||
    range.start > range.end
  ) {
    throw new PortRangeError(label, range);
  }
  return range;
}

export const DEFAULT_CHROME_DEBUG_RANGE: PortRange = { start: 9322, end: 9399 };
export const DEFAULT_APP_PORT_RANGE: PortRange = { start: 3000, end: 3099 };

/**
 * A lane is considered stale if it has not checked in within this window.
 * Stale lanes do not block port allocation, but they are still listed.
 */
export const STALE_AFTER_MS = 1000 * 60 * 30;

export function newLaneId(): string {
  return `lane_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function projectSlug(cwd: string): string {
  const base = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "project";
  return base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "project";
}

export function ownerSlug(owner: string): string {
  return owner
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "agent";
}

/**
 * Canonical LLM provider names the dashboard shows in the AGENT column.
 *
 * Order matters: when an `owner` string contains multiple keywords (rare),
 * the earliest match wins. Keep more specific names first.
 */
export const KNOWN_LLM_OWNERS = [
  "claude",
  "codex",
  "gemini",
  "cursor",
  "windsurf",
  "openhands",
  "aider",
  "copilot",
  "chatgpt",
  "goose",
  "opencode",
] as const;

export interface CanonicalOwner {
  /** The agent name we'll show in the dashboard AGENT column. Always one
   *  of KNOWN_LLM_OWNERS, or the literal "agent" fallback. */
  canonical: string;
  /** Any custom suffix the agent typed (e.g. "test-alpha" from
   *  "codex-test-alpha"). Useful as an automatic sessionId. */
  custom?: string;
}

/**
 * Distill a free-form `owner` string down to a canonical LLM provider name.
 *
 * Examples:
 *   "codex-test-alpha"  → { canonical: "codex",  custom: "test-alpha" }
 *   "agent-random-1"    → { canonical: "agent",  custom: "agent-random-1" }
 *   "claude"            → { canonical: "claude" }
 *   "ClAude_v2"         → { canonical: "claude", custom: "v2" }
 *   "batch2-agent-3"    → { canonical: "agent",  custom: "batch2-agent-3" }
 *   ""                  → { canonical: "agent" }
 *
 * Anything we can't recognize as a known LLM falls back to the literal
 * "agent". The original user-supplied string is preserved in `custom` so
 * callers can promote it to `sessionId` automatically and not lose info.
 */
/**
 * Find `name` inside `haystack` at a WORD BOUNDARY: the characters on both
 * sides (when present) must be non-alphanumeric. This is what keeps short
 * agent names from false-matching inside unrelated words — "mongoose" must
 * not canonicalize to "goose", "opencoder" must not become "opencode".
 */
function findBoundaryMatch(haystack: string, name: string): number {
  let idx = haystack.indexOf(name);
  while (idx !== -1) {
    const beforeOk = idx === 0 || !/[a-z0-9]/.test(haystack[idx - 1]!);
    const afterOk = idx + name.length >= haystack.length || !/[a-z0-9]/.test(haystack[idx + name.length]!);
    if (beforeOk && afterOk) return idx;
    idx = haystack.indexOf(name, idx + 1);
  }
  return -1;
}

export function canonicalizeOwner(raw: string | undefined | null): CanonicalOwner {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower.length === 0) return { canonical: "agent" };
  for (const name of KNOWN_LLM_OWNERS) {
    const idx = findBoundaryMatch(lower, name);
    if (idx === -1) continue;
    // Strip the matched LLM name from the raw value to keep any suffix.
    const stripped = (lower.slice(0, idx) + lower.slice(idx + name.length))
      .replace(/^[-_\s]+|[-_\s]+$/g, "")
      .replace(/[-_\s]+/g, "-");
    const result: CanonicalOwner = { canonical: name };
    if (stripped.length > 0) result.custom = stripped;
    return result;
  }
  // No known LLM found — fall back to "agent" but preserve the original
  // string as `custom` so the caller can promote it to sessionId.
  if (lower === "agent") return { canonical: "agent" };
  return { canonical: "agent", custom: lower };
}

export const SESSION_ID_MAX = 40;
const SESSION_DIGEST_LENGTH = 8;

function fullSessionSlug(sessionId: string | undefined | null): string {
  return (sessionId ?? "").toString().trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Normalize a session id to safe filename characters. Empty or missing input
 * collapses to DEFAULT_SESSION_ID so storage is uniform. A name too long for
 * SESSION_ID_MAX keeps its start and ends in a digest of the whole name, so
 * long names that start alike stay distinct.
 */
export function sessionSlug(sessionId: string | undefined | null): string {
  const slug = fullSessionSlug(sessionId);
  if (slug.length <= SESSION_ID_MAX) return slug || DEFAULT_SESSION_ID;
  const digest = createHash("sha256").update(slug).digest("hex").slice(0, SESSION_DIGEST_LENGTH);
  return `${slug.slice(0, SESSION_ID_MAX - SESSION_DIGEST_LENGTH - 1).replace(/-+$/, "")}-${digest}`;
}

/** The id versions up to 0.4.8 gave a name too long for SESSION_ID_MAX: its first 40 characters. Undefined for shorter names. */
export function cutSessionSlug(sessionId: string | undefined | null): string | undefined {
  const slug = fullSessionSlug(sessionId);
  return slug.length > SESSION_ID_MAX ? slug.slice(0, SESSION_ID_MAX) : undefined;
}

/**
 * Read sessionId off a lane defensively — older lanes from before the
 * field existed will not have it set, and we treat them as the default
 * session.
 */
export function laneSessionId(lane: { sessionId?: string }): string {
  const v = lane.sessionId;
  if (typeof v !== "string" || v.trim().length === 0) return DEFAULT_SESSION_ID;
  return v;
}

export function normalizeCwd(cwd: string): string {
  if (!cwd) return cwd;
  // Convert all separators to OS-native, drop trailing separators (except for root).
  let p = cwd.trim();
  // Normalize Windows drive letters to upper-case for stable comparison.
  if (/^[a-z]:[\\/]/.test(p)) p = p[0]!.toUpperCase() + p.slice(1);
  // Replace mixed separators consistently.
  if (process.platform === "win32") {
    p = p.replace(/\//g, "\\");
    p = p.replace(/\\+/g, "\\");
    if (!/^[A-Z]:\\?$/.test(p)) p = p.replace(/\\+$/, "");
  } else {
    p = p.replace(/\\+/g, "/");
    p = p.replace(/\/+/g, "/");
    if (p !== "/") p = p.replace(/\/+$/, "");
  }
  return p;
}

/** `\\?\C:\x` → `C:\x` and `\\?\UNC\srv\share` → `\\srv\share`: the same folder. */
function stripWin32LongPathPrefix(path: string): string {
  if (/^\\\\\?\\UNC\\/i.test(path)) return `\\\\${path.slice(8)}`;
  if (/^\\\\\?\\[a-zA-Z]:/.test(path)) return path.slice(4);
  return path;
}

/** Stable comparison key for lane identity. Windows paths are resolved,
 * separator-normalized, stripped of the `\\?\` long-path prefix, and
 * case-folded because NTFS paths are normally case-insensitive. The stored
 * `cwd` remains human-readable via normalizeCwd. Junctions and symlinks are
 * not resolved: a link and its target are still different lanes. */
export function cwdIdentity(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = cwd.trim();
  if (!trimmed) return trimmed;
  if (platform === "win32") {
    const native = stripWin32LongPathPrefix(trimmed.replace(/\//g, "\\"));
    return win32.resolve(native).replace(/\\+$/, "").toLowerCase();
  }
  return posix.resolve(trimmed.replace(/\\/g, "/")).replace(/\/+$/, "") || "/";
}

export function isStale(lane: Lane, now: number = Date.now()): boolean {
  if (lane.status === "released") return false;
  const last = Date.parse(lane.lastSeen);
  if (!Number.isFinite(last)) return true;
  return now - last > STALE_AFTER_MS;
}
