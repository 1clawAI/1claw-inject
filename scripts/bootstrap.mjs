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
 * and writes the resulting ids and device/agent credentials to .env (mode 600).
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
import { randomBytes } from "node:crypto";
import { AppleEventsOff, SIGN_FN, closePasskeyWindow, closeYourChromeTab, signInChrome, signInYourChrome } from "../src/passkey.mjs";
import { existsSync } from "node:fs";
import { ApiError, BRIDGE_VERSION, ENV_FILE, PROJECT_ENV, ask, loadSite, need, oneclaw, readEnvFile, readProjectEnv, siteKey, siteNameFrom, siteValue, writeEnvFile } from "../src/lib.mjs";

const useTotp = process.argv.includes("--totp");
const manualPasskey = process.argv.includes("--passkey-manual");
const passkeyWindow = process.argv.includes("--passkey-window");
const forcePassword = process.argv.includes("--password");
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
// Where this site's own setup values live in .env, e.g. SITE_EXALUMNOS_BINDING_ID.
const K = (field) => siteKey(site.name, field);
const PREFIX = site.name.toUpperCase().replaceAll("-", "_");
const apiUrl = process.env.ONECLAW_API_URL ?? state.ONECLAW_API_URL ?? "https://api.1claw.co";
const api = oneclaw(apiUrl);
const inputs = { ...projectEnv, ...state, ...process.env };
const save = () => writeEnvFile(state);
if (migrating) { save(); console.log(`Moved the setup from ${PROJECT_ENV} to ${ENV_FILE}`); }
const step = (n, msg) => console.log(`  ${n}. ${msg}`);

/** Ask 1Claw for a passkey challenge. Null when the account has no passkey. */
async function beginPasskey(key, purpose) {
  try {
    const begin = await api("POST", "/v1/auth/reauth/begin", {
      bearer: key,
      body: { method: "passkey", purpose },
      what: "starting the passkey confirmation",
    });
    if (!begin?.challenge || !begin.allow_credentials?.length) return null;
    return { challenge: begin.challenge, rpId: begin.rp_id, ids: begin.allow_credentials.map((c) => c.id) };
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) return null;
    throw err;
  }
}

/**
 * Passkey step-up. Normally a Chrome window opens and you just approve the
 * passkey prompt. If that window cannot reach your passkey, falls back to
 * running the same code by hand in a 1Claw tab of your own browser.
 */
async function passkeyConfirm(key, purpose, options) {
  let signed;
  if (!manualPasskey) {
    const yours = process.platform === "darwin" && !passkeyWindow;
    console.error(`     passkey needed (${purpose}): approve the prompt in ${yours ? "your Chrome (a 1Claw tab opens)" : "the Chrome window that opens"}`);
    for (;;) {
      try {
        signed = yours ? await signInYourChrome(options) : await signInChrome(options);
      } catch (err) {
        if (err instanceof AppleEventsOff) {
          // One-time Chrome setting. Wait for it rather than giving up.
          await ask(`
     Chrome needs one setting switched on so this script can show the prompt in your own profile:
       Chrome menu bar > View > Developer > Allow JavaScript from Apple Events
     (You can switch it off again afterwards.) Turn it on, then press Enter here: `);
          options = (await beginPasskey(key, purpose)) ?? options; // the wait may have outlived the challenge
          continue;
        }
        console.error(`     that did not work (${err.message}); switching to the manual way`);
        options = (await beginPasskey(key, purpose)) ?? options; // fresh challenge
      }
      break;
    }
  }
  if (!signed) {
    console.error(`
  Passkey confirmation for: ${purpose}
    a. In your own browser, open any page on https://${options.rpId}
    b. Open DevTools > Console, paste the line below, press Enter.
       (Chrome may ask you to type "allow pasting" first.)
    c. Click on the page, then approve the passkey.
    d. Copy the long line it prints and paste it here.

document.addEventListener("click",()=>(${SIGN_FN.replace(/\s*\n\s*/g, " ")})(${JSON.stringify(options)}).then(console.log,console.error),{once:true})
`);
    signed = await ask("  Paste the result (hidden) and press Enter: ", { hidden: true, count: true });
  }
  const [credential_id, authenticator_data, client_data_json, signature] = signed.split(".");
  if (!signature) throw new Error("That did not look like a passkey result (expected four dot-separated parts).");
  const { reauth_token } = await api("POST", "/v1/auth/reauth/complete", {
    bearer: key,
    body: { method: "passkey", purpose, credential_id, authenticator_data, client_data_json, signature },
    what: "passkey confirmation",
  });
  return reauth_token;
}

