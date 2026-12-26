import { and, eq, inArray, sql } from "drizzle-orm";
import { cronFromTrigger, workerFromTemplate } from "../catalog/factory.js";
import { templateById } from "../catalog/index.js";
import { db } from "../db/client.js";
import { kbDocuments, knowledgeBases, policies, workers, workspaces } from "../db/schema.js";
import { AppError, badRequest } from "../lib/errors.js";
import { newId, randomString } from "../lib/ids.js";
import { audit } from "./audit.js";
import { ingestDocument } from "./knowledge.js";
import { currentPlan, usage } from "./plans.js";
import { workflowTemplateById } from "../workflow/templates.js";

/**
 * Department packs (the marketplace): one click installs a department's AI Employees as draft
 * Workers, the knowledge bases they search (with starter documents to edit) and guardrail
 * policies. Uninstalling removes what was never used: unpublished Workers, empty starter
 * knowledge and the pack's policies. Published Workers stay.
 */

interface PackKb { name: string; description: string; starter?: { title: string; content: string } }
interface PackPolicy { name: string; appliesTo: string; condition: string; effect: "allow" | "approve" | "deny"; approvers: string | null; priority: number }
export interface DepartmentPack { id: string; name: string; emoji: string; description: string; templates: string[]; knowledge: PackKb[]; policies: PackPolicy[]; settings?: Record<string, string | number | boolean>; notes?: string }

const STARTER_NOTE = "Starter document from the Medha pack — replace it with your company's own version.";

