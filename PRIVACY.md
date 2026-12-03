# Privacy

1Claw Inject is published by 1Claw and runs on your computer. The extension
itself has no analytics, telemetry or crash reporting. It talks only to the
1Claw service and to the websites you set up, as described below.

## What leaves your computer

- **To 1Claw** (`api.1claw.co`, or the API URL you configure): this machine's
  device credential and agent key, to open a session and let 1Claw Browser
  Bridge collect the site password from your vault. They are also used to ask
  1Claw for the list of sites this machine may sign in to, and to remove a site
  when you ask for that. 1Claw's handling of that
  data is covered by [1Claw's privacy policy](https://1claw.co/privacy).
- **To the websites you set up**: the browser signs in and loads pages on them,
  as it would if you used the browser yourself. Only sites that 1Claw lists for
  this machine can be opened.
- **To 1Claw during setup**: the site's name, login address, form selectors
  and your username on it, plus a label for this machine. You type the site
  password on 1Claw's own page, so it does not pass through this project.
- **To Claude**: what the tools return. That is the list of set-up sites with
  their usernames, whether a sign-in or a setup worked, the title, visible text and
  same-site links of pages Claude opens, and screenshots Claude asks for. This
  becomes part of your conversation and is handled under Anthropic's privacy
  policy. Passwords and cookies are never returned to Claude.

## What is stored on your computer

- The device credential, agent key, ids and site username, in
  `~/.config/1claw-inject/setup.env`, written by `npm run bootstrap` and
  readable only by you.
- Session cookies and screenshots, only if you run the terminal demo with the
  options that save them.

Site passwords are stored only in your 1Claw vault.

## Removing your data

Delete
`~/.config/1claw-inject` to remove the setup file and added site profiles, and
the project folder to remove its `.env`, cookies and screenshots. Delete the vault
entries, agent and device in your 1Claw account to remove what is held there.

## Contact

Open an issue at <https://github.com/1clawAI/1claw-inject/issues>.
