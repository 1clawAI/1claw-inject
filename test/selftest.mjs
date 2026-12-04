#!/usr/bin/env node
/**
 * Offline self-test: runs the real bootstrap and the real demo against a local
 * stand-in for the 1Claw API and a local login form with a randomised field id.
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

// ---- stand-in login site: a single-page form whose username field id changes on every load ----
const sessions = new Set();
// When set, a right password leads to a page asking for a code the site
// "emailed" (EMAILED_CODE); only that code finishes the sign-in.
let wantCode = false;
const EMAILED_CODE = "482913";
const awaitingCode = new Set();
const codesTyped = [];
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
      if (wantCode) {
        awaitingCode.add(id);
        res.writeHead(302, { location: "/code", "set-cookie": `sid=${id}; Path=/; HttpOnly` });
        return res.end();
      }
      sessions.add(id);
      res.writeHead(302, { location: "/", "set-cookie": `sid=${id}; Path=/; HttpOnly` });
    } else res.writeHead(302, { location: "/login?bad=1" });
    return res.end();
  }
  if (req.url === "/code" && req.method === "GET") {
    return html(`<form action="/code" method="post"><input name="otp" autocomplete="one-time-code" inputmode="numeric"><button>Verify</button></form>`);
  }
  if (req.url === "/code" && req.method === "POST") {
    const code = new URLSearchParams(await readBody(req)).get("otp") ?? "";
    codesTyped.push(code);
    if (sid && awaitingCode.has(sid) && code === EMAILED_CODE) {
      awaitingCode.delete(sid);
      sessions.add(sid);
      res.writeHead(302, { location: "/" });
    } else res.writeHead(302, { location: "/code" });
    return res.end();
  }
  if (req.url === "/two-step") return html(`<form><input type="email" name="email"><button>Next</button></form>`);
  if (req.url?.startsWith("/login")) return html(`<form id="user_form_login"><input type="email"><input type="password" id="password"><button id="submit">x</button></form>`);
  if (req.url === "/members/settings/general") {
    if (!authed) { res.writeHead(403, { "content-type": "text/html" }); return res.end("<title>Forbidden</title>"); }
    return html(`<h2>Mi configuración</h2><a href="/profile/ada">Ada</a><input type="email" id="email" value="${EMAIL}"><a href="/logout">Cerrar sesión</a>`);
  }
  html(authed ? `<a href="/logout">Cerrar sesión</a>` : `<a href="/login">Ingresar</a>`);
});

/** Readable by the owner alone. Windows has no mode bits: the user's profile folder is what keeps it private there. */
const ownerOnly = (file) => process.platform === "win32" || (statSync(file).mode & 0o077) === 0;

