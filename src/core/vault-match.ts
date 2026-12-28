/**
 * Pure rules for vault sign-in: which saved login a request names, which
 * pages that login may be typed into, and which logins need the user's yes
 * first. No I/O here, so every rule is unit-tested directly.
 */

/** Logins in a Bitwarden folder with this name (or nested under it) need the user's yes each time. */
export const ASK_FIRST_FOLDER = "Ask first";

/** Bitwarden's URI match types. null means the account default, which is Domain. */
const MATCH_DOMAIN = 0;
const MATCH_HOST = 1;
const MATCH_STARTS_WITH = 2;
const MATCH_EXACT = 3;

export interface VaultUri {
  uri: string;
  match: number | null;
}

/** The parts of a Bitwarden login item the rules need. */
export interface VaultItem {
  id: string;
  name: string;
  folderId: string | null;
  /** Bitwarden's "master password re-prompt". */
  reprompt?: boolean;
  uris: VaultUri[];
}

export interface VaultFolder {
  id: string;
  name: string;
}

/**
 * Where a login may be typed, from one saved URI:
 *   domain: the base domain and its subdomains (Bitwarden's default)
 *   host:   exactly this host and port
 *   prefix: URLs starting with this one; exact: only this URL
 * Every rule also needs https, except on this computer.
 */
export type LoginRule =
  | { type: "domain"; base: string }
  | { type: "host"; host: string }
  | { type: "prefix"; url: string }
  | { type: "exact"; url: string };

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

function parseWebUri(uri: string): URL | undefined {
  const raw = uri.trim();
  if (!raw) return undefined;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (hasScheme && !/^https?:\/\//i.test(raw)) return undefined;
  try {
    const url = new URL(hasScheme ? raw : `https://${raw}`);
    return url.hostname ? url : undefined;
  } catch {
    return undefined;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Two-label endings shared by unrelated organizations (gov.uk, co.uk, com.au…).
 * Not a full public suffix list, which PortPilot avoids as a dependency; it
 * covers the common shapes so "www.gov.uk" never widens to every *.gov.uk.
 */
const SHARED_SUFFIX = /^(?:co|com|gov|ac|org|net|edu|nhs|mil|ltd|plc|sch|police|mod|or|ne|go|gob|gouv|govt|nic|res|info|biz)\.[a-z]{2}$/;

function isSharedSuffix(host: string): boolean {
  return !host.includes(".") ? !LOCAL_HOSTS.has(host) : SHARED_SUFFIX.test(host);
}

/**
 * Hosts whose subdomains belong to their customers: a login saved for the host
 * itself must never be typed into somebody's shop, blog or app there. Not
 * complete either; the "Host" match setting in Bitwarden does this for any site.
 */
const CUSTOMER_SUBDOMAINS = new Set([
  "altervista.org", "amazonaws.com", "azurewebsites.net", "bigcartel.com", "blogspot.com", "carrd.co", "cloudfront.net",
  "firebaseapp.com", "fly.dev", "github.io", "gitlab.io", "glitch.me", "herokuapp.com", "itch.io", "livejournal.com", "myshopify.com", "neocities.org", "netlify.app", "ngrok.app", "ngrok.io",
  "ngrok-free.app", "notion.site", "onrender.com", "pages.dev", "railway.app", "replit.app", "repl.co", "sharepoint.com",
  "squarespace.com", "substack.com", "surge.sh", "trycloudflare.com", "tumblr.com", "vercel.app", "web.app", "webflow.io",
  "weebly.com", "windows.net", "wixsite.com", "wordpress.com", "workers.dev", "zendesk.com",
]);

/** The base a Domain rule covers: drop a leading www. unless that would leave a shared suffix. */
function domainBase(hostname: string): string | undefined {
  const host = hostname.toLowerCase();
  const stripped = host.startsWith("www.") ? host.slice(4) : host;
  const base = isSharedSuffix(stripped) ? host : stripped;
  return isSharedSuffix(base) ? undefined : base;
}

/** The rules a login item's URIs allow. Regex, "never" and non-web URIs give none. */
export function loginRulesFor(item: VaultItem): LoginRule[] {
  const rules: LoginRule[] = [];
  for (const u of item.uris) {
    const url = parseWebUri(u.uri);
    if (!url) continue;
    const match = u.match ?? MATCH_DOMAIN;
    if (match === MATCH_DOMAIN) {
      const base = domainBase(url.hostname);
      if (base && CUSTOMER_SUBDOMAINS.has(base)) rules.push({ type: "host", host: base }, { type: "host", host: `www.${base}` });
      else if (base) rules.push({ type: "domain", base });
    } else if (match === MATCH_HOST) rules.push({ type: "host", host: url.host.toLowerCase() });
    else if (match === MATCH_STARTS_WITH) rules.push({ type: "prefix", url: url.href });
    else if (match === MATCH_EXACT) rules.push({ type: "exact", url: url.href });
    // 4 (regular expression) and 5 (never) are never used for filling.
  }
  return rules;
}

/** Hosts an item is saved for, for showing to agents. */
export function allowedHostsFor(item: VaultItem): string[] {
  const hosts: string[] = [];
  for (const u of item.uris) {
    if (u.match === 4 || u.match === 5) continue;
    const host = parseWebUri(u.uri)?.hostname.toLowerCase();
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

/** Does one rule allow this page? Shared with the in-page check in pagejs.ts, which mirrors it. */
export function ruleAllows(rule: LoginRule, page: { href: string; host: string; hostname: string }): boolean {
  if (rule.type === "domain") return page.hostname === rule.base || page.hostname.endsWith(`.${rule.base}`);
  if (rule.type === "host") return page.host === rule.host;
  if (rule.type === "prefix") return page.href.startsWith(rule.url);
  return page.href === rule.url;
}

/** May a login with these rules be typed into the page at `pageUrl`? */
export function urlAllowed(pageUrl: string, rules: LoginRule[]): boolean {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(hostname))) return false;
  const page = { href: url.href, host: url.host.toLowerCase(), hostname };
  return rules.some(rule => ruleAllows(rule, page));
}

/** True when the item asks for the master password again, or sits in Ask first, a folder nested in it, or a folder this computer can't see. */
export function needsConfirmation(item: VaultItem, folders: VaultFolder[]): boolean {
  if (item.reprompt) return true;
  if (!item.folderId) return false;
  const folder = folders.find(f => f.id === item.folderId);
  if (!folder) return true;
  const name = normalizeItemName(folder.name);
  const ask = normalizeItemName(ASK_FIRST_FOLDER);
  return name === ask || name.startsWith(`${ask}/`);
}