export const DEPARTMENT_PACKS: DepartmentPack[] = [
  {
    id: "finance",
    name: "Finance & Accounting",
    emoji: "📒",
    description: "Accounts payable, bank reconciliation, receivables, month-end close, expense audit and vendor onboarding.",
    templates: ["ae-ap-clerk", "ae-bank-recon", "ae-cash-forecast", "ae-month-close", "ae-expense-audit", "ae-vendor-kyc", "tpl-collections"],
    knowledge: [
      {
        name: "Finance SOPs",
        description: "Close checklist, expense and procurement policies",
        starter: {
          title: "Finance SOPs (starter)",
          content: `${STARTER_NOTE}

# Month-end close checklist
1. Bank reconciliations for every account (day 2).
2. Accruals for unbilled expenses; reverse last month's accruals.
3. Prepaid expenses amortised; fixed asset additions capitalised; depreciation posted.
4. GST: purchase register reconciled with GSTR-2B; output tax matched with GSTR-1.
5. TDS payable reconciled with the challans deposited by the 7th.
6. Intercompany balances confirmed; receivables and payables ageing reviewed.
7. Flux analysis of P&L lines moving more than 10% month on month; sign-off by the finance head.

# Travel & expense policy
- Hotels: up to ₹6,000/night in metro cities, ₹4,000 elsewhere. Meals: ₹1,500/day.
- A GST invoice in the company's name is required for any expense above ₹2,000.
- Not reimbursable: alcohol, fines, personal items, family travel.
- Claims must be filed within 30 days with receipts.

# Procurement policy
- Up to ₹50,000: manager approval. ₹50,000 to ₹5 lakh: finance approval and 2 quotes. Above ₹5 lakh: owner approval and 3 quotes.
- Prefer vendors already in the vendor master; new vendors go through KYC (GSTIN, PAN, cancelled cheque).`,
        },
      },
    ],
    policies: [{ name: "Payment links above ₹1 lakh", appliesTo: "razorpay.payment_links.create", condition: "amount > 100000", effect: "approve", approvers: "Group: Finance", priority: 25 }],
  },
  {
    id: "tax",
    name: "India Tax (GST, TDS, ITR)",
    emoji: "🏛️",
    description: "GSTR-2B reconciliation, TDS computation and challans, the statutory calendar and ITR preparation — with rule-based calculations.",
    templates: ["ae-gstr2b-recon", "ae-tds-officer", "ae-compliance-calendar", "ae-itr-prep", "tpl-gst"],
    knowledge: [],
    policies: [],
    notes: "Rates follow the Finance Act 2025. Filing on the GST and income tax portals goes through your GSP or CA after approval.",
  },
  {
    id: "audit",
    name: "Internal Audit",
    emoji: "🔎",
    description: "Journal entry testing with Benford analysis, statistical sampling for controls testing and vendor master reviews.",
    templates: ["ae-je-audit", "ae-controls-testing", "ae-vendor-master-audit"],
    knowledge: [
      {
        name: "Risk & control matrix",
        description: "Controls, owners and test attributes (IFC / SOX)",
        starter: {
          title: "Risk & control matrix (starter)",
          content: `${STARTER_NOTE}

| Control | Risk | Owner | Frequency | Test attributes |
|---|---|---|---|---|
| P2P-01 Three-way match before payment | Paying for goods not received | AP lead | Per transaction | PO, GRN and invoice agree within 2% |
| P2P-02 Vendor master changes approved | Fictitious vendors / bank change fraud | Finance head | Per change | Change ticket, second approver, call-back on bank changes |
| R2R-01 Manual journals approved | Misstatement | Financial controller | Monthly | Preparer ≠ approver, supporting document |
| ITGC-01 Quarterly access review | Unauthorised access | IT head | Quarterly | Leavers removed, admin list approved |
| HR-01 Payroll changes approved | Ghost employees | HR head | Monthly | New joiners matched to offer letters |`,
        },
      },
    ],
    policies: [],
  },
  {
    id: "compliance",
    name: "Risk & Compliance",
    emoji: "⚖️",
    description: "DPDP privacy requests, policy attestations, regulatory change monitoring and third-party risk assessments.",
    templates: ["ae-privacy-requests", "ae-policy-attestation", "ae-regulatory-watch", "ae-vendor-risk"],
    knowledge: [
      {
        name: "Security policies",
        description: "Information security policies, vendor requirements and the incident runbook",
        starter: {
          title: "Information security baseline (starter)",
          content: `${STARTER_NOTE}

# Vendor security requirements
- SOC 2 Type II or ISO 27001 for vendors processing personal or confidential data.
- Encryption in transit (TLS 1.2+) and at rest (AES-256). SSO and MFA for admin access.
- Personal data of Indian users stored in India unless a DPDP-compliant transfer applies.
- Breach notification to us within 24 hours; right to audit; data deleted within 30 days of exit.

# Incident response runbook
- SEV1: customer data exposed or production down — page the CISO and CTO now, war room within 15 minutes.
- SEV2: confirmed compromise of one system or account — contain within 1 hour.
- SEV3: suspicious activity, no confirmed impact. SEV4: policy violation.
- Report to CERT-In within 6 hours for reportable incidents (CERT-In directions, April 2022).
- Preserve logs for 180 days. Notify affected data principals and the Data Protection Board as the DPDP rules require.`,
        },
      },
    ],
    policies: [],
  },
  {
    id: "security",
    name: "Cyber Security",
    emoji: "🛡️",
    description: "Vulnerability triage with CVSS 3.1, phishing response, quarterly access reviews, security questionnaires and incident coordination.",
    templates: ["ae-vuln-triage", "ae-phishing-response", "ae-access-review", "ae-security-questionnaire", "ae-incident-commander"],
    knowledge: [{ name: "Security policies", description: "Information security policies, vendor requirements and the incident runbook" }],
    policies: [{ name: "Identity changes by Workers", appliesTo: "okta.*", condition: "actor == worker", effect: "approve", approvers: "Admin", priority: 15 }],
  },
  {
    id: "hr",
    name: "HR & People",
    emoji: "🧑‍🤝‍🧑",
    description: "Onboarding, offboarding, payroll pre-checks (PF, ESI, PT), the HR helpdesk, recruiting screens and interview scheduling.",
    templates: ["tpl-onboard", "ae-offboarding", "ae-payroll-precheck", "ae-hr-helpdesk", "tpl-recruit", "ae-interview-scheduler"],
    knowledge: [
      {
        name: "HR policies",
        description: "Leave, attendance, conduct and benefits policies",
        starter: {
          title: "HR policies (starter)",
          content: `${STARTER_NOTE}

# Leave policy
- Earned leave: 18 days a year, accrued monthly, up to 45 days carried forward. Casual leave: 8 days. Sick leave: 8 days (certificate needed beyond 2 days).
- Maternity leave: 26 weeks (Maternity Benefit Act). Paternity leave: 10 days.
- Apply in the HRMS at least 7 days ahead for planned leave.

# Working hours and attendance
- 40 hours a week; core hours 11:00–17:00 IST. Hybrid: 3 days in office.

# Grievances and POSH
- Harassment complaints go to the Internal Committee (POSH Act) — confidential, no retaliation.
- Grievances can be raised with HR or anonymously through the ethics line.`,
        },
      },
    ],
    policies: [],
  },
  {
    id: "sales",
    name: "Sales",
    emoji: "🤝",
    description: "Lead research and outreach, deal desk approvals, call notes to CRM, CRM hygiene, pipeline reviews and renewals.",
    templates: ["tpl-sdr", "ae-deal-desk", "ae-call-to-crm", "ae-crm-hygiene", "tpl-pipeline", "ae-renewals", "tpl-rfp"],
    knowledge: [
      {
        name: "Sales playbook",
        description: "Pricing, discount approvals and qualification",
        starter: {
          title: "Sales playbook (starter)",
          content: `${STARTER_NOTE}

# Discount approvals
- Up to 10%: rep. 10–20%: sales manager. Above 20% or multi-year price locks: VP Sales.
- Standard payment terms: annual upfront; quarterly needs manager approval; net 60+ needs finance.

# Qualification (MEDDICC)
Metrics, Economic buyer, Decision criteria, Decision process, Identified pain, Champion, Competition — every deal past stage 2 needs all seven filled in.`,
        },
      },
    ],
    policies: [],
  },
  {
    id: "marketing",
    name: "Marketing",
    emoji: "📣",
    description: "Cross-channel performance analysis, on-brand content, SEO briefs, competitor watch and ad spend guardrails.",
    templates: ["ae-marketing-analyst", "ae-content-studio", "ae-seo-brief", "ae-competitor-watch", "tpl-ads-guard", "tpl-report"],
    knowledge: [
      {
        name: "Brand & messaging",
        description: "Voice, messaging pillars and claims rules",
        starter: {
          title: "Brand guidelines (starter)",
          content: `${STARTER_NOTE}

# Voice
Clear, warm and confident. Short sentences. No jargon or hype words ("revolutionary", "best-in-class").

# Claims
- Never promise outcomes we can't prove; numbers need a source.
- No health, financial-return or comparative claims without legal review (ASCI code).

# Messaging pillars
1. Saves time on repetitive work. 2. Safe by design — people approve what matters. 3. Built for Indian businesses.`,
        },
      },
    ],
    policies: [],
  },
  {
    id: "healthcare",
    name: "Healthcare Administration",
    emoji: "🏥",
    description: "Patient appointments on WhatsApp with emergency routing, insurance pre-auth and claims, coding review and discharge summary drafts — administration only, clinician sign-off built in.",
    templates: ["ae-patient-appointments", "ae-insurance-preauth", "ae-medical-coding", "ae-discharge-drafter"],
    knowledge: [
      {
        name: "Hospital FAQs",
        description: "Timings, locations, documents and billing for patients",
        starter: {
          title: "Patient FAQs (starter)",
          content: `${STARTER_NOTE}

- OPD hours: Monday–Saturday 9:00–17:00. Emergency: 24×7 — call 108 or come to the emergency entrance.
- Bring a photo ID, previous prescriptions and reports, and your insurance card for cashless treatment.
- Reports are released on the patient portal; collect physical copies at the front desk with an ID.
- Billing queries: billing desk, ground floor, 9:00–19:00.`,
        },
      },
      { name: "Clinical documentation", description: "Discharge summary format and documentation standards" },
    ],
    policies: [{ name: "Patient messages by Workers", appliesTo: "whatsapp.send_template, gmail.send", condition: "actor == worker", effect: "approve", approvers: "Admin", priority: 12 }],
    settings: { "security.piiRedaction": true, "compliance.mode": "healthcare" },
    notes: "Turns on PII redaction and healthcare mode for the workspace (patient identifiers masked in logs, stricter approvals).",
  },
  {
    id: "legal-ops",
    name: "Legal & Procurement",
    emoji: "📜",
    description: "Contract review against your playbook and purchase request approvals by amount.",
    templates: ["ae-contract-review", "ae-purchase-requests"],
    knowledge: [
      {
        name: "Legal playbook",
        description: "Standard positions for contract negotiation",
        starter: {
          title: "Contract playbook (starter)",
          content: `${STARTER_NOTE}

- Limitation of liability: capped at 12 months' fees; no cap for confidentiality, data protection and IP indemnity.
- Indemnity: mutual, limited to third-party IP and data breach claims.
- Termination: 30 days for convenience; immediate for material breach uncured in 30 days.
- Governing law: India; courts or arbitration seated in Bengaluru (Arbitration and Conciliation Act, 1996).
- Data protection: a DPDP-compliant data processing clause for any personal data.
- Stamp duty paid by the party executing in its state.`,
        },
      },
      { name: "Finance SOPs", description: "Close checklist, expense and procurement policies" },
    ],
    policies: [],
  },
  {
    id: "support-it",
    name: "Customer Support & IT",
    emoji: "🎧",
    description: "Customer support with refunds and handoff, ticket triage, and the IT helpdesk for password resets and access.",
    templates: ["tpl-support", "tpl-triage", "tpl-it"],
    knowledge: [{ name: "Help center & policies", description: "Customer-facing help articles and return policy" }],
    policies: [],
  },
  {
    id: "leadership",
    name: "Leadership",
    emoji: "☀️",
    description: "A founder's morning briefing, the weekly business report and team standups.",
    templates: ["ae-morning-briefing", "tpl-report", "tpl-standup"],
    knowledge: [],
    policies: [],
  },
];

