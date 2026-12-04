// One bridged browser session: the bridge, the browser it launched, and an
// "agent" tab driven by stock Puppeteer through the bridge's gated endpoint.
// Shared by the terminal demo and the Claude Desktop (MCP) server.
// Nothing here writes to stdout: the MCP server owns stdout for its protocol.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { SaasDriver, startBridge } from "@1claw/browser-bridge";
import { BRIDGE_VERSION, ENV_FILE } from "./lib.mjs";
import { agentToken as mintAgentToken } from "./bindings.mjs";

const SHARED = ["ONECLAW_BRIDGE_CREDENTIAL", "ONECLAW_AGENT_ID", "ONECLAW_AGENT_API_KEY"];

/** The first pairing value missing from the setup, as a message fit to show, or null. */
export function missingSetup(state) {
  const k = SHARED.find((name) => !state[name]);
  return k ? `${k} is missing from ${ENV_FILE}. Run: npm run bootstrap` : null;
}

/**
 * The fill happens on a page the agent cannot script, so the bridge types the
 * username too. 1Claw keeps the username and form selectors on the binding and
 * the bridge reads them from each grant. A binding made by the older key-based
 * setup has none, so this wraps the hosted driver and fills only those gaps
 * from the local profile: whatever the grant carries wins. The vault still
 * decides whether the fill may happen, and is the only place the password lives.
 */
