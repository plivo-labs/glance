import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type { ApiKeyGrants } from './lib/api-key'
import type { OgCard } from './lib/og-image'
import type { PdfRenderRequest } from './lib/pdf'

/** Worker bindings + secrets/vars. Secrets come from `.dev.vars` locally and
 *  `wrangler secret put` in prod; plain vars can live in wrangler.jsonc `vars`. */
export interface Bindings {
  GLANCE_DB: D1Database
  GLANCE_FILES: R2Bucket
  GLANCE_SESSIONS: KVNamespace
  ASSETS: Fetcher
  UPLOAD_LIMITER?: RateLimit
  SUMMARY_LIMITER?: RateLimit
  ASK_LIMITER?: RateLimit
  PDF_LIMITER?: RateLimit
  // Cloudflare Browser Rendering, used for one-click PDF export (routes/site-pdf). Opt-in: the
  // binding is commented out in wrangler.jsonc, and without it the route answers 501 and the web
  // app falls back to the browser's print dialog.
  BROWSER?: Fetcher
  // DI seam for the PDF renderer (same idiom as OG_RENDER): route tests inject a fake so puppeteer
  // never loads under bun. Never set in prod — unset → the BROWSER binding.
  PDF_RENDER?: (req: PdfRenderRequest) => Promise<Uint8Array>
  // Workers AI, used to transcribe voice comments server-side. Declared unconditionally in
  // wrangler.jsonc so production always has it bound; typed optional purely so tests and any
  // binding-less deploy degrade gracefully — voice comments still post with a transcript
  // placeholder rather than erroring (see lib/transcribe).
  AI?: Ai
  // Optional: when unset, Google OAuth routes are inert (404) and login is bootstrap-only.
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  // Optional generic OIDC sign-in (Okta, Entra ID, Keycloak, …). Inert (404) unless the issuer,
  // client id and client secret are all set; see lib/oidc.ts and DEPLOY.md.
  OIDC_ISSUER?: string
  OIDC_CLIENT_ID?: string
  OIDC_CLIENT_SECRET?: string
  OIDC_PROVIDER_NAME?: string
  // CLI sign-in through the provider's device flow (lib/oidc-bearer.ts): the public client the CLI
  // logs in with, the scope it asks for, and which token it sends as its bearer ("id" or "access").
  // For "access" tokens (a custom authorization server) OIDC_CLI_AUDIENCE is their `aud`.
  OIDC_CLI_CLIENT_ID?: string
  // The issuer of the CLI's tokens when it differs from OIDC_ISSUER (a custom authorization server).
  OIDC_CLI_ISSUER?: string
  OIDC_CLI_SCOPE?: string
  OIDC_CLI_TOKEN?: string
  OIDC_CLI_AUDIENCE?: string
  // "1" keeps Glance's own device flow and its CLI tokens open next to the provider's, for a
  // switch-over while CLIs from before OIDC_CLI_CLIENT_ID are upgraded.
  OIDC_CLI_LEGACY?: string
  OIDC_SCOPES?: string
  // Opt-in: let an OIDC identity adopt an existing account by verified email when that account
  // already has a Google subject or is a superadmin. Off by default — see findOrCreateIdentity in
  // routes/auth.ts. Without it, only an account with no identity at all can be adopted.
  OIDC_LINK_EXISTING?: string
  // Opt-in role sync (lib/oidc-access.ts): the id_token claim holding group names (default
  // `groups`), and the group whose members are superadmin. Setting this (or OIDC_GROUP_PREFIX)
  // turns the sync on for every OIDC sign-in.
  OIDC_GROUPS_CLAIM?: string
  OIDC_ADMIN_GROUP?: string
  // Opt-in space sync (lib/oidc-access.ts): every id_token group that starts with this prefix
  // becomes a group space whose membership is refreshed on each OIDC sign-in.
  OIDC_GROUP_PREFIX?: string
  // Optional one-shot secret gating first-superadmin bootstrap. Unset → bootstrap inert (404).
  BOOTSTRAP_TOKEN?: string
  // Optional Slack bot token (xoxb-…). Unset = kill-switch: comment notifications never fan out to
  // Slack (deliverSlack no-ops on line one). Set via `wrangler secret put SLACK_BOT_TOKEN`.
  SLACK_BOT_TOKEN?: string
  // Optional Slack app signing secret. Verifies inbound Events API requests (link_shared → unfurl);
  // unset → /api/slack/events is inert (404). Set via `wrangler secret put SLACK_SIGNING_SECRET`.
  SLACK_SIGNING_SECRET?: string
  // DI seam for Slack HTTP (mirrors summarize's injected fetchImpl): route tests set a fake fetch on
  // env to capture users.lookupByEmail / chat.postMessage without touching global fetch. Never set in
  // prod — unset → deliverSlack falls back to globalThis.fetch.
  SLACK_FETCH?: typeof fetch
  // DI seam for the unfurl-card PNG renderer (same idiom as SLACK_FETCH): route tests inject a fake
  // so the satori/resvg wasm never loads under bun. Never set in prod — unset → lib/og-render's
  // renderOgPng.
  OG_RENDER?: (card: OgCard) => Promise<Response>
  SESSION_SECRET: string
  CONTENT_TOKEN_SECRET: string
  // Optional: separate HMAC secret for the shared-backend data-plane tokens (glance.db SDK).
  // Distinct from CONTENT_TOKEN_SECRET so a leaked content (view) token can't verify as a data
  // token. When unset, the /api/_data surface is inert (404) — the feature is opt-in per deploy.
  DATA_TOKEN_SECRET?: string
  // Optional: one hibernating Durable Object per site, fanning out glance.db change events to
  // subscribed pages. Typed optional (like AI) so a binding-less deploy — and every test — still
  // serves mutations: the change_log is written either way, only the live push is skipped.
  SITE_ROOM?: DurableObjectNamespace
  APP_URL: string
  // One origin for every site, or "https://*.base" for an origin per site (lib/content-origin.ts;
  // the content worker then needs this var too).
  CONTENT_URL: string
  ALLOWED_HD: string
  SUPERADMIN_EMAIL: string
  // Optional maintenance switch: "1" → writes and login return 503 + Retry-After (see index.ts).
  WRITE_FREEZE?: string
  // Optional: "0" / "false" / "off" switches the AI features off (summaries, ask, voice
  // transcripts) even where the AI binding exists. Unset → on. See lib/ai.ts.
  ENABLE_AI_FEATURES?: string
  // Optional per-account cap, in megabytes, on the site files one user's sites may hold. Unset →
  // no cap. See lib/quota.ts.
  USER_STORAGE_LIMIT_MB?: string
  // Optional: the origin that spaces which used to live on this address moved to. With it set,
  // the slugs listed under the `moved_spaces` KV key redirect there and cannot be taken here.
  // See lib/moved-spaces.ts.
  MOVED_SPACES_ORIGIN?: string
  // Optional CLI handoff between two instances that share CLI_HANDOFF_SECRET (32+ chars). On the
  // instance people moved AWAY from, CLI_HANDOFF_TO (the other instance's URL) and
  // CLI_HANDOFF_DOMAIN (whose accounts moved) make a `glance login` CLI follow on its own. The
  // instance they moved TO needs only the secret. See lib/cli-handoff.ts.
  CLI_HANDOFF_TO?: string
  CLI_HANDOFF_DOMAIN?: string
  CLI_HANDOFF_SECRET?: string
  // Optional links shown on the login page. Each must be an http(s) URL; unset → not shown.
  PRIVACY_URL?: string
  TERMS_URL?: string
  ACCEPTABLE_USE_URL?: string
  // Optional: who may make a site `public` (open to anyone with the link, no sign-in): an email
  // domain, or "*" for every account. Unset → there is no public tier. See lib/public-sites.ts.
  PUBLIC_SITES_DOMAIN?: string
  // Optional per-address limit on signed-out requests for a public site's metadata.
  PUBLIC_VIEW_LIMITER?: RateLimit
}

