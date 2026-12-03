#!/usr/bin/env node
/**
 * Offline self-test: runs the real bootstrap and the real demo against a local
 * stand-in for the 1Claw API and a local copy of the exalumnos.com login form.
 * No account, no network, nothing sent to either real service.
 *
 * It proves the wiring (call order, headers, the username wrapper, the fill,
 * the signed-in check). It cannot prove the real API or the real site agree
 * with the stand-ins.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "../src/lib.mjs";

const HUMAN_KEY = "1ck_selftest";
const ACCOUNT_PW = "account-pw-selftest";
const EMAIL = "ada@example.com";
const SITE_PW = "s3cret-" + randomBytes(6).toString("hex");

const listen = (handler) =>
  new Promise((resolve) => {
    const s = createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` }));
  });
const readBody = async (req) => { let b = ""; for await (const c of req) b += c; return b; };

// ---- stand-in login site: same form shape as exalumnos.com/login ----
const sessions = new Set();
const site = await listen(async (req, res) => {
  const sid = /sid=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  const authed = sid && sessions.has(sid);
  const html = (body) => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<!doctype html><title>Fixture</title>${body}`); };
  if (req.url === "/login" && req.method === "GET") {
    if (authed) { res.writeHead(302, { location: "/" }); return res.end(); }
    const f = "f" + randomBytes(5).toString("hex"); // randomised, like the real site
    return html(`<form id="user_form_login" action="/login" method="post">
      <input type="email" name="${f}" id="${f}"><input type="password" name="password" id="password">
      <button name="submit" id="submit" type="submit">Ingresar</button>
      <input type="hidden" name="email_field" value="${f}"></form>`);
  }
  if (req.url === "/login" && req.method === "POST") {
    const p = new URLSearchParams(await readBody(req));
    if (p.get(p.get("email_field")) === EMAIL && p.get("password") === SITE_PW) {
      const id = randomBytes(8).toString("hex");
      sessions.add(id);
      res.writeHead(302, { location: "/", "set-cookie": `sid=${id}; Path=/; HttpOnly` });
    } else res.writeHead(302, { location: "/login?bad=1" });
    return res.end();
  }
  if (req.url?.startsWith("/login")) return html(`<form id="user_form_login"><input type="email"><input type="password" id="password"><button id="submit">x</button></form>`);
  if (req.url === "/members/settings/general") {
    if (!authed) { res.writeHead(403, { "content-type": "text/html" }); return res.end("<title>Forbidden</title>"); }
    return html(`<h2>Mi configuración</h2><a href="/profile/ada">Ada</a><input type="email" id="email" value="${EMAIL}"><a href="/logout">Cerrar sesión</a>`);
  }
  html(authed ? `<a href="/logout">Cerrar sesión</a>` : `<a href="/login">Ingresar</a>`);
});

// ---- stand-in 1Claw API ----
const db = { vaults: [], secrets: new Map(), agent: null, agentJwt: null, bb: null, binding: null, session: null, grant: null };
const seen = [];
const api = await listen(async (req, res) => {
  const body = await readBody(req);
  const json = body ? JSON.parse(body) : {};
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  const deny = (status, detail) => send(status, { detail });
  const route = `${req.method} ${req.url}`;
  seen.push(route.replace(/[0-9a-f-]{36}/g, ":id"));
  const human = bearer === HUMAN_KEY;
  const stepUp = req.headers["x-auth-confirm"] === ACCOUNT_PW;
  let m;

  if (route === "POST /v1/auth/agent-token") {
    if (json.api_key !== db.agent?.key) return deny(401, "bad agent key");
    db.agentJwt = "jwt_" + randomBytes(8).toString("hex");
    return send(200, { access_token: db.agentJwt, expires_in: 3600 });
  }
  if (route === "POST /v1/auth/reauth/begin") return deny(400, "No passkeys registered.");
  if (route === "GET /v1/vaults") return human ? send(200, { vaults: db.vaults }) : deny(401, "unauthorized");
  if (route === "POST /v1/vaults") { const v = { id: randomUUID(), name: json.name }; db.vaults.push(v); return human ? send(201, v) : deny(401, "unauthorized"); }
  if ((m = /^PUT \/v1\/vaults\/([^/]+)\/secrets\/(.+)$/.exec(route))) { if (!human) return deny(401, "unauthorized"); db.secrets.set(`${m[1]}:${m[2]}`, json.value); return send(201, { id: randomUUID(), path: m[2], version: 1 }); }
  if (route === "POST /v1/agents") { db.agent = { id: randomUUID(), key: "ocv_" + randomBytes(8).toString("hex"), vaults: json.vault_ids }; return send(201, { agent: { id: db.agent.id }, api_key: db.agent.key }); }
  if (/^POST \/v1\/vaults\/[^/]+\/policies$/.test(route)) return json.principal_id === db.agent?.id ? send(201, { id: randomUUID() }) : deny(400, "unknown principal");
  if (route === "POST /v1/browser/devices") {
    if (!human || !stepUp) return deny(403, "requires re-authentication. Use purpose 'browser.device.pair'");
    if (!req.headers["x-1claw-bridge-version"] || !json.public_key_pin) return deny(400, "bridge version and pin required");
    db.bb = "bb_" + randomBytes(16).toString("base64url");
    return send(201, { device_id: randomUUID(), label: json.label, credential: db.bb });
  }
  if (route === "POST /v1/browser/credentials") {
    if (!human || !stepUp) return deny(403, "requires re-authentication. Use purpose 'browser.credential.create'");
    db.binding = { id: randomUUID(), ...json };
    return send(201, db.binding);
  }
  const device = req.headers["x-1claw-bridge-credential"] === db.bb;
  if ((m = /^POST \/v1\/agents\/([^/]+)\/browser\/sessions$/.exec(route))) {
    if (!human || !device || m[1] !== db.agent.id) return deny(403, "session refused");
    db.session = { id: randomUUID(), token: "bs_" + randomBytes(8).toString("hex") };
    return send(200, { session_id: db.session.id, session_token: db.session.token, expires_at: new Date(Date.now() + 288e5).toISOString() });
  }
  const inSession = device && req.headers["x-1claw-bridge-session"] === db.session?.token;
  if (/^POST \/v1\/agents\/[^/]+\/browser\/fills$/.test(route)) {
    if (bearer !== db.agentJwt || !inSession) return deny(403, "fill refused");
    for (const k of ["form_path", "field_names", "redirect_chain", "current_generation", "form_action_origin"]) if (json[k] === undefined) return deny(400, `missing ${k}`);
    if (json.binding_id !== db.binding.id || !db.binding.allowed_hosts.includes(new URL(json.tab_origin).hostname)) return deny(403, "origin_not_allowed");
    db.grant = randomUUID();
    return send(200, { kind: "grant", grant_id: db.grant, binding_id: db.binding.id, login_url: db.binding.login_url, expires_at: new Date(Date.now() + 6e4).toISOString() });
  }
  if (/^POST \/v1\/agents\/[^/]+\/browser\/fills\/consume$/.test(route)) {
    if (!human || !inSession || json.grant_id !== db.grant) return deny(403, "consume refused");
    db.grant = null;
    res.writeHead(200, { "content-type": "application/octet-stream" });
    return res.end(Buffer.from(db.secrets.get(`${db.binding.vault_id}:${db.binding.secret_path}`)));
  }
  deny(404, `no route ${route}`);
});

// ---- run the real scripts against them ----
const sitesDir = mkdtempSync(join(tmpdir(), "bridge-selftest-sites-"));
const envFile = join(mkdtempSync(join(tmpdir(), "bridge-selftest-")), ".env");
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  DEMO_ENV_FILE: envFile, ONECLAW_API_URL: api.url, ONECLAW_API_KEY: HUMAN_KEY,
  DEMO_SITES_DIR: sitesDir, DEMO_SITE: "fixture",
};
const run = (script, extraEnv, args = []) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, script), ...args], { env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });

const checks = [];
const check = (name, pass) => { checks.push(pass); console.log(`  ${pass ? "ok  " : "FAIL"} ${name}`); };

// A site profile is generated from the login page, the way a user would add a site.
const add = await run("scripts/add-site.mjs", {}, [`${site.url}/login`, "--name", "fixture"]);
const profileFile = join(sitesDir, "fixture.json");
const profile = (() => { try { return JSON.parse(readFileSync(profileFile, "utf8")); } catch { return {}; } })();
check("add-site finds the form, ignoring the randomised field id",
  add.code === 0 && profile.usernameSelector === '#user_form_login input[type="email"]' && profile.passwordSelector === "#user_form_login #password" && profile.submitSelector === "#user_form_login #submit");
writeFileSync(profileFile, JSON.stringify({ ...profile, signedInUrl: `${site.url}/members/settings/general`, profileLinkSelector: 'a[href*="/profile/"]', tour: [["member home", "/members/home"], ["member directory", "/members"]] }));

const boot = await run("scripts/bootstrap.mjs", { FIXTURE_EMAIL: EMAIL, FIXTURE_PASSWORD: SITE_PW, ONECLAW_ACCOUNT_PASSWORD: ACCOUNT_PW });
const envText = (() => { try { return readFileSync(envFile, "utf8"); } catch { return ""; } })();
check("bootstrap exits 0", boot.code === 0);
check("password reached the vault", [...db.secrets.values()].includes(SITE_PW));
check(".env has device + binding", /ONECLAW_BRIDGE_CREDENTIAL=bb_/.test(envText) && /SITE_FIXTURE_BINDING_ID=/.test(envText));
check(".env is owner-only", envText !== "" && (statSync(envFile).mode & 0o077) === 0);
check("site password not in .env or output", !envText.includes(SITE_PW) && !boot.out.includes(SITE_PW));
check("human key + account password not in .env", !envText.includes(HUMAN_KEY) && !envText.includes(ACCOUNT_PW));

const callsBefore = seen.length;
const again = await run("scripts/bootstrap.mjs", { FIXTURE_EMAIL: EMAIL, FIXTURE_PASSWORD: SITE_PW });
check("re-run resumes without step-up or duplicates", again.code === 0 && seen.slice(callsBefore).join() === "PUT /v1/vaults/:id/secrets/fixture/password");

const cookiesFile = join(mkdtempSync(join(tmpdir(), "bridge-selftest-")), "cookies.json");
env.DEMO_COOKIES_FILE = cookiesFile;
env.DEMO_SHOTS_DIR = join(tmpdir(), "bridge-selftest-shots"); // never the real screenshots folder
const demo = await run("src/demo.mjs", {}, ["--headless", "--save-cookies"]);
check("demo exits 0", demo.code === 0);
check("fill reported as filled", demo.out.includes('"status":"filled"'));
check("members-only page refused before login", /1\. agent, signed out[\s\S]*-> HTTP 403, signed in: no/.test(demo.out));
check("members-only page shows the account after login", /3\. agent asks[\s\S]*-> HTTP 200[\s\S]*account's username: yes[\s\S]*signed in: yes/.test(demo.out) && sessions.size === 1);
check("agent browses after login", /4\. agent browses[\s\S]*member home[\s\S]*member directory\s+HTTP 200/.test(demo.out));
check("password not in demo output", !demo.out.includes(SITE_PW));
const show = await run("scripts/show-logged-in.mjs", {}, ["--check"]);
check("saved cookies are owner-only and open a signed-in browser", (statSync(cookiesFile).mode & 0o077) === 0 && show.code === 0 && show.out.includes("signed in: yes"));

// ---- the MCP server, driven by a real MCP client over stdio ----
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
let mcpOut = "";
try {
  const client = new Client({ name: "selftest", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src/mcp-server.mjs")], env: { ...env, DEMO_HEADLESS: "1" }, stderr: "ignore" }));
  const tools = (await client.listTools()).tools.map((t) => t.name).sort().join();
  const login = await client.callTool({ name: "inject_login", arguments: { site: "fixture" } });
  const open = await client.callTool({ name: "inject_open", arguments: { url: `${site.url}/members/settings/general` } });
  const away = await client.callTool({ name: "inject_open", arguments: { url: "https://example.com/" } });
  const pic = await client.callTool({ name: "inject_screenshot", arguments: {} });
  await client.close();
  mcpOut = JSON.stringify([login, open, away]);
  check("MCP: five tools listed", tools === "inject_login,inject_open,inject_screenshot,inject_setup,inject_sites");
  check("MCP: login signs in", /\\"signed_in\\": true/.test(mcpOut));
  check("MCP: member page readable after login", open.content[0].text.includes("Mi configuraci"));
  check("MCP: other sites refused", away.isError === true);
  check("MCP: screenshot is an image", pic.content[0].type === "image" && pic.content[0].data.length > 1000);
  check("MCP: password in no tool result", !mcpOut.includes(SITE_PW));
} catch (err) {
  check(`MCP server runs (${err.message})`, false);
}

// ---- setup started from the MCP server: the person answers on a local page, the client gets only a status ----
let setupOut = "";
try {
  const envFile2 = join(mkdtempSync(join(tmpdir(), "bridge-selftest-")), "setup.env");
  const client = new Client({ name: "selftest", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src/mcp-server.mjs")], env: { ...env, DEMO_ENV_FILE: envFile2, DEMO_HEADLESS: "1", DEMO_NO_OPEN: "1" }, stderr: "ignore" }));
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); setupOut += JSON.stringify(r); return r; };
  const parsed = (r) => { try { return JSON.parse(r.content[0].text); } catch { return {}; } };

  const empty = parsed(await call("inject_sites"));
  const early = await call("inject_login", { site: "viaclaude" });
  const plain = await call("inject_setup", { login_url: "http://example.com/login" });
  const start = parsed(await call("inject_setup", { login_url: `${site.url}/login`, site: "viaclaude" }));
  const page = start.page ?? "http://127.0.0.1:1/x/";
  const origin = new URL(page).origin;
  const state = async () => (await fetch(page + "state")).json();
  const post = (body, headers = { origin }) => fetch(page + "answer", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  /** Wait for the page to ask something with this field, then answer it as the person would. */
  const answer = async (field, values) => {
    for (let i = 0; i < 100; i++) {
      const st = await state();
      if (st.status !== "running") throw new Error(`setup ${st.status}: ${st.message}`);
      if (st.prompt?.fields.some((f) => f.name === field)) return (await post({ id: st.prompt.id, values })).status;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the page never asked for ${field}`);
  };

  const html = await (await fetch(page)).text();
  const wrongPath = await fetch(`${origin}/not-the-token/state`);
  const first = await state();
  const noOrigin = await post({ id: first.prompt?.id, values: {} }, {});
  const during = parsed(await call("inject_sites"));
  const posted = await answer("email", { email: EMAIL, password: SITE_PW, totp: false });
  await answer("value", { value: ACCOUNT_PW });
  let last = {};
  for (let i = 0; i < 100 && (last = await state()).status === "running"; i++) await new Promise((r) => setTimeout(r, 100));
  const after = parsed(await call("inject_sites"));
  const login = await call("inject_login", { site: "viaclaude" });
  await client.close();
  const env2 = (() => { try { return readFileSync(envFile2, "utf8"); } catch { return ""; } })();

  check("setup tool: nothing set up says how to start", empty.sites?.length === 0 && /inject_setup/.test(empty.next ?? "") && early.isError === true && /inject_setup/.test(early.content[0].text));
  check("setup tool: plain http login pages refused", plain.isError === true);
  check("setup tool: returns a local page and builds the profile", start.status === "waiting_for_you" && start.profile_created === true && /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{20,}\/$/.test(page) && html.includes("1Claw Inject setup"));
  check("setup page: wrong path and cross-site posts refused", wrongPath.status === 404 && noOrigin.status === 403);
  check("setup tool: progress is visible while waiting", during.setup_in_progress?.[0]?.status === "waiting_for_you");
  check("setup page: answers accepted and setup completes", posted === 204 && last.status === "done" && last.steps?.length === 6);
  check("setup tool: the new site is listed and signs in", after.sites?.some((x) => x.site === "viaclaude" && x.username === EMAIL) && /\\"signed_in\\": true/.test(JSON.stringify(login)));
  check("setup tool: passwords in no tool result, page state or setup file", ![setupOut, JSON.stringify(last), html, env2].some((t) => t.includes(SITE_PW) || t.includes(ACCOUNT_PW)) && /SITE_VIACLAUDE_BINDING_ID=/.test(env2));
} catch (err) {
  check(`setup from the MCP server runs (${err.message})`, false);
}

// ---- the one-command form: a login URL in, a set-up site out ----
{
  const envFile3 = join(mkdtempSync(join(tmpdir(), "bridge-selftest-")), "setup.env");
  const cli = await run("bin/cli.mjs", { DEMO_ENV_FILE: envFile3, VIACLI_EMAIL: EMAIL, VIACLI_PASSWORD: SITE_PW, ONECLAW_ACCOUNT_PASSWORD: ACCOUNT_PW }, ["setup", `${site.url}/login`, "--site", "viacli"]);
  const env3 = (() => { try { return readFileSync(envFile3, "utf8"); } catch { return ""; } })();
  check("cli: setup <login-url> builds the profile and sets the site up", cli.code === 0 && /SITE_VIACLI_BINDING_ID=/.test(env3) && !cli.out.includes(SITE_PW));
}

// ---- with nothing overridden, setup and added profiles come from the user's own folder ----
{
  const home = mkdtempSync(join(tmpdir(), "bridge-selftest-home-"));
  mkdirSync(join(home, "sites"));
  writeFileSync(join(home, "sites", "mine.json"), "{}");
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { ENV_FILE, SITES_DIR, listSites } from ${JSON.stringify(pathToFileURL(join(ROOT, "src/lib.mjs")).href)}; console.log(JSON.stringify({ ENV_FILE, SITES_DIR, sites: listSites() }));`],
    { env: { PATH: process.env.PATH, INJECT_HOME: home, DEMO_ENV_FILE: "\${user_config.setup_file}" }, encoding: "utf8" });
  let seen = {};
  try { seen = JSON.parse(probe.stdout); } catch { /* reported below */ }
  check("defaults: setup file is in the user's folder", seen.ENV_FILE === join(home, "setup.env"));
  check("defaults: added and built-in profiles are both listed", seen.sites?.includes("mine") && seen.sites?.includes("exalumnos"));
}

if (checks.includes(false)) console.log(mcpOut), console.log(setupOut), console.log(`\n--- add-site ---\n${add.out}\n--- bootstrap ---\n${boot.out}\n--- demo ---\n${demo.out}\n--- show ---\n${show.out}`);
console.log(`\n${checks.every(Boolean) ? "SELF-TEST PASSED" : "SELF-TEST FAILED"} (${checks.filter(Boolean).length}/${checks.length})`);
site.server.close(); api.server.close();
process.exit(checks.every(Boolean) ? 0 : 1);