export const packById = Object.fromEntries(DEPARTMENT_PACKS.map((p) => [p.id, p])) as Record<string, DepartmentPack>;

export async function listPacks(workspaceId: string) {
  const [ws] = await db.select({ installed: workspaces.installedPacks }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const installed = new Set(ws?.installed ?? []);
  return DEPARTMENT_PACKS.map((p) => ({
    id: p.id,
    name: p.name,
    emoji: p.emoji,
    description: p.description,
    notes: p.notes ?? null,
    installed: installed.has(p.id),
    employees: p.templates.map((t) => templateById[t]).filter(Boolean).map((t) => ({ id: t.id, name: t.name, emoji: t.emoji, color: t.color, description: t.description, apps: t.apps, interaction: t.interaction })),
    knowledge: p.knowledge.map((k) => k.name),
    policies: p.policies.map((x) => x.name),
  }));
}

export async function installPack(workspaceId: string, packId: string, actor: { userId: string | null; name: string }) {
  const pack = packById[packId];
  if (!pack) throw badRequest("Unknown pack");
  const existing = await db.select({ templateId: workers.templateId }).from(workers).where(and(eq(workers.workspaceId, workspaceId), inArray(workers.templateId, pack.templates)));
  const have = new Set(existing.map((w) => w.templateId));
  const toCreate = pack.templates.filter((t) => !have.has(t) && templateById[t]);

  // Plan limits: install the whole pack or nothing.
  const plan = await currentPlan(workspaceId);
  if (plan.limits.workers !== null) {
    const used = (await usage(workspaceId)).workers;
    if (used + toCreate.length > plan.limits.workers) throw new AppError(402, "plan_limit", `${pack.name} adds ${toCreate.length} Workers, but your ${plan.name} plan allows ${plan.limits.workers} (${used} used) — upgrade or remove some Workers first`, { limit: "workers", max: plan.limits.workers, plan: plan.id });
  }

  const created = { workers: 0, knowledge: 0, documents: 0, policies: 0 };
  const starterDocs: { kbId: string; title: string; content: string }[] = [];
  await db.transaction(async (tx) => {
    for (const tid of toCreate) {
      const base = workerFromTemplate(templateById[tid], actor.name) as ReturnType<typeof workerFromTemplate> & { instructions?: string };
      const wf = workflowTemplateById[tid];
      await tx.insert(workers).values({
        id: newId("wrk"),
        workspaceId,
        name: base.name,
        description: base.description,
        instructions: wf?.instructions ?? base.instructions ?? "",
        emoji: base.emoji,
        color: base.color,
        interaction: base.interaction,
        channels: base.channels,
        status: "draft",
        version: 0,
        ownerId: actor.userId,
        ownerName: actor.name,
        apps: base.apps,
        trigger: base.trigger,
        schedule: cronFromTrigger(base),
        createdFrom: "template",
        templateId: tid,
        pinned: false,
        nodes: base.nodes,
        edges: base.edges,
        webhookSecret: `whsec_${randomString(32)}`,
      });
      created.workers++;
    }
    const kbs = await tx.select({ id: knowledgeBases.id, name: knowledgeBases.name }).from(knowledgeBases).where(eq(knowledgeBases.workspaceId, workspaceId));
    for (const k of pack.knowledge) {
      if (kbs.some((x) => x.name.toLowerCase() === k.name.toLowerCase())) continue;
      const [row] = await tx.insert(knowledgeBases).values({ id: newId("kb"), workspaceId, name: k.name, description: k.description, usedBy: [pack.name] }).returning();
      kbs.push({ id: row.id, name: row.name });
      created.knowledge++;
      if (k.starter) starterDocs.push({ kbId: row.id, ...k.starter });
    }
    const pols = await tx.select({ name: policies.name }).from(policies).where(eq(policies.workspaceId, workspaceId));
    for (const p of pack.policies) {
      if (pols.some((x) => x.name === p.name)) continue;
      await tx.insert(policies).values({ id: newId("pol"), workspaceId, ...p });
      created.policies++;
    }
    if (pack.settings) {
      const [ws] = await tx.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId));
      await tx.update(workspaces).set({ settings: { ...(ws?.settings ?? {}), ...pack.settings } }).where(eq(workspaces.id, workspaceId));
    }
    await tx.update(workspaces).set({ installedPacks: sql`array_append(array_remove(${workspaces.installedPacks}, ${pack.id}), ${pack.id})` }).where(eq(workspaces.id, workspaceId));
  });
  for (const d of starterDocs) {
    await ingestDocument({ workspaceId, kbId: d.kbId, title: d.title, content: d.content, mime: "text/markdown" });
    created.documents++;
  }
  if (pack.settings) {
    const { forgetPolicy } = await import("./security.js");
    forgetPolicy(workspaceId);
  }
  await audit({ workspaceId, actor: actor.name, actorId: actor.userId, action: "pack.installed", target: `${pack.name} · ${created.workers} Workers, ${created.knowledge} knowledge bases, ${created.policies} policies` });
  return { pack: pack.id, ...created };
}

