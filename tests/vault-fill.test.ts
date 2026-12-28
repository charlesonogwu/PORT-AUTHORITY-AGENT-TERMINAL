import { test } from "node:test";
import assert from "node:assert/strict";
import { loginFillExpr } from "../src/core/pagejs.js";

/**
 * A tiny stand-in for a browser page: just enough DOM for loginFillExpr.
 * The generated expression only uses these globals, so it runs here unchanged.
 */
interface FakeInputInit {
  id?: string;
  type?: string;
  name?: string;
  autocomplete?: string;
  hidden?: boolean;
  disabled?: boolean;
  form?: object | null;
}

class FakeEvent {
  constructor(public type: string, public init?: unknown) {}
}

const LOGIN_FORM = { id: "login-form" };

class FakeInput {
  tagName = "INPUT";
  id: string;
  name: string;
  autocomplete: string;
  disabled: boolean;
  readOnly = false;
  hidden: boolean;
  form: object | null;
  private rawType: string;
  _value = "";
  events: string[] = [];
  focused = false;
  order = 0;
  constructor(init: FakeInputInit) {
    this.id = init.id ?? "";
    this.rawType = init.type ?? "text";
    this.name = init.name ?? "";
    this.autocomplete = init.autocomplete ?? "";
    this.hidden = init.hidden ?? false;
    this.disabled = init.disabled ?? false;
    this.form = init.form === undefined ? LOGIN_FORM : init.form;
  }
  get type(): string { return this.rawType; }
  getAttribute(attr: string): string | null { return attr === "type" ? this.rawType : null; }
  getBoundingClientRect() { return this.hidden ? { width: 0, height: 0 } : { width: 200, height: 30 }; }
  focus() { this.focused = true; }
  dispatchEvent(ev: FakeEvent) { this.events.push(ev.type); return true; }
  compareDocumentPosition(other: FakeInput): number { return other.order > this.order ? 4 : 2; }
}

const inputProto = {};
Object.defineProperty(inputProto, "value", {
  get(this: FakeInput) { return this._value; },
  set(this: FakeInput, v: string) { this._value = v; },
});
Object.setPrototypeOf(FakeInput.prototype, inputProto);

function runFill(expr: string, href: string, inputs: FakeInput[]): Record<string, unknown> {
  inputs.forEach((el, i) => { el.order = i; });
  const url = new URL(href);
  const document = {
    querySelectorAll: (sel: string) => (sel === "input" ? inputs : []),
    querySelector: (sel: string) => (sel.startsWith("#") ? inputs.find(e => e.id === sel.slice(1)) ?? null : null),
  };
  const location = { protocol: url.protocol, hostname: url.hostname, host: url.host, href: url.href };
  const getComputedStyle = () => ({ visibility: "visible", display: "block" });
  const Node = { DOCUMENT_POSITION_FOLLOWING: 4 };
  const HTMLInputElement = { prototype: inputProto };
  const fn = new Function("document", "location", "getComputedStyle", "Node", "Event", "HTMLInputElement", `return (${expr});`);
  return JSON.parse(fn(document, location, getComputedStyle, Node, FakeEvent, HTMLInputElement));
}

const SECRET = "s3cret-\"quote'\n-pw";

function fill(href: string, inputs: FakeInput[], extra: Partial<Parameters<typeof loginFillExpr>[0]> = {}) {
  const expr = loginFillExpr({ rules: [{ type: "domain", base: "amazon.com" }], username: "john@example.com", password: SECRET, ...extra });
  return runFill(expr, href, inputs);
}

test("fills a one-page login form and reports only what was filled", () => {
  const user = new FakeInput({ id: "email", type: "email" });
  const pass = new FakeInput({ id: "pw", type: "password" });
  const result = fill("https://www.amazon.com/ap/signin", [user, pass]);
  assert.deepEqual(result, { ok: true, filled: ["username", "password"] });
  assert.equal(user._value, "john@example.com");
  assert.equal(pass._value, SECRET);
  assert.ok(pass.events.includes("input") && pass.events.includes("change"));
  assert.ok(!JSON.stringify(result).includes(SECRET), "the result must never carry the password");
});

test("fills just the email on the first step of a two-step login", () => {
  const user = new FakeInput({ id: "ap_email", type: "email", name: "email" });
  const search = new FakeInput({ id: "search", type: "text", name: "field-keywords" });
  const result = fill("https://www.amazon.com/ap/signin", [search, user]);
  assert.deepEqual(result, { ok: true, filled: ["username"] });
  assert.equal(search._value, "", "a search box is not a username field");
});

