// Shared helpers: site config, .env handling, hidden prompts, and a thin 1Claw API client.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** An optional path override. Empty, or a placeholder a host app left unfilled, means "not set". */
const override = (name) => { const v = process.env[name]; return v && !v.startsWith("${") ? v : undefined; };
/**
 * This user's own folder. Setup and added site profiles live here, not in the
 * project, so an installed copy (the Claude Desktop extension) finds them
 * without being told where the project is.
 */
export const HOME_DIR = override("INJECT_HOME") || join(homedir(), ".config", "1claw-inject");
/** The setup file `npm run bootstrap` writes. */
export const ENV_FILE = override("DEMO_ENV_FILE") || join(HOME_DIR, "setup.env");
/** The project's own .env: optional inputs, and where setup lived before it moved to HOME_DIR. */
export const PROJECT_ENV = join(ROOT, ".env");
/** Where a site's saved session cookies go (only written on request). */
export const cookiesFile = (site) => override("DEMO_COOKIES_FILE") || join(ROOT, "cookies", `${site}.json`);
export const BRIDGE_VERSION = "0.1.0";

/** Read KEY=value lines. Values are written by us, so no quoting rules to honour. */
export function readEnvFile(path = ENV_FILE) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** Owner-only: this file holds the device (bb_) and agent (ocv_) credentials. */
export function writeEnvFile(values, path = ENV_FILE) {
  const body =
    "# Written by scripts/bootstrap.mjs. Holds device + agent credentials: do not commit.\n" +
    Object.entries(values)
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") +
    "\n";
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, body, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Everything configured: the project's .env, then the setup file over it.
 * A setup file named explicitly (DEMO_ENV_FILE) is read alone.
 */
export function readConfig() {
  return { ...readProjectEnv(), ...readEnvFile() };
}
/** The project's .env, unless a setup file was named explicitly. */
export function readProjectEnv() {
  return override("DEMO_ENV_FILE") ? {} : readEnvFile(PROJECT_ENV);
}

// ---------------------------------------------------------------------------
// Sites. Each site is one JSON file in sites/: where its login form is and how
// to recognise it. Nothing secret lives there. Add one with `npm run add-site`.
// Built-in profiles ship in the project's sites/; ones you add go in SITES_DIR
// and win over a built-in profile of the same name.
// ---------------------------------------------------------------------------
export const SITES_DIR = override("DEMO_SITES_DIR") || join(HOME_DIR, "sites");
const SITE_DIRS = override("DEMO_SITES_DIR") ? [SITES_DIR] : [SITES_DIR, join(ROOT, "sites")];
export const DEFAULT_SITE = "exalumnos";

export function listSites() {
  const names = SITE_DIRS.filter((dir) => existsSync(dir)).flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)));
  return [...new Set(names)].sort();
}

/**
 * Load <name>.json from the site folders.
 *   loginUrl, allowedHosts, usernameSelector, passwordSelector, submitSelector   required
 *   signedInUrl           a page served only to a signed-in user (the proof step)
 *   profileLinkSelector   a link to the user's own profile, once signed in
 *   tour                  [[label, path], ...] pages to browse once signed in
 */
export function loadSite(name) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`Site names are lowercase letters, digits and dashes (got "${name}").`);
  const file = SITE_DIRS.map((dir) => join(dir, `${name}.json`)).find((f) => existsSync(f));
  if (!file) throw new Error(`No site "${name}". Known sites: ${listSites().join(", ") || "none"}. Add one with: npm run add-site -- <login-url>`);
  const site = JSON.parse(readFileSync(file, "utf8"));
  for (const k of ["loginUrl", "allowedHosts", "passwordSelector"]) {
    if (!site[k] || site[k].length === 0) throw new Error(`${file} is missing "${k}".`);
  }
  return { tour: [], ...site, name, origin: new URL(site.loginUrl).origin, secretPath: `${name}/password` };
}

/** Which site this run is for: --site <name>, then DEMO_SITE, then the default. */
export function siteNameFrom(argv = [], env = process.env) {
  const i = argv.indexOf("--site");
  return (i > -1 ? argv[i + 1] : undefined) || env.DEMO_SITE || DEFAULT_SITE;
}

// Per-site setup values in .env are named SITE_<NAME>_<FIELD>. The first
// version of this project had one site and unprefixed names; those are still
// read for that site so an existing .env keeps working.
const LEGACY = { BINDING_ID: "ONECLAW_BINDING_ID", POLICY_ID: "ONECLAW_POLICY_ID", USERNAME: "SITE_USERNAME" };
export const siteKey = (name, field) => `SITE_${name.toUpperCase().replaceAll("-", "_")}_${field}`;
export function siteValue(state, name, field) {
  return state[siteKey(name, field)] || (name === DEFAULT_SITE ? state[LEGACY[field]] : undefined);
}

/** Prompt on the terminal. `hidden` keeps the answer off the screen. */
export function ask(question, { hidden = false, count = false } = {}) {
  if (!process.stdin.isTTY) {
    throw new Error(`${question.trim()} — not set, and there is no terminal to ask on.`);
  }
  return new Promise((resolve) => {
    const { stdin, stderr } = process;
    stderr.write(question);
    stdin.setRawMode(hidden);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const done = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      if (hidden) stderr.write("\n");
      resolve(buf.trim());
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") process.exit(130); // Ctrl-C
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
      // Hidden input gives no sign a paste landed, so show how much arrived.
      if (count) stderr.write(`\r${question}[${buf.length} characters received] `);
    };
    stdin.on("data", onData);
  });
}

/** From the environment or .env if set, otherwise a prompt. Secrets are never taken from argv. */
export async function need(name, question, opts, env = process.env) {
  return env[name] || (await ask(question, opts));
}

export class ApiError extends Error {
  constructor(status, detail, what) {
    super(`${what} failed (HTTP ${status})${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.detail = detail;
  }
}

/** Minimal 1Claw REST client. Returns parsed JSON (or null for an empty body). */
export function oneclaw(baseUrl) {
  const base = baseUrl.replace(/\/$/, "");
  return async function call(method, path, { bearer, headers = {}, body, what = `${method} ${path}` } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
    if (!res.ok) {
      const detail = json?.detail ?? json?.message ?? json?.error ?? text.slice(0, 200);
      throw new ApiError(res.status, typeof detail === "string" ? detail : JSON.stringify(detail), what);
    }
    return json;
  };
}
