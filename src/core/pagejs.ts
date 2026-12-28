/**
 * In-page JavaScript snippets shared by BOTH page-control drivers (BiDi for
 * Firefox, CDP for Chrome/Edge). Every snippet is a single EXPRESSION that
 * evaluates to a JSON string, so both protocols get back `{type:"string"}`
 * and the driver just JSON.parses it — identical semantics in every browser.
 *
 * All user-supplied fragments (selectors, values, expressions) are embedded
 * via JSON.stringify so quotes/backslashes/newlines can never break out of
 * the generated code.
 */

import type { LoginRule } from "./vault-match.js";

/** Embed a user string safely inside generated JS. */
function lit(value: string): string {
  return JSON.stringify(value);
}

/** Guard: every expression we build must parse as valid JS. Catches
 *  generator bugs (unbalanced braces etc.) before they reach a browser. */
export function assertParses(expr: string): string {
  // new Function only PARSES here — nothing is executed.
  new Function(`return (${expr});`);
  return expr;
}

/** Page metadata: url, title, readyState. */
export function metaExpr(): string {
  return assertParses(
    `JSON.stringify({ url: location.href, title: document.title, readyState: document.readyState })`,
  );
}

/** Visible text of the page (or of the first element matching `selector`),
 *  trimmed and capped so a huge page can't flood the agent's context. */
export function textExpr(selector: string | undefined, maxChars: number): string {
  const target = selector === undefined ? "document.body" : `document.querySelector(${lit(selector)})`;
  return assertParses(
    `JSON.stringify((() => {
      const el = ${target};
      if (!el) return { found: false, text: "" };
      const t = (el.innerText ?? el.textContent ?? "").trim();
      return { found: true, truncated: t.length > ${maxChars}, text: t.slice(0, ${maxChars}) };
    })())`,
  );
}

/** Click the first element matching `selector` (scrolls it into view first). */
export function clickExpr(selector: string): string {
  return assertParses(
    `JSON.stringify((() => {
      const el = document.querySelector(${lit(selector)});
      if (!el) return { clicked: false, error: "no element matches selector" };
      el.scrollIntoView({ block: "center", inline: "center" });
      el.click();
      return { clicked: true };
    })())`,
  );
}

/**
 * Fill a form control and fire the events frameworks listen for. Handles
 * <input>/<textarea>/<select> plus contenteditable. React needs the native
 * value setter so its synthetic-event layer sees the change.
 */
export function fillExpr(selector: string, value: string): string {
  return assertParses(
    `JSON.stringify((() => {
      const el = document.querySelector(${lit(selector)});
      if (!el) return { filled: false, error: "no element matches selector" };
      el.focus();
      const v = ${lit(value)};
      if (el.isContentEditable) {
        el.textContent = v;
      } else if (el.tagName === "SELECT") {
        el.value = v;
      } else {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, v); else el.value = v;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { filled: true, value: el.isContentEditable ? el.textContent : el.value };
    })())`,
  );
}

/**
 * Wrap a caller-supplied EXPRESSION for page_eval. The result is awaited
 * (so `fetch(...).then(r=>r.json())` works) and JSON-stringified in-page;
 * values that can't be JSON-encoded fall back to String(value).
 */
export function evalWrapperExpr(userExpression: string): string {
  // Parse-check the USER expression separately so a syntax error is reported
  // against their code, not our wrapper.
  new Function(`return (${userExpression});`);
  return assertParses(
    `(async () => {
      const __r = await (${userExpression});
      if (__r === undefined) return "null";
      try { return JSON.stringify(__r) ?? JSON.stringify(String(__r)); }
      catch { return JSON.stringify(String(__r)); }
    })()`,
  );
}

export interface LoginFillInput {
  /** Where the login may be typed (see vault-match.ts); checked again here, at the moment of typing. */
  rules: LoginRule[];
  username: string;
  password: string;
  /** Optional CSS selectors when the page's fields can't be found automatically. */
  usernameSelector?: string;
  passwordSelector?: string;
}

/**
 * Type a saved login into the page. Built for vault sign-in, so it differs
 * from fillExpr:
 *   - it must run in an isolated world (CDP) or sandbox (BiDi), where the
 *     page's own scripts can't patch the built-ins it uses or read its source;
 *   - it re-checks the page's site at the moment of typing, mirroring
 *     vault-match.ts, so a redirect after the caller's check gets nothing;
 *   - the password only ever goes into a visible <input type="password">, and
 *     the username into a visible text field, also when a selector is given;
 *   - the result says which fields were filled and never echoes a value.
 * Fills whatever is on the page, so two-step logins (email, then password)
 * take one call per step.
 */
