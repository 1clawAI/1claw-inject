#!/usr/bin/env node
/**
 * Create a site profile from a login page.
 *
 *   node scripts/add-site.mjs <login-url> [--name <name>] [--browser <name>] [--force]
 *
 * Opens the login page (no account needed, nothing is typed or submitted),
 * finds the password field, the username field before it and the submit
 * button, and writes <name>.json to your site profiles folder
 * (~/.config/1claw-inject/sites). The page is loaded twice: an id or
 * name that changes between loads is randomised by the site and is not used.
 *
 * Review the file afterwards. A guess is a guess, and two optional fields make
 * the demo much more convincing but cannot be found without an account:
 *   signedInUrl   a page the site serves only when signed in
 *   tour          pages to browse once signed in
 *
 * Only single-page forms work (username and password on the same page).
 */
import { existsSync } from "node:fs";
import { browserFromArgs } from "../src/browsers.mjs";
import { buildProfile, profileFile, profileNameFor, saveProfile } from "../src/profile.mjs";

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i > -1 ? argv[i + 1] : undefined; };
const raw = argv.find((a, i) => !a.startsWith("--") && !["--name", "--browser", "--chrome"].includes(argv[i - 1]));
let loginUrl;
try { loginUrl = new URL(raw); } catch { console.error("Usage: npm run add-site -- <login-url> [--name <name>]"); process.exit(2); }

const name = profileNameFor(loginUrl, opt("name"));
if (existsSync(profileFile(name)) && !argv.includes("--force")) { console.error(`${profileFile(name)} already exists. Pass --force to overwrite it.`); process.exit(2); }

let built;
try {
  built = await buildProfile({ loginUrl: loginUrl.href, name, browserPath: browserFromArgs(argv).path });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const { profile, randomised } = built;
const file = saveProfile(profile, { force: true });

console.log(`Wrote ${file}\n`);
console.log(`  login page   ${profile.loginUrl}`);
console.log(`  username     ${profile.usernameSelector ?? "(none found: the bridge will type only the password)"}`);
console.log(`  password     ${profile.passwordSelector}`);
console.log(`  submit       ${profile.submitSelector ?? "(none found: the bridge will press Enter)"}`);
if (randomised.length) console.log(`\n  Note: the ${randomised.join(" and ")} field's id/name changes on every load, so it is matched by type instead.`);
console.log(`\nNext:\n  1. Review the file. Set "signedInUrl" if you know a signed-in-only page.\n  2. npm run bootstrap -- --site ${name}\n  3. npm run demo -- --site ${name}`);