test("fills just the password on the second step", () => {
  const pass = new FakeInput({ id: "ap_password", type: "password" });
  assert.deepEqual(fill("https://www.amazon.com/ap/signin", [pass]), { ok: true, filled: ["password"] });
});

test("refuses a different site without touching any field", () => {
  const user = new FakeInput({ type: "email" });
  const pass = new FakeInput({ type: "password" });
  const result = fill("https://amazon.com.evil.io/login", [user, pass]);
  assert.deepEqual(result, { ok: false, code: "site_mismatch", site: "amazon.com.evil.io" });
  assert.equal(user._value, "");
  assert.equal(pass._value, "");
});

test("refuses plain http", () => {
  const pass = new FakeInput({ type: "password" });
  assert.equal(fill("http://www.amazon.com/", [pass]).code, "site_mismatch");
  assert.equal(pass._value, "");
});

test("skips hidden and disabled fields", () => {
  const hiddenPass = new FakeInput({ type: "password", hidden: true });
  const disabledUser = new FakeInput({ type: "email", disabled: true });
  assert.deepEqual(fill("https://amazon.com/", [hiddenPass, disabledUser]), { ok: false, code: "no_login_fields" });
});

test("uses the text field just before the password when nothing names it", () => {
  const user = new FakeInput({ id: "f1", type: "text", name: "f1" });
  const pass = new FakeInput({ type: "password" });
  assert.deepEqual(fill("https://amazon.com/", [user, pass]), { ok: true, filled: ["username", "password"] });
  assert.equal(user._value, "john@example.com");
});

test("a password-only step leaves the page's search box alone", () => {
  const search = new FakeInput({ id: "twotabsearchtextbox", type: "text", form: { id: "nav-search" } });
  const pass = new FakeInput({ id: "ap_password", type: "password" });
  assert.deepEqual(fill("https://www.amazon.com/ap/signin", [search, pass]), { ok: true, filled: ["password"] });
  assert.equal(search._value, "");
});

test("username guesses stay inside the password's form", () => {
  const header = new FakeInput({ id: "account-search", type: "text", name: "account", form: { id: "header" } });
  const user = new FakeInput({ id: "u", type: "text" });
  const pass = new FakeInput({ type: "password" });
  assert.deepEqual(fill("https://amazon.com/", [header, user, pass]), { ok: true, filled: ["username", "password"] });
  assert.equal(header._value, "");
  assert.equal(user._value, "john@example.com");
});

test("an explicit password selector must point at a password field", () => {
  const visible = new FakeInput({ id: "notes", type: "text" });
  const result = fill("https://amazon.com/", [visible], { passwordSelector: "#notes" });
  assert.deepEqual(result, { ok: false, code: "not_a_password_field" });
  assert.equal(visible._value, "");
});

test("a field given by selector may be read-only until it gets the focus", () => {
  const pass = new FakeInput({ id: "p", type: "password" });
  pass.readOnly = true;
  assert.equal(fill("https://amazon.com/", [pass], { passwordSelector: "#p" }).code, "field_not_usable");
  pass.focus = () => { pass.readOnly = false; };
  assert.equal(fill("https://amazon.com/", [pass], { passwordSelector: "#p" }).ok, true);
  assert.equal(pass._value, SECRET);
});

test("a password field that turns into a text field on focus gets nothing", () => {
  const pass = new FakeInput({ id: "p", type: "password" });
  pass.focus = () => { pass.getAttribute = () => "text"; };
  for (const extra of [{}, { passwordSelector: "#p" }]) assert.equal(fill("https://amazon.com/", [pass], extra).code, "not_a_password_field");
  assert.equal(pass._value, "");
});

test("a field given by selector must be visible, editable and of the right kind", () => {
  const hiddenPass = new FakeInput({ id: "p", type: "password", hidden: true });
  assert.deepEqual(fill("https://amazon.com/", [hiddenPass], { passwordSelector: "#p" }), { ok: false, code: "field_not_usable", field: "password" });
  assert.equal(hiddenPass._value, "");
  const pass = new FakeInput({ id: "ok", type: "password" });
  for (const wrong of [new FakeInput({ id: "u", hidden: true }), new FakeInput({ id: "u", disabled: true }), new FakeInput({ id: "u", type: "password" })]) {
    assert.deepEqual(fill("https://amazon.com/", [pass, wrong], { usernameSelector: "#u" }), { ok: false, code: "field_not_usable", field: "username" });
    assert.equal(wrong._value + pass._value, "", "nothing is typed when one field is refused");
  }
  const div = Object.assign(new FakeInput({ id: "d", type: "password" }), { tagName: "DIV" });
  assert.deepEqual(fill("https://amazon.com/", [div], { passwordSelector: "#d" }), { ok: false, code: "not_a_password_field" });
});

