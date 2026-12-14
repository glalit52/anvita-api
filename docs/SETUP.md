# Start Anvita and verify the first workspace

Use the TypeScript backend in this checkout and the Next.js app in the sibling anvita-ai-workers-frontend/apps/web directory. Install Node 22+, npm and Docker with Compose, or supply an existing PostgreSQL 16 database with pgvector support. Use a fresh database for a new installation.

## Configure the backend

Copy .env.example to .env on first setup. Preserve the existing file and encryption key on upgrades.

| Setting | How to obtain it |
| --- | --- |
| DATABASE_URL | Use the PostgreSQL connection string for the database that the API and worker share. The example matches the local Compose service. |
| JWT_SECRET | Generate with `openssl rand -base64 48`. |
| ENCRYPTION_KEY | Generate separately with `openssl rand -base64 32`. Keep it stable and backed up to decrypt stored credentials. |
| ANTHROPIC_API_KEY | Create an API key in the [Anthropic Console](https://console.anthropic.com/settings/keys) with funded API access. Set it on the worker and API, or have a workspace owner enter their own key in Settings → Models. |
| MODEL_ACT, MODEL_PLAN, MODEL_FAST | Set model IDs enabled for that Anthropic account. Authentication errors, unavailable models and exhausted provider credit require correction at the provider. |
| PUBLIC_URL, WEB_URL, CORS_ORIGINS | Set the external API origin, web origin and allowed web origins respectively. Local defaults use ports 4000 and 3000. |
| NEXT_PUBLIC_API_URL | Frontend only. Set the public API origin in apps/web/.env.local before building for a separate host. |

Keep secrets in backend environment variables or the workspace credential form. Only the API origin belongs in browser configuration.

## Start both processes

From the backend directory:

```sh
docker compose up -d postgres
npm ci
npm run db:migrate
npm run dev
```

ROLE=all runs the HTTP service and job runner together. In a second terminal check connectivity and start the UI:

```sh
curl -f http://localhost:4000/readyz
cd ../anvita-ai-workers-frontend/apps/web
npm ci
npm run dev
```

For code execution, build the sandbox image with `docker build -t anvita-sandbox:latest sandbox` from the backend directory and give the worker access to the Docker runtime. For separate API and worker services see [deployment](DEPLOY.md).

## Complete the first live run

1. Open http://localhost:3000/login?mode=signup. Create an owner and workspace. Sign out and sign back in to verify persistence.
2. In Integrations, select the app your task needs. The setup guide lists its required fields, provider permissions and console link. For OAuth, register the exact callback `<PUBLIC_URL>/v1/oauth/callback`, set the provider client ID and secret listed in .env.example on the server and restart. For a token-based connector, enter the token and requested account fields in the workspace. Run the connection test and check the returned account and health.
3. For a read-only check, connect GitHub with access to a repository containing a known issue. Ask Anvita to find that issue using its repository and title. Compare the returned issue number and URL with GitHub. Check the connector step and final status in the run. A newly connected but empty repository can legitimately return zero matches.
4. Save the successful task as a Worker, review its trigger and allowed actions, run it manually, and inspect its trace. For approval testing use a dedicated provider account and an approval policy on a write action. Reject the request and verify the provider stayed unchanged. Approve a separate authorized request and verify both the provider record and audit event.
5. If a run stays queued, check that the worker is running against the same database. For waiting_auth, reconnect the named app. For waiting_approval, open Approvals as an authorized approver. If the UI cannot load the workspace, check /readyz, the API origin, CORS and the browser request status.

## Verify without connecting a provider

Upload a short text document containing a unique phrase under Knowledge. Search for the phrase and compare the returned passage with the file. Refresh the browser and repeat. This verifies workspace authentication, ingestion, PostgreSQL storage and retrieval independently of model billing. Keyword search works without an embeddings key. Semantic search additionally needs pgvector and a configured embeddings provider.

## Product references

The connected-account and approval flows follow the user journeys documented in [Viktor integrations](https://viktor.com/docs/connect-your-tools) and [Viktor approvals](https://viktor.com/docs/approvals). The workflow and evaluation model draws on the product patterns described in [Ema workflow engine](https://www.ema.ai/gwe-generative-workflow-engine) and [Ema evaluations](https://www.ema.ai/evals). Anvita implements these flows in its own API, job worker and database.

## Optional credentials

For the optional support form, set NEXT_PUBLIC_SUPPORT_EMAIL on the web build to your monitored support mailbox.

Email delivery uses RESEND_API_KEY and a verified EMAIL_FROM sender. Configure only the OAuth pairs for providers you enable (for example GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET for Google Workspace). Inbound messaging and billing webhooks also need their provider signing secrets and public HTTPS endpoints. See [.env.example](../.env.example) for supported settings and the provider-specific guides in Integrations. Apply the same secrets to each process that needs them.

Existing installations may contain seeded accounts, threads or old sample connections. Review ownership before deleting persisted workspace data. Reconnect old connections with actual provider credentials.

The web smoke suite also publishes a trigger → knowledge search → end Worker, starts a real job and checks the retrieved passage in its persisted trace. Run it against a disposable workspace database using the web README.

Authenticated source importers can POST appId, label, content and an optional url to /v1/knowledge-bases/{id}/sources. Registration indexes the supplied text. The importer must retrieve the original document and supply updated content when importing a new snapshot.
