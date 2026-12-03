#!/usr/bin/env node
/**
 * Open an ordinary Chrome window that is already signed in, using the session
 * cookies saved by `npm run demo -- --save-cookies`. No bridge, no password:
 * just the cookies, to show the logged-in site.
 *
 *   node scripts/show-logged-in.mjs [--site <name>] [--browser <name>] [--chrome /path/to/binary]
 *   node scripts/show-logged-in.mjs --check     headless: report signed in or not, then exit
 */
import { existsSync, readFileSync } from "node:fs";
import puppeteer from "puppeteer-core";
import { cookiesFile, readConfig } from "../src/lib.mjs";
import { pickSite } from "../src/bindings.mjs";
import { checkSignedIn } from "../src/session.mjs";
import { browserFromArgs } from "../src/browsers.mjs";

const argv = process.argv.slice(2);
const check = argv.includes("--check");
const chrome = browserFromArgs(argv).path;
let site;
try { const cfg = { ...readConfig(), ...process.env }; site = await pickSite(cfg, argv, cfg); } catch (err) { console.error(err.message); process.exit(2); }
const COOKIES_FILE = cookiesFile(site.name);
if (!existsSync(COOKIES_FILE)) { console.error(`No ${COOKIES_FILE}. Run: npm run demo -- --site ${site.name} --save-cookies`); process.exit(2); }

const sameSite = { strict: "Strict", lax: "Lax", no_restriction: "None" };
const cookies = JSON.parse(readFileSync(COOKIES_FILE, "utf8")).map((c) => ({
  name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
  ...(sameSite[c.sameSite] ? { sameSite: sameSite[c.sameSite] } : {}),
  ...(c.expirationDate ? { expires: c.expirationDate } : {}),
}));

const browser = await puppeteer.launch({ executablePath: chrome, headless: check, defaultViewport: null, ignoreDefaultArgs: ["--enable-automation"] });
await browser.setCookie(...cookies);
const page = (await browser.pages())[0] ?? (await browser.newPage());
const state = await checkSignedIn(page, site);
const signedIn = state.signedIn;
console.log(`${state.url} -> HTTP ${state.status}  signed in: ${signedIn ? "yes" : "no"}`);
if (!signedIn) console.log(`The saved session is no longer valid (expired or logged out). Run: npm run demo -- --site ${site.name} --save-cookies`);

if (check) { await browser.close(); process.exit(signedIn ? 0 : 1); }
console.log("Chrome is open and signed in. It stays open until you close the window or press Ctrl-C here.");
// Hold the script (and so the window) open until then.
const hold = setInterval(() => {}, 60_000);
await new Promise((resolve) => {
  browser.on("disconnected", resolve);
  process.once("SIGINT", resolve);
});
clearInterval(hold);
await browser.close().catch(() => {});
process.exit(0);
