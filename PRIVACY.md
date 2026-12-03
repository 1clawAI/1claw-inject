# Privacy

1Claw Inject runs on your computer. Its authors run no server for it and
receive no data from it. It has no analytics, telemetry or crash reporting.

## What leaves your computer

- **To 1Claw** (`api.1claw.co`, or the API URL you configure): your Human API
  key, device credential and agent key, to open a session and let 1Claw Browser
  Bridge collect the site password from your vault. 1Claw's handling of that
  data is covered by [1Claw's own privacy policy](https://1claw.co).
- **To the websites you set up**: the browser signs in and loads pages on them,
  as it would if you used the browser yourself. Only sites with a profile can be
  opened.
- **To the setup page on your own computer**: when setup is started from
  Claude, a page served on `127.0.0.1` asks for the site login and the 1Claw
  confirmation. What you type there goes to the extension on the same computer
  and from there to 1Claw. It is not sent to Claude.
- **To Claude**: what the tools return. That is the list of set-up sites with
  their usernames, whether a sign-in or a setup worked, the title, visible text and
  same-site links of pages Claude opens, and screenshots Claude asks for. This
  becomes part of your conversation and is handled under Anthropic's privacy
  policy. Passwords and cookies are never returned to Claude.

## What is stored on your computer

- Your Human API key, in the system keychain when entered in Claude Desktop.
- The device credential, agent key, ids and site username, in
  `~/.config/1claw-inject/setup.env`, written by `npm run bootstrap` and
  readable only by you.
- Session cookies and screenshots, only if you run the terminal demo with the
  options that save them.

Site passwords are stored only in your 1Claw vault.

## Removing your data

Uninstall the extension in Claude Desktop to remove the stored API key. Delete
`~/.config/1claw-inject` to remove the setup file and added site profiles, and
the project folder to remove its `.env`, cookies and screenshots. Delete the vault
entries, agent and device in your 1Claw account to remove what is held there.

## Contact

Open an issue at <https://github.com/kmjones1979/1claw-inject/issues>.
