#!/usr/bin/env node
/**
 * One-time setup for a site. By default it uses 1Claw's own approval page:
 *
 *   1. asks 1Claw for a setup request and prints a short code and a link
 *   2. you open the link signed in to 1Claw, check the code, type the site
 *      password there and approve with one passkey or authenticator prompt
 *   3. collects the device and agent credentials and writes them to the setup
 *      file (~/.config/1claw-inject/setup.env, mode 600)
 *
 * No Human API key is needed and the site password never reaches this script.
 *
 * Flags:
 *   --site <name>      which site profile to set up (needed when you have more
 *                      than one; add a profile first with add-site). The
 *                      device and agent are shared; each site gets its own
 *                      secret and browser binding.
 *   --username <name>  the account name on the site (or <SITE>_EMAIL in the
 *                      environment). You can also type it on the approval page.
 *   --with-key         the older way, done from here with a Human API key:
 *                      prompts for the key, the site login and a 1Claw
 *                      confirmation. Inputs come from env vars or hidden
 *                      prompts, never argv:
 *                        ONECLAW_API_KEY, <SITE>_EMAIL, <SITE>_PASSWORD,
 *                        ONECLAW_ACCOUNT_PASSWORD
 *                      with --totp, --passkey-window, --passkey-manual and
 *                      --password choosing how the confirmation is done.
 *
 * Safe to re-run: with --with-key finished steps are skipped; either way the
 * password is stored again, which is how you update it.
 */
import { existsSync } from "node:fs";
import { ENV_FILE, PROJECT_ENV, ask, loadSite, need, readEnvFile, readProjectEnv, siteNameFrom, siteValue, writeEnvFile } from "../src/lib.mjs";
import { applyHostedResult, awaitHostedSetup, openInBrowser, requestHostedSetup } from "../src/hosted-setup.mjs";
import { removeBinding } from "../src/bindings.mjs";
import { runSetup, setupHint } from "../src/setup.mjs";

const withKey = ["--with-key", "--totp", "--passkey-manual", "--passkey-window", "--password"].some((f) => process.argv.includes(f));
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

/** Setup through 1Claw's approval page: no key here, and the password is typed there. */
async function hosted() {
  const at = process.argv.indexOf("--username");
  const username = (at > -1 ? process.argv[at + 1] : undefined) || inputs[`${PREFIX}_EMAIL`] || siteValue(state, site.name, "USERNAME") || undefined;
  const request = await requestHostedSetup({ apiUrl, site, state, save, username });
  console.log(`  Your code:  ${request.user_code}`);
  console.log(`  Approve at: ${request.approve_url}`);
  console.log("\n  Sign in to 1Claw there, check the page shows the same code, type the site\n  password and approve. Waiting for you...\n");
  openInBrowser(request.approve_url);
  const res = await awaitHostedSetup({ apiUrl, created: request });
  const previous = siteValue(state, site.name, "BINDING_ID");
  applyHostedResult({ state, site, apiUrl, res, username });
  save();
  // Setting a site up again makes a new binding; drop the one it replaces.
  if (previous && previous !== res.binding.id) await removeBinding(state, previous).catch(() => {});
  console.log(`  Approved. Binding ${res.binding.id}`);
}

async function main() {
  console.log(`\nSetting up 1Claw sign-in for ${new URL(site.loginUrl).host} (${apiUrl})\n`);
  if (withKey) {
    const key = await need("ONECLAW_API_KEY", "1Claw Human API key (1ck_...): ", { hidden: true }, inputs);
    await runSetup({ site, state, save, apiUrl, key, ui, flags });
  } else {
    await hosted();
  }
  console.log(`\nDone. Wrote ${ENV_FILE}`);
  console.log(`Next:  npm run demo -- --site ${site.name}\n`);
}

main().catch((err) => {
  console.error(`\n${err instanceof Error ? err.message : err}`);
  const hint = setupHint(err);
  if (hint) console.error(hint);
  process.exit(1);
});
