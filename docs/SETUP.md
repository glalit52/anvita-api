# Start Medha and verify the first workspace

Use the TypeScript backend in this checkout and the Next.js app in the sibling anvita-ai-workers-frontend/apps/web directory. Install Node 22+, npm and Docker with Compose, or supply an existing PostgreSQL 16 database with pgvector support. Use a fresh database for a new installation.

For product scope, roles and example workflows, read the [Medha product guide](PRODUCT.md).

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

From the checkout containing both repositories, install dependencies and apply migrations on first setup:

```sh
(cd anvita-ai-workers && docker compose up -d postgres && npm ci && npm run db:migrate)
(cd anvita-ai-workers-frontend/apps/web && npm ci)
```

Run `./start.sh` from that checkout. It starts the frontend, API and job runner together. Check `http://localhost:4000/readyz` and open `http://localhost:3000`. Ctrl+C stops the application processes.

For code execution, build the sandbox image with `docker build -t anvita-sandbox:latest sandbox` from the backend directory and give the worker access to the Docker runtime. For separate API and worker services see [deployment](DEPLOY.md).

## Complete the first live run

1. Open http://localhost:3000/login?mode=signup. Create an owner and workspace. Sign out and sign back in to verify persistence.
2. In Integrations, select the app your task needs. The setup guide lists its required fields, provider permissions and console link. For OAuth, register the exact callback `<PUBLIC_URL>/v1/oauth/callback`, set the provider client ID and secret listed in .env.example on the server and restart. For a token-based connector, enter the token and requested account fields in the workspace. Run the connection test and check the returned account and health.
3. For a read-only check, connect GitHub with access to a repository containing a known issue. Ask Medha to find that issue using its repository and title. Compare the returned issue number and URL with GitHub. Check the connector step and final status in the run. A newly connected but empty repository can legitimately return zero matches.
4. Save the successful task as a Worker, review its trigger and allowed actions, run it manually, and inspect its trace. For approval testing use a dedicated provider account and an approval policy on a write action. Reject the request and verify the provider stayed unchanged. Approve a separate authorized request and verify both the provider record and audit event.
5. If a run stays queued, check that the worker is running against the same database. For waiting_auth, reconnect the named app. For waiting_approval, open Approvals as an authorized approver. If the UI cannot load the workspace, check /readyz, the API origin, CORS and the browser request status.

## Investigate a worker run

Open **Workers → select a worker → Runs**. The list refreshes about every 15 seconds and shows up to the latest 100 runs matching the selected filter. **Refresh** requests the latest results immediately. Each lookup is scoped to the selected worker ID, including when two workers have the same display name.

| If the run shows | What to do |
| --- | --- |
| Needs approval | Open the run ID, choose **Review approvals**, and inspect the pending action in the workspace queue. An authorized approver can approve or reject it. |
| Needs connection | Open the run ID and choose **Manage connections**. Identify the app from the trace, connect the correct account, and test the connection. |
| Failed | Read the recorded error and step statuses. Check which external writes already completed before starting another run. |
| Queued or running | Follow its trace and check the job runner and database if progress stops. |
| Cancelled | Inspect the completed steps to see how far execution progressed. |

**Download run summary** saves a JSON file with the worker ID, run ID, recorded version, trigger, status and step titles and statuses. Use the summary to identify the execution when handing an issue to a teammate. Detailed step output remains available in the run drawer.

## Install Slack and Microsoft Teams

Use an externally reachable HTTPS API origin for inbound messages and a reachable web origin for sign-in and approval links. Configure a working model key on the backend or in the workspace before testing assistant replies.

### Slack

1. In the Slack app configuration, register the OAuth callback `<PUBLIC_URL>/v1/oauth/callback` if using OAuth. Set `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` on the backend. A workspace can alternatively connect with an installed bot token through Integrations.
2. Set `SLACK_SIGNING_SECRET` on the backend for incoming events and interactive actions. Restart the API and worker after changing environment variables.
3. Enable Event Subscriptions at `<PUBLIC_URL>/v1/hooks/slack/events` and subscribe to the bot events `app_mention` and `message.im`. Enable Interactivity at `<PUBLIC_URL>/v1/hooks/slack/interactive`. Configure the permissions shown in Medha’s Slack setup guide, enable messaging on the app’s Messages tab for DMs, and reinstall the app after scope changes. [Slack HTTP event setup](https://docs.slack.dev/apis/events-api/using-http-request-urls/)
4. Connect the installation under Integrations → Slack, invite the bot to a test channel and mention it. Verify its reply in the same thread and the corresponding run in Medha. Test a DM separately. For approval buttons, use a Slack identity whose email matches an authorized workspace approver.

### Microsoft Teams

1. For workers to list channels and post through Microsoft Graph, configure `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`, register the OAuth callback above and connect Microsoft Teams in Integrations. Grant the requested delegated permissions in the target tenant.
2. For conversations with Medha inside Teams, register an Azure Bot with the Teams channel enabled. In Medha Settings → Channels create a Teams endpoint using its Microsoft app ID, client secret and tenant ID. Copy Medha’s generated messaging endpoint into the Azure Bot configuration. Install a Teams app referencing that bot ID with the personal and team scopes you intend to use. [Microsoft Teams platform documentation](https://learn.microsoft.com/en-us/microsoftteams/platform/)
3. Send a personal message and a channel mention. Verify that a reply arrives in each intended conversation and the run appears in the correct workspace. Test a Graph channel listing separately. Approve gated actions in Medha’s Approvals view.

For each additional connector you intend to ship, connect the target account and compare a read result with a known provider record. For a connector that writes, exercise an authorized test write and verify the result in the provider and Medha’s run history. Record which actions and tenant were tested.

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
