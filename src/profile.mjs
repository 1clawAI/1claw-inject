// Build a site profile from a login page: where the username field, password
// field and submit button are. Used by `add-site` in a terminal and by the
// setup tool in Claude Desktop. Nothing is typed or submitted.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { SITES_DIR } from "./lib.mjs";

/** Runs in the page: describe the login form's fields without building selectors yet. */
const INSPECT = () => {
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const pw = [...document.querySelectorAll('input[type="password"]')].find(visible);
  if (!pw) {
    // No password field. A lone username or email box means a two-step login.
    const lone = [...document.querySelectorAll('input[type="email"], input[autocomplete~="username"], input[name*="user" i], input[name*="email" i], input[id*="user" i], input[id*="email" i]')].some(visible);
    return { missing: true, twoStep: lone, frames: document.querySelectorAll("iframe").length };
  }
  const form = pw.form;
  const scope = form ?? document;
  const inputs = [...scope.querySelectorAll("input")].filter(visible);
  const user = inputs.slice(0, inputs.indexOf(pw)).reverse().find((el) => ["email", "text", "tel", ""].includes(el.getAttribute("type") ?? ""));
  const submit = [...scope.querySelectorAll('button[type="submit"], input[type="submit"], button:not([type])')].find(visible);
  const info = (el) => el && { tag: el.tagName.toLowerCase(), id: el.id || "", name: el.getAttribute("name") || "", type: el.getAttribute("type") || "" };
  return { form: form ? { id: form.id || "", name: form.getAttribute("name") || "" } : null, user: info(user), pw: info(pw), submit: info(submit), finalUrl: location.href };
};

/** A profile name from a login URL: "https://www.example.com/login" -> "example". */
export function profileNameFor(loginUrl, explicit) {
  const host = new URL(loginUrl).hostname.replace(/^www\./, "");
  const guess = explicit ?? (host.split(".").slice(0, -1).join("-") || host);
  return guess.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "site";
}

export const profileFile = (name) => join(SITES_DIR, `${name}.json`);

/**
 * Load the login page twice and work out the selectors. An id or name that
 * changes between loads is randomised by the site and is not used.
 * @returns {{ profile, randomised: string[] }}
 */
export async function buildProfile({ loginUrl, name, browserPath }) {
  const url = new URL(loginUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error("The login page must be an http(s) URL.");
  const host = url.hostname.replace(/^www\./, "");
  const browser = await puppeteer.launch({ executablePath: browserPath, headless: true });
  let a, b;
  try {
    const page = await browser.newPage();
    const look = async () => { await page.goto(url.href, { waitUntil: "networkidle2", timeout: 45_000 }); return page.evaluate(INSPECT); };
    a = await look();
    b = await look();
  } finally {
    await browser.close();
  }
  const miss = [a, b].find((x) => !x || x.missing);
  if (miss !== undefined) {
    if (miss?.twoStep) throw new Error(`${url.href} asks for the username first and the password on a later page. Browser Bridge can only fill a login form that has both on one page, so this site cannot be set up yet.`);
    throw new Error(`No visible password field at ${url.href}. Check this is the page with the login form itself${miss?.frames ? " (a form inside an embedded frame cannot be filled)" : ""}; a page that only links to it will not work.`);
  }

  // Keep an attribute only if it was the same on both loads.
  const stable = (x, y, k) => (x && y && x[k] && x[k] === y[k] ? x[k] : "");
  const esc = (s) => s.replace(/["\\]/g, "\\$&");
  const idSel = (id) => (/^[A-Za-z_][\w-]*$/.test(id) ? `#${id}` : `[id="${esc(id)}"]`);
  const formId = stable(a.form, b.form, "id");
  const formSel = formId ? idSel(formId) : a.form ? "form:has(input[type=\"password\"])" : "";
  const within = (sel) => (formSel ? `${formSel} ${sel}` : sel);
  const selectorFor = (x, y) => {
    if (!x) return undefined;
    const id = stable(x, y, "id"), nm = stable(x, y, "name");
    if (id) return within(idSel(id));
    if (nm) return within(`${x.tag}[name="${esc(nm)}"]`);
    return within(x.type ? `${x.tag}[type="${esc(x.type)}"]` : x.tag);
  };

  const finalHost = new URL(a.finalUrl).hostname;
  const profile = {
    name,
    loginUrl: a.finalUrl,
    allowedHosts: [...new Set([url.hostname, finalHost, host, `www.${host}`])],
    usernameSelector: selectorFor(a.user, b.user),
    passwordSelector: selectorFor(a.pw, b.pw),
    submitSelector: selectorFor(a.submit, b.submit),
    signedInUrl: "",
    tour: [],
    notes: "Generated from the login page. Check the selectors, then set signedInUrl to a page only a signed-in user can open.",
  };
  for (const k of Object.keys(profile)) if (profile[k] === undefined) delete profile[k];
  const randomised = [["username", a.user, b.user], ["password", a.pw, b.pw]]
    .filter(([, x, y]) => x && (x.id || x.name) && !stable(x, y, "id") && !stable(x, y, "name"))
    .map(([n]) => n);
  return { profile, randomised };
}

/** Write a profile to the user's site profiles folder. Returns the file path. */
export function saveProfile(profile, { force = false } = {}) {
  const file = profileFile(profile.name);
  if (existsSync(file) && !force) throw new Error(`${file} already exists.`);
  mkdirSync(SITES_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify(profile, null, 2) + "\n");
  return file;
}
