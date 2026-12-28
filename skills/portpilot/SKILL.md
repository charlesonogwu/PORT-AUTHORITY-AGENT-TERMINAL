---
name: portpilot
description: Complete a requested browser task through PortPilot MCP. Use when the user invokes $portpilot or /portpilot, selects PortPilot from the skill menu, explicitly asks to use PortPilot for browsing, or asks an agent to sign in with a saved vault login such as "sign in to John's Amazon". This is browser automation, not work on PortPilot's source code.
---

<!-- managed-by-portpilot:portpilot-skill-v1 -->

# PortPilot browser task

Carry out the supplied browser task in the current conversation using the connected PortPilot MCP tools. The server may be named `portpilot` or `port-authority-agent-terminal`; identify it by its tools. If it is unavailable, explain that PortPilot must be connected and stop instead of substituting another browser, web search, direct CDP client, or browser launcher.

If the invocation contains no task, ask what the user wants PortPilot to do.

## Task identity

Use the absolute native project path as `cwd`, your integration's owner name, and one `sessionId` for this whole task, so this task gets its own browser and every call reuses it. Make the sessionId from lowercase letters, digits and hyphens, at most 40 characters, starting with something stable for the task, for example `t3-` plus the first 8 characters of the thread ID plus a short topic (`t3-9f3a1c2b-ebay-search`). Write it down and pass exactly the same value on every call. A different task gets a different sessionId; never use `default` or another task's sessionId. Keep the returned immutable `laneId` and use it for subsequent operations.

PortPilot's general tool descriptions warn that every extra sessionId starts another browser. That is about extra browsers within one task: inside this task, keep using this one sessionId and open more pages with `page_newtab`.

Owners include `codex`, `claude`, `cursor`, `opencode`, and `gemini`; use `agent` for Grok, with a stable `grok-` session prefix. Do not put task suffixes in `owner`.

## Saved login or new browser

For an explicitly requested saved website login, call `find_saved_login` with the exact workspace and website first. It matches logins saved in that workspace and global ones saved from any workspace. With one match, open its exact immutable `laneId`. With zero matches, check `vault_list`: if the vault has a login the user could mean, follow "Sign in from the vault" below, otherwise report that no saved login was found. With several, ask which account to use. Do not create a replacement profile for a saved login. Call `remember_login` only after the user explicitly confirms that the login worked; add `scope: "global"` only when the user wants that account reusable from every project.

Otherwise call `open` with this task's owner, cwd, sessionId, and requested URL. Omit `browser` unless the user chose one. On macOS and Windows browsers open and work behind the user's windows; call `show_browser` only when the user must do something in the browser themselves, such as a CAPTCHA, or asked to see it. Use visible mode when the user needs to interact, and background/headless mode when appropriate for the task. Never use a personal browser profile.

If `open` reports that the browser was already running, its `url` and `mode` were not applied: navigate with `page_goto` instead (unless it says `reopenedWindow`, which did open the url).

## Complete and verify

Use PortPilot's `page_tabs`, `page_goto`, `page_newtab`, `page_closetab`, `page_text`, `page_eval`, `page_click`, `page_fill`, and `page_screenshot` as needed. Prefer new tabs inside this task's browser to extra browser processes. Page tools act on the first tab unless you pass `tab` (an id or index from `page_tabs` or `page_newtab`), so pass `tab` on every page call once the browser has more than one tab; saved-login browsers are shared and may already have other tabs. Close each tab you opened with `page_closetab` when you are done with it, unless the user asked to see it. Verify navigation and actions from returned page state before reporting success.

Keep browser scope and permissions within the user's request. Invoking this skill does not authorize unrelated external actions or create a new agent thread.

## Sign in from the vault

When the user asks you to sign in with a saved login ("sign in to John's Amazon", "log into Chase"), PortPilot types it from the user's Bitwarden vault. You never see or handle the password.

1. Call `vault_status`. If it isn't `ready`, stop and tell the user this computer needs `portpilot vault setup`; don't try another way.
2. Call `vault_list` and find the item whose name matches what the user said. If no name matches exactly, or several could, ask the user which one. Never guess between "John's Amazon" and "Tyler's Amazon".
3. Open the browser for that person: use their saved login browser if `find_saved_login` has one, otherwise `open` with a sessionId for that account (for example `t3-<thread>-johns-amazon`), so different people's accounts never share a browser. Go to the site's sign-in page.
4. Call `vault_sign_in` with the lane's `laneId` and the exact item name. It fills only what is on the page and does not submit, so click Continue, Next or Sign in yourself. Two-step logins need one call per step. If the result has `stale: true`, Bitwarden couldn't be reached and the login came from the last sync (`lastSync`); tell the user.
5. Items marked Ask first (banks, main email) fail with `needs_confirmation`. Ask the user in chat whether to sign in to that item now. Only after they say yes, call again with `userConfirmed: true`. A yes covers this one sign-in, not later ones.
6. After signing in, check the page shows the expected account before doing anything else. Signing in is not permission to buy, pay, transfer money or change settings; ask for those as usual.

When a service has several accounts ("Tyler's Supabase", "Work Supabase"), `vault_list` shows the `projects` each one is used for. If the user names a project instead of an account, use the login that lists it; if none or several do, ask. After you create a project in an account, or see it there while signed in, save it with `vault_link_project` (`remove: true` when it is deleted or moved). The list is only what agents and the user recorded, so check the account itself before relying on it. Store project names only, never keys, passwords or connection strings.

If the site texts or emails a sign-in code, get to the page that asks for it, then ask the user for the code. Use the harness's private input box if it has one (`request_secret` in T3 Code), otherwise chat. Say which site and account it is for. Enter it right away, since codes expire in minutes, and delete any file it came in. Use a code only for the sign-in the user asked for. CAPTCHAs and approvals in a phone app still need the user. Never read password fields back with `page_eval`, `page_text` or screenshots, and never put a password in chat, files or commands. If the user offers a password in chat, tell them to save it in Bitwarden instead, or use `portpilot vault add` with files they write privately.

## Finish

On macOS, `release_lane` also closes tabs you left behind that were never the one showing. Most tabs were, so close yours with `page_closetab` first. Otherwise `release_lane` only clears bookkeeping; it never closes the browser, and after it PortPilot can no longer find that browser to close it. To close a browser, call `close_browser` with its `laneId` first, and only when the user asked or when it is a temporary browser you created for this task. Leave saved-login browsers the user expects to revisit open.
