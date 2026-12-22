import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ASK_FIRST_FOLDER,
  allowedHostsFor,
  hostAllowed,
  needsConfirmation,
  normalizeItemName,
  selectVaultItem,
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

test("allowedHostsFor takes hosts from http(s) URIs and bare domains", () => {
  const hosts = allowedHostsFor(item({ uris: [
    { uri: "https://www.amazon.com/ap/signin", match: null },
    { uri: "amazon.co.uk", match: null },
    { uri: "androidapp://com.amazon.mShop", match: null },
  ] }));
  assert.deepEqual(hosts, ["www.amazon.com", "amazon.co.uk"]);
});

test("allowedHostsFor skips URIs set to never match or to a regex", () => {
  const hosts = allowedHostsFor(item({ uris: [
    { uri: "https://a.example.com", match: 5 },
    { uri: "^https://b\\.example\\.com", match: 4 },
    { uri: "https://c.example.com", match: 1 },
  ] }));
  assert.deepEqual(hosts, ["c.example.com"]);
});

test("hostAllowed accepts the saved host and its subdomains over https", () => {
  assert.equal(hostAllowed("https://www.amazon.com/ap/signin?x=1", ["amazon.com"]), true);
  assert.equal(hostAllowed("https://amazon.com/", ["amazon.com"]), true);
});

test("hostAllowed lets a www. URI cover the bare domain and its other subdomains", () => {
  assert.equal(hostAllowed("https://signin.amazon.com/", ["www.amazon.com"]), true);
  assert.equal(hostAllowed("https://amazon.com/", ["www.amazon.com"]), true);
});

test("hostAllowed rejects lookalike and parent domains", () => {
  assert.equal(hostAllowed("https://amazon.com.evil.io/", ["amazon.com"]), false);
  assert.equal(hostAllowed("https://evilamazon.com/", ["amazon.com"]), false);
  assert.equal(hostAllowed("https://com/", ["amazon.com"]), false);
  assert.equal(hostAllowed("https://bank.example.com/", ["login.bank.example.com"]), false);
});

test("hostAllowed requires https except on this computer", () => {
  assert.equal(hostAllowed("http://www.amazon.com/", ["amazon.com"]), false);
  assert.equal(hostAllowed("http://localhost:3000/login", ["localhost"]), true);
  assert.equal(hostAllowed("http://127.0.0.1:8080/", ["127.0.0.1"]), true);
});

test("hostAllowed refuses everything when the item has no sites", () => {
  assert.equal(hostAllowed("https://www.amazon.com/", []), false);
  assert.equal(hostAllowed("not a url", ["amazon.com"]), false);
});

// ── the Ask first folder ───────────────────────────────────────────────────

test("needsConfirmation is true only for items in the Ask first folder", () => {
  const folders = [{ id: "f-ask", name: "ask first" }, { id: "f-shop", name: "Shopping" }];
  assert.equal(ASK_FIRST_FOLDER, "Ask first");
  assert.equal(needsConfirmation(item({ folderId: "f-ask" }), folders), true);
  assert.equal(needsConfirmation(item({ folderId: "f-shop" }), folders), false);
  assert.equal(needsConfirmation(item({ folderId: null }), folders), false);
});
