// Usage: node import.mjs <portpilot root> [--no-open] [--leave-out=host,host] <export.csv> [more.csv]
// Opens a page on this computer to choose which exported logins go into the vault.
// Passwords are read from the files and handed to Bitwarden; they are never sent to the page or printed.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildCandidates, buildImport, publicView, readExport } from "./lib.mjs";

const args = process.argv.slice(2);
const open = !args.includes("--no-open");
const leaveOut = new Set(args.filter(a => a.startsWith("--leave-out=")).flatMap(a => a.slice(12).split(",")).map(h => h.trim().toLowerCase()).filter(Boolean));
const [root, ...files] = args.filter(a => a !== "--no-open" && !a.startsWith("--leave-out=")).map(a => resolve(a));
if (!root || files.length === 0) { console.error("usage: node import.mjs <portpilot root> [--no-open] [--leave-out=host,host] <export.csv> [more.csv]"); process.exit(2); }
const core = f => import(pathToFileURL(join(root, "dist/src/core", f)).href);
const { runBw, bwReason, parseBwJson, vaultDir } = await core("bitwarden-cli.js");
const { defaultSecretStore } = await core("secure-store.js");
const { vaultStatus } = await core("vault.js");
const { ASK_FIRST_FOLDER, allowedHostsFor, needsConfirmation } = await core("vault-match.js");

const fail = msg => { console.error(`vault import: ${msg}`); process.exit(2); };
if ((await vaultStatus()).state !== "ready") fail("this computer isn't connected to the vault; run portpilot vault setup");
const session = await defaultSecretStore(vaultDir()).get();
async function bw(what, args) {
  const r = await runBw({ args, session });
  if (r.code !== 0) throw new Error(`${what}: ${bwReason(r)}`);
  return r.stdout;
}
async function readVault() {
  await bw("syncing the vault", ["sync", "--force"]);
  const folders = parseBwJson(await bw("reading folders", ["list", "folders"])).filter(f => f.id);
  const items = parseBwJson(await bw("reading the vault", ["list", "items"])).map(i => ({
    id: i.id, name: i.name, folderId: i.folderId ?? null, username: i.login?.username ?? "",
    uris: (i.login?.uris ?? []).filter(u => typeof u.uri === "string").map(u => ({ uri: u.uri, match: u.match ?? null })),
  }));
  return { folders, items };
}

const logins = [];
for (const file of files) {
  try { logins.push(...readExport(await readFile(file, "utf8"), basename(file).replace(/\.csv$/i, ""))); }
  catch (err) { fail(`${basename(file)}: ${err.message}`); }
}
const before = await readVault().catch(err => fail(err.message));
const askFolder = before.folders.find(f => f.name === ASK_FIRST_FOLDER);
if (!askFolder) fail(`the vault has no "${ASK_FIRST_FOLDER}" folder`);
const found = buildCandidates(logins, before.items.map(i => ({ name: i.name, username: i.username, hosts: allowedHostsFor(i) })));
const unknown = [...leaveOut].filter(h => !found.some(c => c.host === h));
if (unknown.length) fail(`--leave-out has sites that are not in these files: ${unknown.join(", ")}`);
const candidates = found.filter(c => !leaveOut.has(c.host));

async function doImport(choices, deleteFiles) {
  const now = await readVault();
  const data = buildImport(candidates, choices, now.items.map(i => i.name), { id: askFolder.id, name: askFolder.name });
  if (data.items.length === 0) throw new Error("nothing is selected to import");
  const dir = await mkdtemp(join(vaultDir(), "import-"));
  try {
    const file = join(dir, "import.json");
    await writeFile(file, JSON.stringify(data), { mode: 0o600 });
    await bw("importing", ["import", "bitwardenjson", file]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  // Check what really arrived before deleting anything.
  const after = await readVault();
  const old = new Set(now.items.map(i => i.id));
  const added = after.items.filter(i => !old.has(i.id));
  const askNames = new Set(data.items.filter(i => i.folderId).map(i => i.name));
  const ungated = added.filter(i => askNames.has(i.name) && !needsConfirmation(i, after.folders)).map(i => i.name);
  const missing = data.items.length - added.length;
  const result = { imported: added.length, askFirst: askNames.size, missing, ungated: ungated.length, filesDeleted: 0 };
  if (missing || ungated.length) return { ...result, problem: "Not everything arrived as chosen, so the exported files were kept." };
  if (deleteFiles) for (const f of files) { await rm(f, { force: true }); result.filesDeleted++; }
  return result;
}

const token = randomBytes(24).toString("base64url");
const html = await readFile(new URL("./page.html", import.meta.url), "utf8");
let busy = false;
const server = createServer(async (req, res) => {
  const send = (code, body, type = "application/json") => {
    res.writeHead(code, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const port = server.address().port;
  if (req.headers.host !== `127.0.0.1:${port}` || !req.url.startsWith(`/${token}/`)) return send(404, "not found", "text/plain");
  const path = req.url.slice(token.length + 1);
  if (req.method === "GET" && path === "/") return send(200, html, "text/html");
  if (req.method === "GET" && path === "/logins") return send(200, { files: files.map(f => basename(f)), logins: candidates.map(publicView) });
  if (req.method === "POST" && path === "/import") {
    if (busy) return send(409, { error: "an import is already running" });
    busy = true;
    try {
      let body = "";
      for await (const chunk of req) { body += chunk; if (body.length > 5_000_000) throw new Error("too much data"); }
      const { choices, deleteFiles } = JSON.parse(body);
      const result = await doImport(choices, deleteFiles === true);
      send(200, result);
      console.log(JSON.stringify(result));
      server.close(); setTimeout(() => process.exit(0), 500);
    } catch (err) { busy = false; send(400, { error: err.message }); }
    return;
  }
  send(404, "not found", "text/plain");
});
server.listen(0, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${server.address().port}/${token}/`;
  console.log(`${candidates.length} logins found${leaveOut.size ? `, ${found.length - candidates.length} left out` : ""}. Choose what to import here: ${url}`);
  if (!open) return;
  const [cmd, a] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, a, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
});
setTimeout(() => { console.log("closed after 3 hours without an import; the exported files are still there"); process.exit(3); }, 3 * 3600_000).unref();
