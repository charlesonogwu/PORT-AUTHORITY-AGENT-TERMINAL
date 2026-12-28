import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ASK_FIRST_FOLDER,
  allowedHostsFor,
  loginRulesFor,
  needsConfirmation,
  normalizeItemName,
  selectVaultItem,
  urlAllowed,
  type VaultItem,
} from "../src/core/vault-match.js";

function item(overrides: Partial<VaultItem> = {}): VaultItem {
  return {
    id: "id-1",
    name: "John's Amazon",
    folderId: null,
    uris: [{ uri: "https://www.amazon.com/ap/signin", match: null }],
    ...overrides,
  };
}

const allowed = (pageUrl: string, uri: string, match: number | null = null) =>
  urlAllowed(pageUrl, loginRulesFor(item({ uris: [{ uri, match }] })));

// ── item names ──────────────────────────────────────────────────────────────

test("normalizeItemName folds case, spacing and curly apostrophes", () => {
  assert.equal(normalizeItemName("  John’s   AMAZON "), "john's amazon");
});

test("selectVaultItem returns the one exact match", () => {
  const items = [item(), item({ id: "id-2", name: "Tyler's Amazon" })];
  const picked = selectVaultItem(items, "john's amazon");
  assert.equal(picked.kind, "one");
  assert.equal(picked.kind === "one" && picked.item.id, "id-1");
});

test("selectVaultItem never guesses from a partial name", () => {
  const picked = selectVaultItem([item(), item({ id: "id-2", name: "Tyler's Amazon" })], "Amazon");
  assert.equal(picked.kind, "none");
  assert.deepEqual(picked.kind === "none" && picked.similar, ["John's Amazon", "Tyler's Amazon"]);
});

test("selectVaultItem reports duplicates instead of picking one", () => {
  const picked = selectVaultItem([item(), item({ id: "id-2" })], "John's Amazon");
  assert.equal(picked.kind, "many");
  assert.equal(picked.kind === "many" && picked.items.length, 2);
});

test("selectVaultItem rejects a blank request", () => {
  assert.throws(() => selectVaultItem([item()], "   "), /item name/);
});

// ── which sites an item may fill ───────────────────────────────────────────

test("allowedHostsFor lists hosts from http(s) URIs and bare domains, for display", () => {
  const hosts = allowedHostsFor(item({ uris: [
    { uri: "https://www.amazon.com/ap/signin", match: null },
    { uri: "amazon.co.uk", match: null },
    { uri: "androidapp://com.amazon.mShop", match: null },
    { uri: "https://never.example.com", match: 5 },
  ] }));
  assert.deepEqual(hosts, ["www.amazon.com", "amazon.co.uk"]);
});

test("loginRulesFor skips regex, never and non-web URIs", () => {
  assert.deepEqual(loginRulesFor(item({ uris: [
    { uri: "https://a.example.com", match: 5 },
    { uri: "^https://b\\.example\\.com", match: 4 },
    { uri: "androidapp://com.example", match: null },
  ] })), []);
});

test("default and Domain matching cover the saved host and its subdomains over https", () => {
  assert.equal(allowed("https://www.amazon.com/ap/signin?x=1", "amazon.com"), true);
  assert.equal(allowed("https://amazon.com/", "amazon.com", 0), true);
  assert.equal(allowed("https://signin.amazon.com/", "https://www.amazon.com"), true, "www. covers the bare domain");
  assert.equal(allowed("https://amazon.com/", "https://www.amazon.com"), true);
});

test("Domain matching rejects lookalike and parent domains", () => {
  assert.equal(allowed("https://amazon.com.evil.io/", "amazon.com"), false);
  assert.equal(allowed("https://evilamazon.com/", "amazon.com"), false);
  assert.equal(allowed("https://com/", "amazon.com"), false);
  assert.equal(allowed("https://bank.example.com/", "https://login.bank.example.com"), false);
});

