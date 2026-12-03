# 1Claw Inject

Let Claude sign in to websites for you without ever seeing your password.

Your password lives in your [1Claw](https://1claw.co) vault. When Claude needs
to sign in, a separate process, 1Claw Browser Bridge, opens the site's login
page and types the password itself. Claude gets back a status. It cannot read
the password, choose which page receives it, or read it back out of the form.

## Install

In Claude Code:

```
/plugin install 1claw-inject --marketplace 1clawAI/1claw-inject
```

## What you can ask

- "Set up sign-in for https://example.com/login, my username is me@example.com"
- "Sign in to example and tell me what is on my account page"
- "What sites are set up?"
- "Remove example"

Setting up a site opens 1Claw's own approval page in your browser. You check a
short code, type the site's password there, and approve once. You never type a
password into the conversation.

## What this plugin contains

- **A local MCP server**, started with `npx @1claw/inject mcp`. It gives Claude
  six tools: list sites, set one up, remove one, sign in, open a page on a
  set-up site, and take a screenshot.
- **A skill** that tells Claude how to use those tools, and never to ask for a
  password.

## What it runs, sends and stores

- **Runs** the `@1claw/inject` npm package and, through it, a Chromium-family
  browser already installed on your computer (Chrome, Edge, Brave and others).
- **Sends to 1Claw** (`api.1claw.co`): the site's login address, form field
  selectors and your username at setup, and afterwards this machine's device
  credential and agent key to list your sites, sign in or remove a site.
- **Sends to the sites you set up**: ordinary page loads, as your own browser
  would.
- **Returns to Claude**: the list of set-up sites with usernames, whether a
  sign-in worked, and the text, links and screenshots of pages Claude opens.
  Never a password or a cookie.
- **Stores on your computer**: the device credential and agent key in
  `~/.config/1claw-inject/setup.env`, readable only by you. No password.

It has no analytics or telemetry. See the
[privacy note](https://github.com/1clawAI/1claw-inject/blob/main/PRIVACY.md).

## Requirements

- A [1Claw](https://1claw.co) account
- Node.js 20.10 or newer
- A Chromium-family browser
- Claude Code, or a Cowork session that runs on your own computer. A local
  server does not run in ordinary chat; for Claude Desktop chat, install the
  [desktop extension](https://github.com/1clawAI/1claw-inject/releases/latest)
  instead.

## Limits

It works on sites whose login is a username and password on one page. Sites
that ask for the username first, put the form in a frame, or need a CAPTCHA or
a second factor are not supported yet.

Source, documentation and issues:
[github.com/1clawAI/1claw-inject](https://github.com/1clawAI/1claw-inject).