// ---- stand-in 1Claw API ----
const db = { vaults: [], secrets: new Map(), agent: null, agentJwt: null, bb: null, binding: null, session: null, grant: null, requests: new Map(), devices: new Set(), bindings: new Map(), agents: new Map(), jwts: new Map() };
/** Record a binding and who may read it. `db.binding` stays the newest one. */
const addBinding = (b) => { db.binding = b; db.bindings.set(b.id, { binding: b, agent: db.agent?.id }); return b; };
const readable = (jwt) => [...db.bindings.values()].filter((x) => x.agent && x.agent === db.jwts.get(jwt)).map((x) => x.binding);
/** What the person does on 1Claw's approval page: type the login and approve (or deny). */
const decide = (label, decision) => {
  const r = [...db.requests.values()].find((x) => x.site.label === label && x.status === "pending");
  if (r) Object.assign(r, decision);
  return !!r;
};
const pendingFor = async (label) => {
  for (let i = 0; i < 100; i++) {
    const r = [...db.requests.values()].find((x) => x.site.label === label && x.status === "pending");
    if (r) return r;
    await new Promise((res) => setTimeout(res, 100));
  }
  return null;
};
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
    if (!json.api_key || json.api_key !== db.agents.get(json.agent_id)) return deny(401, "bad agent key");
    db.agentJwt = "jwt_" + randomBytes(8).toString("hex"); db.jwts.set(db.agentJwt, json.agent_id);
    return send(200, { access_token: db.agentJwt, expires_in: 3600 });
  }
  if (route === "POST /v1/auth/reauth/begin") return deny(400, "No passkeys registered.");
  if (route === "GET /v1/vaults") return human ? send(200, { vaults: db.vaults }) : deny(401, "unauthorized");
  if (route === "POST /v1/vaults") { const v = { id: randomUUID(), name: json.name }; db.vaults.push(v); return human ? send(201, v) : deny(401, "unauthorized"); }
  if ((m = /^PUT \/v1\/vaults\/([^/]+)\/secrets\/(.+)$/.exec(route))) { if (!human) return deny(401, "unauthorized"); db.secrets.set(`${m[1]}:${m[2]}`, json.value); return send(201, { id: randomUUID(), path: m[2], version: 1 }); }
  if (route === "POST /v1/agents") { db.agent = { id: randomUUID(), key: "ocv_" + randomBytes(8).toString("hex"), vaults: json.vault_ids }; db.agents.set(db.agent.id, db.agent.key); return send(201, { agent: { id: db.agent.id }, api_key: db.agent.key }); }
  if (/^POST \/v1\/vaults\/[^/]+\/policies$/.test(route)) return json.principal_id === db.agent?.id ? send(201, { id: randomUUID() }) : deny(400, "unknown principal");
  if (route === "POST /v1/browser/devices") {
    if (!human || !stepUp) return deny(403, "requires re-authentication. Use purpose 'browser.device.pair'");
    if (!req.headers["x-1claw-bridge-version"] || !json.public_key_pin) return deny(400, "bridge version and pin required");
    db.bb = "bb_" + randomBytes(16).toString("base64url"); db.devices.add(db.bb);
    return send(201, { device_id: randomUUID(), label: json.label, credential: db.bb });
  }
  if (route === "POST /v1/browser/credentials") {
    if (!human || !stepUp) return deny(403, "requires re-authentication. Use purpose 'browser.credential.create'");
    return send(201, addBinding({ id: randomUUID(), ...json }));
  }
  // ---- hosted setup: no bearer on either route ----
  if (route === "POST /v1/browser/setup-requests") {
    if (bearer) return deny(400, "the test expects no bearer here");
    const reuse = req.headers["x-1claw-bridge-credential"];
    if (reuse ? !db.devices.has(reuse) : !json.device?.label || !json.device?.public_key_pin) return deny(400, "device is missing");
    if (!json.site?.label || !json.site.login_url || !json.site.allowed_hosts?.length) return deny(400, "site would not be accepted as a binding");
    if (json.agent_id && json.agent_id !== db.agent?.id) return deny(400, "unknown agent");
    const r = { id: randomUUID(), secret: "bsp_" + randomBytes(8).toString("hex"), status: "pending", reused: !!reuse, ...json };
    db.requests.set(r.id, r);
    return send(201, { request_id: r.id, user_code: "ABCD-1234", approve_url: `${api.url}/browser-setup/${r.id}`, poll_secret: r.secret, interval: 0.2, expires_in: 60 });
  }
  if ((m = /^POST \/v1\/browser\/setup-requests\/([^/]+)\/poll$/.exec(route))) {
    const r = db.requests.get(m[1]);
    if (!r || json.poll_secret !== r.secret) return deny(404, "not found");
    if (r.status !== "approved") return send(200, { status: r.status, interval: 0.2 });
    r.status = "delivered";
    const vault = db.vaults.find((v) => v.name === "browser-logins") ?? (db.vaults.push({ id: randomUUID(), name: "browser-logins" }), db.vaults.at(-1));
    const secretPath = `browser/${r.site.allowed_hosts[0]}`;
    db.secrets.set(`${vault.id}:${secretPath}`, r.password);
    const made = { id: randomUUID(), label: r.site.label, vault_id: vault.id, secret_path: secretPath, login_url: r.site.login_url, allowed_hosts: r.site.allowed_hosts, username: r.username ?? r.site.username, selectors: r.site.selectors };
    const out = { status: "approved", api_url: api.url, vault_id: vault.id, secret_path: secretPath, binding: made, device_id: randomUUID(), bridge_credential: null, agent_api_key: null };
    if (!r.reused) { db.bb = "bb_" + randomBytes(16).toString("base64url"); db.devices.add(db.bb); out.bridge_credential = db.bb; }
    if (!r.agent_id) { db.agent = { id: randomUUID(), key: "ocv_" + randomBytes(8).toString("hex") }; db.agents.set(db.agent.id, db.agent.key); out.agent_api_key = db.agent.key; }
    out.agent_id = db.agent.id;
    addBinding(made);
    return send(200, out);
  }
  const device = db.devices.has(req.headers["x-1claw-bridge-credential"]);
  // ---- sites follow the binding: an agent lists and removes the ones it can read ----
  if (route === "GET /v1/browser/credentials") return db.jwts.has(bearer) ? send(200, { credentials: readable(bearer) }) : deny(401, "unauthorized");
  if ((m = /^DELETE \/v1\/browser\/credentials\/([^/]+)$/.exec(route))) {
    if (!db.jwts.has(bearer) || !device) return deny(403, "An agent needs its paired bridge credential");
    if (!readable(bearer).some((b) => b.id === m[1])) return deny(404, "Binding not found");
    db.bindings.delete(m[1]); db.removed = (db.removed ?? 0) + 1;
    res.writeHead(204); return res.end();
  }
  if ((m = /^POST \/v1\/agents\/([^/]+)\/browser\/sessions$/.exec(route))) {
    if (!device || (bearer && !human) || m[1] !== db.agent.id) return deny(401, "session refused");
    if (bearer) db.sentHumanKey = true;
    db.session = { id: randomUUID(), token: "bs_" + randomBytes(8).toString("hex") };
    return send(200, { session_id: db.session.id, session_token: db.session.token, expires_at: new Date(Date.now() + 288e5).toISOString() });
  }
  const inSession = device && req.headers["x-1claw-bridge-session"] === db.session?.token;
  if (/^POST \/v1\/agents\/[^/]+\/browser\/fills$/.test(route)) {
    if (!db.jwts.has(bearer) || !inSession) return deny(403, "fill refused");
    for (const k of ["form_path", "field_names", "redirect_chain", "current_generation", "form_action_origin"]) if (json[k] === undefined) return deny(400, `missing ${k}`);
    const b = readable(bearer).find((x) => x.id === json.binding_id);
    if (!b) return deny(404, "No such binding");
    if (!b.allowed_hosts.includes(new URL(json.tab_origin).hostname)) return deny(403, "origin_not_allowed");
    db.grant = randomUUID(); db.granted = b;
    return send(200, { kind: "grant", grant_id: db.grant, binding_id: b.id, login_url: b.login_url, username: b.username ?? null, selectors: b.selectors ?? null, expires_at: new Date(Date.now() + 6e4).toISOString() });
  }
  if (/^POST \/v1\/agents\/[^/]+\/browser\/fills\/consume$/.test(route)) {
    if (!inSession || (bearer && !human) || json.grant_id !== db.grant) return deny(403, "consume refused");
    if (bearer) db.sentHumanKey = true;
    db.grant = null;
    res.writeHead(200, { "content-type": "application/octet-stream" });
    return res.end(Buffer.from(db.secrets.get(`${db.granted.vault_id}:${db.granted.secret_path}`)));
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

// The older, key-based setup, run from the terminal.
const boot = await run("scripts/bootstrap.mjs", { FIXTURE_EMAIL: EMAIL, FIXTURE_PASSWORD: SITE_PW, ONECLAW_ACCOUNT_PASSWORD: ACCOUNT_PW }, ["--with-key"]);
const envText = (() => { try { return readFileSync(envFile, "utf8"); } catch { return ""; } })();
check("bootstrap exits 0", boot.code === 0);
check("password reached the vault", [...db.secrets.values()].includes(SITE_PW));
check(".env has device + binding", /ONECLAW_BRIDGE_CREDENTIAL=bb_/.test(envText) && /SITE_FIXTURE_BINDING_ID=/.test(envText));
check(".env is owner-only", envText !== "" && ownerOnly(envFile));
check("site password not in .env or output", !envText.includes(SITE_PW) && !boot.out.includes(SITE_PW));
check("human key + account password not in .env", !envText.includes(HUMAN_KEY) && !envText.includes(ACCOUNT_PW));

const callsBefore = seen.length;
const again = await run("scripts/bootstrap.mjs", { FIXTURE_EMAIL: EMAIL, FIXTURE_PASSWORD: SITE_PW }, ["--with-key"]);
check("re-run resumes without step-up or duplicates", again.code === 0 && seen.slice(callsBefore).join() === "PUT /v1/vaults/:id/secrets/fixture/password");

const cookiesFile = join(mkdtempSync(join(tmpdir(), "bridge-selftest-")), "cookies.json");
env.DEMO_COOKIES_FILE = cookiesFile;
env.DEMO_SHOTS_DIR = join(tmpdir(), "bridge-selftest-shots"); // never the real screenshots folder
const demo = await run("src/demo.mjs", {}, ["--headless", "--save-cookies"]);
check("demo exits 0", demo.code === 0);
check("fill reported as filled", demo.out.includes('"status":"filled"'));
check("the human key is not sent to open a session or collect the secret", db.sentHumanKey !== true);
check("members-only page refused before login", /1\. agent, signed out[\s\S]*-> HTTP 403, signed in: no/.test(demo.out));
check("members-only page shows the account after login", /3\. agent asks[\s\S]*-> HTTP 200[\s\S]*account's username: yes[\s\S]*signed in: yes/.test(demo.out) && sessions.size === 1);
check("agent browses after login", /4\. agent browses[\s\S]*member home[\s\S]*member directory\s+HTTP 200/.test(demo.out));
check("password not in demo output", !demo.out.includes(SITE_PW));
const show = await run("scripts/show-logged-in.mjs", {}, ["--check"]);
check("saved cookies are owner-only and open a signed-in browser", ownerOnly(cookiesFile) && show.code === 0 && show.out.includes("signed in: yes"));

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
  // A site that emails a code: the sign-in pauses, and the code finishes it.
  sessions.clear();
  wantCode = true;
  const parse = (r) => JSON.parse(r.content[0].text);
  const paused = parse(await client.callTool({ name: "inject_login", arguments: { site: "fixture" } }));
  const wrong = paused.code_wanted
    ? parse(await client.callTool({ name: "inject_submit_code", arguments: { site: "fixture", handle: paused.code_wanted.handle, code: "111111" } }))
    : {};
  const right = wrong.code_wanted
    ? parse(await client.callTool({ name: "inject_submit_code", arguments: { site: "fixture", handle: wrong.code_wanted.handle, code: EMAILED_CODE } }))
    : {};
  const reused = paused.code_wanted
    ? await client.callTool({ name: "inject_submit_code", arguments: { site: "fixture", handle: paused.code_wanted.handle, code: EMAILED_CODE } })
    : null;
  wantCode = false;
  await client.close();
  mcpOut = JSON.stringify([login, open, away]);
  check("MCP: seven tools listed", tools === "inject_login,inject_open,inject_remove,inject_screenshot,inject_setup,inject_sites,inject_submit_code");
  check("MCP: login signs in", /\\"signed_in\\": true/.test(mcpOut));
  check("MCP: member page readable after login", open.content[0].text.includes("Mi configuraci"));
  check("MCP: other sites refused", away.isError === true);
  check("MCP: screenshot is an image", pic.content[0].type === "image" && pic.content[0].data.length > 1000);
  check("MCP: password in no tool result", !mcpOut.includes(SITE_PW));
  check("MCP: an emailed-code site pauses with code_wanted, not signed in", paused.signed_in === false && !!paused.code_wanted?.handle && paused.fill?.attemptsLeft === 3);
  check("MCP: a wrong code asks again with a new handle", !!wrong.code_wanted?.handle && wrong.code_wanted.handle !== paused.code_wanted?.handle && wrong.fill?.attemptsLeft === 2);
  check("MCP: the right code signs in", right.signed_in === true && codesTyped.join() === `111111,${EMAILED_CODE}`);
  check("MCP: a code handle works once", !!reused && !/"signed_in": true/.test(reused.content[0].text));
} catch (err) {
  check(`MCP server runs (${err.message})`, false);
}

// ---- setup started from the MCP server: approved on 1Claw's page, the client gets only a status ----
let setupOut = "";
try {
  const envFile2 = join(mkdtempSync(join(tmpdir(), "bridge-selftest-")), "setup.env");
  const client = new Client({ name: "selftest", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src/mcp-server.mjs")], env: { ...env, DEMO_ENV_FILE: envFile2, DEMO_HEADLESS: "1", DEMO_NO_OPEN: "1" }, stderr: "ignore" }));
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); setupOut += JSON.stringify(r); return r; };
  const parsed = (r) => { try { return JSON.parse(r.content[0].text); } catch { return {}; } };
  /** Poll inject_sites, as Claude would, until the site is listed. */
  const listed = async (name) => {
    let last = {};
    for (let i = 0; i < 60; i++) {
      last = parsed(await call("inject_sites"));
      if (last.sites?.some((x) => x.site === name) || last.setup_in_progress?.some((x) => x.site === name && x.status === "failed")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return last;
  };

  const empty = parsed(await call("inject_sites"));
  const early = await call("inject_login", { site: "viaclaude" });
  const plain = await call("inject_setup", { login_url: "http://example.com/login" });
  const twoStep = await call("inject_setup", { login_url: `${site.url}/two-step`, site: "twostep" });
  const start = parsed(await call("inject_setup", { login_url: `${site.url}/login`, site: "viaclaude" }));
  const asked = await pendingFor("viaclaude");
  const during = parsed(await call("inject_sites"));
  const tooEarly = await call("inject_setup", { login_url: `${site.url}/login`, site: "early" });
  decide("viaclaude", { status: "approved", username: EMAIL, password: SITE_PW });
  const after = await listed("viaclaude");
  const login = await call("inject_login", { site: "viaclaude" });

  // Once paired, several sites can wait for approval at the same time.
  await call("inject_setup", { login_url: `${site.url}/login`, site: "many-a", username: EMAIL });
  await call("inject_setup", { login_url: `${site.url}/login`, site: "many-b", username: EMAIL });
  const bothAsked = (await pendingFor("many-a")) && (await pendingFor("many-b"));
  decide("many-b", { status: "approved", password: SITE_PW });
  decide("many-a", { status: "approved", password: SITE_PW });
  await listed("many-a");
  const many = await listed("many-b");

  // A second site reuses the pairing and the agent, and a denial sets nothing up.
  await call("inject_setup", { login_url: `${site.url}/login`, site: "denied", username: EMAIL });
  const second = await pendingFor("denied");
  decide("denied", { status: "denied" });
  const refused = await listed("denied");
  // Setting a site up again replaces its binding instead of leaving two.
  const labelled = (l) => [...db.bindings.values()].filter((x) => x.binding.label === l).map((x) => x.binding.id);
  const [oldId] = labelled("many-a");
  await call("inject_setup", { site: "many-a" });
  await pendingFor("many-a");
  decide("many-a", { status: "approved", password: SITE_PW });
  for (let i = 0; i < 80 && labelled("many-a").join() === oldId; i++) await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < 40 && labelled("many-a").length > 1; i++) await new Promise((r) => setTimeout(r, 100));
  const replaced = labelled("many-a");

  // Another paired machine: the same pairing, no site profiles and no per-site
  // entries. The sites come from 1Claw, and one signs in.
  const elsewhereDir = mkdtempSync(join(tmpdir(), "bridge-selftest-elsewhere-"));
  const envFile4 = join(elsewhereDir, "setup.env");
  writeFileSync(envFile4, readFileSync(envFile2, "utf8").split("\n").filter((l) => !l.startsWith("SITE_")).join("\n"), { mode: 0o600 });
  const other = new Client({ name: "selftest-elsewhere", version: "1.0.0" });
  await other.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src/mcp-server.mjs")], env: { ...env, DEMO_ENV_FILE: envFile4, DEMO_SITES_DIR: join(elsewhereDir, "sites"), DEMO_HEADLESS: "1", DEMO_NO_OPEN: "1" }, stderr: "ignore" }));
  const otherCall = async (name, args = {}) => { const r = await other.callTool({ name, arguments: args }); setupOut += JSON.stringify(r); return r; };
  const elsewhere = parsed(await otherCall("inject_sites"));
  const elsewhereLogin = await otherCall("inject_login", { site: "viaclaude" });
  await other.close();

  // With 1Claw unreachable, the sites this machine set up are still listed, with a warning.
  const envFile5 = join(elsewhereDir, "offline.env");
  writeFileSync(envFile5, readFileSync(envFile2, "utf8").replace(/^ONECLAW_API_URL=.*$/m, "ONECLAW_API_URL=http://127.0.0.1:9"), { mode: 0o600 });
  const off = new Client({ name: "selftest-offline", version: "1.0.0" });
  await off.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src/mcp-server.mjs")], env: { ...env, DEMO_ENV_FILE: envFile5, ONECLAW_API_URL: "", DEMO_HEADLESS: "1", DEMO_NO_OPEN: "1" }, stderr: "ignore" }));
  const offline = parsed(await off.callTool({ name: "inject_sites", arguments: {} }));
  await off.close();

  const removedBefore = db.removed ?? 0;
  const [goneId] = labelled("viaclaude");
  const removed = await call("inject_remove", { site: "viaclaude" });
  const afterRemove = parsed(await call("inject_sites"));
  const gone = await call("inject_login", { site: "viaclaude" });
  await client.close();
  const env2 = (() => { try { return readFileSync(envFile2, "utf8"); } catch { return ""; } })();

  check("setup tool: nothing set up says how to start", empty.sites?.length === 0 && /inject_setup/.test(empty.next ?? "") && early.isError === true && /inject_setup/.test(early.content[0].text));
  check("setup tool: plain http login pages refused", plain.isError === true);
  check("setup tool: a username-first login is explained, and no profile is left behind", twoStep.isError === true && /username first/.test(twoStep.content[0].text) && !refused.profiles_not_set_up?.includes("twostep"));
  check("setup tool: returns the code and 1Claw's approval link, and builds the profile", start.status === "waiting_for_you" && start.code === "ABCD-1234" && start.approve_url?.includes("/browser-setup/") && start.profile_created === true);
  check("setup tool: the request names the site, its selectors and a new device, with no key", asked?.site.login_url === `${site.url}/login` && asked.site.selectors?.password === "#user_form_login #password" && !!asked.device?.public_key_pin && !asked.reused && /Claude Desktop/.test(asked.client_name ?? ""));
  check("setup tool: progress is visible while waiting", during.setup_in_progress?.[0]?.status === "waiting_for_you" && during.setup_in_progress[0].code === "ABCD-1234");
  check("setup tool: once approved, the site is listed and signs in", after.sites?.some((x) => x.site === "viaclaude" && x.username === EMAIL) && /\\"signed_in\\": true/.test(JSON.stringify(login)));
  check("setup tool: a second setup waits until the first has paired this machine", tooEarly.isError === true && /first setup/.test(tooEarly.content[0].text) && !during.profiles_not_set_up?.includes("early"));
  check("setup tool: several sites can be approved in any order and all are kept", !!bothAsked && ["viaclaude", "many-a", "many-b"].every((n) => many.sites?.some((x) => x.site === n)));
  check("setup tool: a second site reuses the device and agent", second?.reused === true && !!second.agent_id && !second.device);
  check("setup tool: a denied request sets nothing up and says so", refused.setup_in_progress?.some((x) => x.site === "denied" && x.status === "failed" && /denied/.test(x.message)) && !/SITE_DENIED_BINDING_ID/.test(env2));
  check("setup tool: setting a site up again replaces its binding", replaced.length === 1 && replaced[0] !== oldId && !db.bindings.has(oldId));
  check("sites follow the binding: another paired machine lists them from 1Claw and signs in", ["viaclaude", "many-a", "many-b"].every((n) => elsewhere.sites?.some((x) => x.site === n && x.set_up_elsewhere === true && x.username === EMAIL)) && /\\"signed_in\\": true/.test(JSON.stringify(elsewhereLogin)));
  check("sites: with 1Claw unreachable, this machine's own sites are listed with a warning", /Could not list sites from 1Claw/.test(offline.warning ?? "") && offline.sites?.some((x) => x.site === "viaclaude"));
  check("remove tool: the binding is removed from 1Claw with both credentials, and the site is forgotten here", removed.isError !== true && (db.removed ?? 0) === removedBefore + 1 && !db.bindings.has(goneId) && /still in the user's 1Claw vault/.test(removed.content[0].text) && !afterRemove.sites?.some((x) => x.site === "viaclaude") && afterRemove.sites?.some((x) => x.site === "many-b") && gone.isError === true && !/SITE_VIACLAUDE_/.test(env2));
  check("setup tool: the site password is in no tool result or the setup file", !setupOut.includes(SITE_PW) && !env2.includes(SITE_PW) && /ONECLAW_BRIDGE_CREDENTIAL=bb_/.test(env2) && ownerOnly(envFile2));
} catch (err) {
  check(`setup from the MCP server runs (${err.message})`, false);
}

// ---- the one-command form: a login URL in, a set-up site out, approved on 1Claw's page ----
{
  const envFile3 = join(mkdtempSync(join(tmpdir(), "bridge-selftest-")), "setup.env");
  const running = run("bin/cli.mjs", { DEMO_ENV_FILE: envFile3, DEMO_NO_OPEN: "1", ONECLAW_API_KEY: "" }, ["setup", `${site.url}/login`, "--site", "viacli", "--username", EMAIL]);
  const asked = await pendingFor("viacli");
  decide("viacli", { status: "approved", password: SITE_PW });
  const cli = await running;
  const env3 = (() => { try { return readFileSync(envFile3, "utf8"); } catch { return ""; } })();
  check("cli: setup <login-url> builds the profile and sets the site up with no key", cli.code === 0 && asked?.site.username === EMAIL && cli.out.includes("ABCD-1234") && /SITE_VIACLI_BINDING_ID=/.test(env3) && /ONECLAW_BRIDGE_CREDENTIAL=bb_/.test(env3) && /SITE_VIACLI_USERNAME=ada@example.com/.test(env3) && !cli.out.includes(SITE_PW) && !env3.includes(SITE_PW));

  // A machine set up the key-based way keeps its pairing but gets a fresh agent:
  // the old agent is tied to the old vault and could not collect the new secret.
  const mixing = run("bin/cli.mjs", { DEMO_NO_OPEN: "1" }, ["setup", `${site.url}/login`, "--site", "mixed"]);
  const mixed = await pendingFor("mixed");
  decide("mixed", { status: "approved", username: EMAIL, password: SITE_PW });
  const mix = await mixing;
  const env1 = (() => { try { return readFileSync(envFile, "utf8"); } catch { return ""; } })();
  check("hosted setup on a key-based machine reuses the device but not the old agent", mix.code === 0 && mixed?.reused === true && !mixed.agent_id && env1.includes(`ONECLAW_AGENT_ID=${db.agent.id}`) && /ONECLAW_AGENT_VAULT_ID=/.test(env1));
}

// ---- every place that states the version agrees, or a release ships mismatched ----
{
  const read = (f) => JSON.parse(readFileSync(join(ROOT, f), "utf8"));
  const [pkg, manifest, registry] = [read("package.json"), read("manifest.json"), read("server.json")];
  const inServer = /new McpServer\(\{ name: "1claw-inject", version: "([^"]+)"/.exec(readFileSync(join(ROOT, "src/mcp-server.mjs"), "utf8"))?.[1];
  check("release: package, bundle manifest, registry entry, plugin and server agree on the version and name",
    [manifest.version, registry.version, registry.packages[0].version, inServer, read("plugin/.claude-plugin/plugin.json").version].every((v) => v === pkg.version) && registry.packages[0].identifier === pkg.name && registry.name === pkg.mcpName
    // The plugin starts the server from npm, pinned to this exact version.
    && read("plugin/.mcp.json").mcpServers["1claw-inject"].args.join(" ") === `-y ${pkg.name}@${pkg.version} mcp`);
}

// ---- with one site there is no need to name it; with several, the choice is asked for ----
{
  const one = mkdtempSync(join(tmpdir(), "bridge-selftest-one-"));
  writeFileSync(join(one, "solo.json"), JSON.stringify({ loginUrl: "https://solo.example/login", allowedHosts: ["solo.example"], passwordSelector: "#p" }));
  const pick = (dir) => spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { siteNameFrom } from ${JSON.stringify(pathToFileURL(join(ROOT, "src/lib.mjs")).href)}; try { console.log(siteNameFrom([], {})); } catch (e) { console.log("ERR " + e.message); }`],
    { env: { PATH: process.env.PATH, DEMO_SITES_DIR: dir, DEMO_ENV_FILE: join(dir, "none.env") }, encoding: "utf8" }).stdout.trim();
  const single = pick(one);
  writeFileSync(join(one, "other.json"), "{}");
  check("site choice: the only site is used, several must be named", single === "solo" && /^ERR Say which site/.test(pick(one)));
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
  check("defaults: only the user's own profiles are listed; none ship with the project", JSON.stringify(seen.sites) === '["mine"]');
}

if (checks.includes(false)) console.log(mcpOut), console.log(setupOut), console.log(`\n--- add-site ---\n${add.out}\n--- bootstrap ---\n${boot.out}\n--- demo ---\n${demo.out}\n--- show ---\n${show.out}`);
console.log(`\n${checks.every(Boolean) ? "SELF-TEST PASSED" : "SELF-TEST FAILED"} (${checks.filter(Boolean).length}/${checks.length})`);
site.server.close(); api.server.close();
process.exit(checks.every(Boolean) ? 0 : 1);
