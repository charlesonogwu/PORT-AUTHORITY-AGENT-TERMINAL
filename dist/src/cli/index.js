#!/usr/bin/env node
import process from "node:process";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { adoptProfileLane, allocateLane, checkLane, findFreePort } from "../core/allocator.js";
import { isStale, laneBrowser, normalizeCwd } from "../core/lane.js";
import { AmbiguousLaneError, DEFAULT_PRUNE_AGE_MS, filterLanes, listLanes, markStaleLanes, pruneReleasedLanes, rememberLaneProfile, removeLane, resolveLaneSelector, setLaneStatus, touchLane } from "../core/registry.js";
import { scanPorts, hasSonar } from "../core/scanner.js";
import { evaluateChromeAttach, isSafeInitialUrl, launchChromeForLane, resolveChromeMode } from "../core/chrome.js";
import { assertModeSupported, browserLabel, launchBrowserForLane, normalizeBrowserKind } from "../core/browsers.js";
import { openPageController, showMacBrowser, tidyMacTabs } from "../core/pagecontrol.js";
import { portpilotHome, profilesDir, registryPath } from "../core/paths.js";
import { deleteProfileDir, forgetProfile, listProfiles, selectPruneCandidates } from "../core/profiles.js";
import { configForMachine, configPath, loadConfig, saveConfig, recommendForMachine } from "../core/config.js";
import { installShortcut, shortcutStatus, uninstallShortcut } from "./shortcut.js";
import { installMcpFor } from "./install-mcp.js";
import { installAgentSkill } from "./install-skill.js";
import { formatMissingDependencyMessage, isMissingDependencyError, missingDependencyName } from "./mcp-preflight.js";
import { flagBool, flagLoginScope, flagString, flagStrings, parseArgs, parseDurationMs, parsePortRange } from "./args.js";
import { formatLanesTable, formatReserveBlock } from "./format.js";
import { HELP } from "./help.js";
import { launchPersistentBrowser } from "../supervisor/routing.js";
import { rememberSavedLogin, findSavedLogins } from "../core/saved-logins.js";
import { SKIP_CURRENT_FOLDER } from "../core/system-program.js";
import { cmdVault } from "./vault-cmd.js";
// Also covers what the programs started from here start themselves.
if (process.platform === "win32")
    Object.assign(process.env, SKIP_CURRENT_FOLDER);
