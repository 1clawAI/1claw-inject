// Setup through 1Claw's own approval page. This process never sees the site
// password and needs no Human API key:
//
//   1. ask 1Claw for a setup request  -> a short code and an approval link
//   2. the person opens the link signed in to 1Claw, checks the code, types the
//      site password there and approves with one passkey or authenticator prompt
//   3. poll until approved            -> the device and agent credentials, once
//
// One approval covers storing the password, creating the binding, pairing this
// machine and letting the agent read that one secret.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { BRIDGE_VERSION, DEFAULT_SITE, oneclaw, siteKey, siteValue } from "./lib.mjs";

export const CLIENT_NAME = "1Claw Inject";

/** Open a URL without a shell: the URL is an argument, never interpolated. */
export function openInBrowser(url) {
  if (process.env.DEMO_NO_OPEN === "1" || !/^https?:\/\//.test(url)) return;
  const cmd = { darwin: "open", win32: "explorer" }[process.platform] ?? "xdg-open";
  try { spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* the link is shown too */ }
}

/**
 * Step 1. Reuses this machine's pairing and agent when `state` already has
 * them, so a second site needs no new device or agent.
 * @returns {{ request_id, user_code, approve_url, poll_secret, interval, expires_in }}
 */
export async function requestHostedSetup({ apiUrl, site, state, save, username, clientName = CLIENT_NAME }) {
  const paired = !!state.ONECLAW_BRIDGE_CREDENTIAL;
  if (!paired) {
    state.ONECLAW_DEVICE_LABEL ??= `1claw-inject-${randomBytes(3).toString("hex")}`;
    state.ONECLAW_DEVICE_PIN ??= randomBytes(32).toString("base64url");
    save(); // before the call: re-pairing a label with a different pin is refused
  }
  const selectors = {
    ...(site.usernameSelector ? { username: site.usernameSelector } : {}),
    ...(site.passwordSelector ? { password: site.passwordSelector } : {}),
    ...(site.submitSelector ? { submit: site.submitSelector } : {}),
  };
  const known = username || siteValue(state, site.name, "USERNAME");
  const created = await oneclaw(apiUrl)("POST", "/v1/browser/setup-requests", {
    headers: paired ? { "x-1claw-bridge-credential": state.ONECLAW_BRIDGE_CREDENTIAL, "x-1claw-bridge-version": BRIDGE_VERSION } : {},
    body: {
      client_name: clientName,
      ...(paired ? {} : { device: { label: state.ONECLAW_DEVICE_LABEL, public_key_pin: state.ONECLAW_DEVICE_PIN, bridge_version: BRIDGE_VERSION, platform: process.platform } }),
      site: {
        label: site.name,
        login_url: site.loginUrl,
        allowed_hosts: site.allowedHosts,
        ...(known ? { username: known } : {}),
        ...(Object.keys(selectors).length ? { selectors } : {}),
      },
      // Reuse the agent only if an earlier approval created it. An agent from the
      // key-based setup is tied to that setup's vault, and 1Claw refuses to hand
      // it a secret from the vault approvals store into; leaving it out makes the
      // approval create one that can read this secret.
      ...(state.ONECLAW_AGENT_ID && state.ONECLAW_AGENT_API_KEY && state.ONECLAW_AGENT_VAULT_ID ? { agent_id: state.ONECLAW_AGENT_ID } : {}),
    },
    what: "asking 1Claw for a setup request",
  });
  if (!created?.request_id || !created.poll_secret || !/^https?:\/\//.test(created.approve_url ?? "")) throw new Error("1Claw's reply to the setup request was not usable.");
  return created;
}

/**
 * Step 3. Resolves with the approved result, which carries the credentials
 * this once. Rejects if the request was denied, expired or collected elsewhere.
 */
export async function awaitHostedSetup({ apiUrl, created }) {
  const api = oneclaw(apiUrl);
  const deadline = Date.now() + (created.expires_in ?? 900) * 1000;
  let wait = Math.max(0.2, created.interval ?? 3) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, wait));
    const res = await api("POST", `/v1/browser/setup-requests/${encodeURIComponent(created.request_id)}/poll`, { body: { poll_secret: created.poll_secret }, what: "checking the setup request" });
    if (res.status === "pending") { wait = Math.max(0.2, res.interval ?? created.interval ?? 3) * 1000; continue; }
    if (res.status === "approved") return res;
    if (res.status === "delivered") throw new Error("The credentials for this setup were already collected by another poll. Start setup again.");
    throw new Error(res.status === "expired" ? "The setup request expired before it was approved. Nothing was set up." : `The setup request was ${res.status}. Nothing was set up.`);
  }
  throw new Error("The setup request expired before it was approved. Nothing was set up.");
}

/** Record an approved result in the setup state. Returns the username now on record, if any. */
export function applyHostedResult({ state, site, apiUrl, res, username }) {
  if (!res.binding?.id) throw new Error("1Claw approved the setup but returned no binding.");
  state.ONECLAW_API_URL = apiUrl;
  if (res.vault_id) state.ONECLAW_VAULT_ID = res.vault_id;
  if (res.device_id) state.ONECLAW_DEVICE_ID = res.device_id;
  if (res.bridge_credential) state.ONECLAW_BRIDGE_CREDENTIAL = res.bridge_credential;
  if (res.agent_api_key) {
    state.ONECLAW_AGENT_ID = res.agent_id;
    state.ONECLAW_AGENT_API_KEY = res.agent_api_key;
    state.ONECLAW_AGENT_VAULT_ID = res.vault_id ?? "unknown";
    for (const k of Object.keys(state)) if (/^SITE_.*_POLICY_ID$/.test(k)) delete state[k]; // policies named the old agent
  }
  if (!state.ONECLAW_BRIDGE_CREDENTIAL || !state.ONECLAW_AGENT_API_KEY) throw new Error("1Claw approved the setup but did not return the device or agent credential.");
  state[siteKey(site.name, "BINDING_ID")] = res.binding.id;
  // The person may have typed or corrected the username on the approval page.
  const name = res.binding.username || username || siteValue(state, site.name, "USERNAME") || "";
  if (name) state[siteKey(site.name, "USERNAME")] = name;
  // The single-site layout's names belong to the default site; they are now superseded for it.
  if (site.name === DEFAULT_SITE) for (const old of ["SITE_LOGIN_URL", "SITE_ALLOWED_HOSTS", "SITE_USERNAME", "ONECLAW_BINDING_ID", "ONECLAW_POLICY_ID"]) delete state[old];
  return name;
}