async function main() {
  console.log(`\nBootstrapping 1Claw for ${new URL(site.loginUrl).host} (${apiUrl})\n`);

  const key = await need("ONECLAW_API_KEY", "1Claw Human API key (1ck_...): ", { hidden: true }, inputs);
  if (!key.startsWith("1ck_")) throw new Error("That does not look like a Human API key (expected 1ck_...).");
  const email = await need(`${PREFIX}_EMAIL`, `${site.name} login email or username: `, {}, inputs);
  const password = await need(`${PREFIX}_PASSWORD`, `${site.name} password: `, { hidden: true }, inputs);
  if (!email || !password) throw new Error("Username and password are both required.");

  state.ONECLAW_API_URL = apiUrl;
  // Carry this site's values over from the single-site layout, if that is what .env has.
  for (const f of ["BINDING_ID", "POLICY_ID"]) if (!state[K(f)] && siteValue(state, site.name, f)) state[K(f)] = siteValue(state, site.name, f);
  state[K("USERNAME")] = email;
  for (const old of ["SITE_LOGIN_URL", "SITE_ALLOWED_HOSTS", "SITE_USERNAME", "ONECLAW_BINDING_ID", "ONECLAW_POLICY_ID"]) delete state[old];

  // 1. Vault
  if (!state.ONECLAW_VAULT_ID) {
    const name = "browser-use-demo";
    const { vaults = [] } = (await api("GET", "/v1/vaults", { bearer: key, what: "listing vaults" })) ?? {};
    const vault =
      vaults.find((v) => v.name === name) ??
      (await api("POST", "/v1/vaults", {
        bearer: key,
        body: { name, description: "Credentials typed by the browser bridge demo" },
        what: "creating the vault",
      }));
    state.ONECLAW_VAULT_ID = vault.id;
    save();
  }
  step(1, `vault ready            ${state.ONECLAW_VAULT_ID}`);

  // 2. The password. Always re-stored, so re-running after a password change is the fix.
  await api("PUT", `/v1/vaults/${state.ONECLAW_VAULT_ID}/secrets/${site.secretPath}`, {
    bearer: key,
    body: { value: password, type: "password", metadata: { site: new URL(site.loginUrl).host } },
    what: "storing the password",
  });
  step(2, `password stored        ${site.secretPath}`);

  // 3. Agent
  if (!state.ONECLAW_AGENT_ID || !state.ONECLAW_AGENT_API_KEY) {
    const created = await api("POST", "/v1/agents", {
      bearer: key,
      body: {
        name: `exalumnos-browser-agent-${randomBytes(3).toString("hex")}`,
        description: "Drives the browser; asks the bridge for fills",
        vault_ids: [state.ONECLAW_VAULT_ID],
        token_ttl_seconds: 3600,
      },
      what: "creating the agent",
    });
    state.ONECLAW_AGENT_ID = created.agent.id;
    state.ONECLAW_AGENT_API_KEY = created.api_key;
    for (const k of Object.keys(state)) if (/^SITE_.*_POLICY_ID$/.test(k)) delete state[k]; // policies named the old agent
    save();
  }
  step(3, `agent ready            ${state.ONECLAW_AGENT_ID}`);

  // 4. Policy: the agent may read this one path.
  if (!state[K("POLICY_ID")]) {
    const policy = await api("POST", `/v1/vaults/${state.ONECLAW_VAULT_ID}/policies`, {
      bearer: key,
      body: {
        secret_path_pattern: site.secretPath,
        principal_type: "agent",
        principal_id: state.ONECLAW_AGENT_ID,
        permissions: ["read"],
      },
      what: "creating the access policy",
    });
    state[K("POLICY_ID")] = policy.id;
    save();
  }
  step(4, `access policy ready    ${state[K("POLICY_ID")]}`);

  // Steps 5 and 6 need a step-up confirmation: the API key alone is refused.
  let accountPassword;
  const confirm = async (purpose) => {
    if (useTotp) {
      // One single-use token per purpose, each from a fresh authenticator code.
      const code = await ask(`1Claw authenticator code (for ${purpose}): `);
      const { reauth_token } = await api("POST", "/v1/auth/reauth/complete", {
        bearer: key,
        body: { method: "totp", purpose, password: code },
        what: "step-up confirmation",
      });
      return reauth_token;
    }
    // A passkey is used automatically when the account has one: 1Claw refuses
    // the password for these steps once a passkey is enrolled.
    const passkey = forcePassword || accountPassword ? null : await beginPasskey(key, purpose);
    if (passkey) return passkeyConfirm(key, purpose, passkey);
    accountPassword ??= await need("ONECLAW_ACCOUNT_PASSWORD", "1Claw account password (step-up confirmation): ", { hidden: true }, inputs);
    if (/[^\x20-\x7e]/.test(accountPassword)) {
      throw new Error("The account password has characters that cannot go in an HTTP header. Enrol TOTP and re-run with --totp.");
    }
    return accountPassword;
  };

  // 5. Pair this machine.
  if (!state.ONECLAW_BRIDGE_CREDENTIAL) {
    state.ONECLAW_DEVICE_LABEL ??= `browser-use-demo-${randomBytes(3).toString("hex")}`;
    state.ONECLAW_DEVICE_PIN ??= randomBytes(32).toString("base64url");
    save(); // before the call: re-pairing a label with a different pin is refused
    const device = await api("POST", "/v1/browser/devices", {
      bearer: key,
      headers: { "x-auth-confirm": await confirm("browser.device.pair"), "x-1claw-bridge-version": BRIDGE_VERSION },
      body: { label: state.ONECLAW_DEVICE_LABEL, public_key_pin: state.ONECLAW_DEVICE_PIN, bridge_version: BRIDGE_VERSION, platform: process.platform },
      what: "pairing this device",
    });
    state.ONECLAW_DEVICE_ID = device.device_id;
    state.ONECLAW_BRIDGE_CREDENTIAL = device.credential;
    save();
  }
  step(5, `device paired          ${state.ONECLAW_DEVICE_ID}`);

  // 6. Binding: this secret may be typed into these hosts, starting at this URL.
  if (!state[K("BINDING_ID")]) {
    const binding = await api("POST", "/v1/browser/credentials", {
      bearer: key,
      headers: { "x-auth-confirm": await confirm("browser.credential.create") },
      body: {
        label: site.name,
        vault_id: state.ONECLAW_VAULT_ID,
        secret_path: site.secretPath,
        login_url: site.loginUrl,
        allowed_hosts: site.allowedHosts,
      },
      what: "creating the browser binding",
    });
    state[K("BINDING_ID")] = binding.id;
    save();
  }
  step(6, `browser binding ready  ${state[K("BINDING_ID")]}`);

  closeYourChromeTab();
  await closePasskeyWindow();
  console.log(`\nDone. Wrote ${ENV_FILE}`);
  console.log(`Next:  npm run demo${site.name === "exalumnos" ? "" : ` -- --site ${site.name}`}\n`);
}

main().catch(async (err) => {
  closeYourChromeTab();
  await closePasskeyWindow();
  save(); // keep whatever finished, so a re-run resumes instead of duplicating
  console.error(`\n${err instanceof Error ? err.message : err}`);
  if (err instanceof ApiError && err.status === 403 && /re-?auth/i.test(err.detail ?? "")) {
    console.error(
      "The step-up confirmation was refused. Re-run to try again; finished steps are skipped.\nIf your account uses an authenticator app, add --totp. Do not retry a wrong password repeatedly; failed attempts count toward an account lockout.",
    );
  }
  process.exit(1);
});
