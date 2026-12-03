// The one-time 1Claw setup for a site, shared by `npm run bootstrap` in a
// terminal and the setup tool in Claude Desktop. The two differ only in how
// they talk to the person, which is the `ui` passed in:
//
//   ui.step(n, msg)                   a finished step
//   ui.note(msg)                      something to read while waiting
//   ui.login(site, knownUsername)     -> { email, password, totp? }
//   ui.ask(question, { hidden, count, name })   -> one typed answer
//
// Neither the site password nor the 1Claw account password is stored locally.
import { randomBytes } from "node:crypto";
import { ApiError, BRIDGE_VERSION, oneclaw, siteKey, siteValue } from "./lib.mjs";
import { AppleEventsOff, SIGN_FN, closePasskeyWindow, closeYourChromeTab, signInChrome, signInYourChrome } from "./passkey.mjs";

/** Extra advice for an error from runSetup, or "". */
export function setupHint(err) {
  if (err instanceof ApiError && err.status === 403 && /re-?auth/i.test(err.detail ?? "")) {
    return "The 1Claw confirmation was refused. Run setup again to retry; finished steps are skipped. If your account uses an authenticator app, choose that option. Do not retry a wrong password repeatedly: failed attempts count toward an account lockout.";
  }
  return "";
}

/**
 * Run the six setup steps for `site`, skipping any already recorded in `state`.
 * `save()` persists `state` after each step so a re-run resumes.
 * @param flags { useTotp, manualPasskey, passkeyWindow, forcePassword }
 */
