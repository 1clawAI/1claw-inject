// A local web page that stands in for the terminal during setup, so setup can
// be started from Claude Desktop. The person types the site login and the 1Claw
// confirmation here, in their own browser. The agent never sees this page: it
// is served on 127.0.0.1 under a random path, and what is typed goes from the
// page to this process and on to 1Claw, never into a tool result.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

const PAGE = (nonce) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>1Claw Inject setup</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --fg: #1a1a1a; --dim: #666; --bg: #f5f5f4; --card: #fff; --line: #ddd; --accent: #df171a; --ok: #1a7f37; }
  @media (prefers-color-scheme: dark) { :root { --fg: #eee; --dim: #a0a0a0; --bg: #161616; --card: #222; --line: #3a3a3a; --ok: #4ac26b; } }
  body { margin: 0; font: 15px/1.5 -apple-system, "Segoe UI", system-ui, sans-serif; color: var(--fg); background: var(--bg); }
  main { max-width: 34rem; margin: 3rem auto; padding: 0 1rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.25rem; margin-top: 1rem; }
  .site { font-size: 1.1rem; font-weight: 600; word-break: break-all; }
  .dim { color: var(--dim); font-size: .9rem; }
  label { display: block; margin-top: .9rem; font-weight: 600; }
  label.check { font-weight: 400; display: flex; gap: .5rem; align-items: baseline; }
  input[type=text], input[type=password] { width: 100%; box-sizing: border-box; margin-top: .3rem; padding: .55rem .65rem; font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; }
  button { margin-top: 1.1rem; padding: .55rem 1.1rem; font: inherit; font-weight: 600; color: #fff; background: var(--accent); border: 0; border-radius: 8px; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  pre { white-space: pre-wrap; font: inherit; margin: 0; }
  code { display: block; margin-top: .75rem; padding: .6rem; font: 12px/1.4 ui-monospace, Menlo, monospace; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; word-break: break-all; user-select: all; }
  ol { margin: .25rem 0 0; padding-left: 1.4rem; } li { color: var(--ok); } li span { color: var(--fg); }
  .notes { margin-top: .75rem; } .ok { color: var(--ok); font-weight: 600; } .bad { color: var(--accent); font-weight: 600; }
</style></head><body><main>
  <h1>1Claw Inject setup</h1>
  <div class="dim">What you type here goes to your 1Claw vault. Claude does not see this page.</div>
  <div class="card"><div class="dim">Setting up sign-in for</div><div class="site" id="host"></div><div class="dim" id="url"></div>
    <div class="dim">Check this is the site you mean before typing its password.</div></div>
  <div class="card" id="prompt" hidden></div>
  <div class="card" id="progress" hidden><div class="dim">Progress</div><ol id="steps"></ol><div class="notes dim" id="notes"></div><div id="status"></div></div>
</main>
<script nonce="${nonce}">
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  let shown = null, over = false;
  function showPrompt(p) {
    const box = $("prompt");
    if (!p) { box.hidden = true; shown = null; return; }
    if (shown === p.id) return;
    shown = p.id;
    const form = el("form");
    if (p.title) form.append(el("h1", { textContent: p.title }));
    if (p.text) form.append(el("pre", { textContent: p.text }));
    if (p.code) form.append(el("code", { textContent: p.code }));
    for (const f of p.fields) {
      const input = el("input", { type: f.type, name: f.name, autocomplete: "off", spellcheck: false });
      if (f.type === "checkbox") form.append(el("label", { className: "check" }, input, f.label));
      else { input.value = f.value || ""; input.required = true; form.append(el("label", {}, f.label, input)); }
    }
    const button = el("button", { textContent: p.button || "Continue" });
    form.append(button);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      button.disabled = true;
      const values = {};
      for (const f of p.fields) values[f.name] = f.type === "checkbox" ? form.elements[f.name].checked : form.elements[f.name].value;
      await fetch("answer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: p.id, values }) });
      box.replaceChildren(); box.hidden = true; // typed values leave the page
    });
    box.replaceChildren(form);
    box.hidden = false;
    form.querySelector("input:not([type=checkbox])")?.focus();
  }
  async function tick() {
    let s;
    try { s = await (await fetch("state", { cache: "no-store" })).json(); }
    catch { if (!over) $("status").replaceChildren(el("div", { className: "bad", textContent: "This page lost contact with 1Claw Inject. Ask Claude to start setup again." })); $("progress").hidden = false; return; }
    $("host").textContent = s.site.host; $("url").textContent = s.site.loginUrl;
    showPrompt(s.status === "running" ? s.prompt : null);
    $("progress").hidden = !(s.steps.length || s.notes.length || s.status !== "running");
    $("steps").replaceChildren(...s.steps.map((t) => el("li", {}, el("span", { textContent: t }))));
    $("notes").replaceChildren(...s.notes.map((t) => el("div", { textContent: t })));
    if (s.status !== "running") {
      over = true;
      $("status").replaceChildren(el("div", { className: s.status === "done" ? "ok" : "bad", textContent: s.message }));
      return;
    }
    setTimeout(tick, 700);
  }
  tick();
</script></body></html>`;

/**
 * Start the page for one setup run.
 * @returns {{ url, ui, view, done(message), fail(message) }} `ui` is what runSetup talks to.
 */
export async function startSetupPage({ site, open = process.env.DEMO_NO_OPEN !== "1", timeoutMs = 15 * 60_000, lingerMs = 120_000 }) {
  const token = randomBytes(18).toString("base64url");
  const view = { site: { name: site.name, host: new URL(site.loginUrl).host, loginUrl: site.loginUrl }, steps: [], notes: [], prompt: null, status: "running", message: "" };
  let pending; // the prompt being waited on: { id, resolve, reject, timer }

  function prompt(spec) {
    return new Promise((resolve, reject) => {
      const id = randomBytes(6).toString("hex");
      const timer = setTimeout(() => { pending = undefined; view.prompt = null; reject(new Error("Nobody answered the setup page in time. Start setup again when you are ready.")); }, timeoutMs);
      timer.unref();
      pending = { id, resolve, reject, timer };
      view.prompt = { id, ...spec };
    });
  }

  const server = createServer(async (req, res) => {
    const port = server.address().port;
    const send = (status, type, body) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
      res.end(body);
    };
    // Only this machine's browser, asking for this exact address, gets an answer.
    if (req.headers.host !== `127.0.0.1:${port}` || !req.url.startsWith(`/${token}/`)) return send(404, "text/plain", "not found");
    const path = req.url.slice(token.length + 2).split("?")[0];
    if (req.method === "GET" && path === "") {
      const nonce = randomBytes(12).toString("base64");
      res.setHeader("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
      return send(200, "text/html; charset=utf-8", PAGE(nonce));
    }
    if (req.method === "GET" && path === "state") return send(200, "application/json", JSON.stringify(view));
    if (req.method === "POST" && path === "answer") {
      if (req.headers.origin !== `http://127.0.0.1:${port}` || !/^application\/json/.test(req.headers["content-type"] ?? "")) return send(403, "text/plain", "refused");
      let body = "";
      for await (const chunk of req) { body += chunk; if (body.length > 65_536) return send(413, "text/plain", "too large"); }
      let answer;
      try { answer = JSON.parse(body); } catch { return send(400, "text/plain", "bad request"); }
      if (!pending || answer?.id !== pending.id || typeof answer.values !== "object" || answer.values === null) return send(409, "text/plain", "no such question");
      const p = pending;
      pending = undefined;
      view.prompt = null;
      clearTimeout(p.timer);
      p.resolve(answer.values);
      return send(204, "text/plain", "");
    }
    send(404, "text/plain", "not found");
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  server.unref();
  const url = `http://127.0.0.1:${server.address().port}/${token}/`;

  function end(status, message) {
    if (view.status !== "running") return;
    view.status = status;
    view.message = message;
    view.prompt = null;
    if (pending) { clearTimeout(pending.timer); pending.reject(new Error("Setup ended.")); pending = undefined; }
    setTimeout(() => server.close(), lingerMs).unref(); // long enough for the page to show the outcome
  }

  const ui = {
    step: (n, msg) => { view.steps.push(msg.replace(/\s+/g, " ")); view.notes.length = 0; },
    note: (msg) => { view.notes.push(msg); },
    async login(_site, knownUsername = "") {
      const v = await prompt({
        title: "Site sign-in",
        text: `The username and password you use on ${view.site.host}.`,
        fields: [
          { name: "email", label: "Username or email", type: "text", value: knownUsername },
          { name: "password", label: "Password", type: "password" },
          { name: "totp", label: "I confirm changes to my 1Claw account with an authenticator app code", type: "checkbox" },
        ],
        button: "Store in my vault",
      });
      return { email: String(v.email ?? "").trim(), password: String(v.password ?? ""), totp: v.totp === true };
    },
    async ask(question, { hidden = false, label = "Answer", code, pause } = {}) {
      const v = await prompt({ text: question, code, fields: pause ? [] : [{ name: "value", label, type: hidden ? "password" : "text" }] });
      return String(v.value ?? "").trim();
    },
  };

  if (open) {
    const opener = { darwin: "open", win32: "explorer" }[process.platform] ?? "xdg-open";
    try { spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* the link is also in the tool result */ }
  }

  return { url, ui, view, done: (message) => end("done", message), fail: (message) => end("failed", message) };
}
