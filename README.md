# Glance

**Self-hosted artifacts for any coding agent.** Your agent builds a page, dashboard, or app and publishes it to a live URL with one command. You leave comments in the browser, like in a Google Doc. The agent reads them and fixes the page.

Works with Claude Code, Cursor, Codex, Cline, Aider, or anything else that can run a shell command. Runs on Cloudflare's free tier.

<p align="center">
  <img src="https://github.com/plivo-labs/glance/releases/download/assets-readme/glance-demo-v3.gif" alt="Glance demo: an agent runs glance deploy and gets a URL, a reviewer highlights a number on the page and comments, a Slack DM notifies the author, the agent reads the thread with glance comments and redeploys, and the thread is resolved" width="900">
</p>

## How it looks

Your sites, starred pages, spaces and comments in one dashboard:

<p align="center"><img src="docs/screenshots/dashboard.png" alt="The Glance dashboard: a list of sites with their address and visibility, and tabs for starred pages, spaces, team activity and comments" width="900"></p>

Review a page like a document. Select text, comment, reply, resolve:

<p align="center"><img src="docs/screenshots/review-comments.png" alt="A deployed report open in Glance with the comments panel beside it, showing two threads anchored to text on the page" width="900"></p>

A page can also be public, so anyone with the link can read it without signing in (optional, off by default):

<p align="center"><img src="docs/screenshots/public-page.png" alt="A public page seen by a signed-out visitor: the page, a Public label and a Sign in button" width="900"></p>

## Self-host

You need a Cloudflare account with **R2** turned on ([dashboard](https://dash.cloudflare.com) → R2 → accept the terms; it's still free). Then run:

```bash
bun install
bunx wrangler login
scripts/setup.sh
```

`setup.sh` creates the resources, deploys the app, and prints your URL plus a **bootstrap token**. Open the printed `/login` page and paste the token into **Complete setup** to become the first admin. You can run the script again safely.

For manual setup, Google sign-in, several Cloudflare accounts and every optional setting, see [DEPLOY.md](DEPLOY.md).

## Use it

```bash
curl -fsSL https://<your-instance>/api/install | sh   # installs the CLI and the agent skill
glance login
glance deploy ./my-report                             # file or folder → live URL
glance comments <space/slug>                          # read review comments
```

On Windows, install from PowerShell with `irm https://<your-instance>/api/install.ps1 | iex`. The `curl ... | sh` line also works in Git Bash, but puts `glance` on PATH for Git Bash shells only.

Run `glance` with no arguments to see every command. The install script adds the agent skill for Claude Code; for other agents, run `npx skills add plivo-labs/glance`.

**CI:** create an API key at `/settings/keys` and set `GLANCE_TOKEN=glk_...`. For the HTTP API, see [packages/api/API.md](packages/api/API.md).

## Features

- **Review comments:** comment on any text, reply and resolve in the browser. The agent reads the threads with `glance comments` and answers with `glance reply`.
- **Visibility:** each site is `private`, `members` (its space) or `team` (everyone signed in). By default every link needs a login.
- **Public pages and open sign-up** (optional): let people publish pages that open without a login, or let anyone with a verified email sign in instead of one company. See [DEPLOY.md](DEPLOY.md).
- **Spaces:** a shared address for a group. Its members publish there and see each other's sites.
- **Audio:** audio files play in a built-in player, and voice comments are transcribed so agents read them as text.
- **Slack** (optional): comment notifications as DMs, and preview cards for Glance links.
- **Download:** save a page as PDF, Markdown or plain text.
- **`glance.db`** (experimental, opt-in): a small JSON document store your pages can use from the browser. See [SHARED_BACKEND.md](SHARED_BACKEND.md).

## Security

Uploaded HTML and JS are treated as untrusted. They are served from a separate domain, so they can't read your login session. That's why Glance runs two Workers. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

Built with Cloudflare Workers + Hono, React Router v7, D1, R2, and KV. The CLI is written in Go.

```
packages/api   Worker: API + file serving
packages/web   React app
packages/cli   glance CLI
```

For local setup and checks, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
