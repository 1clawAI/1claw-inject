// Passkey step-up, driven from a Chrome window this script opens.
//
// A passkey only signs for a page on the site it belongs to, so the ceremony
// cannot run in a terminal. It does not need you to be signed in to that site,
// though: any page on the right origin will do. So we open the 1Claw login page
// in a Chrome window, ask the passkey to sign the challenge there, and read the
// signed result straight back. All you do is approve the passkey prompt.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";

export function findChrome(explicit) {
  const path =
    explicit ?? process.env.ONECLAW_BRIDGE_CHROME ??
    { darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", linux: "/usr/bin/google-chrome" }[process.platform];
  return path && existsSync(path) ? path : undefined;
}

/** The in-page half. Also printed for the manual fallback, so it is plain text. */
export const SIGN_FN = `async (o) => {
  const d = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const e = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const c = await navigator.credentials.get({ publicKey: {
    challenge: d(o.challenge), rpId: o.rpId, userVerification: "required",
    allowCredentials: o.ids.map((id) => ({ type: "public-key", id: d(id) })) } });
  return [c.id, e(c.response.authenticatorData), e(c.response.clientDataJSON), e(c.response.signature)].join(".");
}`;

let session; // one window for both confirmations

/**
 * Ask a passkey to sign `options` ({challenge, rpId, ids}) in a Chrome window.
 * Returns "credentialId.authenticatorData.clientDataJSON.signature" (base64url).
 */
export async function signInChrome(options, { chrome = findChrome(), headless = false, setup } = {}) {
  if (!chrome) throw new Error("Chrome was not found");
  if (!session) {
    const browser = await puppeteer.launch({
      executablePath: chrome,
      headless,
      defaultViewport: null,
      // Puppeteer's defaults swap in a mock keychain, which hides passkeys
      // that live in the macOS keychain.
      ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic", "--enable-automation"],
      args: ["--window-size=720,640", "--no-first-run", "--no-default-browser-check"],
      protocolTimeout: 180_000,
    });
    const page = (await browser.pages())[0] ?? (await browser.newPage());
    await page.goto(`https://${options.rpId}/login`, { waitUntil: "domcontentloaded" });
    const cdp = await page.createCDPSession();
    if (setup) await setup(cdp);
    session = { browser, page, cdp };
  }
  await session.page.bringToFront();
  const out = await session.cdp.send("Runtime.evaluate", {
    expression: `(${SIGN_FN})(${JSON.stringify(options)})`,
    awaitPromise: true,
    userGesture: true,
    returnByValue: true,
  });
  if (out.exceptionDetails) {
    throw new Error(out.exceptionDetails.exception?.description?.split("\n")[0] ?? "the passkey prompt failed");
  }
  return out.result.value;
}

export async function closePasskeyWindow() {
  const s = session;
  session = undefined;
  await s?.browser.close().catch(() => {});
}

// ---------------------------------------------------------------------------
// macOS: use the Chrome you already have open, so the passkey prompt appears in
// your own profile (where a Google Password Manager passkey lives). Chrome is
// scripted over Apple Events, which needs one setting switched on:
//   View > Developer > Allow JavaScript from Apple Events
// ---------------------------------------------------------------------------

const OPEN_TAB = `on run argv
  tell application "Google Chrome"
    activate
    if (count of windows) is 0 then make new window
    set t to make new tab at end of tabs of front window with properties {URL:(item 1 of argv)}
    return id of t
  end tell
end run`;

const IN_TAB = `on run argv
  set tid to (item 1 of argv) as integer
  tell application "Google Chrome"
    repeat with w in windows
      repeat with t in tabs of w
        if (id of t) is tid then
          if (item 2 of argv) is "close" then
            close t
            return "closed"
          end if
          return (execute t javascript (item 3 of argv))
        end if
      end repeat
    end repeat
  end tell
  error "the passkey tab was closed"
end run`;

export class AppleEventsOff extends Error {}

function osa(script, ...args) {
  const r = spawnSync("osascript", ["-", ...args.map(String)], { input: script, encoding: "utf8" });
  if (r.status !== 0) {
    const msg = (r.stderr || "osascript failed").trim();
    if (/Allow JavaScript from Apple Events|turned off/i.test(msg)) throw new AppleEventsOff(msg);
    if (/-1743|not authori[sz]ed/i.test(msg)) {
      throw new Error("macOS blocked this terminal from controlling Chrome (System Settings > Privacy & Security > Automation)");
    }
    throw new Error(msg.split("\n").pop());
  }
  return r.stdout.trim();
}

let realTab;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Same contract as signInChrome, but in a tab of your own running Chrome. */
export async function signInYourChrome(options, { timeoutMs = 180_000 } = {}) {
  const js = (code) => osa(IN_TAB, realTab, "js", code);
  if (realTab === undefined) realTab = osa(OPEN_TAB, `https://${options.rpId}/login`);

  // Wait for the page: the passkey only signs once we are on the right site.
  const loadBy = Date.now() + 30_000;
  for (;;) {
    const at = js(`document.readyState + " " + location.hostname`); // throws AppleEventsOff if the setting is off
    if (at === `complete ${options.rpId}`) break;
    if (Date.now() > loadBy) throw new Error(`the tab did not load ${options.rpId} (it is on: ${at})`);
    await sleep(300);
  }

  js(`window.__oneclawPk = ""; (${SIGN_FN})(${JSON.stringify(options)}).then((r) => { window.__oneclawPk = "ok:" + r; }, (e) => { window.__oneclawPk = "err:" + e; }); "started"`);
  const by = Date.now() + timeoutMs;
  while (Date.now() < by) {
    await sleep(500);
    const out = js(`String(window.__oneclawPk || "")`);
    if (out.startsWith("ok:")) return out.slice(3);
    if (out.startsWith("err:")) throw new Error(out.slice(4));
  }
  throw new Error("timed out waiting for the passkey to be approved");
}

export function closeYourChromeTab() {
  const t = realTab;
  realTab = undefined;
  if (t !== undefined) try { osa(IN_TAB, t, "close"); } catch { /* already gone */ }
}
