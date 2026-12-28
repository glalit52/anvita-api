# Medha by Anvita — Security, privacy and compliance

This guide describes Medha’s application controls. Teams can review their workspace configuration in **Settings → Security** and use the controls below when assessing a particular deployment. Formal audit evidence and contractual commitments for that deployment require separate verification.

## Data isolation

- Every tenant query is scoped by `workspace_id`; as a second line, Postgres **row-level security**
  runs each request as the restricted `anvita_tenant` role with the workspace set, so even an
  unfiltered query can only see that workspace. A test fails if a new table lacks a policy.
- Platform tables (staff, the platform audit log, announcements) aren't visible to the tenant role.
- Connection credentials, MCP tokens and bring-your-own model keys are encrypted with AES-256-GCM
  and never returned by the API or shown to a model.

## Identity and access

- Passwords use scrypt. Access tokens last 15 minutes. Refresh tokens rotate on every use, and
  reusing one revokes every session.
- 2-step verification (TOTP plus recovery codes), SAML SSO, SCIM provisioning, domain capture.
- Workspace policies: require 2-step, IP allowlists (IPv4/IPv6 CIDR), maximum session length.
- Five roles (owner > admin > builder > member > viewer). API keys are scoped and stored hashed.

## What agents can do

- Every tool call passes one gateway: connection check → workspace policy (deny / approve / allow)
  → execution → logging. Policy enforcement doesn't depend on the model.
- With no matching policy, external and destructive actions need a person's approval. Approvers
  can edit the payload before it goes out.
- Tool output is wrapped as untrusted data (prompt-injection defence).
- Code runs in a network-less sandbox with CPU, memory and time limits.
- **Spend limits**: a monthly credit cap refuses new work and stops running tasks; a per-task
  limit stops a single runaway run.

## Regulated-data mode (healthcare and similar)

Set in Settings → Security (`compliance.mode` = `healthcare` or `regulated`). The Healthcare pack
turns it on. While it's on:

| Control | Behaviour |
|---|---|
| PII redaction | Always on: Aadhaar, PAN, phone, card and bank numbers are masked in run logs and the audit log; can't be switched off. |
| Outbound actions | Everything that leaves Medha (email, messages, calendar invites, tickets in other systems…) waits for an admin's approval, even when a policy would allow it. |
| Web search | Off, so prompts that may hold patient data aren't sent to a search engine (re-enable with `compliance.allowWeb`). |
| Healthcare employees | Draft and route only: no diagnosis, no prescribing, emergencies escalated to people. PHI-redaction, ICD-10 and claim-checklist tools are rule-based and run inside Medha. |
| Posture report | `GET /v1/workspace/compliance` (and the Security page) lists which recommended controls are on: 2-step, SSO, retention, session limit, IP allowlist. |

Customers remain responsible for their own legal basis for processing, signing a BAA/DPA where
their law requires one, and deciding which data they bring into Medha.

## Retention and deletion

- Per-workspace retention deletes conversation content after N days (the audit log is kept).
- A workspace closed by Anvita is locked at once and permanently deleted after 30 days.
- DPDP data-principal requests can be run with the Privacy Requests AI Employee.

## Audit

- The workspace audit log is append-only and hash-chained (`GET /v1/audit/verify` checks it) and
  exports to CSV.
- Platform staff actions go to a separate platform audit log. Support access to a workspace
  needs the owner's approval (unless the workspace gives standing consent, or refuses access
  entirely), is read-only and time-boxed, and is recorded in **both** logs.

## Platform operations

- Staff consoles need 2-step verification or SSO; roles are super admin, support and billing.
- Health, metrics, traces (OpenTelemetry) and error reporting (Sentry); nightly encrypted backups
  with a tested restore script (see [DEPLOY.md](DEPLOY.md)).
- Confirm the actual database, storage and backup regions with the deployment operator.

## Reporting a vulnerability

Email security@anvita.ai (set this up before launch). Please give us 90 days before public disclosure.