test("a login for a host that rents out subdomains never reaches a customer's subdomain", () => {
  for (const saved of ["https://wordpress.com/log-in", "https://www.wordpress.com"]) {
    assert.equal(allowed("https://wordpress.com/log-in", saved), true);
    assert.equal(allowed("https://www.wordpress.com/", saved), true);
    assert.equal(allowed("https://someone.wordpress.com/", saved), false);
    assert.equal(allowed("https://someone.itch.io/", "https://itch.io/login"), false);
  }
  assert.equal(allowed("https://my-shop.myshopify.com/admin", "https://my-shop.myshopify.com"), true);
  assert.equal(allowed("https://other.myshopify.com/admin", "https://my-shop.myshopify.com"), false);
});

test("www. never widens a login to a shared suffix like gov.uk", () => {
  assert.equal(allowed("https://www.gov.uk/sign-in", "https://www.gov.uk"), true);
  assert.equal(allowed("https://other-agency.gov.uk/", "https://www.gov.uk"), false);
  assert.equal(allowed("https://evil.co.uk/", "https://www.co.uk"), false);
  assert.deepEqual(loginRulesFor(item({ uris: [{ uri: "co.uk", match: null }] })), [], "a bare shared suffix is never a site");
});

test("Host matching needs the exact host and port", () => {
  assert.equal(allowed("https://example.com/login", "https://example.com", 1), true);
  assert.equal(allowed("https://user.example.com/", "https://example.com", 1), false);
  assert.equal(allowed("https://example.com:8443/", "https://example.com", 1), false);
  assert.equal(allowed("https://example.com:8443/x", "https://example.com:8443", 1), true);
});

test("Starts with and Exact matching compare the whole URL", () => {
  assert.equal(allowed("https://example.com/login?next=1", "https://example.com/login", 2), true);
  assert.equal(allowed("https://x.example.com/login", "https://example.com/login", 2), false);
  assert.equal(allowed("https://example.com/login", "https://example.com/login", 3), true);
  assert.equal(allowed("https://example.com/login?x", "https://example.com/login", 3), false);
});

test("https is required except on this computer", () => {
  assert.equal(allowed("http://www.amazon.com/", "amazon.com"), false);
  assert.equal(allowed("http://localhost:3000/login", "http://localhost:3000"), true);
  assert.equal(allowed("http://127.0.0.1:8080/", "127.0.0.1"), true);
  assert.equal(allowed("http://example.com/login", "http://example.com/login", 3), false);
});

test("nothing is allowed without rules or with a broken URL", () => {
  assert.equal(urlAllowed("https://www.amazon.com/", []), false);
  assert.equal(allowed("not a url", "amazon.com"), false);
});

// ── the Ask first folder ───────────────────────────────────────────────────

test("needsConfirmation covers Ask first and folders nested in it", () => {
  const folders = [
    { id: "f-ask", name: "ask first" },
    { id: "f-banks", name: "Ask first/Banks" },
    { id: "f-shop", name: "Shopping" },
    { id: "f-like", name: "Ask firstly" },
  ];
  assert.equal(ASK_FIRST_FOLDER, "Ask first");
  assert.equal(needsConfirmation(item({ folderId: "f-ask" }), folders), true);
  assert.equal(needsConfirmation(item({ folderId: "f-banks" }), folders), true);
  assert.equal(needsConfirmation(item({ folderId: "f-shop" }), folders), false);
  assert.equal(needsConfirmation(item({ folderId: "f-like" }), folders), false);
  assert.equal(needsConfirmation(item({ folderId: null }), folders), false);
  assert.equal(needsConfirmation(item({ folderId: null, reprompt: true }), folders), true);
});

test("needsConfirmation fails closed when the folder is unknown", () => {
  assert.equal(needsConfirmation(item({ folderId: "f-missing" }), [{ id: "f-shop", name: "Shopping" }]), true);
});
