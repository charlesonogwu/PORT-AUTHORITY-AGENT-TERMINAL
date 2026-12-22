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
  /** Hosts the login is saved for; the page must be one of them (or a subdomain) over https. */
  allowedHosts: string[];
  username: string;
  password: string;
  /** Optional CSS selectors when the page's fields can't be found automatically. */
  usernameSelector?: string;
  passwordSelector?: string;
}

/**
 * Type a saved login into the page. Built for vault sign-in, so it differs
 * from fillExpr in three ways:
 *   - it re-checks the page's site inside the page, at the moment of typing,
 *     so a redirect after the caller's own check can't receive the login;
 *   - the password only ever goes into an <input type="password">;
 *   - the result says which fields were filled and never echoes a value.
 * Fills whatever is on the page, so two-step logins (email, then password)
 * take one call per step.
 */
export function loginFillExpr(input: LoginFillInput): string {
  const bases = input.allowedHosts.map(h => (h.toLowerCase().startsWith("www.") ? h.slice(4) : h).toLowerCase());
  const userSel = input.usernameSelector === undefined ? "null" : lit(input.usernameSelector);
  const passSel = input.passwordSelector === undefined ? "null" : lit(input.passwordSelector);
  return assertParses(
    `JSON.stringify((() => {
      const local = ["localhost", "127.0.0.1", "[::1]", "::1"];
      const host = String(location.hostname).toLowerCase();
      const secure = location.protocol === "https:" || (location.protocol === "http:" && local.includes(host));
      const bases = ${JSON.stringify(bases)};
      const siteOk = secure && bases.some((b) => (b.includes(".") || local.includes(b)) && (host === b || host.endsWith("." + b)));
      if (!siteOk) return { ok: false, code: "site_mismatch", site: location.host };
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
        if (typeOf(pw) !== "password") return { ok: false, code: "not_a_password_field" };
      } else {
        pw = inputs.find((el) => typeOf(el) === "password") || null;
      }
      const textish = inputs.filter((el) => ["text", "email", "tel"].includes(typeOf(el)));
      let user = null;
      if (userSel !== null) {
        user = document.querySelector(userSel);
        if (!user) return { ok: false, code: "selector_not_found", field: "username" };
      } else {
        // With a password field on the page, only look inside its own form, so a
        // header search box is never mistaken for the username.
        const scope = pw ? (pw.form ? textish.filter((el) => el.form === pw.form) : []) : textish;
        user = scope.find((el) => /username|email/i.test(el.autocomplete || ""))
          || scope.find((el) => typeOf(el) === "email")
          || scope.find((el) => /user|email|login|account/i.test((el.name || "") + " " + (el.id || "")))
          || (pw ? scope.filter((el) => el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING).pop() : undefined)
          || null;
      }
      const set = (el, v) => {
        el.focus();
        const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        if (d && d.set) d.set.call(el, v); else el.value = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      const username = ${lit(input.username)};
      const password = ${lit(input.password)};
      const filled = [];
      if (user && username) { set(user, username); filled.push("username"); }
      if (pw && password) { set(pw, password); filled.push("password"); }
      if (filled.length === 0) return { ok: false, code: "no_login_fields" };
      return { ok: true, filled };
    })())`,
  );
}