export function loginFillExpr(input: LoginFillInput): string {
  const userSel = input.usernameSelector === undefined ? "null" : lit(input.usernameSelector);
  const passSel = input.passwordSelector === undefined ? "null" : lit(input.passwordSelector);
  return assertParses(
    `JSON.stringify((() => {
      const local = ["localhost", "127.0.0.1", "[::1]", "::1"];
      const hostname = String(location.hostname).toLowerCase();
      const host = String(location.host).toLowerCase();
      const href = String(location.href);
      const secure = location.protocol === "https:" || (location.protocol === "http:" && local.includes(hostname));
      const rules = ${JSON.stringify(input.rules)};
      const allows = (r) => r.type === "domain" ? (hostname === r.base || hostname.endsWith("." + r.base))
        : r.type === "host" ? host === r.host
        : r.type === "prefix" ? href.startsWith(r.url)
        : r.type === "exact" ? href === r.url : false;
      if (!secure || !rules.some(allows)) return { ok: false, code: "site_mismatch", site: location.host };
      const usable = (el) => {
        if (!el || el.disabled || el.readOnly) return false;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        const s = getComputedStyle(el);
        return s.visibility !== "hidden" && s.display !== "none";
      };
      const typeOf = (el) => String(el.getAttribute("type") || "text").toLowerCase();
      const inputs = Array.from(document.querySelectorAll("input")).filter(usable);
      const passSel = ${passSel};
      const userSel = ${userSel};
      let pw = null;
      if (passSel !== null) {
        pw = document.querySelector(passSel);
        if (!pw) return { ok: false, code: "selector_not_found", field: "password" };
        if (pw.tagName !== "INPUT" || typeOf(pw) !== "password") return { ok: false, code: "not_a_password_field" };
        pw.focus(); // some forms are read-only until focused
        if (!usable(pw)) return { ok: false, code: "field_not_usable", field: "password" };
      } else {
        pw = inputs.find((el) => typeOf(el) === "password") || null;
      }
      const textish = inputs.filter((el) => ["text", "email", "tel"].includes(typeOf(el)));
      const byAutocomplete = (list) => list.filter((el) => /username|email/i.test(el.autocomplete || ""));
      const byName = (list) => list.filter((el) => /user|email|login|account/i.test((el.name || "") + " " + (el.id || "")));
      let user = null;
      if (userSel !== null) {
        user = document.querySelector(userSel);
        if (!user) return { ok: false, code: "selector_not_found", field: "username" };
        if (user.tagName === "INPUT") user.focus();
        if (user.tagName !== "INPUT" || typeOf(user) === "password" || !usable(user)) return { ok: false, code: "field_not_usable", field: "username" };
      } else if (pw) {
        // Only look inside the password's own form, so a header search box is never the username.
        const scope = pw.form ? textish.filter((el) => el.form === pw.form) : [];
        user = byAutocomplete(scope)[0]
          || scope.find((el) => typeOf(el) === "email")
          || byName(scope)[0]
          || scope.filter((el) => el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING).pop()
          || null;
      } else {
        // First step of a two-step login: take a field only when exactly one looks like the username.
        // autocomplete="username" is the site naming its login box; anything weaker (an email
        // box, a name like "email") could just as well be a newsletter signup, so all of those
        // count together and two or more means asking for a selector instead of guessing.
        const marked = textish.filter((el) => /(^|\\s)username(\\s|$)/i.test(el.autocomplete || ""));
        const pick = marked.length ? marked : Array.from(new Set([
          ...byAutocomplete(textish),
          ...byName(textish),
          ...textish.filter((el) => typeOf(el) === "email"),
        ]));
        if (pick.length > 1) return { ok: false, code: "ambiguous_username_field" };
        user = pick[0] || null;
      }
      const set = (el, v) => {
        el.focus();
        // The page's own focus handler may have turned it into a readable field.
        if (el === pw && typeOf(el) !== "password") return false;
        const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        if (d && d.set) d.set.call(el, v); else el.value = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      };
      const username = ${lit(input.username)};
      const password = ${lit(input.password)};
      const filled = [];
      if (user && username) { set(user, username); filled.push("username"); }
      if (pw && password) {
        if (!set(pw, password)) return { ok: false, code: "not_a_password_field" };
        filled.push("password");
      }
      if (filled.length === 0) return { ok: false, code: "no_login_fields" };
      return { ok: true, filled };
    })())`,
  );
}