export async function uninstallPack(workspaceId: string, packId: string, actor: { userId: string | null; name: string }) {
  const pack = packById[packId];
  if (!pack) throw badRequest("Unknown pack");
  const removed = { workers: 0, knowledge: 0, policies: 0 };
  let kept = 0;
  await db.transaction(async (tx) => {
    // Drafts never published are removed; anything published (or edited into a newer version) stays.
    const rows = await tx.select({ id: workers.id, status: workers.status, version: workers.version }).from(workers).where(and(eq(workers.workspaceId, workspaceId), inArray(workers.templateId, pack.templates)));
    const drafts = rows.filter((w) => w.status === "draft" && w.version === 0).map((w) => w.id);
    kept = rows.length - drafts.length;
    if (drafts.length) removed.workers = (await tx.delete(workers).where(inArray(workers.id, drafts)).returning({ id: workers.id })).length;
    const otherPacks = DEPARTMENT_PACKS.filter((p) => p.id !== pack.id);
    const [ws] = await tx.select({ installed: workspaces.installedPacks }).from(workspaces).where(eq(workspaces.id, workspaceId));
    const stillNeeded = new Set(otherPacks.filter((p) => ws?.installed.includes(p.id)).flatMap((p) => p.knowledge.map((k) => k.name.toLowerCase())));
    for (const k of pack.knowledge) {
      if (stillNeeded.has(k.name.toLowerCase())) continue;
      const [kb] = await tx.select().from(knowledgeBases).where(and(eq(knowledgeBases.workspaceId, workspaceId), eq(knowledgeBases.name, k.name)));
      if (!kb) continue;
      const docs = await tx.select({ title: kbDocuments.title }).from(kbDocuments).where(eq(kbDocuments.kbId, kb.id));
      // Only knowledge the pack created and nobody added to.
      if (docs.every((d) => d.title === k.starter?.title)) {
        await tx.delete(knowledgeBases).where(eq(knowledgeBases.id, kb.id));
        removed.knowledge++;
      }
    }
    if (pack.policies.length) removed.policies = (await tx.delete(policies).where(and(eq(policies.workspaceId, workspaceId), inArray(policies.name, pack.policies.map((p) => p.name)))).returning({ id: policies.id })).length;
    await tx.update(workspaces).set({ installedPacks: sql`array_remove(${workspaces.installedPacks}, ${pack.id})` }).where(eq(workspaces.id, workspaceId));
  });
  await audit({ workspaceId, actor: actor.name, actorId: actor.userId, action: "pack.uninstalled", target: `${pack.name} · removed ${removed.workers} draft Workers, kept ${kept} in use` });
  return { pack: pack.id, ...removed, keptWorkers: kept };
}
