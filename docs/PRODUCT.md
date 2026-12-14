# Sakha by Anvita

Sakha is a workspace for turning recurring business requests into AI-assisted workflows. A team describes the task, connects the business accounts it needs, decides which actions require review, and follows each execution in Worker Studio. Teams can start from the web app. Configured Slack and Microsoft Teams installations also let people work from their conversations.

## The problem Sakha solves

Consider a support lead who reviews escalations every morning. Each ticket requires someone to read the conversation, look up an internal policy, draft a response, and find the person authorized to send it. The same information gets copied across tools, and the next shift has to piece together what happened.

In Sakha, the team can define those steps once. A worker retrieves the information its accounts can access, prepares a draft, and waits at the configured approval step. The reviewer makes the decision. The run records which steps finished, which are waiting, and where a failure occurred. The original ticketing system remains the place to confirm that the customer-facing update actually arrived.

## Who uses it

| Person | Their work in Sakha |
| --- | --- |
| Team member | Ask a question, request a report, follow a result in chat, or start an existing worker. |
| Workflow owner | Choose a template or blank workflow, define steps and trigger inputs, select tools, test and publish a version. |
| Reviewer or operations lead | Review proposed actions, inspect blocked runs, handle escalations and share a run summary during handover. |
| Workspace administrator | Configure accounts, roles, policies, identity settings and communication channels. |
| Deployment operator | Run the API, background worker and database. Supply public origins, provider configuration and operational monitoring. |

## How the pieces fit

A **workspace** groups a team’s members, connections, workers and knowledge. A **connection** grants access to a provider account with specific permissions. A **worker** is a reusable workflow. A **run** is one execution with its own ID and status. An **approval** is a decision about a proposed action. A **trace** records how a run moved through its steps.

1. **Start with a request.** Use chat for a one-off task. For repeated work, open Workers and use a template, an editable description, or a blank workflow.
2. **Define the inputs and outcome.** Specify the trigger, source records, allowed tools, review points and destination. Add knowledge when a step needs internal guidance.
3. **Connect and test.** Authenticate the provider accounts, check their permissions and test the workflow with a recognizable record. Check both the trace and the result at the destination.
4. **Publish and operate.** Publish the tested version and enable the intended trigger. Use Runs to inspect execution, Approvals for pending decisions and Inbox for handoffs. Add evaluation cases for behavior the team wants to preserve.

## Representative use cases

These are workflow designs a team can configure. An enabled trigger, connected accounts and an authorized reviewer determine which steps can execute.

| Team and problem | Example workflow | What a person verifies |
| --- | --- | --- |
| Support handles the same policy questions repeatedly | Start with a Zendesk ticket, search internal knowledge, draft a reply and route it for review. | The draft uses current policy and the approved reply lands on the correct ticket. |
| IT loses ownership of access requests in chat | Collect the request in Slack or Teams, look up the access policy and route the decision to an owner. | The requester, resource and decision are recorded. Provisioning requires a separately configured action and suitable permissions. |
| Sales spends time preparing the same follow-up | Read a HubSpot contact, collect account context and prepare an email for its owner. | The contact and recipient are correct before sending. |
| Engineering leads manually compile review queues | Use the GitHub review-queue action to list open pull requests, draft status and requested reviewers for an owned repository. | Pull request links match GitHub. Fetch subsequent pages when the queue exceeds 30 items. |
| Finance repeatedly reviews invoices across systems | Extract invoice fields, check exceptions and route a proposed accounting entry to a reviewer. | Supplier, currency, amount and destination ledger match the source before posting. |
| Operations managers need a repeatable internal report | Schedule a worker to read connected data, summarize exceptions and send a report to a configured destination. | The reporting period and totals match the source, and delivery reached the intended channel. |

## A first pilot with a clear success condition

Give an engineering lead a review queue for one repository. Connect GitHub with a fine-grained token scoped to that repository and grant pull-request read permission. In chat, ask Sakha to list open pull requests for the owner and repository, including requested reviewers. Compare a returned PR number, link and reviewer with GitHub. An empty repository should return an empty queue.

To make the task repeatable, put the GitHub review-queue action in a worker, set the repository inputs and run it manually. Inspect the run in Studio. Add a schedule and a Slack or Teams delivery step once the team has confirmed the result and destination. Useful pilot measures include time spent preparing the report, failed deliveries and how often a person corrects the result.

## Channels and integrations

| Surface | What it enables | Setup dependency |
| --- | --- | --- |
| Web workspace | Build and test workers, manage accounts, review approvals and inspect runs. | Reachable frontend, API, database and job runner. AI tasks also need funded model access. |
| Slack | DMs, mentions, threaded replies and approval buttons for eligible approvers. | Installed Slack app, signed events, reachable callback and interactivity URLs. |
| Microsoft Teams | Conversations with a bot. Workers can also list channels and send messages through Microsoft Graph. | The bot endpoint and Teams app installation handle conversation delivery. A separate Graph connection authorizes Graph actions. Use Sakha’s Approvals view for reviews. |
| Business applications | Workers call registered actions using their connected accounts. Internal services can expose actions through OpenAPI or MCP. | Provider credentials, granted scopes and supported actions for that specific workflow. |

## What deployment and ownership require

The setup guide covers database migrations, model access, provider keys, public HTTPS endpoints and the first live run. Workspace owners connect their own accounts. A deployment operator configures server-side OAuth and webhook secrets. Credentials belong in backend configuration or the authenticated connection form.

A local run or passing automated test establishes only the paths it exercised. Before enabling a workflow for a team, verify it in that team’s provider tenant. For workflows with writes, check approval, rejection and the actual destination record. If a later step fails, inspect completed steps before attempting the job again.

## Further reading

- [Install Sakha, configure channels and investigate runs](SETUP.md)
- [API and runtime architecture](../README.md)
- [Deployment and operations](DEPLOY.md)
- [Security controls and trust documentation](TRUST.md)
