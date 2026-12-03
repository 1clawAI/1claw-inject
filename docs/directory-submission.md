# Directory submission: 1Claw Inject (plugin bundle)

Portal: https://claude.ai/directory/manage  ->  Submit new  ->  Plugin bundle
Submit from the Claude organization that should own the listing (1Claw's).
Needs: a paid Claude plan, and a GitHub account connected to claude.ai in that
organization with push access to 1clawAI/1claw-inject.

Do this only after @1claw/inject 1.4.1 is on npm: the plugin starts the server
from npm, pinned to that version.

## Source step
- Repository:   1clawAI/1claw-inject
- Plugin path:  plugin
- Branch or tag: (leave empty: follows main)
Then select Validate.

Expected findings (none should block):
- "Runs a pinned npx or uvx package": held for a reviewer. Always raised for a
  package started from npm, even when pinned. Not a rejection.

## Listing details (read from plugin/.claude-plugin/plugin.json and plugin/README.md)
- Name:         1claw-inject
- Display name: 1Claw Inject
- Publisher:    1Claw
- Description:  Sign in to websites without Claude seeing the password. 1Claw
                holds it in your vault and types it for you.

## Data handling step (suggested answers; check them against PRIVACY.md)
- Does it read or store personal data?
  Yes. It reads the pages the user asks Claude to open on sites they set up,
  and stores on the user's computer a device credential and an agent key for
  their 1Claw account, plus their username on each site. It never stores or
  receives a site password.
- Does it send data to services other than its declared connectors?
  It sends data to 1Claw (api.1claw.co), the publisher's own service: the site's
  login address, form selectors and username at setup, and the device credential
  and agent key afterwards. It loads pages on the sites the user set up. No
  analytics, telemetry or third-party services.
- How long is data kept?
  The plugin keeps nothing beyond the setup file on the user's computer, which
  stays until they delete it. Data held by 1Claw (bindings, the vault secret)
  stays until the user removes it, under 1Claw's privacy policy:
  https://1claw.co/privacy
- Intended for people under 18?  No.

## Compliance step
- Contact email: a 1Claw address that is monitored (your choice).
- Read and select the four acknowledgements yourself.

## Review and submit
- How new versions reach the directory: GitHub push webhook (default).

## Before submitting, worth doing
- Install the plugin in Claude Code and in a local Cowork session and run one
  real sign-in.
- A local MCP server does not load in ordinary chat, so the listing reaches
  Claude Code and local Cowork users. Claude Desktop chat users install the
  .mcpb from the GitHub release instead.
