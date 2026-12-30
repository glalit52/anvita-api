# Medha by Anvita — Backend

This repository contains the API and job runner for Medha by Anvita. Start with the [Medha product and use-case guide](docs/PRODUCT.md) for the audience, capabilities, examples and rollout requirements.
It provides workspace authentication, SSO (Google, Microsoft,
SAML) and SCIM provisioning, chat with a Claude-powered agent that pulls data, runs code and takes
governed actions, AI Workers that execute their Studio workflow graph step by step (versions,
schedules, webhooks, evals), live connectors for every catalog app plus MCP servers and imported
OpenAPI specs, a code sandbox, approvals, hybrid knowledge search, memory, policies, audit, billing
credits, realtime streaming and Postgres row-level security.

- **Stack:** Node 22, TypeScript, Fastify 5, PostgreSQL 16 (Drizzle ORM + SQL migrations), Zod, Anthropic SDK.
- **Design:** follows `docs/technical-architecture.md` in the frontend repo. Response shapes match the web app's `src/lib/types.ts` (mirrored in [`src/contracts/web.ts`](src/contracts/web.ts)).

## Setup

Follow the [workspace setup and first live run](docs/SETUP.md) for credentials, migrations, startup and end-to-end verification.

## Architecture

```
            ┌──────────── API (ROLE=api) ────────────┐        ┌──── Worker (ROLE=worker) ────┐
 Web app ──▶│ Fastify · auth · RBAC · Zod validation  │        │ Job runner (SKIP LOCKED)      │
  (SSE) ◀───│ REST /v1 · SSE /v1/events/stream        │        │  run.advance → Agent runtime  │
            └───────┬──────────────────────▲──────────┘        │  webhook.deliver · evals.run  │
                    │ enqueue               │ LISTEN/NOTIFY     │ Scheduler (cron, expiry, GC)  │
                    ▼                       │                   └──────────────┬────────────────┘
            ┌──────────────────────── PostgreSQL ─────────────────────────────▼───┐
            │ tenants · threads/messages · runs (durable state) · approvals · jobs │
            │ events (SSE log) · audit (hash chain) · credit ledger · kb (FTS) …   │
            └──────────────────────────────────────────────────────────────────────┘
```

`ROLE=all` (default) runs both in one process; in production run them as separate deployments.

### Agent runtime ([`src/runtime/agent.ts`](src/runtime/agent.ts))

A Claude tool-use loop whose **entire state lives in `runs.state`** (transcript + pending tool
calls), so a run can pause for days and resume on any instance:

1. A chat message creates the user/assistant messages and a run, then enqueues `run.advance`.
2. The runtime streams model text into the assistant message (throttled DB writes + SSE events).
3. Each tool call goes through, in order:
   **connection check** → if the app isn't connected the run parks as `waiting_auth` and the UI shows a connect card;
   **policy engine** → `allow`, `deny` (blocked, model told not to retry) or `approve`, which creates an approval, notifies approvers and parks as `waiting_approval`;
   **execution** → result returned to the model wrapped as untrusted data; credits metered; step recorded; side effects audited.