function fail(ctx, message, code = 1) {
    if (ctx.json)
        ctx.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n");
    else
        ctx.stderr.write(`portpilot: ${message}\n`);
    process.exit(code);
}
function emit(ctx, payload) {
    ctx.stdout.write(JSON.stringify(payload, null, ctx.json ? 2 : 0) + "\n");
}
function requireOwnerCwd(ctx) {
    const owner = flagString(ctx.args, "owner");
    const cwd = flagString(ctx.args, "cwd");
    if (!owner)
        fail(ctx, "missing required --owner");
    if (!cwd)
        fail(ctx, "missing required --cwd");
    return { owner: owner, cwd: normalizeCwd(cwd) };
}
async function selectedLane(ctx, includeReleased = false) {
    const laneId = flagString(ctx.args, "lane-id");
    try {
        if (laneId) {
            const lane = await resolveLaneSelector({ laneId, includeReleased });
            if (!lane)
                fail(ctx, `no lane found for immutable PPID ${laneId}`, 2);
            return lane;
        }
        const { owner, cwd } = requireOwnerCwd(ctx);
        const sessionId = flagString(ctx.args, "session");
        const lane = await resolveLaneSelector({ owner, cwd, ...(sessionId ? { sessionId } : {}), includeReleased });
        if (!lane)
            fail(ctx, `no lane found for owner=${owner} cwd=${cwd}${sessionId ? ` session=${sessionId}` : ""}`, 2);
        return lane;
    }
    catch (error) {
        if (error instanceof AmbiguousLaneError)
            fail(ctx, error.message, 2);
        throw error;
    }
}
async function cmdList(ctx) {
    const cwd = flagString(ctx.args, "cwd");
    if ("cwd" in ctx.args.flags && !cwd?.trim())
        fail(ctx, "--cwd must not be blank", 2);
    const purpose = flagString(ctx.args, "purpose");
    const owner = flagString(ctx.args, "owner");
    const lanes = filterLanes(await listLanes(), {
        ...(cwd ? { cwd } : {}),
        ...(purpose ? { purpose } : {}),
        ...(owner ? { owner } : {}),
        includeReleased: true,
    });
    const reconnect = lanes.length === 1 ? {
        command: `portpilot open --lane-id ${lanes[0].id}`,
        reason: "one exact saved profile matched; reopen this PPID instead of creating a new lane",
    } : null;
    if (ctx.json) {
        emit(ctx, { ok: true, lanes, reconnect });
        return;
    }
    if (lanes.length === 0) {
        ctx.stdout.write("No lanes registered.\n");
        return;
    }
    ctx.stdout.write(formatLanesTable(lanes) + "\n");
    if (reconnect)
        ctx.stdout.write(`\nReopen exact profile: ${reconnect.command}\n`);
}
function loginScope(ctx) {
    try {
        return flagLoginScope(ctx.args);
    }
    catch (error) {
        fail(ctx, error.message, 2);
    }
}
async function cmdRememberLogin(ctx) {
    const laneId = flagString(ctx.args, "lane-id");
    const website = flagString(ctx.args, "website");
    if (!laneId?.trim())
        fail(ctx, "missing required --lane-id", 2);
    if (!website?.trim())
        fail(ctx, "missing required --website", 2);
    const confirmed = ctx.args.flags.confirmed === true || ctx.args.flags.confirmed === "true";
    if (!confirmed)
        fail(ctx, "--confirmed is required, only after the user confirms this website login", 2);
    const scope = loginScope(ctx);
    const lane = await rememberSavedLogin(laneId, { website: website, confirmed, accountLabel: flagString(ctx.args, "account-label"), scope });
    if (ctx.json)
        emit(ctx, { ok: true, lane });
    else
        ctx.stdout.write(`Remembered confirmed website login for PPID ${lane.id}. This does not prove current authentication.\n`);
}
async function cmdFindLogin(ctx) {
    const cwd = flagString(ctx.args, "cwd");
    const website = flagString(ctx.args, "website");
    const scope = loginScope(ctx);
    if ("cwd" in ctx.args.flags ? !cwd?.trim() : scope !== "global")
        fail(ctx, "--cwd is required and must not be blank (omit it only with --global)", 2);
    if (!website?.trim())
        fail(ctx, "missing required --website", 2);
    const result = await findSavedLogins({ cwd, website: website, accountLabel: flagString(ctx.args, "account-label"), scope });
    const error = result.lanes.length === 0
        ? "No saved login matches. Do not create a replacement profile."
        : result.lanes.length > 1 ? "Multiple saved logins match. Ask the user which PPID/account to use; do not create a replacement profile."
            : !result.reconnect ? `Saved profile unavailable for PPID ${result.lanes[0].id}. Ask the user to restore or verify this exact managed profile; do not create a replacement profile.` : undefined;
    if (ctx.json)
        emit(ctx, { ok: !error, ...result, ...(error ? { error } : {}) });
    else {
        if (result.lanes.length)
            ctx.stdout.write(formatLanesTable(result.lanes) + "\n");
        if (error)
            ctx.stderr.write(error + "\n");
        else if (result.reconnect)
            ctx.stdout.write(`Reopen exact profile: ${result.reconnect.command}\nThis record does not prove current authentication.\n`);
    }
    if (error)
        process.exitCode = 2;
}
async function cmdRememberProfile(ctx) {
    const laneId = flagString(ctx.args, "lane-id");
    const label = flagString(ctx.args, "label");
    const purposes = flagStrings(ctx.args, "purpose");
    if (!laneId)
        fail(ctx, "missing required --lane-id", 2);
    if (!label && purposes.length === 0)
        fail(ctx, "provide --label and/or at least one --purpose", 2);
    const lane = await rememberLaneProfile(laneId, { ...(label ? { label } : {}), purposes });
    if (!lane)
        fail(ctx, `no lane found for immutable PPID ${laneId}`, 2);
    if (ctx.json)
        emit(ctx, { ok: true, lane });
    else
        ctx.stdout.write(`Remembered ${lane.profileLabel ?? lane.id}: ${(lane.profilePurposes ?? []).join(", ") || "no purpose tags"}\n`);
}
async function cmdStatus(ctx) {
    await markStaleLanes();
    const lanes = await listLanes();
    const scan = await scanPorts();
    const sonar = await hasSonar().catch(() => false);
    const warnings = [];
    for (const lane of lanes) {
        if (lane.status === "released")
            continue;
        const verdict = evaluateChromeAttach(lane, scan.observations);
        if (verdict.kind === "unsafe-foreign-chrome" || verdict.kind === "unsafe-unknown") {
            warnings.push({ laneId: lane.id, message: `Chrome port ${lane.chromeDebugPort} held by foreign process` });
        }
        if (isStale(lane)) {
            warnings.push({ laneId: lane.id, message: `Lane has not checked in recently (lastSeen=${lane.lastSeen})` });
        }
    }
    if (ctx.json) {
        emit(ctx, {
            ok: true,
            sonarAvailable: sonar,
            scanSource: scan.source,
            scanErrors: scan.errors,
            lanes,
            observations: scan.observations,
            warnings,
        });
        return;
    }
    ctx.stdout.write(`Storage:        ${registryPath()}\n`);
    ctx.stdout.write(`Sonar:          ${sonar ? "available" : "not found (using native fallback)"}\n`);
    ctx.stdout.write(`Scan source:    ${scan.source}\n`);
    if (scan.errors.length)
        ctx.stdout.write(`Scan errors:    ${scan.errors.join("; ")}\n`);
    ctx.stdout.write("\nLanes:\n");
    if (lanes.length === 0)
        ctx.stdout.write("  (none)\n");
    else
        ctx.stdout.write(formatLanesTable(lanes) + "\n");
    if (warnings.length > 0) {
        ctx.stdout.write("\nWarnings:\n");
        for (const w of warnings)
            ctx.stdout.write(`  - ${w.laneId}: ${w.message}\n`);
    }
}
async function cmdReserve(ctx) {
    const { owner, cwd } = requireOwnerCwd(ctx);
    const sessionId = flagString(ctx.args, "session");
    const task = flagString(ctx.args, "task");
    const browserScript = flagString(ctx.args, "browser-script");
    const appRange = parsePortRange(flagString(ctx.args, "app-range"));
    const chromeRange = parsePortRange(flagString(ctx.args, "chrome-range"));
    const withApp = !flagBool(ctx.args, "no-app-port", false);
    const withChrome = !flagBool(ctx.args, "no-chrome-port", false);
    const reserveBrowserFlag = flagString(ctx.args, "browser");
    const browser = normalizeBrowserKind(reserveBrowserFlag);
    if (reserveBrowserFlag && !browser) {
        fail(ctx, `unknown --browser "${reserveBrowserFlag}". Valid values: chrome, edge, firefox.`, 1);
    }
    const result = await allocateLane({
        owner,
        cwd,
        sessionId,
        task,
        browserScript,
        appPortRange: appRange,
        chromeDebugRange: chromeRange,
        withAppPort: withApp,
        withChromePort: withChrome,
        ...(browser ? { browser } : {}),
    });
    await mkdir(result.lane.chromeProfileDir, { recursive: true }).catch(() => { });
    if (ctx.json) {
        emit(ctx, { ok: true, alreadyExisted: result.alreadyExisted, lane: result.lane });
        return;
    }
    ctx.stdout.write(formatReserveBlock(result.lane) + "\n");
    if (result.alreadyExisted)
        ctx.stdout.write("\n(reused existing reservation)\n");
}
async function cmdAdoptProfile(ctx) {
    const { owner, cwd } = requireOwnerCwd(ctx);
    const profileDir = flagString(ctx.args, "profile-dir");
    if (!profileDir)
        fail(ctx, "missing required --profile-dir");
    const browserFlag = flagString(ctx.args, "browser");
    const browser = normalizeBrowserKind(browserFlag) ?? "chrome";
    if (browserFlag && !normalizeBrowserKind(browserFlag)) {
        fail(ctx, `unknown --browser "${browserFlag}". Valid values: chrome, edge, firefox.`);
    }
    const result = await adoptProfileLane({
        owner,
        cwd,
        sessionId: flagString(ctx.args, "session"),
        task: flagString(ctx.args, "task"),
        profileDir: profileDir,
        browser,
    });
    if (ctx.json)
        emit(ctx, { ok: true, adopted: true, lane: result.lane });
    else
        ctx.stdout.write(`Adopted ${result.lane.chromeProfileDir}\nImmutable PPID: ${result.lane.id}\n`);
}
async function cmdCheck(ctx) {
    const lane = await selectedLane(ctx);
    await touchLane(lane.id);
    const result = await checkLane(lane);
    const verdict = result.verdict;
    const safe = verdict.kind === "safe-free" || verdict.kind === "safe-attach";
    if (safe && lane.status === "reserved") {
        await setLaneStatus(lane.id, "active");
    }
    if (ctx.json) {
        emit(ctx, { ok: safe, verdict, lane, appPortInUse: result.appPortInUse, scanSource: result.scanSource, scanErrors: result.scanErrors });
        if (!safe)
            process.exit(3);
        return;
    }
    ctx.stdout.write(`Lane ${lane.id} (${lane.owner} / ${lane.project})\n`);
    ctx.stdout.write(`  Chrome debug port:   ${lane.chromeDebugPort ?? "(none)"}\n`);
    ctx.stdout.write(`  Chrome profile dir:  ${lane.chromeProfileDir}\n`);
    ctx.stdout.write(`  App port:            ${lane.appPort ?? "(none)"} ${result.appPortInUse ? "[in use]" : "[free]"}\n`);
    ctx.stdout.write(`  Verdict:             ${verdict.kind}\n`);
    if (verdict.kind === "unsafe-foreign-chrome") {
        ctx.stdout.write(`  Found profile:       ${verdict.foundProfile ?? "(none)"}\n`);
        ctx.stdout.write(`  Foreign command:     ${verdict.observation.command ?? "?"} (pid=${verdict.observation.pid ?? "?"})\n`);
        ctx.stdout.write(`\nDO NOT attach. Another agent owns this Chrome instance.\n`);
        process.exit(3);
    }
    if (verdict.kind === "unsafe-unknown") {
        ctx.stdout.write(`  Foreign command:     ${verdict.observation.command ?? "?"} (pid=${verdict.observation.pid ?? "?"})\n`);
        ctx.stdout.write(`\nDO NOT attach. Port is held by a non-Chrome process.\n`);
        process.exit(3);
    }
    if (verdict.kind === "safe-free")
        ctx.stdout.write(`  Status:              port is free, you may launch Chrome.\n`);
    if (verdict.kind === "safe-attach")
        ctx.stdout.write(`  Status:              your Chrome is already running, you may attach.\n`);
}
async function cmdRelease(ctx) {
    const lane = await selectedLane(ctx, true);
    await tidyMacTabs(lane, { finished: true });
    if (flagBool(ctx.args, "remove")) {
        await removeLane(lane.id);
        if (ctx.json)
            emit(ctx, { ok: true, removed: true, laneId: lane.id });
        else
            ctx.stdout.write(`Removed lane ${lane.id}.\n`);
        return;
    }
    const updated = await setLaneStatus(lane.id, "released");
    if (ctx.json)
        emit(ctx, { ok: true, released: true, lane: updated });
    else
        ctx.stdout.write(`Released lane ${lane.id}. (Chrome was NOT killed; close it yourself if needed.)\n`);
}
async function cmdNext(ctx) {
    const range = parsePortRange(flagString(ctx.args, "range"));
    const port = await findFreePort({ range });
    if (port === undefined)
        fail(ctx, "no free port in range", 4);
    if (ctx.json)
        emit(ctx, { ok: true, port });
    else
        ctx.stdout.write(String(port) + "\n");
}
async function cmdDoctor(ctx) {
    await markStaleLanes();
    const lanes = await listLanes();
    const scan = await scanPorts();
    const sonar = await hasSonar().catch(() => false);
    const issues = [];
    if (!sonar)
        issues.push({ severity: "info", message: "Sonar not installed; using native port scan. Install Sonar for richer process info." });
    if (scan.source === "empty")
        issues.push({ severity: "error", message: "Could not run any port scanner.", suggestion: "Install lsof / ss on Unix, or ensure powershell.exe is available on Windows." });
    for (const lane of lanes) {
        if (lane.status === "released")
            continue;
        const verdict = evaluateChromeAttach(lane, scan.observations);
        if (verdict.kind === "unsafe-foreign-chrome") {
            issues.push({
                laneId: lane.id,
                severity: "error",
                message: `Chrome debug port ${lane.chromeDebugPort} is held by Chrome with profile "${verdict.foundProfile ?? "unknown"}", which does not match this lane.`,
                suggestion: `Close the foreign Chrome instance, or release this lane: portpilot release --owner ${lane.owner} --cwd ${JSON.stringify(lane.cwd)}`,
            });
        }
        if (verdict.kind === "unsafe-unknown") {
            issues.push({
                laneId: lane.id,
                severity: "error",
                message: `Chrome debug port ${lane.chromeDebugPort} is held by ${verdict.observation.command ?? "an unknown process"} (pid=${verdict.observation.pid ?? "?"}).`,
                suggestion: `Reassign this lane to a free port: portpilot release --owner ${lane.owner} --cwd ${JSON.stringify(lane.cwd)} && portpilot reserve --owner ${lane.owner} --cwd ${JSON.stringify(lane.cwd)}`,
            });
        }
        if (lane.status === "stale") {
            issues.push({
                laneId: lane.id,
                severity: "warn",
                message: `Lane ${lane.id} is stale (lastSeen=${lane.lastSeen}).`,
                suggestion: `If the agent is no longer running, release it: portpilot release --owner ${lane.owner} --cwd ${JSON.stringify(lane.cwd)}`,
            });
        }
    }
    // Detect duplicate Chrome ports across lanes
    const seen = new Map();
    for (const lane of lanes) {
        if (lane.status === "released")
            continue;
        if (typeof lane.chromeDebugPort !== "number")
            continue;
        const arr = seen.get(lane.chromeDebugPort) ?? [];
        arr.push(lane.id);
        seen.set(lane.chromeDebugPort, arr);
    }
    for (const [port, ids] of seen) {
        if (ids.length > 1) {
            issues.push({
                severity: "error",
                message: `Multiple lanes claim Chrome debug port ${port}: ${ids.join(", ")}.`,
                suggestion: "This should not happen. Release all but one and re-reserve.",
            });
        }
    }
    // Suggest prune when there are many old released entries — released
    // lanes are paperwork; if the registry has > 10 of them, a prune helps.
    const released = lanes.filter((l) => l.status === "released");
    if (released.length > 10) {
        issues.push({
            severity: "info",
            message: `${released.length} released lanes in registry (paperwork only — they don't claim ports).`,
            suggestion: "portpilot prune --all   (preview with --dry-run first)",
        });
    }
    if (ctx.json) {
        emit(ctx, { ok: issues.every((i) => i.severity !== "error"), home: portpilotHome(), profilesDir: profilesDir(), sonarAvailable: sonar, scanSource: scan.source, lanes, issues });
        return;
    }
    ctx.stdout.write(`Home:           ${portpilotHome()}\n`);
    ctx.stdout.write(`Profiles dir:   ${profilesDir()}\n`);
    ctx.stdout.write(`Sonar:          ${sonar ? "available" : "not installed"}\n`);
    ctx.stdout.write(`Scan source:    ${scan.source}\n`);
    ctx.stdout.write(`Lanes:          ${lanes.length}\n\n`);
    if (issues.length === 0) {
        ctx.stdout.write("No issues found.\n");
        return;
    }
    for (const i of issues) {
        const tag = i.severity === "error" ? "[ERROR]" : i.severity === "warn" ? "[WARN] " : "[INFO] ";
        ctx.stdout.write(`${tag} ${i.message}\n`);
        if (i.suggestion)
            ctx.stdout.write(`        suggested: ${i.suggestion}\n`);
    }
    ctx.stdout.write("\nNo destructive action was taken. portpilot will never kill processes automatically.\n");
}
/**
 * `paat open` — one-shot reserve + launch + navigate, for any browser.
 * The CLI mirror of the MCP `open` tool. Chrome is the default; pass
 * `--browser firefox` or `--browser edge` for a dedicated-profile window
 * of that browser.
 */
