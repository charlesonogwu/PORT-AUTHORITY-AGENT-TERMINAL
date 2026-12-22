// Pure rules for the vault import page: read password-manager CSV exports, merge them, suggest what needs asking first.

/** RFC 4180 CSV: quoted fields may hold commas, quotes and line breaks (passwords and notes do). */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (src[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (quoted) throw new Error("the file ends in the middle of a value; export it again");
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(f => f !== ""));
}

const COLUMNS = { title: ["title", "name"], url: ["url", "website"], username: ["username"], password: ["password"], otp: ["otpauth"], notes: ["notes", "note"] };

/** Logins from an Apple Passwords, Chrome or Edge export. */
export function readExport(text, source) {
  const [header = [], ...rows] = parseCsv(text);
  const names = header.map(h => h.trim().toLowerCase());
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([key, aliases]) => [key, names.findIndex(n => aliases.includes(n))]));
  if (at.url < 0 || at.username < 0 || at.password < 0) throw new Error(`${source} isn't a password export: it needs url, username and password columns`);
  const get = (r, key) => (at[key] < 0 ? "" : r[at[key]] ?? "");
  return rows.map(r => ({
    source, title: get(r, "title").trim(), url: get(r, "url").trim(), username: get(r, "username").trim(), password: get(r, "password"),
    hasExtras: Boolean(get(r, "otp") || get(r, "notes")),
  })).filter(l => l.password);
}

/** The host a login can be used on, or "" if PortPilot can't use it (app-only or plain http). */
export function siteOf(url) {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.toLowerCase() : "";
  } catch { return ""; }
}

const SENSITIVE = new RegExp([
  "bank", "chase", "wellsfargo", "citi(group|cards)?\\.", "capitalone", "americanexpress", "amex", "discover\\.", "usaa", "schwab", "fidelity", "vanguard", "robinhood", "etrade", "creditunion", "\\bcu\\.org", "fcu", "sofi", "ally\\.", "chime", "synchrony", "barclay", "creditkarma", "experian", "equifax", "transunion",
  "paypal", "venmo", "cash\\.app", "zelle", "stripe", "square(up)?\\.", "wise\\.", "affirm", "klarna", "intuit", "quickbooks", "turbotax", "gusto\\.", "adp\\.",
  "coinbase", "binance", "kraken", "crypto", "metamask", "blockchain", "gemini\\.com",
  "accounts\\.google", "google\\.com", "gmail", "apple\\.com", "icloud", "live\\.com", "microsoft", "outlook", "office", "yahoo", "proton", "aol\\.",
  "\\.gov$", "id\\.me", "ssa\\.", "irs\\.", "health", "mychart", "medical", "kaiser", "pharmacy", "insurance",
  "bitwarden", "1password", "lastpass", "dashlane", "github", "gitlab", "cloudflare", "godaddy", "namecheap", "aws\\.amazon", "amazonaws", "vercel", "supabase", "tailscale",
  "verizon", "t-mobile", "att\\.com", "xfinity",
].join("|"), "i");

export const isSensitive = (host, title = "") => SENSITIVE.test(host) || SENSITIVE.test(title);

const bare = host => host.replace(/^www\./, "");
const pretty = host => { const s = bare(host); return s.charAt(0).toUpperCase() + s.slice(1); };

/**
 * Merge exports into one candidate per site + username + password.
 * `existing` is what's already in the vault: [{ name, hosts, username }].
 */
export function buildCandidates(logins, existing) {
  const merged = new Map();
  for (const l of logins) {
    const host = siteOf(l.url);
    const key = JSON.stringify([bare(host) || l.title.toLowerCase(), l.username.toLowerCase(), l.password]);
    const found = merged.get(key);
    merged.set(key, found
      ? { ...found, urls: [...new Set([...found.urls, l.url])], sources: [...new Set([...found.sources, l.source])], hasExtras: found.hasExtras || l.hasExtras }
      : { host, title: l.title, username: l.username, password: l.password, urls: [l.url], sources: [l.source], hasExtras: l.hasExtras });
  }
  const list = [...merged.values()];
  const account = c => JSON.stringify([bare(c.host), c.username.toLowerCase()]);
  const counts = new Map();
  for (const c of list) counts.set(account(c), (counts.get(account(c)) ?? 0) + 1);
  const inVault = new Set(existing.flatMap(e => e.hosts.map(h => JSON.stringify([bare(h), (e.username ?? "").toLowerCase()]))));
  const taken = new Set(existing.map(e => normal(e.name)));
  return list.map((c, i) => {
    const conflict = Boolean(c.host) && counts.get(account(c)) > 1;
    const already = Boolean(c.host) && inVault.has(account(c));
    const base = `${c.host ? pretty(c.host) : c.title || "Login"}${c.username ? ` (${c.username})` : ""}`.slice(0, 90);
    let name = base;
    for (let n = 2; taken.has(normal(name)); n++) name = `${base} ${n}`;
    taken.add(normal(name));
    return { ...c, id: i, name, conflict, already, choice: !c.host || conflict || already ? "skip" : isSensitive(c.host, c.title) ? "ask" : "use" };
  }).sort((a, b) => bare(a.host).localeCompare(bare(b.host)) || a.username.localeCompare(b.username));
}

export const normal = name => name.normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();

/** What the browser page may see: everything but the password. */
export const publicView = c => ({ id: c.id, name: c.name, host: c.host, title: c.title, username: c.username, sources: c.sources, conflict: c.conflict, already: c.already, hasExtras: c.hasExtras, choice: c.choice });

/** Check the person's choices and turn them into Bitwarden's import format. Throws a readable message if something needs fixing. */
export function buildImport(candidates, choices, existingNames, askFolder) {
  const byId = new Map(candidates.map(c => [c.id, c]));
  const names = new Set(existingNames.map(normal));
  const items = [];
  for (const { id, name: rawName, choice } of choices) {
    if (choice === "skip") continue;
    const c = byId.get(id);
    if (!c || (choice !== "use" && choice !== "ask")) throw new Error("the page is out of date; reload it");
    const name = String(rawName ?? "").trim();
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new Error(`give ${c.host || "each login"} a name of 1-100 characters`);
    if (names.has(normal(name))) throw new Error(`two logins are named "${name}"; every name must be different, so agents pick the right one`);
    names.add(normal(name));
    items.push({
      id: `new-${id}`, organizationId: null, folderId: choice === "ask" ? askFolder.id : null, type: 1, reprompt: 0, name, notes: null, favorite: false, collectionIds: null,
      login: { username: c.username, password: c.password, totp: null, uris: c.urls.filter(Boolean).map(uri => ({ uri, match: null })) },
    });
  }
  return { encrypted: false, folders: items.some(i => i.folderId) ? [askFolder] : [], items };
}