4. Connecting the app or deciding the approval re-enqueues the run, which resumes exactly where it stopped (approvers can edit the action's input before approving).
5. On completion: sources, actual credits on the plan, and a "Save as AI Worker" offer; `run.completed` webhook.

Runs are serialized per run with an advisory lock; cancellation, step limits, refusal handling and
`pause_turn` are handled. The model router uses Claude with prompt caching on tools/system,
server-side web search when requested, and server-side refusal fallback (`fallbacks: "default"`).
Model tiers are configurable (`MODEL_ACT`, `MODEL_PLAN`, `MODEL_FAST`).

### Workflow engine ([`src/workflow`](src/workflow))

Graph Workers (`engine: "graph"`, the default) execute their Studio graph node by node instead of
handing it to the model as guidance:

- **Steps:** trigger · AI agent (instructions, model tier, allowed tools, knowledge, JSON output
  schema validated with retries, optional human review) · app action (any registered action, MCP or
  imported API; inputs mapped with expressions or filled by AI from earlier steps; retries) · code
  (Python/JS in the sandbox) · branch (rules or AI routing) · loop/map (per item: action, AI step,
  code or another Worker, with concurrency) · approval (condition, approvers, timeout → reject or
  escalate) · call Worker · send (reply in the same conversation, Slack, Teams, WhatsApp, Gmail,
  Outlook, signed webhook) · human handoff · knowledge search · end.
- **Semantics:** independent steps run in parallel; a step runs once all its inputs have settled
  and at least one incoming path was taken, so branches and rejected approvals prune whole paths
  and joins wait for fan-outs. Errors can stop the run or follow an `error` path (`onError: continue`).
- **Data:** `{{ … }}` expressions over `trigger`, `steps.<id>` (or a slug of the step title),
  `item`/`index` in loops, with functions like `sum`, `len`, `pluck`, `where`, `inr`, `days_ago`.
  Conditions use the same language (`intent = return_refund and amount > 5000`, `confidence ≥ 95%`).
- **Durability:** all state lives in `runs.state`; a run waits for connections, approvals or called
  Workers and resumes on any instance. `GET /v1/runs/:id/trace` shows each step's status, output
  and the paths taken.
- **Validation:** `POST /v1/workers/:id/validate` checks loops, missing actions, unmapped inputs,
  bad expressions and references to steps that haven't run yet; publishing is blocked on errors.
  `GET /v1/workflow/catalog` lists every action with its input schema for the Studio.
- **Templates:** 16 executable templates (support, weekly report, invoice → Tally, IT helpdesk, lead
  research, onboarding, RFP answers, recruiting, collections, COD confirmation, ticket triage,
  low stock, GST summary, engineering digest, pipeline review, ad-spend guardrail).

### Code sandbox ([`src/sandbox`](src/sandbox))

Agents (`run_code` tool) and code steps run Python (pandas, numpy, matplotlib, openpyxl, fpdf2) or
JavaScript in a throwaway environment with **no network**:

- `SANDBOX_PROVIDER=docker` (production default): one container per run — `--network none`,
  read-only root, tmpfs work dir, non-root user, dropped capabilities, CPU/memory/pid limits,
  timeout. Build the image with `docker build -t anvita-sandbox:latest sandbox`.
- `process` (development): the local interpreter in a network-less user namespace with rlimits.
- Code calls workspace tools through a line protocol on stdin/stdout (`tools.hubspot.deals.search(...)`),
  checked by the same connection and policy gateway as the agent — reads and allowed writes run,
  anything needing approval is refused. Files written with `files.csv/excel/pdf/chart/save` become
  downloadable artifacts.

### Connectors ([`src/connectors`](src/connectors))

App actions require a provider account. Runs wait for a connection and resume after verification.

- **Auth:** OAuth 2.0 authorization-code flow (`POST /v1/connections/:appId/authorize` →
  provider → `GET /v1/oauth/callback`, signed state, automatic token refresh) for Google
  Workspace, Microsoft 365, Slack, HubSpot, Salesforce, Shopify, Zendesk, Notion and GitHub;
  API keys / tokens for Slack, WhatsApp Cloud API, Meta Ads, HubSpot, Shopify, Zendesk,
  Freshdesk, Intercom, Razorpay, Stripe, Delhivery, Mailchimp, Notion, GitHub, Jira, Linear and
  Okta. Credentials are verified with a live call before they're saved and stored AES-256-GCM
  encrypted; the API shows only `mode`, the connected account and health.
- **Live drivers:** Gmail (send, search), Google Calendar, Drive, Sheets (read, append), GA4,
  Outlook (send, search), Slack (post, channels), WhatsApp (send), Meta Ads insights, HubSpot
  deals (search, update), Salesforce SOQL (read-only), Shopify orders, Razorpay (payments,
  refunds), Stripe (payments, refunds), Delhivery tracking, Zendesk (search, create), Freshdesk,
  Intercom, Mailchimp, Notion search, GitHub issues (search, create), Jira (search, create),
  Linear, Okta (users, password reset, group access), Google Ads (GAQL), Microsoft Teams (channels,
  post), Tally Prime (vouchers export/create, ledgers — XML over an HTTPS gateway), QuickBooks
  (query, bills), Zoho CRM + Books, Darwinbox (employees, leave), Workday (workers, time off),
  BigQuery and PostgreSQL (read-only SQL), Shopify orders/products/customers, HubSpot contacts,
  Google Calendar events and free/busy, Gmail drafts, Zendesk updates, Razorpay payment links and
  WhatsApp templates. Every catalog app has a live driver.
- **Custom APIs:** `POST /v1/custom-apis` imports an OpenAPI 3 / Swagger 2 spec (pasted or by URL,
  `$ref`s resolved); each operation becomes a tool `api.<slug>.<operation>` with the API's auth
  (bearer, header or query key, basic). GETs are read-only; other methods go through policies.
- **SSRF guard:** user-supplied URLs (webhooks, imported APIs, web fetch, MCP) must be https and,
  in production, resolve to public addresses.
- **MCP servers:** Streamable-HTTP MCP servers are initialized and their tools listed on add;
  the agent calls them as `mcp_<server>_<tool>`, with policies applied from each tool's
  annotations (read-only runs freely; destructive or unannotated tools go through approvals).

Built-in agent tools: `share_plan`, `kb_search` (cited knowledge search), `memory_search`,
`memory_save`, `create_artifact`, `run_code`, `web_fetch`, and `handoff_to_human` in customer
conversations.

### Knowledge search ([`src/services/knowledge.ts`](src/services/knowledge.ts))

Hybrid retrieval: Postgres full-text search plus pgvector nearest neighbours (1024-dim embeddings
from Voyage `voyage-3.5` or OpenAI `text-embedding-3-small`, HNSW index), merged with reciprocal
rank fusion; each hit says whether it matched by keyword, meaning or both. Documents are embedded
in the background after upload, with a periodic catch-up and `POST /v1/knowledge/reindex`;
`GET /v1/knowledge/status` reports coverage. Without pgvector or an embeddings key, search is
keyword-only.

### Channels ([`src/channels`](src/channels))

- **Slack:** point the Slack app's Event Subscriptions at `/v1/hooks/slack/events` (signed, deduped),
  Interactivity at `/v1/hooks/slack/interactive`, and a slash command (e.g. `/anvita`, scope
  `commands`) at `/v1/hooks/slack/commands`. @mentions and DMs start a run in a thread that mirrors
  the Slack thread; the answer, file links and connect notices are posted back into the thread.
  `/anvita <request>` posts the request in the channel and answers in a thread under it;
  `/anvita status` shows runs in progress and approvals waiting; `/anvita help` lists commands.
- **Approval cards in the conversation:** when a run that started in Slack or Teams pauses for
  approval, the card itself (Approve / Reject / Review) is posted in that thread. Slack buttons go
  through the Interactivity URL; Teams Adaptive Card buttons come back to the bot, and the presser
  is matched to a member by the email Teams reports. Either way the usual role checks apply,
  the decision is audited with its channel, and the card is updated with the outcome (or expiry).
  If a card can't be posted, a link to review it is sent instead.
- **WhatsApp Cloud API:** webhook `/v1/hooks/whatsapp` (verify token + `X-Hub-Signature-256`).
  Customer messages are answered by the live Worker bound to WhatsApp with a customer-safe prompt
  and tool set. `handoff_to_human` moves the conversation to the Inbox; while a teammate has it,
  customer messages go to the Inbox and replies from the Inbox are delivered on WhatsApp.
- **Medha's email:** every workspace gets `medha@<workspace slug>.<MEDHA_EMAIL_DOMAIN>` (or
  `medha+<slug>@<domain>`; `GET /v1/medha-email`). Point an inbound provider (Postmark, SendGrid
  Inbound Parse, Mailgun) for that domain at `/v1/hooks/medha-email/<MEDHA_EMAIL_WEBHOOK_SECRET>`.
  Members who email or CC Medha get a conversation run as them (same subject = same thread);
  people on the workspace's allow-list can too, limited to company domains unless "company only"
  is off. Medha replies by email from its address, and anything it sends to people outside the
  company waits for approval unless the workspace turns that off. `POST /v1/medha-email/test`
  runs the same pipeline from the signed-in person.
