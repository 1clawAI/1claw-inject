#!/usr/bin/env node
/**
 * Sign in to a site without the "agent" ever holding the password.
 *
 *   agent (Puppeteer) --CDP--> 1Claw Browser Bridge --> browser
 *                                     |
 *                                1Claw vault  (holds the password)
 *
 * The agent drives the browser through the bridge's gated CDP endpoint and
 * calls one tool, `request_fill`. The bridge opens a page the agent has never
 * scripted, goes to the binding's own login URL, types the username and the
 * vaulted password, submits, and closes that page. The session cookie stays in
 * the agent's browser context, so the agent's tab is now signed in.
 *
 *   node src/demo.mjs [--site <name>] [--browser brave|edge|chromium|...]
 *                     [--chrome /path/to/binary] [--headless] [--close]
 *                     [--save-cookies] [--list-browsers]
 *
 * Needs .env from `npm run bootstrap`, plus ONECLAW_API_KEY (env, .env or
 * prompt): opening a bridge session and collecting a secret are things a
 * person authorises, so the bridge process holds the human credential.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { browserFromArgs } from "./browsers.mjs";
import { DEFAULT_SITE, ROOT, ask, cookiesFile, loadSite, need, readEnvFile, siteNameFrom, siteValue } from "./lib.mjs";
import { checkSignedIn, missingSetup, openSession } from "./session.mjs";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);

const cfg = { ...readEnvFile(), ...process.env };
let site;
try { site = loadSite(siteNameFrom(argv, cfg)); } catch (err) { console.error(err.message); process.exit(2); }
if (missingSetup(cfg, [site])) { console.error(missingSetup(cfg, [site])); process.exit(2); }
const username = siteValue(cfg, site.name, "USERNAME");
const siteArg = site.name === DEFAULT_SITE ? "" : ` -- --site ${site.name}`;

// One folder per run: screenshots/<site>/2026-12-02_16-30-05/01-....png
const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace("T", "_").replaceAll(":", "-");
const SHOTS = join(process.env.DEMO_SHOTS_DIR || join(ROOT, "screenshots"), site.name, stamp);
let shotNo = 0;
/** Screenshot the agent's own tab. Never fatal: a picture is a nicety. */
const shot = async (page, name) => {
  try {
    mkdirSync(SHOTS, { recursive: true });
    const file = join(SHOTS, `${String(++shotNo).padStart(2, "0")}-${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    console.log(`     screenshot: ${file}`);
  } catch (err) {
    console.log(`     (no screenshot: ${err.message.split("\n")[0]})`);
  }
};

const browserChoice = browserFromArgs(argv);
const humanKey = await need("ONECLAW_API_KEY", "1Claw Human API key (1ck_...): ", { hidden: true }, cfg);

// Starts the bridge (which launches the browser) and connects the agent tab.
const session = await openSession({ cfg, humanKey, browserPath: browserChoice.path, headless: flag("headless"), sites: [site] });
const { page } = session;
const checkPath = new URL(site.signedInUrl || site.loginUrl).pathname;
const checkName = site.signedInUrl ? "the members-only page" : "the login page";

let ok = false;
try {
  console.log(`\n=== 1Claw Inject: ${site.origin} via 1Claw Browser Bridge ===`);
  console.log(`    browser: ${browserChoice.label}\n`);

  // Before: signed out.
  const before = await checkSignedIn(page, site, username);
  console.log(`  1. agent, signed out, asks for ${checkName} ${checkPath}`);
  console.log(`     -> HTTP ${before.status}, signed in: ${before.signedIn ? "yes (already?)" : "no"}`);
  await shot(page, "signed-out");

  const { result, ms } = await session.login(site.name, {
    beforeFill: async () => {
      console.log(`  2. agent opened ${page.url()} and asks the bridge to sign in`);
      await shot(page, "login-page-before-fill");
    },
  });
  console.log(`     request_fill -> ${JSON.stringify(result)}  (${ms}ms)`);
  console.log("     ^ everything the agent received. No password in it.");

  // After: the cookie was set in the agent's browser context, so the same tab
  // is now signed in, and a members-only page shows this account's details.
  const after = await checkSignedIn(page, site, username);
  ok = result.status === "filled" && after.signedIn;
  console.log(`  3. agent asks for ${checkName} again`);
  console.log(`     -> HTTP ${after.status}  "${after.title}"${after.heading ? `  [${after.heading}]` : ""}`);
  console.log(`     shows this account's username: ${after.showsUsername ? "yes" : "no"}`);
  if (after.member) console.log(`     signed-in member shown on page: ${after.member}`);
  console.log(`     logout link present: ${after.hasLogout ? "yes" : "no"}`);
  await shot(page, "signed-in");
  console.log(`     signed in: ${ok ? "yes" : "no"}`);

  // Now browse as the signed-in user. Reading only: every stop is a plain
  // page view, nothing is submitted, and logout is never touched.
  if (ok && (site.tour.length || after.profileUrl)) {
    console.log("  4. agent browses the site as the signed-in user");
    const visible = !flag("headless");
    const visit = async (label, url) => {
      const res = await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => null);
      const title = await page.title().catch(() => "");
      console.log(`     ${label.padEnd(22)} HTTP ${res?.status() ?? "?"}  ${new URL(page.url()).pathname}  "${title}"`);
      if (visible) {
        // Scroll through the page so a person watching can follow along.
        await page.evaluate(async () => {
          const step = Math.max(200, Math.round(innerHeight * 0.6));
          for (let y = 0; y < Math.min(document.body.scrollHeight, 4000); y += step) {
            scrollTo({ top: y, behavior: "smooth" });
            await new Promise((r) => setTimeout(r, 350));
          }
          scrollTo({ top: 0, behavior: "smooth" });
        }).catch(() => {});
        await new Promise((r) => setTimeout(r, 700));
      }
      await shot(page, label.replace(/[^a-z0-9]+/gi, "-").toLowerCase());
    };
    for (const [label, path] of site.tour) await visit(label, new URL(path, site.origin).href);
    // The user's own profile, taken from the page rather than guessed.
    if (after.profileUrl && new URL(after.profileUrl).origin === site.origin) await visit("own profile", after.profileUrl);
  }

  // On request, hand the session to the human: the cookies that make this tab
  // signed in. They are as good as a login until they expire or you log out.
  if (flag("save-cookies") && ok) {
    const sameSite = { Strict: "strict", Lax: "lax", None: "no_restriction" };
    const cookies = (await page.cookies(site.origin)).map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      secure: c.secure, httpOnly: c.httpOnly, hostOnly: !c.domain.startsWith("."),
      sameSite: sameSite[c.sameSite] ?? "unspecified", session: c.expires <= 0,
      ...(c.expires > 0 ? { expirationDate: c.expires } : {}),
    }));
    const file = cookiesFile(site.name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(cookies, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
    console.log(`\n  ${cookies.length} session cookies saved to ${file}`);
    console.log(`  Show the site signed in:  npm run show${siteArg}`);
  }

  if (shotNo) console.log(`\n  Screenshots saved in ${SHOTS}`);
  if (result.status !== "filled") {
    console.log("\n  The fill did not happen. The reason is on stderr above (the agent is not told).");
  } else if (!ok) {
    console.log("\n  The bridge typed and submitted, but the site did not sign in.");
    console.log(`  Most likely the stored username or password is wrong: re-run \`npm run bootstrap${siteArg}\` to re-store it.`);
  }
  console.log(`\n  ${ok ? "OK" : "FAILED"}: ${ok ? "signed in, password never left the vault and the bridge" : "not signed in"}\n`);

  // A visible run stays up so there is time to look. --close ends it at once.
  if (!flag("headless") && !flag("close") && process.stdin.isTTY) {
    await page.bringToFront().catch(() => {});
    await Promise.race([
      ask("  The browser is open and signed in. Press Enter here to close it. "),
      new Promise((r) => process.once("SIGINT", r)),
    ]);
  }
} finally {
  await session.close();
}
process.exit(ok ? 0 : 1);