test("an explicit selector that matches nothing is reported", () => {
  const pass = new FakeInput({ type: "password" });
  assert.deepEqual(fill("https://amazon.com/", [pass], { usernameSelector: "#missing" }), { ok: false, code: "selector_not_found", field: "username" });
});

test("an item without a username fills only the password", () => {
  const user = new FakeInput({ type: "email" });
  const pass = new FakeInput({ type: "password" });
  assert.deepEqual(fill("https://amazon.com/", [user, pass], { username: "" }), { ok: true, filled: ["password"] });
  assert.equal(user._value, "");
});

test("host, prefix and exact rules are checked in the page too", () => {
  const pass = () => new FakeInput({ type: "password" });
  assert.equal(fill("https://user.example.com/", [pass()], { rules: [{ type: "host", host: "example.com" }] }).code, "site_mismatch");
  assert.equal(fill("https://example.com:8443/", [pass()], { rules: [{ type: "host", host: "example.com:8443" }] }).ok, true);
  assert.equal(fill("https://example.com/login?a=1", [pass()], { rules: [{ type: "prefix", url: "https://example.com/login" }] }).ok, true);
  assert.equal(fill("https://example.com/other", [pass()], { rules: [{ type: "prefix", url: "https://example.com/login" }] }).code, "site_mismatch");
  assert.equal(fill("https://example.com/login?a=1", [pass()], { rules: [{ type: "exact", url: "https://example.com/login" }] }).code, "site_mismatch");
});

test("without a password field, two likely username boxes are not guessed between", () => {
  const login = new FakeInput({ id: "loginId", type: "text", name: "loginId", form: null });
  const newsletter = new FakeInput({ id: "newsletter", type: "email", name: "email", form: { id: "footer" } });
  assert.deepEqual(fill("https://amazon.com/", [login, newsletter]), { ok: false, code: "ambiguous_username_field" });
  assert.equal(login._value, "");
  assert.equal(newsletter._value, "");
});

test("without a password field, autocomplete=username wins over other boxes", () => {
  const login = new FakeInput({ id: "user", type: "text", name: "user", autocomplete: "username" });
  const newsletter = new FakeInput({ id: "newsletter", type: "email", name: "email", form: { id: "footer" } });
  assert.deepEqual(fill("https://amazon.com/", [newsletter, login]), { ok: true, filled: ["username"] });
  assert.equal(login._value, "john@example.com");
});

test("without a password field, a newsletter box with autocomplete=email is not the username", () => {
  const login = new FakeInput({ id: "loginId", type: "text", name: "loginId", form: null });
  const newsletter = new FakeInput({ id: "nl", type: "email", name: "subscribe", autocomplete: "email", form: { id: "footer" } });
  assert.deepEqual(fill("https://amazon.com/", [login, newsletter]), { ok: false, code: "ambiguous_username_field" });
  assert.equal(newsletter._value, "");
});

test("without a password field, two autocomplete=username boxes are not guessed between", () => {
  const a = new FakeInput({ id: "a", type: "text", autocomplete: "username" });
  const b = new FakeInput({ id: "b", type: "text", autocomplete: "username", form: { id: "other" } });
  assert.deepEqual(fill("https://amazon.com/", [a, b]), { ok: false, code: "ambiguous_username_field" });
});

test("without a password field, one email box alone is filled", () => {
  const email = new FakeInput({ id: "identifierId", type: "email", autocomplete: "email" });
  assert.deepEqual(fill("https://amazon.com/", [email]), { ok: true, filled: ["username"] });
  assert.equal(email._value, "john@example.com");
});

test("hostile values stay string literals", () => {
  const hostile = `'"\`\\); location.href='x'; //\n$\{x\}`;
  const expr = loginFillExpr({ rules: [{ type: "domain", base: hostile }, { type: "exact", url: hostile }], username: hostile, password: hostile, usernameSelector: hostile });
  assert.doesNotThrow(() => new Function(`return (${expr});`));
  assert.ok(expr.includes(JSON.stringify(hostile)));
});