- **Integration kill switch:** `POST /v1/connections/pause-all {reason}` stops Medha and every
  Worker from using any connected app, MCP server or custom API (enforced in the tool gateway;
  chat channels keep working) until `POST /v1/connections/resume-all`. Both are audited and notify
  admins; `GET /v1/connections/pause` shows the state.

### Payments and sign-in

- **Credits checkout:** `POST /v1/billing/checkout` creates a Razorpay order (completed with
  Razorpay Checkout and `POST /v1/billing/razorpay/verify`) or a Stripe Checkout session.
  Signed webhooks (`/v1/hooks/razorpay`, `/v1/hooks/stripe`) grant credits exactly once.
- **SSO:** `GET /v1/auth/sso/{google|microsoft}/start` → OpenID Connect with ID tokens verified
  against the provider's JWKS (audience, issuer, nonce). First sign-in creates the account and a
  workspace, or joins pending invites for that email.
- **SAML 2.0** (Okta, Entra ID, Google Workspace, OneLogin…): per-workspace IdP settings
  (`PUT /v1/workspace/sso`, or paste IdP metadata into `/v1/workspace/sso/parse-metadata`);
  SP metadata at `/v1/auth/saml/:workspaceId/metadata`, ACS at `/v1/auth/saml/:workspaceId/acs`.
  Assertions must be signed by the IdP certificate and are checked for audience, time window and
  replay. Email domains route the login page to the IdP (`GET /v1/auth/sso/discover`), new people
  can be created on first sign-in with a default role, and SSO can be enforced (password sign-in
  refused for those domains).
