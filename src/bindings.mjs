// Which sites can be signed in to. 1Claw is the source of truth: a site is a
// browser binding this machine's agent can read, wherever it was set up (here,
// on another paired machine, or in the 1Claw dashboard). A local profile of the
// same name only adds optional extras, such as a page that proves the sign-in.
//
// Nothing here ever holds a password: a binding names where the secret lives,
// and only the bridge collects it, at the moment it types it.
import { BRIDGE_VERSION, listSites, loadSite, oneclaw, siteNameFrom, siteValue } from "./lib.mjs";

const apiOf = (cfg) => (cfg.ONECLAW_API_URL || "https://api.1claw.co").replace(/\/$/, "");
/** Has this machine been paired and given an agent? */
export const isPaired = (cfg) => !!(cfg.ONECLAW_BRIDGE_CREDENTIAL && cfg.ONECLAW_AGENT_ID && cfg.ONECLAW_AGENT_API_KEY);

/** The agent's own short-lived token, minted from its key. */
export async function agentToken(cfg) {
  const { access_token } = await oneclaw(apiOf(cfg))("POST", "/v1/auth/agent-token", {
    body: { agent_id: cfg.ONECLAW_AGENT_ID, api_key: cfg.ONECLAW_AGENT_API_KEY },
    what: "minting the agent token",
  });
  return access_token;
}

/** A site name from a binding's label: lowercase letters, digits and dashes. */
export const slug = (label) => String(label ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

const profile = (name) => { try { return loadSite(name); } catch { return null; } };
const httpUrl = (raw) => { try { const u = new URL(raw); return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; } };

function siteFrom(binding, name, prof, cfg, here) {
  const url = httpUrl(binding.login_url);
  const sel = binding.selectors ?? {};
  return {
    name,
    bindingId: binding.id,
    loginUrl: url.href,
    origin: url.origin,
    allowedHosts: Array.isArray(binding.allowed_hosts) && binding.allowed_hosts.length ? binding.allowed_hosts : [url.hostname],
    username: binding.username || siteValue(cfg, name, "USERNAME") || "",
    usernameSelector: sel.username || prof?.usernameSelector,
    passwordSelector: sel.password || prof?.passwordSelector || 'input[type="password"]',
    submitSelector: sel.submit || prof?.submitSelector,
    signedInUrl: prof?.signedInUrl,
    profileLinkSelector: prof?.profileLinkSelector,
    tour: prof?.tour ?? [],
    secretPath: binding.secret_path,
    /** Set up from this machine, as opposed to found in 1Claw. */
    here,
  };
}

/**
 * Every site that can be signed in to from here.
 * @returns {{ sites: object[], notSetUp: string[], warning?: string }}
 *   notSetUp: local profiles with no binding behind them yet.
 */
export async function knownSites(cfg) {
  const profiles = listSites().map(profile).filter(Boolean);
  if (!isPaired(cfg)) return { sites: [], notSetUp: profiles.map((p) => p.name) };
  const pins = new Map(); // binding id -> the name it was given on this machine
  for (const p of profiles) { const id = siteValue(cfg, p.name, "BINDING_ID"); if (id) pins.set(id, p.name); }

  let bindings, warning;
  try {
    const res = await oneclaw(apiOf(cfg))("GET", "/v1/browser/credentials", { bearer: await agentToken(cfg), what: "listing sites from 1Claw" });
    bindings = (res?.credentials ?? []).filter((b) => b?.id && httpUrl(b.login_url));
  } catch (err) {
    // Offline, or 1Claw is refusing: show what this machine set up itself.
    warning = `Could not list sites from 1Claw (${err.message}). Showing only the ones set up on this machine.`;
    const sites = profiles.filter((p) => siteValue(cfg, p.name, "BINDING_ID")).map((p) =>
      siteFrom({ id: siteValue(cfg, p.name, "BINDING_ID"), login_url: p.loginUrl, allowed_hosts: p.allowedHosts }, p.name, p, cfg, true));
    return { sites, notSetUp: profiles.filter((p) => !sites.some((s) => s.name === p.name)).map((p) => p.name), warning };
  }

  bindings.sort((a, b) => (a.id < b.id ? -1 : 1)); // a stable order, so names do not shuffle between calls
  const sites = [];
  const taken = new Set(bindings.map((b) => pins.get(b.id)).filter(Boolean));
  for (const b of bindings) {
    const host = httpUrl(b.login_url).hostname;
    let name = pins.get(b.id);
    if (!name) {
      const base = slug(b.label) || slug(host.replace(/^www\./, "").split(".")[0]) || "site";
      // A local profile of that name for another site keeps the name.
      const free = (n) => !taken.has(n) && !profiles.some((p) => p.name === n && !p.allowedHosts.includes(host));
      name = base;
      for (let n = 2; !free(name); n++) name = `${base}-${n}`;
      taken.add(name);
    }
    sites.push(siteFrom(b, name, profiles.find((p) => p.name === name) ?? null, cfg, pins.has(b.id)));
  }
  sites.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { sites, notSetUp: profiles.filter((p) => !sites.some((s) => s.name === p.name)).map((p) => p.name) };
}

/** The site a terminal command is for: --site <name>, then DEMO_SITE, then the only one there is. */
export async function pickSite(cfg, argv = [], env = process.env) {
  const { sites, notSetUp, warning } = await knownSites(cfg);
  const i = argv.indexOf("--site");
  const named = (i > -1 ? argv[i + 1] : undefined) || env.DEMO_SITE;
  if (warning) console.error(warning);
  if (!named && sites.length === 1) return sites[0];
  const names = sites.map((s) => s.name).join(", ");
  if (!named) {
    if (sites.length) throw new Error(`Say which site with --site <name>. Sites: ${names}.`);
    siteNameFrom(argv, env); // no profile at all: says how to add one
    throw new Error(`No site has been set up yet. Run: npm run bootstrap`);
  }
  const site = sites.find((s) => s.name === named);
  if (site) return site;
  if (notSetUp.includes(named)) throw new Error(`Site "${named}" has not been set up. Run: npm run bootstrap -- --site ${named}`);
  throw new Error(`No site "${named}". Sites: ${names || "none"}. Add one with: npm run add-site -- <login-url>`);
}

/**
 * Remove a binding from 1Claw, so no machine can sign in to that site with it.
 * 1Claw wants both the agent's token and this machine's device credential.
 * The stored password is not touched: only a person can delete that.
 */
export async function removeBinding(cfg, id) {
  await oneclaw(apiOf(cfg))("DELETE", `/v1/browser/credentials/${encodeURIComponent(id)}`, {
    bearer: await agentToken(cfg),
    headers: { "x-1claw-bridge-credential": cfg.ONECLAW_BRIDGE_CREDENTIAL, "x-1claw-bridge-version": BRIDGE_VERSION },
    what: "removing the site from 1Claw",
  });
}