async function cmdOpen(ctx) {
    const laneId = flagString(ctx.args, "lane-id");
    const exact = laneId ? await resolveLaneSelector({ laneId, includeReleased: true }) : undefined;
    if (laneId && !exact)
        fail(ctx, `no lane found for immutable PPID ${laneId}`, 2);
    const target = exact ? { owner: exact.owner, cwd: exact.cwd } : requireOwnerCwd(ctx);
    const { owner, cwd } = target;
    const sessionId = flagString(ctx.args, "session");
    const task = flagString(ctx.args, "task");
    const url = flagString(ctx.args, "url");
    const browserFlag = flagString(ctx.args, "browser");
    const requestedBrowser = normalizeBrowserKind(browserFlag);
    if (browserFlag && !requestedBrowser) {
        fail(ctx, `unknown --browser "${browserFlag}". Valid values: chrome, edge, firefox.`, 1);
    }
    // No --browser → the allocator resolves it (existing lane's browser, else
    // the config defaultBrowser, else chrome).
    const reserve = await allocateLane({
        owner,
        cwd,
        ...(laneId ? { laneId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(task ? { task } : {}),
        ...(requestedBrowser ? { browser: requestedBrowser } : {}),
    });
    const lane = reserve.lane;
    const browser = laneBrowser(lane);
    const label = browserLabel(browser);
    await mkdir(lane.chromeProfileDir, { recursive: true }).catch(() => { });
    const result = await checkLane(lane);
    if (result.verdict.kind === "unsafe-foreign-chrome" || result.verdict.kind === "unsafe-unknown") {
        fail(ctx, `unsafe to launch ${label} on lane ${lane.id}: ${result.verdict.kind}. Run portpilot doctor for details.`, 3);
    }
    if (result.verdict.kind === "safe-attach") {
        const url = flagString(ctx.args, "url");
        if (url && !isSafeInitialUrl(url))
            fail(ctx, `refusing to open "${url}"`);
        const attached = await launchPersistentBrowser(lane, url ? { initialUrl: url } : {});
        await tidyMacTabs(lane);
        if (ctx.json)
            emit(ctx, { ok: true, alreadyRunning: true, browser, lane, pid: attached.pid, ...(attached.openedWindow ? { reopenedWindow: true } : {}) });
        else if (attached.openedWindow)
            ctx.stdout.write(`${label} was running on port ${lane.chromeDebugPort} without a window. Opened a new one.\n`);
        else
            ctx.stdout.write(`${label} already running on port ${lane.chromeDebugPort} with the matching profile. Reusing it.\n`);
        return;
    }
    const dryRun = flagBool(ctx.args, "dry-run");
    const bin = flagString(ctx.args, "bin");
    const cfg = await loadConfig();
    const mode = resolveChromeMode(flagString(ctx.args, "mode"), cfg.chromeMode);
    try {
        assertModeSupported(browser, mode);
    }
    catch (err) {
        fail(ctx, err.message, 1);
    }
    if (dryRun) {
        const plan = await launchBrowserForLane(lane, {
            dryRun: true,
            binaryPath: bin,
            mode,
            ...(url ? { initialUrl: url } : {}),
        });
        if (ctx.json)
            emit(ctx, { ok: true, launched: false, browser, mode, lane, navigatedTo: url ?? null, command: { binary: plan.binary, args: plan.args } });
        else
            ctx.stdout.write(`Would launch (${browser}, ${mode}): ${plan.binary} ${plan.args.join(" ")}\n`);
        return;
    }
    const launch = await launchPersistentBrowser(lane, {
        binaryPath: bin,
        mode,
        ...(url ? { initialUrl: url } : {}),
    });
    if (ctx.json) {
        emit(ctx, { ok: true, launched: true, browser, mode, lane, pid: launch.pid, navigatedTo: url ?? null, command: launch.command });
        return;
    }
    ctx.stdout.write(`Launched ${label} (pid=${launch.pid ?? "?"}, mode=${mode})\nDebug port: ${lane.chromeDebugPort}\nProfile:    ${lane.chromeProfileDir}\n`);
    if (browser === "firefox") {
        ctx.stdout.write(`Firefox debug port serves WebDriver BiDi (ws://127.0.0.1:${lane.chromeDebugPort}/session), NOT Chrome CDP.\n`);
    }
}
/**
 * `paat page <sub>` — drive the lane's browser: chrome/edge over CDP,
 * firefox over WebDriver BiDi. Same subcommands, same semantics, any backend.
 * Only ever controls the lane's OWN browser (safe-attach verdict required).
 */
async function cmdPage(ctx) {
    const sub = ctx.args.positional[0];
    const subs = ["tabs", "show", "newtab", "closetab", "goto", "eval", "text", "click", "fill", "screenshot"];
    if (!sub || !subs.includes(sub)) {
        fail(ctx, `usage: portpilot page <${subs.join("|")}> --owner <n> --cwd <p> [--session <id>] [--tab <id>] ...`);
    }
    const tab = flagString(ctx.args, "tab");
    const lane = await selectedLane(ctx);
    if (sub === "show") {
        const shown = await showMacBrowser(lane, tab).catch((err) => fail(ctx, err.message, 3));
        if (ctx.json)
            emit(ctx, { ok: shown, shown });
        else
            ctx.stdout.write(shown ? "Brought the browser to the front.\n" : "macOS did not bring the browser to the front.\n");
        return;
    }
    let page;
    try {
        page = await openPageController(lane);
    }
    catch (err) {
        fail(ctx, err.message, 3);
    }
    try {
        let payload;
        switch (sub) {
            case "tabs":
                payload = { tabs: await page.tabs() };
                break;
            case "newtab":
                payload = { tab: await page.newTab(flagString(ctx.args, "url") ?? ctx.args.positional[1]) };
                break;
            case "closetab": {
                const ref = tab ?? ctx.args.positional[1];
                if (!ref)
                    fail(ctx, "page closetab requires --tab <id|index|substring>");
                payload = { result: await page.closeTab(ref) };
                break;
            }
            case "goto": {
                const url = flagString(ctx.args, "url") ?? ctx.args.positional[1];
                if (!url)
                    fail(ctx, "page goto requires --url <url>");
                payload = { page: await page.navigate(url, tab) };
                break;
            }
            case "eval": {
                const expr = flagString(ctx.args, "expr") ?? ctx.args.positional[1];
                if (!expr)
                    fail(ctx, "page eval requires --expr <jsExpression>");
                payload = { value: await page.evalExpression(expr, tab) };
                break;
            }
            case "text":
                payload = { result: await page.text(flagString(ctx.args, "selector"), tab) };
                break;
            case "click": {
                const selector = flagString(ctx.args, "selector") ?? ctx.args.positional[1];
                if (!selector)
                    fail(ctx, "page click requires --selector <css>");
                payload = { result: await page.click(selector, tab) };
                break;
            }
            case "fill": {
                const selector = flagString(ctx.args, "selector");
                const value = flagString(ctx.args, "value");
                if (!selector || value === undefined)
                    fail(ctx, "page fill requires --selector <css> --value <text>");
                payload = { result: await page.fill(selector, value, tab) };
                break;
            }
            case "screenshot":
                payload = { screenshot: await page.screenshot(flagString(ctx.args, "out"), tab) };
                break;
            default:
                fail(ctx, `unknown page subcommand: ${sub}`);
        }
        if (ctx.json)
            emit(ctx, { ok: true, browser: page.browser, ...payload });
        else
            ctx.stdout.write(JSON.stringify({ browser: page.browser, ...payload }, null, 2) + "\n");
    }
    finally {
        await page?.close();
    }
}
async function cmdLaunchChrome(ctx) {
    const lane = await selectedLane(ctx);
    const result = await checkLane(lane);
    if (result.verdict.kind === "unsafe-foreign-chrome" || result.verdict.kind === "unsafe-unknown") {
        fail(ctx, `unsafe to launch Chrome: ${result.verdict.kind}. Run portpilot doctor for details.`, 3);
    }
    if (result.verdict.kind === "safe-attach") {
        const attached = await launchPersistentBrowser(lane, {});
        if (ctx.json)
            emit(ctx, { ok: true, attached: true, lane, pid: attached.pid });
        else
            ctx.stdout.write(`Chrome already running on port ${lane.chromeDebugPort} with the matching profile. Attach instead.\n`);
        return;
    }
    const dryRun = flagBool(ctx.args, "dry-run");
    const bin = flagString(ctx.args, "bin");
    // --mode wins, then PORTPILOT_CHROME_MODE env, then config, then "visible".
    const cfg = await loadConfig();
    const mode = resolveChromeMode(flagString(ctx.args, "mode"), cfg.chromeMode);
    if (dryRun) {
        const plan = await launchChromeForLane(lane, { dryRun: true, binaryPath: bin, mode });
        if (ctx.json)
            emit(ctx, { ok: true, launched: false, mode, lane, command: { binary: plan.binary, args: plan.args } });
        else
            ctx.stdout.write(`Would launch (${mode}): ${plan.binary} ${plan.args.join(" ")}\n`);
        return;
    }
    const launch = await launchPersistentBrowser(lane, { binaryPath: bin, mode });
    if (ctx.json)
        emit(ctx, { ok: true, launched: true, mode, lane, command: launch.command, pid: launch.pid });
    else
        ctx.stdout.write(`Launched ${launch.command?.binary ?? "Chrome"} (pid=${launch.pid ?? "?"}, mode=${mode})\nDebug port: ${lane.chromeDebugPort}\nProfile:    ${lane.chromeProfileDir}\n`);
}
async function cmdCloseBrowser(ctx) {
    const lane = await selectedLane(ctx);
    const { createSupervisorClient } = await import("../supervisor/client.js");
    const result = await createSupervisorClient().close({ laneId: lane.id });
    if (ctx.json)
        emit(ctx, { ok: true, ...result });
    else
        ctx.stdout.write(result.closed ? `Closed browser for ${lane.id}.\n` : `Browser for ${lane.id} was already closed.\n`);
}
async function cmdConfig(ctx) {
    const sub = ctx.args.positional[0] ?? "show";
    switch (sub) {
        case "show": {
            const cfg = await loadConfig();
            if (ctx.json) {
                emit(ctx, { ok: true, path: configPath(), config: cfg });
            }
            else {
                ctx.stdout.write(`Config file:    ${configPath()}\n`);
                ctx.stdout.write(`maxActiveLanes:    ${cfg.maxActiveLanes ?? "(unlimited)"}\n`);
                ctx.stdout.write(`warnAtActiveLanes: ${cfg.warnAtActiveLanes ?? "(disabled)"}\n`);
                ctx.stdout.write(`chromeDebugRange:  ${cfg.chromeDebugRange ? `${cfg.chromeDebugRange.start}-${cfg.chromeDebugRange.end}` : "(default)"}\n`);
                ctx.stdout.write(`appPortRange:      ${cfg.appPortRange ? `${cfg.appPortRange.start}-${cfg.appPortRange.end}` : "(default)"}\n`);
                ctx.stdout.write(`defaultBrowser:    ${cfg.defaultBrowser ?? "(chrome)"}\n`);
            }
            return;
        }
        case "recommend": {
            const rec = recommendForMachine();
            if (ctx.json) {
                emit(ctx, { ok: true, recommendation: rec });
            }
            else {
                ctx.stdout.write(`Total RAM:                  ${rec.totalRamGb} GB\n`);
                ctx.stdout.write(`Recommended maxActiveLanes: ${rec.recommendedMaxActiveLanes}\n`);
                ctx.stdout.write(`Recommended warnAt:         ${rec.recommendedWarnAtActiveLanes}\n`);
                ctx.stdout.write(`Reasoning:                  ${rec.reasoning}\n`);
            }
            return;
        }
        case "init": {
            const force = flagBool(ctx.args, "force");
            const current = force ? { version: 1 } : await loadConfig();
            const { config, recommendation } = configForMachine(current);
            await saveConfig(config);
            if (ctx.json) {
                emit(ctx, { ok: true, path: configPath(), config, recommendation });
            }
            else {
                ctx.stdout.write(`Wrote ${configPath()}\n\n`);
                ctx.stdout.write(`maxActiveLanes:    ${config.maxActiveLanes}\n`);
                ctx.stdout.write(`warnAtActiveLanes: ${config.warnAtActiveLanes}\n`);
                ctx.stdout.write(`chromeDebugRange:  ${config.chromeDebugRange.start}-${config.chromeDebugRange.end}\n`);
                ctx.stdout.write(`appPortRange:      ${config.appPortRange.start}-${config.appPortRange.end}\n\n`);
                ctx.stdout.write(`Tuning rationale:\n  ${recommendation.reasoning}\n`);
            }
            return;
        }
        case "set": {
            const key = ctx.args.positional[1];
            const value = ctx.args.positional[2];
            if (!key || value === undefined)
                fail(ctx, "usage: portpilot config set <key> <value>", 1);
            const cfg = await loadConfig();
            const next = { ...cfg };
            if (key === "maxActiveLanes" || key === "warnAtActiveLanes") {
                const n = Number(value);
                if (!Number.isInteger(n) || n < 0)
                    fail(ctx, `${key} must be a non-negative integer`, 1);
                next[key] = n;
            }
            else if (key === "chromeDebugRange" || key === "appPortRange") {
                const m = /^(\d+)-(\d+)$/.exec(value);
                if (!m)
                    fail(ctx, `${key} must be like 9322-9399`, 1);
                next[key] = { start: Number(m[1]), end: Number(m[2]) };
            }
            else if (key === "defaultBrowser") {
                const b = normalizeBrowserKind(value);
                if (!b)
                    fail(ctx, `defaultBrowser must be chrome, edge, or firefox`, 1);
                next[key] = b;
            }
            else {
                fail(ctx, `unknown key '${key}'. Allowed: maxActiveLanes, warnAtActiveLanes, chromeDebugRange, appPortRange, defaultBrowser`, 1);
            }
            next.version = 1;
            await saveConfig(next);
            if (ctx.json)
                emit(ctx, { ok: true, key, value: next[key] });
            else
                ctx.stdout.write(`Set ${key} = ${JSON.stringify(next[key])} in ${configPath()}\n`);
            return;
        }
        case "path": {
            if (ctx.json)
                emit(ctx, { ok: true, path: configPath() });
            else
                ctx.stdout.write(configPath() + "\n");
            return;
        }
        default:
            fail(ctx, `unknown 'config' subcommand: ${sub}. Try: show, recommend, init [--force], set <key> <value>, path`, 1);
    }
}
async function cmdPrune(ctx) {
    const dryRun = flagBool(ctx.args, "dry-run");
    const all = flagBool(ctx.args, "all");
    const olderThanRaw = flagString(ctx.args, "older-than");
    let olderThanMs;
    if (olderThanRaw) {
        olderThanMs = parseDurationMs(olderThanRaw);
        if (olderThanMs === undefined)
            fail(ctx, `invalid --older-than "${olderThanRaw}". Use e.g. 30m, 24h, 7d`, 1);
    }
    const opts = { dryRun };
    if (all)
        opts.all = true;
    else if (olderThanMs !== undefined)
        opts.olderThanMs = olderThanMs;
    const result = await pruneReleasedLanes(opts);
    if (ctx.json) {
        emit(ctx, {
            ok: true,
            dryRun,
            all,
            olderThanMs: opts.all ? null : (opts.olderThanMs ?? DEFAULT_PRUNE_AGE_MS),
            candidates: result.candidates,
            pruned: result.pruned,
        });
        return;
    }
    if (dryRun) {
        if (result.candidates.length === 0) {
            ctx.stdout.write("No released lanes match. Nothing to prune.\n");
            return;
        }
        ctx.stdout.write(`Would prune ${result.candidates.length} released lane(s):\n`);
        for (const l of result.candidates) {
            ctx.stdout.write(`  - ${l.id}  ${l.owner}/${l.project}  port=${l.chromeDebugPort ?? "-"}  releasedAt=${l.lastSeen}\n`);
        }
        ctx.stdout.write(`\nRe-run without --dry-run to actually remove these.\n`);
        return;
    }
    if (result.pruned.length === 0) {
        ctx.stdout.write("No released lanes pruned.\n");
        return;
    }
    ctx.stdout.write(`Pruned ${result.pruned.length} released lane(s).\n`);
}
async function cmdShortcut(ctx) {
    const sub = ctx.args.positional[0] ?? "status";
    if (sub === "install") {
        if (process.platform !== "win32")
            fail(ctx, "portpilot shortcut is currently Windows-only.", 1);
        const portStr = flagString(ctx.args, "port");
        const port = portStr ? Number(portStr) : undefined;
        if (portStr && (!Number.isInteger(port) || port <= 0))
            fail(ctx, `invalid --port: ${portStr}`, 1);
        try {
            const paths = await installShortcut({
                ...(port !== undefined && { port }),
                ...(flagString(ctx.args, "icon") ? { iconLocation: flagString(ctx.args, "icon") } : {}),
            });
            if (ctx.json)
                emit(ctx, { ok: true, ...paths });
            else {
                ctx.stdout.write(`Installed desktop shortcut.\n\n`);
                ctx.stdout.write(`  shortcut: ${paths.shortcut}\n`);
                ctx.stdout.write(`  launcher: ${paths.launcher}\n\n`);
                ctx.stdout.write(`Double-click the shortcut to open the dashboard.\n`);
                ctx.stdout.write(`The launcher auto-starts the server in a hidden window if it isn't already running.\n`);
            }
        }
        catch (err) {
            fail(ctx, err.message, 1);
        }
        return;
    }
    if (sub === "uninstall") {
        const r = await uninstallShortcut();
        if (ctx.json)
            emit(ctx, { ok: true, ...r });
        else
            ctx.stdout.write(`Uninstalled${r.removedShortcut ? "" : " (shortcut was already absent)"}.\n`);
        return;
    }
    if (sub === "status" || sub === "show") {
        const s = await shortcutStatus();
        if (ctx.json)
            emit(ctx, { ok: true, ...s });
        else {
            ctx.stdout.write(`shortcut: ${s.shortcutExists ? "installed" : "NOT installed"}  (${s.shortcut})\n`);
            ctx.stdout.write(`launcher: ${s.launcherExists ? "installed" : "NOT installed"}  (${s.launcher})\n`);
        }
        return;
    }
    fail(ctx, `unknown 'shortcut' subcommand: ${sub}. Try: install, uninstall, status`, 1);
}
/**
 * `paat dashboard` — spawn the native Tauri dashboard binary.
 *
 * As of v0.2.0 the dashboard is a real Tauri app (WebView2 / WKWebView),
 * not an Express server + Chrome --app=. No port binding, no localhost,
 * no remote-attack-surface concerns. The legacy --port / --host /
 * --allow-remote flags are accepted but ignored (with a warning) so we
 * don't break scripts upgrading from v0.1.x.
 */
async function cmdDashboard(ctx) {
    const legacyPort = flagString(ctx.args, "port");
    const legacyHost = flagString(ctx.args, "host");
    const legacyAllowRemote = flagBool(ctx.args, "allow-remote", false);
    if (legacyPort || legacyHost || legacyAllowRemote) {
        ctx.stderr.write("[paat] note: --port / --host / --allow-remote are no-ops since v0.2.0. " +
            "The dashboard is now a native Tauri app — there's no HTTP server to bind.\n");
    }
    const { launchDashboard } = await import("../dashboard/launch.js");
    const result = await launchDashboard();
    if (!result.ok) {
        if (ctx.json) {
            emit(ctx, { ok: false, error: result.error });
            process.exit(1);
        }
        fail(ctx, result.error ?? "failed to launch dashboard", 1);
    }
    if (ctx.json) {
        emit(ctx, { ok: true, binary: result.binary, pid: result.pid });
    }
    else {
        ctx.stdout.write(`portpilot dashboard launched (pid ${result.pid}).\n`);
        ctx.stdout.write(`binary: ${result.binary}\n`);
    }
    // The child is detached + unref'd, so we exit immediately and the GUI
    // keeps running. This matches the behavior users expect from a desktop
    // app launcher (no terminal session held open).
}
/**
 * `paat dashboard-snapshot --json` — print the full DashboardSnapshot the
 * React UI consumes via Tauri IPC. This is the shape the old Express
 * `/api/snapshot` endpoint returned: summary counters, liveSessions array
 * (with agent inference + Chrome metadata), conflicts, registryHealth, etc.
 *
 * Why a separate command from `paat status`:
 *   `paat status --json` returns the raw lane registry + port scan results.
 *   It's a different, simpler shape designed for terminal use. The dashboard
 *   needs the richer `buildSnapshot()` output (~10x the data) but humans
 *   reading `paat status` don't.
 *
 * Used by:
 *   gui/src-tauri/src/commands/snapshot.rs (shell-out target for the
 *   `get_snapshot` Tauri command the React UI invokes every 2 seconds).
 */
async function cmdDashboardSnapshot(ctx) {
    const { buildSnapshot } = await import("../dashboard/snapshot.js");
    const snap = await buildSnapshot();
    // Always JSON — this command exists for machine consumers (the Tauri shell)
    // and there's no reasonable human-readable fallback for ~3KB of nested data.
    ctx.stdout.write(JSON.stringify(snap) + "\n");
}
/**
 * `paat dashboard-serve`: the desktop dashboard's long-lived helper. It reads
 * one JSON request per stdin line and answers on stdout (protocol in
 * src/dashboard/serve.ts), replacing a fresh `dashboard-snapshot` plus
 * `supervisor status` process pair on every dashboard refresh.
 */
async function cmdDashboardServe() {
    const { runDashboardServer } = await import("../dashboard/serve.js");
    await runDashboardServer(process.stdin, process.stdout);
    // The dashboard has gone. Give the last reply a moment to flush, then exit
    // even if a stray socket or timer would otherwise keep Node alive.
    setTimeout(() => process.exit(0), 2_000).unref();
}
function formatBytes(n) {
    if (n < 1024)
        return `${n} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(1)} ${units[i]}`;
}
async function cmdProfiles(ctx) {
    const sub = ctx.args.positional[0] ?? "list";
    if (sub === "list")
        return cmdProfilesList(ctx);
    if (sub === "prune")
        return cmdProfilesPrune(ctx);
    if (sub === "forget")
        return cmdProfilesForget(ctx);
    fail(ctx, `unknown 'profiles' subcommand: ${sub}. Try: list, prune, forget`, 1);
}
/**
 * `paat profiles forget --profile-dir <path> [--lane <id>]` — erase one lane's
 * saved browser data: delete the profile directory (guarded to the profiles
 * root) and drop the lane from the registry. Chrome must already be closed —
 * this is what the dashboard's Erase button calls after killing the pid.
 */
async function cmdProfilesForget(ctx) {
    const profileDir = flagString(ctx.args, "profile-dir");
    if (!profileDir)
        fail(ctx, "missing required --profile-dir", 1);
    const laneId = flagString(ctx.args, "lane");
    try {
        const r = await forgetProfile({ profileDir: profileDir, ...(laneId ? { laneId } : {}) });
        if (ctx.json) {
            emit(ctx, { ok: true, ...r });
        }
        else {
            ctx.stdout.write(`Erased saved data: ${profileDir}` + (r.removedLane ? ` (and removed lane ${laneId}).\n` : ".\n"));
        }
    }
    catch (err) {
        fail(ctx, `could not erase profile (is Chrome still open?): ${err.message}`, 1);
    }
}
async function cmdProfilesList(ctx) {
    const profiles = await listProfiles();
    const total = profiles.reduce((s, p) => s + p.sizeBytes, 0);
    const reclaimable = profiles.filter((p) => p.status === "orphaned" || p.status === "released");
    const reclaimBytes = reclaimable.reduce((s, p) => s + p.sizeBytes, 0);
    if (ctx.json) {
        emit(ctx, {
            ok: true,
            profilesDir: profilesDir(),
            count: profiles.length,
            totalBytes: total,
            reclaimableBytes: reclaimBytes,
            profiles,
        });
        return;
    }
    ctx.stdout.write(`Profiles dir: ${profilesDir()}\n`);
    ctx.stdout.write(`${profiles.length} profiles, ${formatBytes(total)} total\n\n`);
    if (profiles.length === 0) {
        ctx.stdout.write("No profiles.\n");
        return;
    }
    ctx.stdout.write(`  ${"SIZE".padStart(9)}  ${"STATUS".padEnd(9)}  ${"LAST SEEN".padEnd(19)}  PROFILE\n`);
    for (const p of profiles) {
        const last = p.lastSeen ? p.lastSeen.replace("T", " ").slice(0, 19) : "-";
        ctx.stdout.write(`  ${formatBytes(p.sizeBytes).padStart(9)}  ${p.status.padEnd(9)}  ${last.padEnd(19)}  ${p.name}\n`);
    }
    ctx.stdout.write(`\nReclaimable now (orphaned + released): ${formatBytes(reclaimBytes)} across ${reclaimable.length} profile(s).\n`);
    ctx.stdout.write(`Preview a cleanup with:  portpilot profiles prune        (add --yes to delete)\n`);
}
async function cmdProfilesPrune(ctx) {
    const apply = flagBool(ctx.args, "yes");
    const fOrphaned = flagBool(ctx.args, "orphaned");
    const fReleased = flagBool(ctx.args, "released");
    const fStale = flagBool(ctx.args, "stale");
    const fAll = flagBool(ctx.args, "all");
    const anyStatusFlag = fOrphaned || fReleased || fStale || fAll;
    const olderRaw = flagString(ctx.args, "older-than");
    let olderThanMs;
    if (olderRaw) {
        olderThanMs = parseDurationMs(olderRaw);
        if (olderThanMs === undefined)
            fail(ctx, `invalid --older-than "${olderRaw}". Use e.g. 7d, 24h, 30m`, 1);
    }
    const nameFlag = flagString(ctx.args, "name");
    const names = [...ctx.args.positional.slice(1), ...(nameFlag ? [nameFlag] : [])];
    const hasNames = names.length > 0;
    // Conservative default (no status flags, no name filter): orphaned + released.
    const opts = {
        includeOrphaned: fAll || fOrphaned || (!anyStatusFlag && !hasNames),
        includeReleased: fAll || fReleased || (!anyStatusFlag && !hasNames),
        includeStale: fAll || fStale,
        ...(olderThanMs !== undefined ? { olderThanMs } : {}),
        ...(hasNames ? { names } : {}),
    };
    const profiles = await listProfiles();
    const candidates = selectPruneCandidates(profiles, opts);
    const bytes = candidates.reduce((s, p) => s + p.sizeBytes, 0);
    if (!apply) {
        if (ctx.json) {
            emit(ctx, { ok: true, dryRun: true, wouldRemove: candidates, wouldReclaimBytes: bytes });
            return;
        }
        if (candidates.length === 0) {
            ctx.stdout.write("Nothing to prune with these filters.\n");
            return;
        }
        ctx.stdout.write(`Would remove ${candidates.length} profile(s), reclaiming ${formatBytes(bytes)} (preview — add --yes to delete):\n\n`);
        for (const p of candidates) {
            ctx.stdout.write(`  ${formatBytes(p.sizeBytes).padStart(9)}  ${p.status.padEnd(9)}  ${p.name}\n`);
        }
        ctx.stdout.write(`\nActive/reserved profiles are never removed. Deleting a profile gives up its saved logins.\n` +
            `Re-run with --yes to actually delete.\n`);
        return;
    }
    const removed = [];
    const failed = [];
    for (const p of candidates) {
        try {
            await deleteProfileDir(p.path);
            removed.push({ name: p.name, sizeBytes: p.sizeBytes });
        }
        catch (err) {
            failed.push({ name: p.name, error: err.message });
        }
    }
    const reclaimed = removed.reduce((s, p) => s + p.sizeBytes, 0);
    if (ctx.json) {
        emit(ctx, { ok: failed.length === 0, removed, failed, reclaimedBytes: reclaimed });
        if (failed.length)
            process.exit(1);
        return;
    }
    ctx.stdout.write(`Removed ${removed.length} profile(s), reclaimed ${formatBytes(reclaimed)}.\n`);
    if (failed.length) {
        ctx.stdout.write(`\n${failed.length} could not be removed (likely a Chrome still using it):\n`);
        for (const f of failed)
            ctx.stdout.write(`  ${f.name}: ${f.error}\n`);
        process.exit(1);
    }
}
async function cmdMcp(ctx) {
    // Lazy import to avoid pulling MCP into every CLI invocation. If this install
    // lost its node_modules, the SDK import throws ERR_MODULE_NOT_FOUND at module
    // load and the process would die with no explanation (the agent just sees
    // "MCP server disconnected"). Catch that one case and print the exact fix.
    let mod;
    try {
        mod = await import("../mcp/server.js");
    }
    catch (err) {
        if (isMissingDependencyError(err)) {
            const packageDir = fileURLToPath(new URL("../../../", import.meta.url));
            const missing = missingDependencyName(err);
            ctx.stderr.write(formatMissingDependencyMessage({ packageDir, ...(missing ? { missing } : {}) }));
            process.exit(78); // EX_CONFIG: the install is incomplete, not a runtime bug
        }
        throw err;
    }
    await mod.runMcpStdio();
}
async function cmdSupervisor(ctx) {
    const sub = ctx.args.positional[0] ?? "status";
    if (sub === "serve") {
        const { runProductionSupervisor } = await import("../supervisor/production.js");
        const result = await runProductionSupervisor();
        if (ctx.json)
            emit(ctx, { ok: true, result });
        return;
    }
    if (sub === "status") {
        const { getSupervisorStatus } = await import("../supervisor/client.js");
        const status = await getSupervisorStatus({ timeoutMs: 1_000 });
        if (ctx.json)
            emit(ctx, status);
        else
            ctx.stdout.write(status.running ? `supervisor: running (${status.supervisorId})\n` : "supervisor: not running\n");
        return;
    }
    fail(ctx, `unknown supervisor subcommand: ${sub}. Try: serve, status`, 1);
}
async function cmdInstallMcp(ctx) {
    // Argument shape: paat install-mcp <claude|claude-code|codex|all|--all>
    // Default (no positional) is "all" so the simplest invocation Just Works.
    const VALID = ["claude", "claude-code", "codex"];
    const target = ctx.args.positional[0];
    const allFlag = flagBool(ctx.args, "all");
    let clients;
    if (!target || target === "all" || allFlag) {
        clients = VALID;
    }
    else if (VALID.includes(target)) {
        clients = [target];
    }
    else {
        fail(ctx, `unknown MCP client '${target}'. Try: paat install-mcp <claude|claude-code|codex|all>`);
    }
    const results = [];
    for (const c of clients) {
        try {
            const r = await installMcpFor(c);
            results.push({
                ok: true,
                client: r.client,
                configPath: r.configPath,
                backupPath: r.backupPath,
                action: r.action,
                ...(r.reason ? { reason: r.reason } : {}),
            });
        }
        catch (err) {
            results.push({ ok: false, client: c, error: err.message });
        }
    }
    const wroteAnything = results.some((r) => r.ok && (r.action === "installed" || r.action === "updated"));
    // "skipped" results are not failures — they just mean the target client
    // isn't installed on this machine. Only true errors (thrown) count as !ok.
    const allOk = results.every((r) => r.ok);
    if (ctx.json) {
        emit(ctx, { ok: allOk, results });
        if (!allOk)
            process.exit(1);
        return;
    }
    for (const r of results) {
        if (!r.ok) {
            ctx.stderr.write(`x ${r.client}: ${r.error}\n`);
            continue;
        }
        if (r.action === "skipped") {
            ctx.stdout.write(`- ${r.client}: skipped\n`);
            if (r.reason)
                ctx.stdout.write(`  reason: ${r.reason}\n`);
            continue;
        }
        const actionMsg = r.action === "installed"
            ? "installed"
            : r.action === "updated"
                ? "updated (replaced different command/args)"
                : "already present (no change)";
        ctx.stdout.write(`+ ${r.client}: ${actionMsg}\n`);
        ctx.stdout.write(`  config: ${r.configPath}\n`);
        if (r.backupPath)
            ctx.stdout.write(`  backup: ${r.backupPath}\n`);
    }
    if (wroteAnything) {
        ctx.stdout.write(`\nRestart any open Claude Desktop / Codex Desktop windows to activate the MCP integration.\n`);
    }
    if (!allOk)
        process.exit(1);
}
async function cmdInstallSkill(ctx) {
    const valid = ["codex", "claude"];
    const target = ctx.args.positional[0];
    const allFlag = flagBool(ctx.args, "all");
    const onlyExistingApps = flagBool(ctx.args, "only-existing", false);
    let clients;
    if (!target || target === "all" || allFlag)
        clients = valid;
    else if (valid.includes(target))
        clients = [target];
    else
        fail(ctx, `unknown skill client '${target}'. Try: paat install-skill <codex|claude|all>`);
    const results = [];
    for (const client of clients) {
        try {
            const result = await installAgentSkill(client, { onlyExistingApps });
            results.push({
                client,
                // Under --only-existing (npm postinstall) a folder PortPilot leaves
                // alone is a deliberate outcome, not a failure to re-run.
                ok: result.action !== "conflict" || onlyExistingApps,
                skillDir: result.skillDir,
                backupPath: result.backupPath,
                action: result.action,
                ...(result.reason ? { reason: result.reason } : {}),
            });
        }
        catch (err) {
            results.push({ client, ok: false, error: err.message });
        }
    }
    const allOk = results.every((result) => result.ok);
    if (ctx.json) {
        emit(ctx, { ok: allOk, results });
        if (!allOk)
            process.exit(1);
        return;
    }
    for (const result of results) {
        if (!result.ok) {
            ctx.stderr.write(`x ${result.client}: ${result.reason ?? result.error}\n`);
            continue;
        }
        if (result.action === "skipped") {
            ctx.stdout.write(`- ${result.client}: skipped (${result.reason})\n`);
            continue;
        }
        if (result.action === "conflict") {
            ctx.stdout.write(`- ${result.client}: left unchanged (${result.reason})\n`);
            continue;
        }
        const label = result.action === "installed"
            ? "installed"
            : result.action === "updated"
                ? "updated"
                : "already present (no change)";
        ctx.stdout.write(`+ ${result.client}: ${label}\n`);
        ctx.stdout.write(`  skill: ${result.skillDir}\n`);
        if (result.backupPath)
            ctx.stdout.write(`  backup: ${result.backupPath}\n`);
    }
    const installedFor = results
        .filter((result) => result.ok && result.action !== "skipped" && result.action !== "conflict")
        .map((result) => result.client);
    if (allOk) {
        if (installedFor.length > 0) {
            const names = installedFor.map((client) => (client === "codex" ? "Codex" : "Claude Code")).join(" and ");
            ctx.stdout.write(`\nThe PortPilot skill is set up for ${names}. Restart an open app if it does not refresh automatically.\n`);
        }
    }
    else {
        process.exit(1);
    }
}
async function cmdAutostart(ctx) {
    const sub = ctx.args.positional[0] ?? "status";
    const autostart = await import("./autostart.js");
    if (sub === "install") {
        try {
            const paths = await autostart.installAutostart();
            if (ctx.json)
                emit(ctx, { ok: true, ...paths });
            else {
                ctx.stdout.write(`✓ portpilot will now start automatically when you log in.\n\n`);
                ctx.stdout.write(`  shortcut: ${paths.shortcut}\n`);
                ctx.stdout.write(`  launcher: ${paths.launcher}\n\n`);
                ctx.stdout.write(`Disable any time with:  paat autostart uninstall\n`);
            }
        }
        catch (err) {
            fail(ctx, err.message);
        }
        return;
    }
    if (sub === "uninstall") {
        const r = await autostart.uninstallAutostart();
        if (ctx.json)
            emit(ctx, { ok: true, ...r });
        else if (r.removed)
            ctx.stdout.write(`✓ Removed autostart entry at ${r.path}\n`);
        else
            ctx.stdout.write(`No autostart entry was installed.\n`);
        return;
    }
    if (sub === "status") {
        const r = await autostart.autostartStatus();
        if (ctx.json)
            emit(ctx, { ok: true, ...r });
        else {
            ctx.stdout.write(`Autostart at Windows login: ${r.installed ? "ENABLED" : "disabled"}\n`);
            if (r.shortcut)
                ctx.stdout.write(`Shortcut path: ${r.shortcut}\n`);
        }
        return;
    }
    fail(ctx, `usage: portpilot autostart <install|uninstall|status>`);
}
async function dispatch(args) {
    const ctx = {
        args,
        json: flagBool(args, "json"),
        stdout: process.stdout,
        stderr: process.stderr,
    };
    if (flagBool(args, "help") || flagBool(args, "h")) {
        process.stdout.write(HELP);
        return;
    }
    switch (args.command) {
        case "list":
            return cmdList(ctx);
        case "status":
            return cmdStatus(ctx);
        case "reserve":
            return cmdReserve(ctx);
        case "adopt-profile":
            return cmdAdoptProfile(ctx);
        case "remember-profile":
            return cmdRememberProfile(ctx);
        case "remember-login":
            return cmdRememberLogin(ctx);
        case "find-login":
            return cmdFindLogin(ctx);
        case "check":
            return cmdCheck(ctx);
        case "release":
            return cmdRelease(ctx);
        case "close-browser":
            return cmdCloseBrowser(ctx);
        case "next":
            return cmdNext(ctx);
        case "doctor":
            return cmdDoctor(ctx);
        case "launch-chrome":
            return cmdLaunchChrome(ctx);
        case "open":
            return cmdOpen(ctx);
        case "page":
            return cmdPage(ctx);
        case "vault":
            return cmdVault(ctx);
        case "config":
            return cmdConfig(ctx);
        case "dashboard":
            return cmdDashboard(ctx);
        case "dashboard-snapshot":
            return cmdDashboardSnapshot(ctx);
        case "dashboard-serve":
            return cmdDashboardServe();
        case "shortcut":
            return cmdShortcut(ctx);
        case "install-mcp":
            return cmdInstallMcp(ctx);
        case "install-skill":
            return cmdInstallSkill(ctx);
        case "autostart":
            return cmdAutostart(ctx);
        case "prune":
            return cmdPrune(ctx);
        case "profiles":
            return cmdProfiles(ctx);
        case "mcp":
            return cmdMcp(ctx);
        case "supervisor":
            return cmdSupervisor(ctx);
        case "help":
        case "--help":
        case "-h":
        case undefined:
            process.stdout.write(HELP);
            return;
        default:
            fail(ctx, `unknown command: ${args.command}. Try 'portpilot help'.`);
    }
}
const args = parseArgs(process.argv.slice(2));
dispatch(args).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (flagBool(args, "json")) {
        process.stdout.write(JSON.stringify({ ok: false, error: msg }) + "\n");
    }
    else {
        process.stderr.write(`portpilot: ${msg}\n`);
    }
    process.exit(1);
});
// Used by tests
export { dispatch, parseArgs };
