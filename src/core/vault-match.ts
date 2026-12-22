/**
 * Pure rules for vault sign-in: which saved login a request names, which
 * websites that login may be typed into, and which logins need the user's
 * yes first. No I/O here, so every rule is unit-tested directly.
 */

/** Logins in a Bitwarden folder with this name need the user's yes each time. */
export const ASK_FIRST_FOLDER = "Ask first";

/** Bitwarden URI match types that must never auto-fill from a host comparison. */
const MATCH_REGEX = 4;
const MATCH_NEVER = 5;

export interface VaultUri {
  uri: string;
  match: number | null;
}

/** The parts of a Bitwarden login item the rules need. */
export interface VaultItem {
  id: string;
  name: string;
  folderId: string | null;
  uris: VaultUri[];
}

export interface VaultFolder {
  id: string;
  name: string;
}

export type ItemSelection<T extends VaultItem> =
  | { kind: "one"; item: T }
  | { kind: "many"; items: T[] }
  | { kind: "none"; similar: string[] };

/** Fold case, runs of spaces and curly apostrophes, so "John’s  amazon" names "John's Amazon". */
export function normalizeItemName(name: string): string {
  return name.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Pick the item whose name exactly matches the request. Never guesses: a
 * partial name returns the similar names so the agent can ask the user.
 */
export function selectVaultItem<T extends VaultItem>(items: T[], requested: string): ItemSelection<T> {
  const wanted = normalizeItemName(requested);
  if (!wanted) throw new Error("provide the vault item name, e.g. \"John's Amazon\"");
  const exact = items.filter(i => normalizeItemName(i.name) === wanted);
  if (exact.length === 1) return { kind: "one", item: exact[0]! };
  if (exact.length > 1) return { kind: "many", items: exact };
  const words = wanted.split(" ").filter(w => w.length > 1);
  const similar = items
    .filter(i => {
      const name = normalizeItemName(i.name);
      return name.includes(wanted) || words.some(w => name.includes(w));
    })
    .map(i => i.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 10);
  return { kind: "none", similar };
}

function hostOf(uri: string): string | undefined {
  const raw = uri.trim();
  if (!raw) return undefined;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (hasScheme && !/^https?:\/\//i.test(raw)) return undefined;
  try {
    const url = new URL(hasScheme ? raw : `https://${raw}`);
    return url.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** Hosts this item may be typed into, from its http(s) URIs. Regex and "never" URIs are skipped. */
export function allowedHostsFor(item: VaultItem): string[] {
  const hosts: string[] = [];
  for (const u of item.uris) {
    if (u.match === MATCH_REGEX || u.match === MATCH_NEVER) continue;
    const host = hostOf(u.uri);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * A saved host covers itself and its subdomains. A leading "www." is dropped
 * first, so www.amazon.com also covers amazon.com and signin.amazon.com.
 */
export function hostBase(host: string): string {
  const h = host.toLowerCase();
  return h.startsWith("www.") ? h.slice(4) : h;
}

/** May an item saved for `allowedHosts` be typed into the page at `pageUrl`? */
export function hostAllowed(pageUrl: string, allowedHosts: string[]): boolean {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(host))) return false;
  return allowedHosts.some(saved => {
    const base = hostBase(saved);
    return base.includes(".") || LOCAL_HOSTS.has(base) ? host === base || host.endsWith(`.${base}`) : false;
  });
}

/** True when the item sits in the Ask first folder. */
export function needsConfirmation(item: VaultItem, folders: VaultFolder[]): boolean {
  if (!item.folderId) return false;
  const folder = folders.find(f => f.id === item.folderId);
  return folder !== undefined && normalizeItemName(folder.name) === normalizeItemName(ASK_FIRST_FOLDER);
}
