#!/usr/bin/env node
/**
 * One-time setup. Give it a 1Claw Human API key and the site login, and it:
 *
 *   1. finds or creates a vault
 *   2. stores the site password in it          (the only copy this demo keeps)
 *   3. creates an agent that may ask for fills (it can never collect the password)
 *   4. grants that agent read on the secret path
 *   5. pairs this machine as a bridge device   -> bb_ credential
 *   6. creates the browser binding: which secret, into which hosts
 *
 * and writes the resulting ids and device/agent credentials to the setup file
 * (~/.config/1claw-inject/setup.env, mode 600).
 * The site password and your Human API key are NOT written anywhere locally.
 *
 * Inputs come from env vars or hidden prompts, never argv (argv shows up in `ps`
 * and shell history):
 *
 *   ONECLAW_API_KEY            Human API key (1ck_...)
 *   <SITE>_EMAIL               site login email or username (e.g. EXALUMNOS_EMAIL)
 *   <SITE>_PASSWORD            site password              (e.g. EXALUMNOS_PASSWORD)
 *   ONECLAW_ACCOUNT_PASSWORD   your 1Claw account password, for the step-up
 *                              confirmation steps 5 and 6 require
 *
 * Steps 5 and 6 are confirmed with your passkey if the account has one (a
 * 1Claw tab opens in your own Chrome on macOS; approve the prompt), otherwise
 * the account password.
 *
 * Flags:
 *   --site <name>      which site in sites/ to set up (default: exalumnos). The
 *                      vault, agent and device are shared; each site gets its
 *                      own secret, access policy and browser binding.
 *   --totp             confirm with authenticator-app codes instead
 *   --passkey-window   use a separate, blank-profile Chrome window instead
 *   --passkey-manual   no automation; paste a line into your own browser
 *   --password         never try a passkey
 *
 * Safe to re-run: finished steps are skipped, the password is re-stored.
 */
import { existsSync } from "node:fs";
import { ENV_FILE, PROJECT_ENV, ask, loadSite, need, readEnvFile, readProjectEnv, siteNameFrom, writeEnvFile } from "../src/lib.mjs";
import { runSetup, setupHint } from "../src/setup.mjs";

const flags = {
  useTotp: process.argv.includes("--totp"),
  manualPasskey: process.argv.includes("--passkey-manual"),
  passkeyWindow: process.argv.includes("--passkey-window"),
  forcePassword: process.argv.includes("--password"),
};
// Setup used to live in the project's .env. If that is all there is, carry it
// over to the setup file, leaving behind the secrets a person may have typed
// into .env as inputs.
const projectEnv = readProjectEnv();
const migrating = !existsSync(ENV_FILE) && Object.keys(projectEnv).some((k) => /^(SITE_|ONECLAW_(VAULT|AGENT|DEVICE)_)/.test(k));
const state = migrating
  ? Object.fromEntries(Object.entries(projectEnv).filter(([k]) => k !== "ONECLAW_API_KEY" && !/_(PASSWORD|EMAIL)$/.test(k)))
  : readEnvFile();
let site;
try { site = loadSite(siteNameFrom(process.argv, { ...state, ...process.env })); } catch (err) { console.error(err.message); process.exit(2); }
const PREFIX = site.name.toUpperCase().replaceAll("-", "_");
const apiUrl = process.env.ONECLAW_API_URL ?? state.ONECLAW_API_URL ?? "https://api.1claw.co";
const inputs = { ...projectEnv, ...state, ...process.env };
const save = () => writeEnvFile(state);
if (migrating) { save(); console.log(`Moved the setup from ${PROJECT_ENV} to ${ENV_FILE}`); }

/** How setup talks to a person in a terminal. */
const ui = {
  step: (n, msg) => console.log(`  ${n}. ${msg}`),
  note: (msg) => console.error(`     ${msg}`),
  async login() {
    const email = await need(`${PREFIX}_EMAIL`, `${site.name} login email or username: `, {}, inputs);
    const password = await need(`${PREFIX}_PASSWORD`, `${site.name} password: `, { hidden: true }, inputs);
    return { email, password };
  },
  async ask(question, { hidden = false, count = false, name, pause, code } = {}) {
    if (pause) return ask(`\n     ${question.replaceAll("\n", "\n     ")}\n     Press Enter here: `);
    if (code) {
      console.error(`\n  ${question.replaceAll("\n", "\n  ")}\n\n${code}\n`);
      return ask("  Paste the result (hidden) and press Enter: ", { hidden, count });
    }
    return name ? need(name, `${question}: `, { hidden }, inputs) : ask(`${question}: `, { hidden, count });
  },
};

async function main() {
  console.log(`\nBootstrapping 1Claw for ${new URL(site.loginUrl).host} (${apiUrl})\n`);
  const key = await need("ONECLAW_API_KEY", "1Claw Human API key (1ck_...): ", { hidden: true }, inputs);
  await runSetup({ site, state, save, apiUrl, key, ui, flags });
  console.log(`\nDone. Wrote ${ENV_FILE}`);
  console.log(`Next:  npm run demo${site.name === "exalumnos" ? "" : ` -- --site ${site.name}`}\n`);
}

main().catch((err) => {
  console.error(`\n${err instanceof Error ? err.message : err}`);
  const hint = setupHint(err);
  if (hint) console.error(hint);
  process.exit(1);
});