/** The minimal user identity stored in KV and attached to the request context. */
export interface SessionUser {
  id: string
  email: string
  name: string | null
  role: 'member' | 'superadmin'
  // Set at sign-in on an open-signup deploy when the provider showed the holder controls the
  // mailbox today (routes/auth.ts mailboxMark). Absent everywhere else.
  mailboxProven?: true
}

// HOW the caller authenticated, resolved by readCredential (see lib/session.ts) and attached to
// the request by requireAuth. Distinct from `authKind` below: this is the full resolution
// (session cookie / KV CLI token / D1 api key), not the two-bucket analytics tag.
export type Credential =
  | { kind: 'session' | 'cli'; user: SessionUser }
  | { kind: 'key'; user: SessionUser; keyId: string; grants: ApiKeyGrants }

/** Hono context variables set by middleware. */
export interface Variables {
  db: DrizzleD1Database
  user: SessionUser
  // The resolved credential (session / cli / key), set by requireAuth. Absent on unauthenticated
  // routes.
  credential: Credential
  // Which credential authenticated the request, set by requireAuth. 'cli' = Bearer token,
  // 'web' = session cookie. Drives CLI-usage analytics. Absent on unauthenticated routes. A
  // D1-key-authenticated request is also tagged 'cli' here (no cookie + a Bearer token) — key-vs-
  // CLI analytics is a separate, not-yet-built slice (would need an events-table migration).
  authKind: 'cli' | 'web'
}

export type AppEnv = { Bindings: Bindings; Variables: Variables }
