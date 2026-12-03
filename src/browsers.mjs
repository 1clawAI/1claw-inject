// Which browser the demo drives.
//
// The bridge starts the browser itself and talks to it over Chromium's
// debugging pipe, so any Chromium-family browser works. Firefox and Safari do
// not: they have no such pipe, and the bridge has nothing to attach to.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const mac = (app, bin = app) => [`/Applications/${app}.app/Contents/MacOS/${bin}`, join(homedir(), `Applications/${app}.app/Contents/MacOS/${bin}`)];
/**
 * Windows installs go under Program Files (either one) or the user's own
 * AppData. The usual locations are tried as well as the environment's, because
 * an app that starts this as a child process may not pass those variables on.
 */
const win = (rel) => [...new Set([
  process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA,
  "C:\\Program Files", "C:\\Program Files (x86)", join(homedir(), "AppData", "Local"),
].filter(Boolean))].map((base) => join(base, rel));

/** name -> where it usually lives. First existing path wins. */
const KNOWN = {
  chrome: { label: "Google Chrome", darwin: mac("Google Chrome"), linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"], win32: win("Google\\Chrome\\Application\\chrome.exe") },
  "chrome-canary": { label: "Chrome Canary", darwin: mac("Google Chrome Canary"), linux: ["/usr/bin/google-chrome-unstable"], win32: win("Google\\Chrome SxS\\Application\\chrome.exe") },
  "chrome-beta": { label: "Chrome Beta", darwin: mac("Google Chrome Beta"), linux: ["/usr/bin/google-chrome-beta"], win32: win("Google\\Chrome Beta\\Application\\chrome.exe") },
  chromium: { label: "Chromium", darwin: mac("Chromium"), linux: ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"], win32: win("Chromium\\Application\\chrome.exe") },
  brave: { label: "Brave", darwin: mac("Brave Browser"), linux: ["/usr/bin/brave-browser", "/usr/bin/brave"], win32: win("BraveSoftware\\Brave-Browser\\Application\\brave.exe") },
  edge: { label: "Microsoft Edge", darwin: mac("Microsoft Edge"), linux: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"], win32: win("Microsoft\\Edge\\Application\\msedge.exe") },
  vivaldi: { label: "Vivaldi", darwin: mac("Vivaldi"), linux: ["/usr/bin/vivaldi", "/usr/bin/vivaldi-stable"], win32: win("Vivaldi\\Application\\vivaldi.exe") },
  opera: { label: "Opera", darwin: mac("Opera"), linux: ["/usr/bin/opera"], win32: win("Programs\\Opera\\opera.exe") },
};
const UNSUPPORTED = { firefox: "Firefox", safari: "Safari", webkit: "WebKit" };

const pathOf = (name) => (KNOWN[name]?.[process.platform] ?? []).find((p) => existsSync(p));

/** Every known browser with whether it is installed here. */
export function listBrowsers() {
  return Object.entries(KNOWN).map(([name, b]) => ({ name, label: b.label, path: pathOf(name) }));
}

/**
 * Resolve the browser to drive: an explicit --chrome path wins, then --browser
 * <name>, then ONECLAW_BRIDGE_CHROME, then the first installed one.
 * Returns { name, label, path } or throws with a message fit to print.
 */
export function pickBrowser({ path, name } = {}) {
  if (path) {
    if (!existsSync(path)) throw new Error(`No browser at ${path}.`);
    return { name: "custom", label: path, path };
  }
  if (name) {
    const key = name.toLowerCase();
    if (UNSUPPORTED[key]) {
      throw new Error(`${UNSUPPORTED[key]} cannot be driven by the bridge: it needs a Chromium-family browser (${Object.keys(KNOWN).join(", ")}).`);
    }
    if (!KNOWN[key]) throw new Error(`Unknown browser "${name}". Choose from: ${Object.keys(KNOWN).join(", ")}. Or pass --chrome /path/to/binary.`);
    const found = pathOf(key);
    if (!found) throw new Error(`${KNOWN[key].label} is not installed here. Installed: ${installedNames() || "none"}.`);
    return { name: key, label: KNOWN[key].label, path: found };
  }
  const env = process.env.ONECLAW_BRIDGE_CHROME;
  if (env && existsSync(env)) return { name: "custom", label: env, path: env };
  const first = listBrowsers().find((b) => b.path);
  if (!first) throw new Error("No Chromium-family browser found. Pass --chrome /path/to/binary.");
  return first;
}

const installedNames = () => listBrowsers().filter((b) => b.path).map((b) => b.name).join(", ");

/** Read --browser / --chrome / --list-browsers from argv. Exits for --list-browsers and on errors. */
export function browserFromArgs(argv) {
  const opt = (n) => { const i = argv.indexOf(`--${n}`); return i > -1 ? argv[i + 1] : undefined; };
  if (argv.includes("--list-browsers")) {
    for (const b of listBrowsers()) console.log(`  ${b.name.padEnd(14)} ${b.label.padEnd(16)} ${b.path ? "installed" : "not installed"}`);
    console.log("\n  Use one with:  --browser <name>     (or --chrome /path/to/binary for any other Chromium build)");
    console.log("  Firefox and Safari are not supported: the bridge needs a Chromium-family browser.");
    process.exit(0);
  }
  try {
    return pickBrowser({ path: opt("chrome"), name: opt("browser") });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
}