class WithLoginForm {
  #inner; #forms;
  /** @param forms Map of binding id -> { username, usernameSelector, submitSelector } */
  constructor(inner, forms) { this.#inner = inner; this.#forms = forms; }
  capabilities() { return this.#inner.capabilities(); }
  openSession(ctx) { return this.#inner.openSession(ctx); }
  closeSession(id) { return this.#inner.closeSession(id); }
  consumeFill(grant) { return this.#inner.consumeFill(grant); }
  audit(event) { return this.#inner.audit(event); }
  policySnapshot() { return this.#inner.policySnapshot(); }
  async authorizeFill(req) {
    const decision = await this.#inner.authorizeFill(req);
    return decision.kind === "grant" ? { ...this.#forms.get(decision.bindingId), ...decision } : decision;
  }
}

/**
 * Start the bridge and connect the agent tab. One browser serves every site
 * passed in; `login(name)` signs in to one of them.
 * @param sites from knownSites(): each has bindingId, username and selectors.
 * @returns {{ sites, page, login(name, hooks?), close() }}
 */
export async function openSession({ cfg, browserPath, headless = false, sites }) {
  const byName = new Map(sites.map((site) => [site.name, site]));
  const bindingOf = (site) => site.bindingId;
  const apiUrl = (cfg.ONECLAW_API_URL || "https://api.1claw.co").replace(/\/$/, "");

  // The agent's own short-lived JWT, minted fresh each run from its ocv_ key.
  const agentToken = await mintAgentToken(cfg);

  const backend = new WithLoginForm(
    new SaasDriver({
      baseUrl: apiUrl,
      bridgeCredential: cfg.ONECLAW_BRIDGE_CREDENTIAL,
      // No user token: the paired device credential opens the session and
      // collects the secret; the agent token only asks whether a fill is allowed.
      agentToken,
      agentId: cfg.ONECLAW_AGENT_ID,
      bridgeVersion: BRIDGE_VERSION,
    }),
    new Map(sites.map((site) => [bindingOf(site), {
      ...(site.username ? { username: site.username } : {}),
      ...(site.usernameSelector ? { usernameSelector: site.usernameSelector } : {}),
      ...(site.submitSelector ? { submitSelector: site.submitSelector } : {}),
    }])),
  );

  // Opt-in debugging: DEMO_TRACE_DIR=<folder> logs each step of a fill to stderr
  // and saves the bridge's own pictures of the fill page there. Those pictures
  // show the login page (never the moment the password is typed) and may show
  // the username, so treat the folder as private.
  const traceDir = cfg.DEMO_TRACE_DIR;
  let traceN = 0;
  const onStep = traceDir && ((e) => {
    process.stderr.write(`[trace] ${e.op} ${e.step} ${e.ok ? "ok" : "FAILED"}${e.detail ? `  ${e.detail}` : ""}\n`);
    if (e.screenshotPng) {
      mkdirSync(traceDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(traceDir, `${String(++traceN).padStart(2, "0")}-${e.step}.png`), Buffer.from(e.screenshotPng), { mode: 0o600 });
    }
  });

  const bridge = await startBridge({
    executablePath: browserPath,
    backend,
    ...(onStep ? { onStep } : {}),
    host: "127.0.0.1",
    port: 0,
    args: headless ? ["--headless=new"] : [],
  });

  let browser, page;
  try {
    // ---- From here down is "the agent": a stock Puppeteer client. ----
    browser = await puppeteer.connect({ browserWSEndpoint: bridge.url, defaultViewport: null });
    page = await browser.newPage();
  } catch (err) {
    await bridge.close().catch(() => {});
    throw err;
  }

  // A grant is tied to the page's navigation count ("generation") so it cannot
  // be spent on whatever loads later. Count the same events the bridge counts.
  let generation = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) generation++; });

  /**
   * Open the login page and ask the bridge to sign in. Returns the bridge's
   * answer, which is everything the agent learns: a status, never the password.
   */
  async function login(name, { beforeFill } = {}) {
    const site = byName.get(name);
    if (!site) throw new Error(`Site "${name}" is not part of this session.`);
    const origin = site.origin;
    await page.goto(site.loginUrl, { waitUntil: "domcontentloaded" });
    // Let late history changes land before asking, or the grant is stale on arrival.
    for (let last = -1, quiet = 0; quiet < 8; ) {
      if (generation === last) quiet++; else { quiet = 0; last = generation; }
      await new Promise((r) => setTimeout(r, 150));
    }
    await beforeFill?.(page);

    // What the agent observed about the form it wants filled. The vault checks
    // these against the binding; the bridge re-checks the generation itself.
    const form = await page.evaluate((sel) => {
      const f = document.querySelector(sel)?.form;
      // A plain loop on purpose: this site's JS library replaces Array.from with
      // a version that ignores the mapping function.
      const fieldNames = [];
      for (const el of f?.elements ?? []) if (typeof el.name === "string" && el.name) fieldNames.push(el.name);
      return {
        actionOrigin: f ? new URL(f.getAttribute("action") ?? "", location.href).origin : location.origin,
        path: location.pathname,
        fieldNames,
      };
    }, site.passwordSelector);
    const targetId = page.target()._targetId;
    const observe = () => ({
      tabOrigin: origin,
      frameOrigin: origin,
      formActionOrigin: form.actionOrigin,
      frameId: targetId,
      generation,
      formPath: form.path,
      fieldNames: form.fieldNames,
      redirectChain: [],
      currentGeneration: generation,
    });

    const t0 = Date.now();
    const result = await bridge.callTool(
      "request_fill",
      { binding_id: bindingOf(site), target_id: targetId, selector: site.passwordSelector },
      observe,
    );
    return { result, ms: Date.now() - t0 };
  }

  /**
   * Finish a sign-in that paused with `code_wanted`: the site emailed or
   * texted a code. The bridge types it into the page it paused on, which the
   * agent never sees; the result is the same kind as a fill's.
   */
  async function submitCode(handle, code) {
    return bridge.submitCode(handle, code);
  }

  return {
    sites,
    page,
    login,
    submitCode,
    async close() {
      await browser.disconnect().catch(() => {});
      await bridge.close().catch(() => {});
    },
  };
}

/**
 * Is this tab signed in to the site? Opens the site's `signedInUrl` (a page it
 * only serves to a signed-in user) when the profile names one, otherwise the
 * login page, and reports what came back.
 */
export async function checkSignedIn(page, site, username = "") {
  const strong = !!site.signedInUrl;
  const res = await page.goto(site.signedInUrl || site.loginUrl, { waitUntil: "domcontentloaded" });
  const seen = await page.evaluate((username, passwordSelector, profileSel) => {
    const has = (v) => !!username && typeof v === "string" && v.toLowerCase().includes(username.toLowerCase());
    let showsUsername = has(document.body?.innerText);
    for (const el of document.querySelectorAll("input")) if (has(el.value)) showsUsername = true;
    return {
      title: document.title,
      heading: document.querySelector("h1, h2, h3")?.textContent.replace(/\s+/g, " ").trim().slice(0, 80) ?? "",
      showsUsername,
      member: (profileSel && document.querySelector(profileSel)?.textContent.replace(/\s+/g, " ").trim()) || "",
      profileUrl: (profileSel && document.querySelector(profileSel)?.href) || "",
      hasLogout: !!document.querySelector('a[href*="logout" i], a[href*="signout" i], a[href*="sign_out" i]'),
      hasLoginForm: !!document.querySelector(passwordSelector),
    };
  }, username, site.passwordSelector, site.profileLinkSelector ?? "");
  const status = res?.status() ?? 0;
  const movedOffLogin = new URL(page.url()).pathname !== new URL(site.loginUrl).pathname;
  // With a signed-in-only page, getting it is the proof. Without one, fall back
  // to softer signs: the login form is gone and we were sent somewhere else.
  const signedIn = status > 0 && status < 400 && !seen.hasLoginForm && (strong || seen.hasLogout || movedOffLogin);
  return { status, url: page.url(), strong, signedIn, ...seen };
}
