# Deploy (manual / advanced)

The fast path is `scripts/setup.sh` (see [README](README.md#deploy-in-one-command)). It provisions D1/KV/R2, generates secrets, sets a one-time `BOOTSTRAP_TOKEN`, migrates, deploys both workers, wires the live `workers.dev` URLs into config, and prints the first-run link + token. The manual equivalent is below.

## 1. Provision

```bash
wrangler login

wrangler d1 create glance-db            # → database_id = "xxxx…"
wrangler kv namespace create GLANCE_SESSIONS   # → id = "yyyy…"
wrangler r2 bucket create glance-files  # enable R2 in the dashboard first
```

Paste the IDs into **both** `packages/api/wrangler.jsonc` and `packages/api/wrangler.content.jsonc` (they ship with `YOUR_*` placeholders):

```jsonc
"d1_databases": [{ "database_id": "<database_id>" }],
"kv_namespaces": [{ "id": "<kv id>" }],
```

**Delete the `account_id` line** (it ships as a `YOUR_ACCOUNT_ID` placeholder) so the account resolves from `wrangler login`, or set it to your real id.

Set the `vars` block in both configs:

| var | example |
|---|---|
| `APP_URL` | `https://glance.your-subdomain.workers.dev` |
| `CONTENT_URL` | `https://glance-content.your-subdomain.workers.dev` |
| `ALLOWED_HD` | `yourcompany.com` (Google Workspace domain), or `*` to let any account with a verified email sign in |
| `SUPERADMIN_EMAIL` | `you@yourcompany.com` |

Also update `_headers` `frame-src` and the content worker `frame-ancestors` to the real `CONTENT_URL`.

Apply migrations to remote D1:

```bash
cd packages/api && wrangler d1 migrations apply glance-db --remote
```

Enable D1 read replication (reads route to the nearest replica via the Sessions API; billing is unchanged — still rows_read/rows_written). It's a database-level setting with no wrangler command: use the dashboard (D1 → glance-db → Settings) or the REST API with a `D1:Edit` token:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/<account_id>/d1/database/<database_id>" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"read_replication": {"mode": "auto"}}'
```

## 2. Secrets

Both workers need `SESSION_SECRET` and `CONTENT_TOKEN_SECRET` (keep them distinct). The main worker also needs `BOOTSTRAP_TOKEN` for first-run admin setup.

```bash
cd packages/api
# generate with: openssl rand -hex 32
for w in "" "--config wrangler.content.jsonc"; do
  echo "$SESSION_SECRET"       | wrangler secret put SESSION_SECRET       $w
  echo "$CONTENT_TOKEN_SECRET" | wrangler secret put CONTENT_TOKEN_SECRET $w
done
echo "$(openssl rand -hex 32)" | wrangler secret put BOOTSTRAP_TOKEN
```

- `SESSION_SECRET` — HMAC key for signed cookies + KV session tokens.
- `CONTENT_TOKEN_SECRET` — HMAC key for short-lived gated-content URL tokens.
- `DATA_TOKEN_SECRET` (optional, main worker only) — HMAC key for `glance.db` shared-backend data
  tokens; keep distinct from `CONTENT_TOKEN_SECRET`. While unset, `/api/_data` and the token mint
  return 404 — the feature is opt-in per deploy. Enable with:
  `echo "$(openssl rand -hex 32)" | wrangler secret put DATA_TOKEN_SECRET`
- `SLACK_BOT_TOKEN` (optional, main worker only) — Slack bot token (`xoxb-…`) that mirrors in-app
  comment notifications as Slack DMs. **Kill-switch: while unset, no Slack DMs are ever sent and the
  comment path does zero extra work** — removing the secret disables the feature instantly. Set with:
  `wrangler secret put SLACK_BOT_TOKEN`. Requires a Slack app (install to your workspace) with bot
  scopes **`chat:write` · `users:read` · `users:read.email`** — `users:read.email` resolves a Glance
  user's email to a Slack id (cached in KV ~30d; not-found ~1h), and `chat:write` DMs that id directly
  (the user id doubles as the DM channel). The DM carries the actor, the comment reason (mention /
  your-site / participant / share), the snippet, and a deep link back to the review thread. Slack DMs
  are capped at **15 per comment event, mentions first** (bounds blast radius); the in-app bell fan-out
  is uncapped, so an audience over 15 gets in-app notifications for everyone but Slack DMs for the top 15.
- `SLACK_SIGNING_SECRET` (optional, main worker only) — Slack app signing secret that turns on **link
  previews**: a Glance site URL pasted in Slack unfurls as a card. Needs `SLACK_BOT_TOKEN` too; while
  either is unset, `/api/slack/events` returns 404. Set with: `wrangler secret put SLACK_SIGNING_SECRET`.
  In the Slack app, add bot scopes **`links:read` · `links:write`**, enable Event Subscriptions with
  request URL `https://<your-app-url>/api/slack/events`, subscribe to the `link_shared` bot event, and
  add your app domain under App unfurl domains. A card is only posted if the person who pasted the
  link can view the site in Glance (matched by Slack email).

## 3. Ship

```bash
bun run deploy   # build web → deploy main worker (with assets) → deploy content worker
```

## 4. First run

Open `https://glance.<your-subdomain>.workers.dev/login`, paste `BOOTSTRAP_TOKEN` into **Complete setup**, and submit. This claims `SUPERADMIN_EMAIL` as the first superadmin and signs you in. Once an admin exists the setup panel disappears and the token is inert.

## PDF export (optional)

The viewer's Download menu can make PDFs on the server with [Cloudflare Browser Rendering](https://developers.cloudflare.com/browser-rendering/). It is off by default because it is metered: the Workers Free plan allows 10 browser-minutes a day, and Workers Paid is billed per browser hour. Each export is also limited to 5 a minute per user (`PDF_LIMITER`) and stops after 30 seconds.

To turn it on, uncomment the `browser` line in `packages/api/wrangler.jsonc` and redeploy:

```jsonc
"browser": { "binding": "BROWSER" },
```

Markdown and plain-text downloads need nothing. Without the binding, or if a render fails, the PDF option falls back to the browser's own print dialog. It does the same for a page that uses [`glance.db`](SHARED_BACKEND.md) (the headless browser has no Glance app around the page to answer the SDK) and for any page of a site that holds `glance.db` documents. A markdown page on a site with no theme, viewed in a theme picked in the viewer, is printed too: its security policy does not let the theme's stylesheet load into a server-side PDF.

## Google OAuth (optional)

Glance runs fine on bootstrap auth alone. To add Google Workspace SSO, create an OAuth client at console.cloud.google.com → Credentials (authorized redirect URI `https://glance.<your-subdomain>.workers.dev/api/auth/callback`), then:

```bash
cd packages/api
wrangler secret put GOOGLE_CLIENT_ID
wrangler secret put GOOGLE_CLIENT_SECRET
bun run deploy
```

The Google button appears automatically once both credentials are set. A later Google login on the same email backfills onto your bootstrap admin (role preserved). While unset, the Google routes return 404 and the button is hidden.

A Google sign-in on an email that another Google account already holds (a Workspace user deleted and recreated, say) is refused with `/login?error=link`, so it can't take over the old account and its spaces. To give the row to the new account, clear the old link and sign in again:

```bash
cd packages/api
wrangler d1 execute glance-db --remote --command "UPDATE users SET googleId = NULL WHERE email = 'name@yourcompany.com'"
```

## Open signup (optional)

By default Glance is for one company: only accounts in `ALLOWED_HD` can sign in, and everyone signed in is treated as a colleague. Set `ALLOWED_HD` to `*` to let any account with a verified email sign in instead.

Accounts on an open-signup deploy are strangers to each other, so the "everyone signed in" surfaces are switched off:

- **No `team` visibility.** A new site is `private` unless a tier is named, and `team` (or legacy `public`) is stored as `members`: the site's own space. The CLI sends `team` by default, so a plain `glance deploy` lands as `members` of the target space; in a personal space that is the owner alone.
- **No team activity feed**, and an access request can only be answered by sharing with the person who asked.
- **No user directory.** The share and invite pickers list only people the caller already works with (members of their spaces, people their sites are shared with). Anyone else is found by typing their exact email address.

Choose the mode before the first sign-in. Switching an existing single-company deploy to `*` does not rewrite sites already stored as `team`, and a `team` page is readable by every signed-in account. So while any `team` site is left, an open-signup deploy lets the accounts it already has sign in but creates no new ones (the sign-in page says new accounts can't be created right now). Move those pages to their own spaces first, then sign-up opens by itself:

```sh
wrangler d1 execute glance-db --remote --command "UPDATE sites SET visibility = 'members' WHERE visibility = 'team'"
```

### One origin per site

By default every site is served from the one `CONTENT_URL` origin. That keeps uploaded pages away from the app's session cookie, but not from each other: pages on one origin can read each other's storage, and each other's DOM when they hold a window reference. Inside one company that is a small risk. Between strangers it is not, so **an open sign-up deploy (`ALLOWED_HD="*"`) requires this**: until `CONTENT_URL` is a wildcard, uploads and forks there are refused with `503` and a message naming the setting. Sign-in and viewing still work. A single-company deploy may keep the one origin. To give each site its own origin:

1. Point a wildcard hostname at the content worker: a proxied wildcard DNS record and a worker route `*.pages.yourdomain.com/*` in `wrangler.content.jsonc`. `*.workers.dev` cannot do this; it needs a zone of your own, and a certificate that covers the wildcard (Universal SSL covers one level, `*.yourdomain.com`; a deeper name needs an advanced certificate). Use a name of its own for this, ideally a separate registrable domain: a base that the app's own host sits under (`*.yourdomain.com` with the app on `glance.yourdomain.com`) is not accepted as a wildcard, because every site would then be a sibling of the app.
2. Set `CONTENT_URL` to that name with `*` as the first label, `https://*.pages.yourdomain.com`, on BOTH workers. The content worker does not get this var by default; with it, a site asked for on any host but its own does not exist. (Content links are also signed for the site's own host, so one site's link is refused on another site's host even where the content worker was not given the var.)
3. Use the same value wherever the single URL went: `frame-src` and `media-src` in `_headers` (`https://*.pages.yourdomain.com` is a valid CSP source).

Each site is then served from `https://<site-id>.pages.yourdomain.com`, the Slack card image from `static.`, and nothing else changes. Whatever sits in front of the content worker must pass the hostname through unchanged.

### Settings that usually go with it

All optional `vars`, all off when unset, and usable on any deploy:

| Var | What it does |
|---|---|
| `USER_STORAGE_LIMIT_MB` | Caps the site files one account's sites may hold, in megabytes (for example `100`). An upload or fork that would cross it is refused with `413`. A redeploy replaces a site's files, so only the difference counts; an editor's redeploy counts against the site's owner. The per-file (20 MB) and per-deploy (200 files, 100 MB) limits apply regardless. |
| `ENABLE_AI_FEATURES` | `0` (or `false` / `off`) switches off the AI features: summaries, "Ask" on a selection and voice-comment transcripts. The web app hides the first two; a voice comment still posts, without a transcript. Unset means on. |
| `PRIVACY_URL`, `TERMS_URL`, `ACCEPTABLE_USE_URL` | Links shown under the sign-in buttons. Each must be an `http(s)` URL. |
| `PUBLIC_SITES_DOMAIN` | Turns on a `public` visibility tier: a page anyone can open with its link, without signing in. The value says who may publish that way: an email domain (for example `yourcompany.com`), or `*` for every account. For an account outside a named domain `public` keeps its legacy meaning and is stored as `team` (`members` with open sign-up). With `*` on an open sign-up deploy anyone on the internet can publish a page that opens without a sign-in, so have a way to take pages down (the admin panel archives a site) before choosing it. A signed-out visitor only views the page: no comments, no `glance.db`, no file list, and the view is not counted. A signed-in viewer can open and comment on it like a `team` page. Public pages are served with `X-Robots-Tag: noindex`. Set the var on BOTH workers (the main worker and the content worker): the content worker checks it on every signed-out request, reading the site's tier from the primary database, so unsetting it (or an owner switching a page back) stops signed-out access at once, including links already handed out. The pages keep their tier and open again if it is set back. A folder without an `index.html` shows its file listing to signed-in viewers only. Notes: (1) narrowing the value later (from `*` to a domain) stops new publishing by other accounts but does not unpublish pages already public; list them with the admin panel's visibility filter and archive what should go (with the tier off the filter is not in the dropdown; open the admin Sites tab with `?visibility=public` in the address). (2) With a named domain on an open sign-up deploy, an address in the domain is not enough by itself: the sign-in must also have proven the mailbox (a Google Workspace account whose `hd` is that domain, a gmail.com address, or the OIDC provider). The proof lives in the session, so it applies to browser sessions and CLI logins, not to API keys, and an account signed in before an upgrade signs in once more to get it. A single-domain deploy already required `hd` and is unchanged. (3) Inside one company a public page stays in the team feed and search; with open sign-up it is listed only to its owner, its space's members and people it is shared with. (4) From the CLI it is `glance deploy --visibility public`; the CLI prints whether the page ended up public or was stored on a signed-in tier. Optionally add a rate-limit binding named `PUBLIC_VIEW_LIMITER` to the main worker's `ratelimits` to cap signed-out requests per address. |

### Handing an address over to a new instance

When a company instance moves to a new domain and its old address becomes an open-signup one, links to the company's pages are still out in the world. Two settings on the instance that now answers the old address keep them working:

1. Store the moved space slugs as a JSON array under the `moved_spaces` key of the sessions KV namespace (`[]` if none moved):

   ```sh
   wrangler kv key put moved_spaces '["alice","platform"]' --binding GLANCE_SESSIONS --remote
   ```

2. Then set `MOVED_SPACES_ORIGIN` to the instance the spaces moved to, for example `https://internal.yourcompany.com`.

Do them in that order. With the origin set the list is required: while the key is missing or is not a JSON array, no space can be created at all (new sign-ups are turned away and `POST /api/spaces` answers `503`), because a list that cannot be read must not be taken to mean that every name is free. KV can take up to a minute to show a write everywhere, so write the list a few minutes before the address is handed over, and allow the same when adding a name later.

A page request for `/<moved-space>/…` is then redirected (`302`) to the same path and query on that origin, and nobody can take one of those slugs here, so an old link can never land on someone else's page. `/api/*` is never redirected. The list is reread about once a minute, so it can be replaced without a deploy.

Page requests only reach the worker if `run_worker_first` covers them. On the instance that sets `MOVED_SPACES_ORIGIN`, widen it in `wrangler.jsonc`; every page that is not a moved space is passed to the asset layer unchanged:

```jsonc
"run_worker_first": ["/*", "!/assets/*"]
```

### Moving CLI logins to the new instance

People who signed the CLI in to the old address keep using it after the handover unless they run `glance login` again. Three settings move them over on their next command, with nothing for them to do:

| Where | Setting | Value |
|---|---|---|
| Both instances | `CLI_HANDOFF_SECRET` (secret) | the same random string, at least 32 characters (`openssl rand -hex 32`) |
| Old address | `CLI_HANDOFF_TO` | the new instance, for example `https://internal.yourcompany.com` |
| Old address | `CLI_HANDOFF_DOMAIN` | the email domain that moved, for example `yourcompany.com` |

The CLI never asks on its own. The old instance adds an `X-Glance-Moved-To` header to its normal API responses, only for a `glance login` token of an account in that domain (on an open-signup instance, one whose sign-in proved the mailbox). A CLI that sees it asks the old instance for a pass: short-lived (1 minute), single-use, signed with the shared secret. It trades the pass on the new instance for a CLI token for the same account, saves it, and prints a short note. If the header arrives on a command's first read, that command already runs on the new instance (a deploy publishes there); otherwise the switch happens when the command is done. An instance that does not set these settings sends no header and gets no extra request. The new instance never creates an account this way, and refuses an address outside its own `ALLOWED_HD`, one whose CLI access was revoked, any admin account, and (while `OIDC_ADMIN_GROUP` or `OIDC_GROUP_PREFIX` is set) any account the provider owns, which must sign in through the provider. A refused person is told so: the CLI prints the `glance login` command for the new address, once a day, and that login completes the move. The new token lives no longer than the one it replaces, so a move never extends a login.

The new instance must use Glance's own CLI login. If it signs CLIs in through the provider (`OIDC_CLI_CLIENT_ID`), it answers every pass with `410` and everyone gets the `glance login` note instead.

Anyone who holds `CLI_HANDOFF_SECRET` can get CLI access as any non-admin account on the new instance, so treat it like a signing key: generate it, set it as a secret on the two workers, and keep it nowhere else. Remove all three settings once everyone has moved.

Single use is enforced in the database (the `cli_handoffs` table, migration `0035`), so apply migrations on the new instance before setting the secret. The CLI moves once only, and never when `GLANCE_TOKEN` is set. Someone who wants to publish on the old address on purpose uses an API key from its `/settings/keys`, as the note says. Leave the settings off, or remove them, and nothing changes.

## OIDC sign-in (optional)

Any OpenID Connect provider (Okta, Microsoft Entra ID, Keycloak, Authentik, …) can sign people in, next to or instead of Google. Register a web application with redirect URI `https://glance.<your-subdomain>.workers.dev/api/auth/oidc/callback`, then:

```bash
cd packages/api
wrangler secret put OIDC_CLIENT_SECRET
```

and set these `vars` on the main worker:

| var | example | |
|---|---|---|
| `OIDC_ISSUER` | `https://yourcompany.okta.com` | required; must equal the `issuer` in its `/.well-known/openid-configuration`, and every endpoint it publishes must be `https:` |
| `OIDC_CLIENT_ID` | `0oa1b2c3d4` | required |
| `OIDC_PROVIDER_NAME` | `Okta` | button label, default `SSO` |
| `OIDC_SCOPES` | `openid profile email` | default `openid profile email` |
| `OIDC_LINK_EXISTING` | `1` | allow an OIDC identity to adopt an existing account by email (see below); off by default |
| `OIDC_GROUPS_CLAIM` | `groups` | id_token claim holding group names, default `groups` |
| `OIDC_ADMIN_GROUP` | `glance.admins` | members are superadmin, everyone else is a member; turns role sync on |
| `OIDC_GROUP_PREFIX` | `glance.` | turns on group-space sync, see below |

The id_token must carry `email_verified: true` and an email in `ALLOWED_HD` (the allowed email domain), plus a `sub`, and `azp` when it has several audiences. The provider must accept `client_secret_basic` at its token endpoint — arctic does not do `client_secret_post`. Entra ID does not send `email_verified` by default, so it needs a claims-mapping policy (or an optional claim) before it can sign anyone in here.

A user is matched on `<issuer> <sub>`, so a changed issuer never matches someone else's subject. When that misses, the account with the same verified email is adopted **only if it has no identity yet** (a bootstrap admin, say). An email that already belongs to a Google account, or to a superadmin, is refused unless `OIDC_LINK_EXISTING=1`; a stored subject is never overwritten. A refused email lands on `/login?error=link`; a user recreated at the provider is let in the same way as for Google above, on `oidcSub`.

An OIDC-only deploy therefore has two orders that work: sign in with `SUPERADMIN_EMAIL` (a fresh account is created as superadmin), or bootstrap first and set `OIDC_LINK_EXISTING=1` for the first OIDC sign-in.

### Roles from a group

With `OIDC_ADMIN_GROUP` set, every OIDC sign-in resets the role from that group's membership: in it → superadmin, out of it → member. `SUPERADMIN_EMAIL` always stays superadmin. The groups are read from `OIDC_GROUPS_CLAIM`, which must be in `OIDC_SCOPES` if the provider only sends groups when asked (Entra ID needs it configured as an optional claim). If the claim is absent or is not a list — including Entra's group overage, where `_claim_names` replaces it — the sign-in changes no role, so a token that merely omits the groups cannot demote every admin.

Because this sync is the only writer of the role, a Google sign-in is refused (`/login?error=sso`) for any account that has an OIDC subject while `OIDC_ADMIN_GROUP` or `OIDC_GROUP_PREFIX` is set; that person must use the OIDC button. The sync only changes accounts that sign in with OIDC: a superadmin who has only ever used Google keeps the role; demote them by hand, or have them sign in once with the OIDC button.

There is no continuous sync: a removal at the provider takes effect at the next OIDC sign-in. Credentials issued before that keep working until they expire: a browser session after 24h, a CLI token after 30 days, an API key at the expiry chosen when it was made (1 to 365 days). Revoke CLI tokens and API keys separately if that matters.

### Spaces from groups

With `OIDC_GROUP_PREFIX` set, every group in the id_token that starts with the prefix becomes a group space named after the rest of the group name (`glance.Platform` → space `platform`); a group equal to `OIDC_ADMIN_GROUP` is skipped. Membership is synced on every OIDC sign-in: the user is added to the groups the provider sends and removed from managed spaces it no longer sends. The space itself is kept when it empties out, and an empty or missing `groups` claim behaves as described above — a missing claim changes nothing, an empty list removes the memberships.

Nobody owns such a space: invites and removals in Glance are refused with 409 and only a superadmin can delete one. `createdBy` is the first member to sign in, purely because the column is mandatory (the API never treats them as the owner); deleting that user's row hands it to another member, or to a superadmin once nobody else is left (deleting the emptied space would take its sites along), and is refused only when there is neither. Slugs are first-come, so a member can pre-create the obvious `platform`…`platform-25` names; the sync then uses a name-derived suffix (`platform-1f2a3b`), and if even that is taken it skips that one group's space rather than failing the sign-in for the whole group. Creating a group space costs two D1 queries on the sign-in that brings it, so on the Free plan (50 D1 queries per request) a first sign-in with more than about 20 new groups can fail; keep `OIDC_GROUP_PREFIX` (or the provider's groups filter) narrow.

### CLI sign-in

With `OIDC_CLI_CLIENT_ID` set, `glance login` signs in through the provider's device flow (RFC 8628) instead of Glance's own, and sends the provider's token as its bearer. Register a public (native) client with the Device Authorization and Refresh Token grants, and assign it like the web client. The CLI renews the token a minute before it expires. `glance logout` revokes the refresh token at the provider's `revocation_endpoint`; a provider without one (Entra ID) leaves it valid until it expires, and the CLI says so.

| Variable | Example | Meaning |
|---|---|---|
| `OIDC_CLI_CLIENT_ID` | `0oa1b2c3d4` | the public client of the CLI; turns the feature on |
| `OIDC_CLI_SCOPE` | `openid profile offline_access` | default shown; `offline_access` is what yields a refresh token |
| `OIDC_CLI_TOKEN` | `id` | `id` (default) sends the ID token, `access` the access token |
| `OIDC_CLI_ISSUER` | `https://yourcompany.okta.com/oauth2/default` | issuer of the CLI's tokens when it is not `OIDC_ISSUER` (a custom authorization server) |
| `OIDC_CLI_AUDIENCE` | `api://glance` | `aud` of the access tokens, required with `OIDC_CLI_TOKEN=access` |
| `OIDC_CLI_LEGACY` | `1` | keeps Glance's own device flow and its CLI tokens next to the provider's, for a switch-over only |

Glance verifies the JWT against the provider's `jwks_uri` (RS256, issuer, audience, expiry) and maps its `sub` to the user who signed in with `<OIDC_ISSUER> <sub>` in the browser, so people sign in once in the browser first. The CLI client must therefore issue the same `sub` as the web client. Okta does. Microsoft Entra ID issues a different `sub` per application, so there the CLI has to use the web client's own app registration (enable "Allow public client flows" on it and set `OIDC_CLI_CLIENT_ID` to the same client id); a separate registration signs nobody in. A JWT never falls through to Glance's own CLI tokens. Deactivating someone at the provider ends their CLI access when the token expires (with `OIDC_CLI_LEGACY` unset).

With `OIDC_CLI_CLIENT_ID` set, Glance's own device flow is closed: `/api/auth/cli/start`, `/cli/poll` and `/cli/approve` answer 410, and the CLI tokens it minted before are refused, so the CLI only signs in through the provider. A CLI from before this release cannot do the provider flow; set `OIDC_CLI_LEGACY=1` to keep the old flow and its tokens while people run `glance upgrade`. While it is set, those 30-day tokens skip the provider, so deactivating someone there does not end their CLI access until the token expires or you run revoke-cli. API keys are separate: they stay valid until revoked (revoke-cli revokes them too).

Every request with such a token gets the same group sync as a browser sign-in, so a role or a group space the provider took away is gone as soon as the CLI refreshes its token (about hourly). That needs the groups in the CLI's token: add the groups scope to `OIDC_CLI_SCOPE` (`openid profile offline_access groups` on Okta) and give the CLI client the same groups claim as the web client. Without them the token says nothing about groups and the CLI keeps what the last browser sign-in set.

`POST /api/admin/users/:id/revoke-cli` also covers these tokens: it records the moment, and a token from a sign-in before it is refused, so the person must run `glance login` again. Glance tells a refresh from a new sign-in by the token's `auth_time`, which a refresh keeps (OIDC Core 12.2), so a token without it is refused. Okta sends it in ID and access tokens; on Keycloak 25 and later the CLI client needs the `basic` client scope; on Entra ID add `auth_time` as an optional claim of the ID token. Instances without the variable keep the Glance device flow.

## CI auto-deploy

`.github/workflows/deploy.yml` deploys both workers + runs the D1 migrate on push to `main`. The only repo secret needed is `CLOUDFLARE_API_TOKEN` (scopes: Workers Scripts, D1, KV, R2). Worker secrets are set once via `wrangler secret put` and persist across deploys.

### Maintenance write freeze

For a maintenance window (e.g. a database migration), set repo Actions variable `WRITE_FREEZE` to `1` and run the Deploy workflow manually (Actions → Deploy → Run workflow). The main worker then answers every `/api/*` write, and login, with `503` + `Retry-After: 300`; reads keep working. Best-effort writers are not frozen and fail without user impact if the database rejects them: page-view and CLI-usage events, API-key last-used timestamps, and the daily retention cron. Set it back to `0` (or delete it) and run the workflow again to lift the freeze.
