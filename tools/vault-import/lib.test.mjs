import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCandidates, buildImport, parseCsv, publicView, readExport, siteOf } from "./lib.mjs";
const ASK = { id: "f1", name: "Ask first" };
const APPLE = 'Title,URL,Username,Password,Notes,OTPAuth\r\n"Reddit (joe)",https://www.reddit.com/,joe,"a,b""c\nd",,\r\nChase,https://secure.chase.com/,joe,bankpw,"codes: 1,2",otpauth://x\r\nWifi,,home,wifipw,,\r\n';
const CHROME = "name,url,username,password,note\nreddit.com,https://reddit.com/login,joe,\"a,b\"\"c\nd\",\nshop,https://shop.example/,joe,one,\nshop,https://shop.example/,joe,two,\napp,android://abc@com.app/,joe,x,\n";
const all = () => [...readExport(APPLE, "Apple"), ...readExport(CHROME, "Chrome")];
const find = (l, h) => l.filter(c => c.host.includes(h));

test("CSV keeps commas, quotes and line breaks inside passwords", () => {
  assert.equal(readExport(APPLE, "a")[0].password, 'a,b"c\nd');
  assert.deepEqual(parseCsv("\uFEFFa,b\r\n1,\r\n"), [["a", "b"], ["1", ""]]);
  assert.throws(() => parseCsv('a,"b'), /middle of a value/);
  assert.throws(() => readExport("x,y\n1,2\n", "f.csv"), /isn't a password export/);
});
test("the same login from two places becomes one, with both addresses", () => {
  const r = find(buildCandidates(all(), []), "reddit");
  assert.equal(r.length, 1); assert.deepEqual(r[0].sources, ["Apple", "Chrome"]); assert.equal(r[0].urls.length, 2); assert.equal(r[0].choice, "use");
});
test("banks default to Ask first; conflicts, app-only and saved ones to skip", () => {
  const l = buildCandidates(all(), [{ name: "My Reddit", hosts: ["www.reddit.com"], username: "JOE" }]);
  assert.equal(find(l, "chase")[0].choice, "ask");
  assert.deepEqual(find(l, "shop").map(c => [c.conflict, c.choice]), [[true, "skip"], [true, "skip"]]);
  assert.equal(find(l, "reddit")[0].choice, "skip"); assert.equal(find(l, "reddit")[0].already, true);
  assert.ok(l.filter(c => !c.host).every(c => c.choice === "skip"));
  assert.equal(siteOf("android://x@com.app/"), "");
});
test("names are unique, and the page never gets a password", () => {
  const l = buildCandidates(all(), []);
  assert.equal(new Set(l.map(c => c.name.toLowerCase())).size, l.length);
  const seen = JSON.stringify(l.map(publicView));
  for (const pw of ["bankpw", "wifipw", "a,b", '"two"', "codes: 1"]) assert.ok(!seen.includes(pw));
});
test("the import holds only chosen logins, puts Ask first ones in the folder, and drops notes and codes", () => {
  const l = buildCandidates(all(), []);
  const out = buildImport(l, l.map(c => ({ id: c.id, name: c.name, choice: c.choice })), [], ASK);
  assert.deepEqual(out.items.map(i => [i.login.uris[0].uri.includes("chase"), i.folderId]).sort(), [[false, null], [true, "f1"]].sort());
  assert.ok(!JSON.stringify(out).includes("codes") && !JSON.stringify(out).includes("otpauth"));
  const two = find(l, "shop").map(c => ({ id: c.id, name: "Shop", choice: "use" }));
  assert.throws(() => buildImport(l, two, [], ASK), /two logins are named/);
  assert.throws(() => buildImport(l, [two[0]], ["shop"], ASK), /two logins are named/);
  assert.throws(() => buildImport(l, [{ id: 999, name: "x", choice: "use" }], [], ASK), /out of date/);
});
