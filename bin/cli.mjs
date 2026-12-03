#!/usr/bin/env node
/**
 * One command for everything, so nothing needs cloning:
 *
 *   1claw-inject setup [<login-url>] [--site <name>]   set a site up (builds its profile from the login page if new)
 *   1claw-inject add-site <login-url> [--name <name>]  only build a site profile
 *   1claw-inject demo [--site <name>]                  watch it sign in
 *   1claw-inject show [--site <name>]                  open a browser with saved cookies
 *   1claw-inject mcp                                   run the MCP server (for Claude Desktop)
 *
 * Other flags are passed through to the script behind each command.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = { setup: "scripts/bootstrap.mjs", "add-site": "scripts/add-site.mjs", demo: "src/demo.mjs", show: "scripts/show-logged-in.mjs", mcp: "src/mcp-server.mjs" };
const [command, ...args] = process.argv.slice(2);

if (!SCRIPTS[command]) {
  console.error("Usage: 1claw-inject <setup|add-site|demo|show|mcp> [options]\n");
  console.error("  setup https://example.com/login   set up sign-in for a site");
  console.error("  demo --site example               watch it sign in");
  console.error("  mcp                               run the MCP server for Claude Desktop");
  process.exit(command ? 2 : 0);
}

/** Run one of the scripts with the terminal attached; exit if it fails. */
function run(name, scriptArgs) {
  const r = spawnSync(process.execPath, [join(ROOT, SCRIPTS[name]), ...scriptArgs], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (command === "setup" && /^https?:\/\//.test(args[0] ?? "")) {
  // A login page was given: build the profile first if there is none, then set it up.
  const { profileFile, profileNameFor } = await import("../src/profile.mjs");
  const { listSites } = await import("../src/lib.mjs");
  const [loginUrl, ...rest] = args;
  const at = rest.indexOf("--site");
  const name = profileNameFor(loginUrl, at > -1 ? rest[at + 1] : undefined);
  if (at > -1) rest.splice(at, 2);
  if (!listSites().includes(name) && !existsSync(profileFile(name))) run("add-site", [loginUrl, "--name", name]);
  run("setup", ["--site", name, ...rest]);
} else {
  run(command, args);
}
