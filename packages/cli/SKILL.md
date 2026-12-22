---
name: glance-cli
description: Use the `glance` CLI to build a self-contained HTML explainer/dashboard for a codebase or system and publish it — "explain with html", "make an html dashboard", "create a dashboard", "visualize this architecture", "a simple HTML summary for my boss" — or to deploy any file/folder to a Glance instance and get a URL, manage sites (list, delete, move, fork), and close the review loop from the terminal (pull a site's review comments, reply to a thread, then redeploy). Also covers `glance.db`, the built-in per-site document store with REALTIME subscriptions — reach for this on "realtime page", "live dashboard", "page that updates itself", "push updates from my backend/script/cron to a page", a form/poll/board that collects submissions, or any page whose data changes after deploy. Also hosts no-build React SPAs (import-map recipe included) and mermaid diagrams.
---

# Glance CLI

`glance` uploads a local folder to a Glance instance (static hosting on Cloudflare Workers) and returns a URL. It's a single self-contained binary — nothing else to install.

## Install

```bash
curl -fsSL <your-glance-instance>/api/install | sh
```

Windows PowerShell: `irm <your-glance-instance>/api/install.ps1 | iex` (Git Bash can use the `curl` line; it adds `glance` to PATH for Git Bash shells only).

This drops the `glance` binary on your PATH (pre-pointed at that instance) and it keeps itself up to date. Run `glance` with no arguments to list every command.

## Target instance

The CLI talks to `GLANCE_API_URL` (default `http://localhost:8787`). It's read on **every** command. For a self-hosted deploy:

```bash
export GLANCE_API_URL=https://glance.your-subdomain.workers.dev
```

Put it in your shell profile to make it permanent. Token + URL are saved to `~/.glance/config.json`.

## Two instances (for example a company one and a public one)

The CLI keeps **one login**: one instance address and one token. To publish to a second instance, stay logged in to the first and give the second one's address and an API key on that command only:

```bash
glance deploy ./report                    # the instance you are logged in to
GLANCE_API_URL=https://<other-instance> GLANCE_TOKEN="$(cat ~/.glance/other.key)" glance deploy ./report   # the other one
```

- Create the key once in the browser, at `/settings/keys` on the other instance, and save it in a file only you can read (`chmod 600 ~/.glance/other.key`). Read it from the file as above; never type the key into the command, or it stays in the shell history.
- Set both variables on the command itself. Do not `export` them or put them in a shell profile, or every later command goes to the other instance.
- A key cannot delete a site; delete from that instance's web app.
- If the user has two instances and it is not clear which one a page is for, ask before deploying. Never send a page to the public one on a guess.

## Commands

| command | what it does |
|---|---|
| `glance login` | device-code flow: prints a URL + code, opens a browser, polls until you approve, saves the token |
| `glance deploy <path> [--space <slug>] [--name <slug>] [--visibility team\|private\|members\|public] [--expires 7d\|<date>\|none]` | uploads a file or a folder |
| `glance list` | lists your sites — `space/slug  visibility  url` |
| `glance delete <space/slug>` | confirms (y/N), then deletes |
| `glance move <space/slug> <new-space>` | moves a site to another space you belong to (keeps its files, comments, shares) |
| `glance fork <space/slug> [--space <slug>] [--name <slug>]` | copies a site you can open into your own space — your copy, to edit freely |
| `glance comments <space/slug> [--file <path>] [--open] [--json]` | prints a site's review comments as a markdown digest (or raw JSON) |
| `glance reply <space/slug> <threadId> [message] [--tag <label>\|--no-tag]` | posts a reply to a comment thread (get the `threadId` from `glance comments`) |
| `glance read <space/slug> [--file <path>] [--pull <dir>]` | prints a file to stdout, or `--pull` downloads the whole site's source into a folder to edit + redeploy |
| `glance notifications [--read] [--json]` | shows your notifications — mentions and comments on your sites (or raw JSON); `--read` marks them all read |
| `glance logout` | revokes the server session and removes the local token |

### login
Device-code flow. If no browser opener is available (SSH/headless), open the printed URL and enter the code manually. Must run before any authed command — others fail with "Not logged in."

**In CI, don't run `login` at all — it's interactive.** Mint an API key from `/settings/keys` in the browser and export it; `GLANCE_TOKEN` takes precedence over the saved config:

```bash
export GLANCE_TOKEN=glk_...        # shown exactly once at mint
export GLANCE_API_URL=https://…    # only if the runner has no ~/.glance/config.json
glance deploy ./dist
```

A key can deploy, create, fork and move, but **never deletes a site** and never mints or revokes another key — so `glance delete` will fail with a key exported, by design. `glance logout` deliberately ignores `GLANCE_TOKEN` and acts on your real session; revoke a key from `/settings/keys` instead. Full contract: `packages/api/API.md`.

### deploy
- `<path>` is the only required arg — it can be a **single file** or a **folder**.
  - **File**: uploads just that file; it renders at the site root (e.g. `glance deploy report.html`).
  - **Folder**: walks recursively, skipping `.git`, `node_modules`, `.DS_Store`; relative paths become the site's layout.
- `--name` defaults to the **file name (sans extension)** or **folder name**, slugified. Pass `--name` to override (required if the derived name isn't a valid slug — lowercase, 3–40 chars).
- `--space` defaults to your **personal space**. Pass `--space` to target a team/group space.
- `--visibility` defaults to `team`.
- `--expires` (`30m`, `12h`, `7d`, `2w`, `2026-12-31`, or `none`) makes the page stop serving after that time; it is
  kept, not deleted, and the owner can bring it back by redeploying or setting a new expiry. Leave it off on a redeploy to keep
  the current expiry.
- If the site already exists and you own it, prompts `Replace? (y/N)`. If owned by someone else, it aborts.
- Prints `✓ Deployed → <url>`.

```bash
glance deploy report.html                                  # → /<you>/report in your personal space
glance deploy ./dist --space docs --name api-reference --visibility members
glance deploy ./call-feedback                              # folder w/ index.html + audio/*.wav → a page with players
glance deploy clip.mp3                                     # a single audio file → a playable audio page
```

### Hosting media (audio, images, PDFs, fonts)
A site is just its files, so any static asset in the folder is hosted and served with the correct type — images (png/jpg/gif/webp/svg), PDFs, fonts, and **audio** (mp3, wav, m4a, ogg, flac, aac, webm). Reference them from your HTML with **relative paths** and they resolve against the page:

```html
<audio src="audio/clip.mp3" controls></audio>
<img src="pic.png">
```

- **Audio streams with seeking** — audio is served with HTTP byte-range support, so `<audio>` players can scrub and play without downloading the whole file first.
- **A lone audio file is playable on its own** — `glance deploy clip.mp3` (no HTML) opens as a real audio player.
- **Limits**: 20 MB per file, 200 files per deploy.

The web app deploys the same way — drop a folder (or loose files, including a single mp3) onto the dashboard, or record audio right there — with the same result as `glance deploy`.

### delete
Argument must be `space/slug` (with the slash), e.g. `glance delete docs/api-reference`.

### move
Move an existing site into another space you belong to: `glance move <space/slug> <new-space>`, e.g. `glance move my-handle/api-reference docs`. The site keeps its files, comments and shares — only its URL changes to `/<new-space>/<slug>`. Owner-only. Fails if a site with the same slug already exists in the target space.

### fork
Make your own copy of a site you can open: `glance fork <space/slug>`, e.g. `glance fork alice/roadmap`. Anyone who can *view* a site can fork it.

- The copy lands in your **personal space** as `<slug>-copy` (then `-copy-2`, `-copy-3`… if that's taken). Prints `✓ Forked → <url>`.
- `--space <slug>` forks into a team/group space you belong to instead.
- `--name <slug>` names the new site (same meaning as `deploy --name` — it's the new site's slug).
- The fork is **yours and independent**: you own it, it starts with the source's files, and it carries none of the original's comments or shares. Editing it never touches the original.

```bash
glance fork alice/roadmap                                  # → /<you>/roadmap-copy
glance fork docs/api-reference --space team --name api-v2  # → /team/api-v2
```

Use it when you want to riff on someone's page instead of commenting on it — fork, `glance read --pull` your copy, edit, redeploy.

### comments
Pulls the review comments (threads) on a deployed site so an agent can read them from the terminal.

- `<space/slug>` is required and must contain the slash (e.g. `docs/api-reference`).
- `--file <path>` narrows to a single file's threads (e.g. `--file index.md`); omit it to get **all** of the site's threads across every file.
- `--open` hides resolved threads — only `open` ones are shown.
- `--json` prints the raw thread array (the server `ThreadView[]`) instead of the digest — pipe it into `jq`. Combines with `--open` (the array is filtered to open threads first).

Default output is a **markdown digest**:

```
# 1 open · 1 resolved

### index.md · OPEN · k3f9q2
> "the quoted span this thread anchors to"
- @Ada: please reword this paragraph
- @Bob (deleted): [deleted]

### guide.md · RESOLVED · p1x7d4
- @Ada: fixed in the latest deploy
```

- A header line counts `open` vs `resolved` over the shown threads.
- Threads are **grouped by file** (first-appearance order); each thread is a `###` heading `<filePath> · <STATUS> · <threadId>`. The trailing **threadId** is what you pass to `glance reply` to respond on that thread.
- A present quote renders as a `> "…"` blockquote; each comment is a `- @<author>: <body>` line. Deleted comments show `- @<author> (deleted): [deleted]` (original text is gone); a missing author falls back to `@unknown`.
- Empty result prints `No comments.`.

**Agent loop** — this command closes the review loop without a browser: `glance comments <space/slug> --open` to pull outstanding feedback → edit the local doc to address it → `glance reply <space/slug> <threadId>` to note what you changed on the thread → `glance deploy` to redeploy, then re-run `glance comments` to see the updated threads. A comment's highlight is re-located in the page when you reopen it in the browser; the comment itself always stays in the digest regardless.

### reply
Posts a reply to an existing comment thread — so you can respond after addressing feedback, right from the terminal.

- `<space/slug>` is required and must contain the slash (e.g. `docs/api-reference`).
- `<threadId>` is required — copy it from the `###` heading in `glance comments` output (the value after the status).
- The reply body comes from **either** a positional `[message]` **or** stdin:
  - **stdin is the recommended channel** for anything an agent writes, or any multiline/arbitrary text — pipe it in: `echo "done — reworded the intro" | glance reply docs/api-reference k3f9q2`. A here-doc works for multiple lines.
  - A positional `[message]` is fine for a short, one-line note: `glance reply docs/api-reference k3f9q2 "fixed in the latest deploy"`. Quote it so the shell keeps it as one argument.
  - A positional message that **starts with a dash** is taken as a flag unless you put `--` first: `glance reply docs/api-reference k3f9q2 -- "-- see the note above"`. (Everything after `--` is literal.) For anything tricky, prefer stdin.
- **Tagging / attribution.** A reply is attributed **server-side to the logged-in account** — there is no separate "agent" identity. So the body is prefixed to mark authorship:
  - default: `[agent] ` — signals the reply was written by an agent (the **only** signal of that; the author on record is still the human who's logged in).
  - `--tag <label>`: use a custom prefix, e.g. `--tag claude` → `[claude] …`.
  - `--no-tag`: no prefix — a plain reply as the logged-in human.
- Empty bodies are rejected; a body over the server's size limit fails with the server's error. Prints `✓ Replied to <threadId>` on success.

```bash
glance comments docs/api-reference --open                 # find the threadId on the heading
echo "reworded the intro as requested" | glance reply docs/api-reference k3f9q2
glance reply docs/api-reference k3f9q2 "typo fixed" --no-tag
```

### notifications
Shows your notifications, newest first — who mentioned you and who commented on your sites — without opening the browser.

```
$ glance notifications
2 unread · 3 shown
● Priya N commented on eng/perf-dashboard (index.html, 2h ago)
  “The p95 chart hides the cold-start spike, can we…”
● Dev R mentioned you on design/onboarding-v2 (flows/step-3.html, 1d ago)
✓ Someone commented on eng/perf-dashboard (index.html, 3d ago)
```

- The header always shows your **true unread total**, even when there are more notifications than the list window shows.
- `●` = unread, `✓` = read. A deleted account shows as “Someone”.
- `--read` marks everything read and prints a confirmation.
- `--json` prints the raw server response instead — for piping into `jq` or an agent loop.
- Follow up from the same terminal: `glance comments <space/slug>` to read the full thread, `glance reply <space/slug> <threadId>` to answer.

### read
Prints a deployed file's contents to stdout.

- `<space/slug>` is required and must contain the slash (e.g. `docs/api-reference`).
- `--file <path>` selects a file within the site (e.g. `--file guide.html`); omit it for the site root (a single-file site serves its lone file there).
- Output is the file body only — no headers, no trailing newline — so it pipes cleanly: `glance read docs/api-reference --file index.html > index.html`.
- **A single `read` of a `.md` file returns the server-RENDERED HTML, not the markdown source.** To get the exact source back (for editing and redeploying), use `--pull` below.
- Every tier is access-gated (there is no anonymous tier), so `read` works only on sites you can view; a tier you can't access fails with the server's status. Errors print the HTTP status + a truncated server message.

**`--pull <dir>`** — download the whole site's **source** into a local folder so you can edit it and redeploy:

```
glance read docs/api-reference --pull ./api-reference   # writes every file (source, not rendered) into ./api-reference
# …edit the files…
glance deploy ./api-reference                            # redeploys to the SAME site (remembers where it came from)
```

- Writes every file of the site — markdown as its true source, dotfiles included — into `<dir>`, plus a small `.glance/pull.json` marker that records the site and the version you pulled.
- A later `glance deploy <dir>` reads that marker to target the same site automatically (no need to re-type `--space`/`--name`) and passes the pulled version so a stale redeploy is safely refused instead of clobbering someone else's newer change.
- Needs edit rights: `--pull` works for a site you **own** or have been given **edit** access to. A view-only share can't pull the source.

**Editor round-trip** — if someone shared a site with you as an *editor*, this is the whole loop with no browser and no git:

```
glance read alice/roadmap --pull ./roadmap   # pull the source (records version, e.g. 7)
# …add or remove content sections in ./roadmap…
glance deploy ./roadmap                       # redeploys to the same site, sends the pulled version
```

You can update that site's content even though you don't own it and aren't in its space. If someone else redeployed since your pull, the deploy is refused as stale (409) — re-run the `--pull` to get the current version, reapply your change, and deploy again.

**Editing etiquette — content, not chrome.** As an editor you own the *content*, not the site's look. Add or remove sections, update copy, correct data — but keep the owner's styling and layout intact: don't restyle, re-theme, change the CSS/structure, or re-lay-out the page. The owner set the design; an editor fills it in. (Renaming, moving, deleting, changing visibility, or editing the title aren't yours to do at all — those stay with the owner.)

## Visibility values
`team` (default) · `private` · `members` · `public` (only on instances that enable it).

`members` = people in the site's own space only (it was renamed from `group`; the old value is still accepted and mapped to `members`). `public` = anyone with the link, **no sign-in**. It exists only on an instance whose operator enabled public pages, and only for accounts allowed to publish there. Everywhere else `public` is still accepted but stored as the broadest signed-in tier (`team`, or `members` on an open sign-up instance). The CLI always tells you which happened: `Public: anyone with the link can open it, without signing in.` after the deploy line, or a `note: this page is NOT public (stored as …)`.

**Never pass `--visibility public` unless the user explicitly asked for the page to be open to people without an account.** "Share it with the team" or "make it visible to everyone here" means `team`, not `public`.

## Saving data from your pages — `glance.db` (experimental)

Each site gets a small JSON document store, and any HTML page you deploy can use it directly —
no keys, no setup, no script tag. When someone opens the site through the Glance app, `glance.db`
is available to the page's JavaScript automatically:

```js
const notes = glance.db.collection('notes')
await notes.create({ text: 'hello' })       // returns {id, data, createdAt, updatedAt}
await notes.list()                           // your documents, newest first
await notes.get(id); await notes.put(id, {...}); await notes.delete(id)
```

So a deployed page can have a working form, notes list, or per-viewer state with just that.
(Only when viewed through the app — opening the raw content URL directly gives a clear
"open this site through the Glance app" error.)

Scripts and cron jobs can write to the same store — exchange a credential for a short-lived data
token. Prefer an **API key** (`/settings/keys`) over lifting the CLI token out of
`~/.glance/config.json`: a key is scoped to chosen sites, carries a capability ceiling, expires on
a fixed schedule, and is revocable on its own without killing your session.

```bash
TOKEN=$(curl -s -X POST -H "Authorization: Bearer $GLANCE_TOKEN" \
  "$GLANCE_API_URL/api/data-token/<space>/<slug>" | jq -r .token)     # valid 5 min
curl -H "Authorization: Bearer $TOKEN" -X POST -d '{"text":"hi"}' \
  "$GLANCE_API_URL/api/_data/notes"
# also: GET /api/_data/notes (list) · GET/PUT/DELETE /api/_data/notes/<id>
```

Two things bite when the writer is a server rather than a person:

- **Write to a `shared-…` collection, or you are the only one who will ever see it.** A document
  belongs to whoever wrote it, and the token above is *yours* — so a cron job writing to `metrics`
  fills a collection only you can read, and every teammate's dashboard sits empty. `shared-metrics`
  is readable by every viewer of the site. This is the single most common way a server-fed page
  looks broken.
- **Mint per run, not once.** The token lives 5 minutes; a long job or a daemon must re-mint (a
  401 means it aged out). Don't bake one into an env var or a config file.

Rules of thumb: documents are JSON objects up to 100KB, grouped into named collections ·
**anyone viewing the site can add** documents (attributed to them) — so forms and surveys just
work · by default you only see documents **you** created; name a collection `shared-…` and every
viewer sees all of it (polls, boards) · the site **owner** sees everything and can edit/delete
any document (moderation); other viewers can never change existing documents · access follows
the site's sharing — lose access to the site, lose access to its data. If it errors with "not
enabled", ask your Glance admin to turn the feature on.

## Live pages — subscribe instead of polling

A page can be **pushed** changes as they happen. Do not write a `setInterval` that re-`list()`s;
subscribe:

```js
const c = glance.db.collection('shared-metrics')

const off = c.onCreate(e => addRow(e))   // e = {type, collection, id, createdBy, at}
c.onUpdate(e => refresh(e.id))
c.onDelete(e => removeRow(e.id))

off()   // every subscribe returns its own unsubscribe; the connection itself
        // closes only once the LAST subscription on the page is gone
```

**The event tells you WHAT changed, not the new contents** — there is no document body on it. Call
`c.get(e.id)` when you need the data. That is deliberate: a push carrying bodies would be a third
read path, and a replayed backlog would fetch every row.

This is a live dashboard end to end: a backend writes with the `curl` recipe above and every open
page reacts — no polling, no refresh button. Delivery is fast (sub-second on a warm site) but it is
not a latency guarantee: a first connection, a viewer far from the site's region, or a reconnect
after a deploy all cost more. Build pages that react to an event whenever it lands, not ones that
assume it already has.

```bash
# from a cron job / CI / any server — the page updates itself
curl -H "Authorization: Bearer $TOKEN" -X POST -d '{"deploys":42,"ok":true}' \
  "$GLANCE_API_URL/api/_data/shared-metrics"
```

Worth knowing:

- **Subscriptions are lazy** — a page that never subscribes never opens a connection.
- **Reconnects replay.** Connections drop (a Glance deploy restarts them); the SDK reconnects and
  replays everything missed from its last position before delivering anything live, so a page left
  open overnight is not silently stale. You get each change once, in order.
- **A push obeys the read rules above, unchanged** — so on a default collection you are only pushed
  your OWN writes. A dashboard everyone watches together needs a `shared-…` collection.

## Diagrams & flowcharts — default to mermaid

For any flowchart, sequence, architecture, or state diagram, reach for **mermaid FIRST**: it auto-layouts from text — no positions, no React, two lines total. Only step up to React Flow (below) when nodes must be interactive (drag, click handlers, custom node components).

```html
<script type="module">
  import mermaid from 'https://esm.sh/mermaid@11'
  mermaid.initialize({ startOnLoad: true })
</script>
<pre class="mermaid">
graph LR
  CLI[glance CLI] --> API[main worker] --> R2[(R2)]
  API --> D1[(D1)]
</pre>
```

Every mermaid diagram type works (flowchart, sequenceDiagram, stateDiagram-v2, erDiagram, gantt…); each `<pre class="mermaid">` on the page renders independently. Syntax reference: https://mermaid.js.org → "Diagram Syntax".

The dividing line vs hand-written SVG is **auto-layout vs designed geometry**, not size:

- **Mermaid** whenever the visual is a graph of labeled nodes/edges or ordered steps (architecture, flows, sequences, state, ER, dependency maps) — even a 4-box flow. Routing connectors by hand in SVG is where effort goes to die and arrows start overlapping.
- **Inline SVG** when you want control of the geometry and nothing needs routed connectors: small illustrations, icons, gauges, timelines, badges, decoration. SVG inherits the page's CSS variables/palette, so bespoke visuals stay on-design.
- **Charts stay recharts/d3** (below) — mermaid's pie/gantt are weak, and hand-SVG charts are wasted effort.

On a designed page, theme mermaid to the palette so diagrams don't look pasted-in: `mermaid.initialize({ startOnLoad: true, theme: 'base', themeVariables: { primaryColor: '…', primaryTextColor: '…', lineColor: '…', fontFamily: '…' } })` — pull the values from the page's CSS custom properties.

## Building React apps (no build step)

Served HTML has no CSP, so a React SPA is just an `index.html` with an import map — no bundler, no npm install. Paste this `<head>` recipe (pinned versions; add/remove libs as needed):

```html
<script type="importmap">
{
  "imports": {
    "react": "https://esm.sh/react@19.1.0",
    "react/jsx-runtime": "https://esm.sh/react@19.1.0/jsx-runtime",
    "react-dom/client": "https://esm.sh/react-dom@19.1.0/client",
    "lodash": "https://esm.sh/lodash-es@4.17.21",
    "d3": "https://esm.sh/d3@7.9.0",
    "recharts": "https://esm.sh/recharts@2.15.0?deps=react@19.1.0",
    "lucide-react": "https://esm.sh/lucide-react@0.525.0?deps=react@19.1.0",
    "@xyflow/react": "https://esm.sh/@xyflow/react@12.8.2?deps=react@19.1.0,react-dom@19.1.0"
  }
}
</script>
<script src="https://esm.sh/@babel/standalone@7.26.0/babel.min.js"></script>
<!-- only if using @xyflow/react (React Flow — INTERACTIVE node/edge graphs; static diagrams → mermaid above): -->
<link rel="stylesheet" href="https://esm.sh/@xyflow/react@12.8.2/dist/style.css">
```

Then write normal React in `<script type="text/babel" data-type="module" data-presets="react">` — standard imports (`import { useState } from 'react'`), JSX transpiled in-browser, `createRoot(document.getElementById('root')).render(<App/>)`.

- **Pin `?deps=react@19.1.0` on any lib that itself depends on react** (recharts, lucide-react…) — without it esm.sh loads a second react copy → "invalid hook call".
- **React Flow (`@xyflow/react`) is for INTERACTIVE graphs only — static diagrams belong to mermaid (above).** It does NOT auto-layout: don't hand-place `position: {x,y}`, compute positions with dagre (add `"@dagrejs/dagre": "https://esm.sh/@dagrejs/dagre@1.1.5"` to the import map) per React Flow's layouting docs. Give the `<ReactFlow>` wrapper an explicit height (`height: 100vh`) — with no height the canvas renders blank.
- **Multi-file works**: relative ESM imports (`import { Chart } from './chart.js'`) resolve against the site's files. Hash routing (`#/page`) for client-side navigation.
- **Big/TS apps**: skip the recipe — build locally (`vite build` / `bun build`) and `glance deploy ./dist`.

## Explaining code or a system as HTML

When the user wants to understand — or share understanding of — a codebase, module, system, or technical query, don't answer in prose: build ONE self-contained, visually distinctive `.html` page and deploy it. This turns "explain X" into an artifact someone can open, click through, and share via URL.

### Loop: Scope → Investigate → Verify → Render → Publish

**Scope.** Pin down: the query (what must the reader understand?), the target files/dirs, the output filename (slug the topic, e.g. `<topic>-explainer.html`, or `-architecture.html` / `-flow.html`), and the mode:
- **Deep dashboard** (default) — dense, diagram-heavy, for someone studying the system. Everything visible, sections scroll.
- **Lightweight summary** — for a manager/exec/boss, or when asked for "simple"/"light"/"not too much upfront": only a one-screen pitch is visible up front; every detail lives behind a click.

**Investigate.** Never explain from assumption — read the real code first. Map structure and volume (`find` the tree, LOC per file/dir — the single best signal for "where the complexity lives"). Read entry points, contracts, and the biggest files yourself. Trace how modules and systems actually connect: imports/exports across boundaries, shared state read/written by multiple features, API/event/websocket/webhook edges — capture these as directional edges (`A —imports→ B`, `FE —SSE /events→ runner`) to render as a connection diagram. Name the real stack by grepping the manifest (`package.json`/equivalent) for the libraries actually in use.

**Verify.** Symptom ≠ truth. Before calling anything dead/unused, grep its imports and confirm zero reachable callers. Before claiming "duplicated," open both sites and confirm. Before stating a count or LOC number, re-run the command — don't estimate. If a claim is uncertain, label it "investigate" rather than assert it; one wrong confident claim discredits the whole page.

**Render.** A single self-contained `.html` file: inline `<style>`, no build step (Google Fonts, and a diagram CDN like mermaid for dense graphs, are fine as external deps). Commit to ONE deliberate visual point of view — a distinctive type pairing (display + body + a tabular mono for all numbers/code/paths), a cohesive palette via CSS variables with a dominant color and a sharp accent, real texture (grain, grid, shadow) over flat cards, one orchestrated page-load reveal rather than scattered micro-interactions. Avoid the generic AI-dashboard look — no purple-on-white, no default Inter/Roboto, no zebra tables with no point of view. Pick diagrams that fit the query: an architecture schematic (layered boxes + connectors), a connection/dependency map (labeled, directional edges — imports, API calls, events; group by repo/service for cross-system seams), a flow/sequence chart, a LOC heatmap, a hotspot/biggest-files table, findings cards, a ranked action table. Annotate with real names (`file:line`, actual component/store names) — never abstract placeholders like "Service A".

*Lightweight summary mode*: above the fold, only a kicker line, a headline that's a plain-English claim, one short sub-paragraph, and 3–5 stat chips. Everything else lives in native `<details>/<summary>` accordions (zero JS) — plain language, an inline flow strip instead of a diagram, small tables with status tags, a "known issues"/"not tested yet" section. An honest report that admits gaps is trusted more than a flawless one. For work that continues, treat the file as a living doc — update it in place (flip status tags, adjust chips) and add a "Journal" accordion of what happened, in order, rather than emitting new files.

**Publish.** Verify tag balance and `open <file>` locally first, then:
```bash
glance deploy <file>.html      # --name defaults to the filename slug; renders at the site root
```
Report the returned `✓ Deployed → <url>` as the deliverable — not the prose. Visibility defaults to `team`, and every viewer needs a Glance login unless the user explicitly asked for a `public` page (see Visibility values). Re-deploying the same name prompts `Replace? (y/N)` and updates the live URL in place — matches the "living doc" behavior above.

### Anti-patterns
- Explaining from memory/assumption instead of reading the code.
- Asserting "dead code" / "duplicate" / an exact count without verifying it.
- Generic AI aesthetic (purple gradients, Inter, flat cards, zebra tables, no point of view).
- Multi-file output, a build step, or broken external deps — one openable file only.

## Gotchas
- Commands other than `login`/`logout` require a credential: run `glance login`, or export `GLANCE_TOKEN` (an API key) — which wins over the saved config.
- A key can't delete a site. `glance delete` with `GLANCE_TOKEN` exported is a 403 by design, not a misconfiguration — unset it and use your own session.
- Wrong `GLANCE_API_URL` → you'll log in / deploy against the wrong instance silently. Verify with `glance list`.
- `deploy` errors print the HTTP status and a truncated server message — check `--space`/`--name` are valid slugs and you're pointed at the right instance.