export async function runSetup({ site, state, save, apiUrl, key, ui, flags = {} }) {
  const api = oneclaw(apiUrl);
  const K = (field) => siteKey(site.name, field);
  if (!key?.startsWith("1ck_")) throw new Error("That does not look like a 1Claw Human API key (expected 1ck_...).");

  /** Ask 1Claw for a passkey challenge. Null when the account has no passkey. */
  async function beginPasskey(purpose) {
    try {
      const begin = await api("POST", "/v1/auth/reauth/begin", { bearer: key, body: { method: "passkey", purpose }, what: "starting the passkey confirmation" });
      if (!begin?.challenge || !begin.allow_credentials?.length) return null;
      return { challenge: begin.challenge, rpId: begin.rp_id, ids: begin.allow_credentials.map((c) => c.id) };
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) return null;
      throw err;
    }
  }

  /**
   * Passkey step-up. Normally a Chrome window opens and the person just
   * approves the passkey prompt. If that window cannot reach the passkey,
   * falls back to running the same code by hand in a 1Claw tab of their browser.
   */
  async function passkeyConfirm(purpose, options) {
    let signed;
    if (!flags.manualPasskey) {
      const yours = process.platform === "darwin" && !flags.passkeyWindow;
      ui.note(`Passkey needed (${purpose}): approve the prompt in ${yours ? "your Chrome (a 1Claw tab opens)" : "the Chrome window that opens"}.`);
      for (;;) {
        try {
          signed = yours ? await signInYourChrome(options) : await signInChrome(options);
        } catch (err) {
          if (err instanceof AppleEventsOff) {
            // One-time Chrome setting. Wait for it rather than giving up.
            await ui.ask(
              "Chrome needs one setting switched on so the passkey prompt can appear in your own profile:\n" +
              "  Chrome menu bar > View > Developer > Allow JavaScript from Apple Events\n" +
              "(You can switch it off again afterwards.) Turn it on, then continue.",
              { pause: true },
            );
            options = (await beginPasskey(purpose)) ?? options; // the wait may have outlived the challenge
            continue;
          }
          ui.note(`That did not work (${err.message}); switching to the manual way.`);
          options = (await beginPasskey(purpose)) ?? options; // fresh challenge
        }
        break;
      }
    }
    if (!signed) {
      signed = await ui.ask(
        `Passkey confirmation for: ${purpose}\n` +
        `  a. In your own browser, open any page on https://${options.rpId}\n` +
        "  b. Open DevTools > Console, paste the line below, press Enter.\n" +
        '     (Chrome may ask you to type "allow pasting" first.)\n' +
        "  c. Click on the page, then approve the passkey.\n" +
        "  d. Copy the long line it prints and paste it here.",
        {
          hidden: true, count: true, label: "Result",
          code: `document.addEventListener("click",()=>(${SIGN_FN.replace(/\s*\n\s*/g, " ")})(${JSON.stringify(options)}).then(console.log,console.error),{once:true})`,
        },
      );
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

  try {
    const { email, password, totp } = await ui.login(site, siteValue(state, site.name, "USERNAME"));
    if (!email || !password) throw new Error("Username and password are both required.");
    const useTotp = flags.useTotp || totp;

    state.ONECLAW_API_URL = apiUrl;
    // Carry this site's values over from the single-site layout, if that is what the setup file has.
    for (const f of ["BINDING_ID", "POLICY_ID"]) if (!state[K(f)] && siteValue(state, site.name, f)) state[K(f)] = siteValue(state, site.name, f);
    state[K("USERNAME")] = email;
    for (const old of ["SITE_LOGIN_URL", "SITE_ALLOWED_HOSTS", "SITE_USERNAME", "ONECLAW_BINDING_ID", "ONECLAW_POLICY_ID"]) delete state[old];

    // 1. Vault
    if (!state.ONECLAW_VAULT_ID) {
      const name = "browser-use-demo";
      const { vaults = [] } = (await api("GET", "/v1/vaults", { bearer: key, what: "listing vaults" })) ?? {};
      const vault =
        vaults.find((v) => v.name === name) ??
        (await api("POST", "/v1/vaults", { bearer: key, body: { name, description: "Credentials typed by the browser bridge demo" }, what: "creating the vault" }));
      state.ONECLAW_VAULT_ID = vault.id;
      save();
    }
    ui.step(1, `vault ready            ${state.ONECLAW_VAULT_ID}`);

    // 2. The password. Always re-stored, so running setup again after a password change is the fix.
    await api("PUT", `/v1/vaults/${state.ONECLAW_VAULT_ID}/secrets/${site.secretPath}`, {
      bearer: key,
      body: { value: password, type: "password", metadata: { site: new URL(site.loginUrl).host } },
      what: "storing the password",
    });
    ui.step(2, `password stored        ${site.secretPath}`);

    // 3. Agent
    if (!state.ONECLAW_AGENT_ID || !state.ONECLAW_AGENT_API_KEY) {
      const created = await api("POST", "/v1/agents", {
        bearer: key,
        body: {
          name: `1claw-inject-agent-${randomBytes(3).toString("hex")}`,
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
    ui.step(3, `agent ready            ${state.ONECLAW_AGENT_ID}`);

    // 4. Policy: the agent may read this one path.
    if (!state[K("POLICY_ID")]) {
      const policy = await api("POST", `/v1/vaults/${state.ONECLAW_VAULT_ID}/policies`, {
        bearer: key,
        body: { secret_path_pattern: site.secretPath, principal_type: "agent", principal_id: state.ONECLAW_AGENT_ID, permissions: ["read"] },
        what: "creating the access policy",
      });
      state[K("POLICY_ID")] = policy.id;
      save();
    }
    ui.step(4, `access policy ready    ${state[K("POLICY_ID")]}`);

    // Steps 5 and 6 need a step-up confirmation: the API key alone is refused.
    let accountPassword;
    const confirm = async (purpose) => {
      if (useTotp) {
        // One single-use token per purpose, each from a fresh authenticator code.
        const code = await ui.ask(`1Claw authenticator code (for ${purpose})`, { label: "Authenticator code" });
        const { reauth_token } = await api("POST", "/v1/auth/reauth/complete", { bearer: key, body: { method: "totp", purpose, password: code }, what: "step-up confirmation" });
        return reauth_token;
      }
      // A passkey is used automatically when the account has one: 1Claw refuses
      // the password for these steps once a passkey is enrolled.
      const passkey = flags.forcePassword || accountPassword ? null : await beginPasskey(purpose);
      if (passkey) return passkeyConfirm(purpose, passkey);
      accountPassword ??= await ui.ask("1Claw account password (step-up confirmation)", { hidden: true, name: "ONECLAW_ACCOUNT_PASSWORD", label: "1Claw account password" });
      if (/[^\x20-\x7e]/.test(accountPassword)) {
        throw new Error("The account password has characters that cannot go in an HTTP header. Enrol an authenticator app with 1Claw and confirm with that instead.");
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
    ui.step(5, `device paired          ${state.ONECLAW_DEVICE_ID}`);

    // 6. Binding: this secret may be typed into these hosts, starting at this URL.
    if (!state[K("BINDING_ID")]) {
      const binding = await api("POST", "/v1/browser/credentials", {
        bearer: key,
        headers: { "x-auth-confirm": await confirm("browser.credential.create") },
        body: { label: site.name, vault_id: state.ONECLAW_VAULT_ID, secret_path: site.secretPath, login_url: site.loginUrl, allowed_hosts: site.allowedHosts },
        what: "creating the browser binding",
      });
      state[K("BINDING_ID")] = binding.id;
      save();
    }
    ui.step(6, `browser binding ready  ${state[K("BINDING_ID")]}`);
  } finally {
    closeYourChromeTab();
    await closePasskeyWindow();
    save(); // keep whatever finished, so a re-run resumes instead of duplicating
  }
}