- **SCIM 2.0** at `/v1/scim/v2` (bearer token from `POST /v1/workspace/scim-token`): Users
  (create, filter by userName/externalId, replace, PATCH including `active`, delete) and Groups
  mapped to roles (Admins, Builders, Members, Viewers), so the IdP provisions, deprovisions and
  assigns roles.

### Policies ([`src/runtime/policy.ts`](src/runtime/policy.ts))

Action globs (`gmail.send`, `*.delete`, `hubspot.*.update`) plus a small, validated condition
language: `amount > 5000`, `external_recipients > 0 and actor == worker`, `app in [razorpay, stripe]`,
`not (...)`. Most restrictive matching rule wins (deny > approve > allow); with no match, external
and destructive actions need approval. `POST /v1/policies/evaluate` dry-runs a decision.

## API overview

All routes are under `/v1`, take `Authorization: Bearer <access token | anv_live_… API key>` and
optionally `X-Workspace-Id`. Full OpenAPI at **`/docs`** (JSON at `/docs/json`).

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/signup` `/auth/login` `/auth/refresh` (rotating, reuse-detecting) `/auth/logout` `/auth/accept-invite`, `GET /auth/invites/:token`, `GET/PATCH /me`, `POST /me/password`, `POST /workspaces` |
| Workspace | `GET/PATCH /workspace`, `GET/PATCH /workspace/settings`, `GET/POST /members`, `PATCH/DELETE /members/:id` |
| Chat | `GET/POST /threads`, `GET/PATCH/DELETE /threads/:id`, `POST /threads/:id/messages`, `PATCH /messages/:id/harden`, `POST /files`, `GET /artifacts/:id(/content)` |
| Runs | `GET /runs`, `GET /runs/:id` (step log, workflow trace, output), `GET /runs/:id/trace`, `POST /runs/:id/cancel` |
| Realtime | `GET /events/stream?threadId=&runId=` (SSE, resumable with `Last-Event-ID`) |
| Approvals | `GET /approvals?status=`, `GET /approvals/:id`, `POST /approvals/:id/decision` |
| Integrations | `GET /apps`, `GET/POST /connections`, `PATCH/DELETE /connections/:appId`, `POST /connections/:appId/{authorize,test}`, `GET/POST/PATCH/DELETE /mcp-servers`, `POST /mcp-servers/:id/check`, `GET/POST/PATCH/DELETE /custom-apis`, `POST /custom-apis/preview`, `POST /custom-apis/:id/try` |
| Workers | `GET /templates`, `POST /workers/draft` (Autopilot), `GET/POST /workers` (from template, description, chat thread, or blank), `GET/PATCH/DELETE /workers/:id`, `POST /workers/:id/{duplicate,publish,status,runs}`, `GET /workers/:id/{versions,runs}`, `POST /workers/:id/versions/:v/restore`, `POST /workers/:id/validate`, `GET /workflow/catalog`, `GET/PUT /workers/:id/evals`, `POST /workers/:id/evals/run`, `POST /hooks/workers/:id` (signed trigger) |
| Work queue & inbox | `GET/POST /workers/:id/queue`, `PATCH /queue/:id`, `GET/POST /inbox`, `GET/PATCH /inbox/:id`, `POST /inbox/:id/{take,reply,resolve}` |
| Knowledge & memory | `GET/POST /knowledge-bases`, `GET/PATCH/DELETE /knowledge-bases/:id`, `POST /knowledge-bases/:id/{sources,documents}`, `POST /knowledge/search`, `GET /knowledge/status`, `POST /knowledge/reindex`, `GET/POST/PATCH/DELETE /memories`, `GET/POST/DELETE /skills`, `GET /skill-packs`, `POST /skill-packs/:name/{install,uninstall}` |
| Governance | `GET/POST/PATCH/DELETE /policies`, `POST /policies/evaluate`, `GET /audit` (JSON or `?format=csv`), `GET /audit/verify` |
| Developers | `GET/POST/DELETE /api-keys`, `GET/POST/PATCH/DELETE /webhooks`, `POST /webhooks/:id/test`, `GET /webhooks/:id/deliveries` |
| Enterprise identity | `GET/PUT /workspace/sso`, `POST /workspace/sso/parse-metadata`, `POST/DELETE /workspace/scim-token`, `GET /auth/sso/discover`, `/auth/saml/:ws/{metadata,login,acs}`, `/scim/v2/{ServiceProviderConfig,ResourceTypes,Schemas,Users,Groups}` |
| Ops | `GET /billing`, `GET /billing/ledger`, `GET /billing/limits`, `POST /billing/topup`, `GET /analytics/overview`, `GET /notifications`, `POST /notifications/read` |
| Proactive | `GET /suggestions`, `POST /suggestions/refresh`, `POST /suggestions/:id/{accept,dismiss}` |
| Packs | `GET /packs`, `POST /packs/:id/{install,uninstall}` (department packs of AI Employees, knowledge and policies) |
| Compliance & support | `GET /workspace/compliance`, `GET /workspace/support-access`, `POST /workspace/support-access/:id/{approve,deny,revoke}` |
| Platform console (staff only) | `/admin/{me,overview,health,audit}`, `/admin/tenants` (list, detail, create, plan/credits/trial/flags/notes, suspend, reactivate, delete), `/admin/tenants/:id/support-access`, `/admin/support-grants/:id/session`, `/admin/users` (+ `sign-out`, `reset-mfa`, `block`, `unblock`), `/admin/announcements`, `/admin/staff`; `GET /announcements` for everyone |

**SSE event types:** `thread.created|updated|deleted`, `message.created|updated`, `run.created|updated`,
`approval.created|updated`, `notification.created`, `connection.updated|deleted`, `queue.updated`,
`inbox.updated`, `billing.updated`. Browsers can pass `?access_token=` because `EventSource` can't set headers.

**Webhooks** (outbound and the Worker trigger endpoint) are signed:
`Anvita-Signature: t=<unix>,v1=<hex hmac_sha256(secret, "<t>.<raw body>")>`. Reject timestamps older than 5 minutes.

## Roles

`owner > admin > builder > member > viewer`. Members chat, decide approvals they qualify for and
work the inbox; builders manage Workers, knowledge and connections; admins manage members,
policies, API keys, webhooks, audit and billing. The approver role required by a policy comes from
its `approvers` field (e.g. "Owner"). API keys act with builder rights limited to their scopes
(`all`, `chat`, `workers:run`, `kb:read`, `approvals`, …).

## Security

- Passwords: scrypt. Refresh tokens: random, stored as SHA-256, rotated on every use with reuse detection.
- Access tokens: HS256 JWT, 15 min. API keys: shown once, stored as SHA-256.
- Connection credentials and MCP tokens: AES-256-GCM at rest; never returned by the API or shown to the model.
- Every tenant query is scoped by `workspace_id`; cross-workspace access returns 404/403 (covered by tests).
- **Row-level security** as a second line: workspace-scoped requests run in a transaction as the
  restricted `anvita_tenant` role with `app.workspace_id` set, and every table with a
  `workspace_id` has a policy, so even an unfiltered query only sees that workspace. Responses are
  sent after the transaction commits. Migrations need a role that can `CREATE ROLE` (otherwise the
  API logs a warning and runs without RLS); `RLS_ENABLED=false` turns it off.
- Code runs in a network-less sandbox; user-supplied URLs are SSRF-checked.
- Prompt-injection defence: tool outputs are wrapped as untrusted, and policy enforcement doesn't depend on the model.
- Audit log is append-only and hash-chained per workspace (`GET /v1/audit/verify`).
- Helmet headers, CORS allow-list, rate limiting (stricter on auth), request IDs, log redaction, generated HTML artifacts served with `CSP: sandbox`.
- Production boot fails if `JWT_SECRET` / `ENCRYPTION_KEY` are left at their defaults.
- Regulated-data mode, spend limits and consented support access: see **[docs/TRUST.md](docs/TRUST.md)**.

## Platform console

Anvita staff run the platform from the separate **Anvita console** (`glalit52-anvita-console`) and its
backend, the **console API** (`glalit52-anvita-console-api`), which has its own staff accounts, mandatory
2-step verification, roles and a two-person rule for risky actions. The console API reads client data and
makes every change through this service's internal ops API (`/v1/internal/ops/*`, bearer `OPS_API_TOKEN`,
optional `OPS_ALLOWED_IPS`), so invoices, credit grants, notifications and the workspace's audit log
("Anvita · *name*") always apply. Kill switches (pause workers, disable a connector, force re-sign-in,
maintenance banner) and feature flags are stored here and enforced even if the console is down; clients
see targeted announcements at `GET /v1/announcements` and their flags at `GET /v1/workspace/flags`.

Tenant admin routes, all under `/v1/internal/ops/tenants/:id` (`src/modules/internal-ops-tenant.ts`).
Every write takes `{ reason }` (3–500 characters), only touches rows of that workspace (any other id
is a 404), answers 409 for an invalid state, writes the workspace's audit log and notifies its admins:

| Route | Body / result |
|---|---|
| `PATCH /` | also `{ name, industry, domains, packs }` (validated like `PATCH /v1/workspace`; packs are installed/uninstalled with the pack logic) |
| `POST /members` | `{ name, email, role }` (admin, builder, member or viewer; seat limit → 409 `plan_limit`) → `{ id, inviteLink, emailSent }` |
| `PATCH /members/:memberId` | `{ role }` (never the owner's role, never to owner) |
| `POST /members/:memberId/{deactivate,reactivate,remove,resend-invite,sign-out}` | owner can't be deactivated or removed; `resend-invite` (invited only) → `{ inviteLink, emailSent }`; `sign-out` revokes the person's sessions |
| `POST /transfer-ownership` | `{ memberId }` (an active member who has signed in; the previous owner becomes admin) |
| `POST /workers/:workerId/{pause,resume}` | |
| `POST /workers/:workerId/restore-version` | `{ version }`: like Versions → Restore, puts a published version's graph back |
| `POST /runs/:runId/cancel` | queued or running runs only, through the same cancellation as `POST /v1/runs/:id/cancel` |
| `POST /connections/:connectionId/{disconnect,force-reauth}` | |
| `POST /{mcp-servers,custom-apis,channels,webhooks,policies}/:id/{enable,disable}` | |
| `POST /api-keys/:keyId/revoke`, `/sso/unenforce`, `/scim-token/revoke`, `/model-key/remove` | |
| `POST /webhook-deliveries/:deliveryId/retry` | failed deliveries of an active webhook only; sent again through the job queue with the same signing |
| `POST /knowledge/reindex` | `202`; like Knowledge → Reindex (409 when semantic search isn't available) |
| `POST /subscription/{cancel,resume}` | cancel at the end of the period (not on a trial or the free plan); resume clears it |
| `POST /exports` → `{ id }`; `GET /exports` | the Settings → Export JSON, built by a job and emailed to the owner; status `queued`, `ready` (built, not emailed), `delivered` or `failed` |
| `GET /audit/verify` | `{ ok, checked }` for the workspace's hash-chained audit log |

## Testing

```bash
createdb anvita_test     # or set TEST_DATABASE_URL
npm test                 # 200+ integration + unit tests against real Postgres (with pgvector)
npm run typecheck
```

The console's end-to-end tests seed a disposable database with
`E2E_FIXTURES_ALLOW=1 npm run e2e:fixtures -- --out fixtures.json` (after `npm run db:migrate`): two
workspaces ("E2E Kesar Foods", "E2E Nilgiri Pharma") with members, Workers, a queued run,
integrations and security settings. It refuses to run without `E2E_FIXTURES_ALLOW=1` or with
`NODE_ENV=production`, and re-running deletes and recreates them.

The suite covers auth (rotation/reuse), invites and RBAC, tenant isolation, the full agent
lifecycle (connect → approve/edit → resume; reject; deny; cancel; out-of-credits), knowledge and
memory, file attachments, Workers (templates, publish/version/restore, pause, duplicate, Autopilot,
save-from-chat, exactly-once schedules, evals, signed webhook triggers), the workflow engine
(branches, joins, approvals, code with tools and files, loops, called Workers, connection waits,
validation, every template), the sandbox, all 60+ live drivers against mocked provider APIs (plus
read-only SQL against real Postgres), OpenAPI import, hybrid search, row-level security, SAML
(signed assertions, replay, tampering, wrong audience, enforcement) and SCIM, work queue and
inbox, API key scopes/revocation, signed outbound webhooks, OpenAPI and health checks.

## Deployment

Full guide: **[docs/DEPLOY.md](docs/DEPLOY.md)** — environments, variables, provider webhooks, release flow, backups and observability.

- `Dockerfile` builds a non-root image; `docker-compose.yml` runs Postgres (pgvector) + `api` + `worker`.
- `deploy/k8s` has Kubernetes manifests (migration Job, API, workers, nightly backup CronJob) with staging and production overlays; `.github/workflows/release.yml` publishes images to GHCR and deploys `main` to staging and `v*` tags to production.
- Migrations run on boot (`MIGRATE_ON_START=true`) or as a release step (`npm run db:migrate`). Generate new ones with `npm run db:generate` after editing `src/db/schema.ts`; CI checks they are in sync.
- Scale the API horizontally (SSE fan-out uses Postgres `LISTEN/NOTIFY`); scale workers by replicas and `JOBS_CONCURRENCY`. Graceful shutdown drains in-flight jobs; long workflows resume from the queue.
- Health: `/healthz` (liveness), `/readyz` (database). Metrics: `/metrics` (with `METRICS_TOKEN`). Traces: `OTEL_EXPORTER_OTLP_ENDPOINT`. Errors: `SENTRY_DSN`.
- Backups: `scripts/backup.sh` / `scripts/restore.sh`.

## What's next

- Connector accounts and provider keys per deployment (each app's credentials are added by your team in Integrations; the drivers are in place).
- More voice providers (Exotel, Plivo) behind the `VoiceProvider` interface in `src/channels/voice.ts`; Bedrock / Vertex model providers in `src/runtime/model.ts`.
- SAML single logout; interactive MCP OAuth (servers take a bearer token today).
- Third-party audits (SOC 2, ISO 27001) and a HIPAA BAA programme before selling regulated-data mode to US healthcare.

### GitHub review queue

In Integrations, connect GitHub with a fine-grained token scoped to the repositories Medha should read. Grant **Pull requests** read permission. Ask Medha to list the review queue for an owner and repository, or select `github.pulls.review_queue` in a tool step. The action returns links, draft status and requested reviewers and teams for up to 30 open pull requests per page. Use the optional `page` input for subsequent pages.
