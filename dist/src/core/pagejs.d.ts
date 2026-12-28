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
/** Guard: every expression we build must parse as valid JS. Catches
 *  generator bugs (unbalanced braces etc.) before they reach a browser. */
export declare function assertParses(expr: string): string;
/** Page metadata: url, title, readyState. */
export declare function metaExpr(): string;
/** Visible text of the page (or of the first element matching `selector`),
 *  trimmed and capped so a huge page can't flood the agent's context. */
export declare function textExpr(selector: string | undefined, maxChars: number): string;
/** Click the first element matching `selector` (scrolls it into view first). */
export declare function clickExpr(selector: string): string;
/**
 * Fill a form control and fire the events frameworks listen for. Handles
 * <input>/<textarea>/<select> plus contenteditable. React needs the native
 * value setter so its synthetic-event layer sees the change.
 */
export declare function fillExpr(selector: string, value: string): string;
/**
 * Wrap a caller-supplied EXPRESSION for page_eval. The result is awaited
 * (so `fetch(...).then(r=>r.json())` works) and JSON-stringified in-page;
 * values that can't be JSON-encoded fall back to String(value).
 */
export declare function evalWrapperExpr(userExpression: string): string;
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
export declare function loginFillExpr(input: LoginFillInput): string;
