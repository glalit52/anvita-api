import { e, tpl, type WorkflowTemplate } from "./template-kit.js";

/**
 * The AI Employee library: ready-to-run workflows by department. Calculations go through the
 * domain tools (tax, audit, payroll, CVSS…) so numbers are rule-based; anything that changes a
 * system or reaches outside the company goes through an approval step. Inputs that come from a
 * file or a portal (bank statement, GSTR-2B, questionnaires) arrive on the trigger payload,
 * from an upload, an email, a webhook or the API.
 */

const SONNET = "Balanced (Sonnet)";
const OPUS = "Precise (Opus)";
const HAIKU = "Fast (Haiku)";

// ─── Finance ───────────────────────────────────────────────────────────────────

const AP_CLERK = tpl(
  { id: "ae-ap-clerk", name: "Accounts Payable Clerk", description: "Reads vendor invoices, validates the GSTIN, computes TDS, posts the purchase voucher to Tally and routes large or unclear bills for approval.", emoji: "🧾", color: "#0C7A5A", category: "Finance", apps: ["tally", "slack"], interaction: "queue", popular: true },
  {
    trigger: "Invoice received (upload, email or API)",
    instructions: "You are an accounts payable clerk for an Indian company. Never post a bill whose GSTIN fails validation. Amounts are in INR.",
    nodes: [
      { id: "t1", kind: "trigger", title: "Invoice received", subtitle: "Upload · email · API", at: [1, 0], config: { triggerType: "queue", maxActiveMinutes: 20 } },
      { id: "a1", kind: "agent", title: "Extract invoice", subtitle: "Fields + TDS section", at: [1, 1], config: { model: OPUS, instructions: "Extract the invoice exactly as printed. Choose the TDS section for the service (194C contract work, 194J professional/technical, 194I rent, 194H commission, none for goods). Lower confidence when anything is unclear.", output: '{"vendor": "string", "gstin": "string?", "pan": "string?", "invoice_number": "string", "invoice_date": "string", "taxable_value": "number", "igst": "number?", "cgst": "number?", "sgst": "number?", "total": "number", "tds_section": "string?", "payee_type": "individual | company | other", "confidence": "number"}' } },
      { id: "v1", kind: "tool", title: "Validate GSTIN & PAN", subtitle: "tax.ids.validate", appId: "anvita", at: [1, 2], config: { action: "tax.ids.validate", "input.gstins": "{{ steps.a1.gstin ? [steps.a1.gstin] : [] }}", "input.pans": "{{ steps.a1.pan ? [steps.a1.pan] : [] }}" } },
      { id: "x1", kind: "tool", title: "Compute TDS", subtitle: "tax.tds.compute", appId: "anvita", at: [1, 3], config: { action: "tax.tds.compute", "input.payments": [{ section: "{{ steps.a1.tds_section ?? 'none' }}", amount: "{{ steps.a1.taxable_value }}", payeeType: "{{ steps.a1.payee_type }}", panAvailable: "{{ bool(steps.a1.pan ?? steps.a1.gstin) }}", payee: "{{ steps.a1.vendor }}" }] } },
      { id: "b1", kind: "branch", title: "Clean & small?", at: [1, 4], config: { rules: ["post: steps.a1.confidence >= 0.95 and steps.a1.total <= 200000 and (len(steps.v1.gstins) = 0 or steps.v1.gstins[0].valid)", "review: else"] } },
      { id: "ap1", kind: "approval", title: "Finance review", subtitle: "Finance · 24h", at: [2, 5], config: { approvers: "Group: Finance", timeout: "24h", preview: { Vendor: "{{ steps.a1.vendor }}", Invoice: "{{ steps.a1.invoice_number }}", Total: "{{ inr(steps.a1.total) }}", GSTIN: "{{ steps.a1.gstin ?? '—' }} {{ len(steps.v1.gstins) > 0 and not steps.v1.gstins[0].valid ? '⚠ invalid' : '' }}", TDS: "{{ inr(steps.x1.totalTds) }}", Confidence: "{{ round(steps.a1.confidence * 100) }}%" } } },
      { id: "p1", kind: "tool", title: "Post purchase voucher", subtitle: "tally.vouchers.create", appId: "tally", at: [1, 6], config: { action: "tally.vouchers.create", "input.voucher_type": "Purchase", "input.party": "{{ steps.a1.vendor }}", "input.reference": "{{ steps.a1.invoice_number }}", "input.date": "{{ steps.a1.invoice_date }}", "input.entries": [{ ledger: "{{ steps.a1.vendor }}", amount: "{{ steps.x1.totalTds - steps.a1.total }}" }, { ledger: "Purchases", amount: "{{ steps.a1.taxable_value }}" }, { ledger: "Input IGST", amount: "{{ steps.a1.igst ?? 0 }}" }, { ledger: "Input CGST", amount: "{{ steps.a1.cgst ?? 0 }}" }, { ledger: "Input SGST", amount: "{{ steps.a1.sgst ?? 0 }}" }, { ledger: "TDS Payable", amount: "{{ 0 - steps.x1.totalTds }}" }] } },
      { id: "s1", kind: "send", title: "Notify #finance-ops", appId: "slack", at: [1, 7], config: { channel: "slack", to: "#finance-ops", message: "Posted {{ steps.a1.invoice_number }} · {{ steps.a1.vendor }} · {{ inr(steps.a1.total) }} (TDS {{ inr(steps.x1.totalTds) }})" } },
      { id: "end", kind: "end", title: "Done", at: [1, 8], config: { outcome: "{{ steps.a1.invoice_number }} posted" } },
    ],
    edges: [e("t1", "a1"), e("a1", "v1"), e("v1", "x1"), e("x1", "b1"), e("b1", "p1", "post"), e("b1", "ap1", "review"), e("ap1", "p1", "approved"), e("p1", "s1"), e("s1", "end")],
  },
);

const BANK_RECON = tpl(
  { id: "ae-bank-recon", name: "Bank Reconciliation Analyst", description: "Matches the bank statement against Tally every month, explains each reconciling item and shares the BRS with finance.", emoji: "🏦", color: "#1D4ED8", category: "Finance", apps: ["tally", "slack"], interaction: "queue" },
  {
    trigger: "Bank statement uploaded",
    nodes: [
      { id: "t1", kind: "trigger", title: "Bank statement uploaded", subtitle: "rows: date, amount, reference", at: [1, 0], config: { triggerType: "queue" } },
      { id: "l1", kind: "tool", title: "Bank ledger from Tally", subtitle: "tally.vouchers.export", appId: "tally", at: [1, 1], config: { action: "tally.vouchers.export", "input.ledger": "{{ trigger.bank_ledger ?? 'Bank' }}", "input.period": "{{ trigger.period ?? 'last_month' }}" } },
      { id: "r1", kind: "tool", title: "Reconcile", subtitle: "finance.bank.reconcile", appId: "anvita", at: [1, 2], config: { action: "finance.bank.reconcile", "input.bank": "{{ trigger.rows ?? trigger.bank ?? [] }}", "input.ledger": "{{ steps.l1.vouchers ?? [] }}", "input.dateWindowDays": 3 } },
      { id: "a1", kind: "agent", title: "Explain reconciling items", subtitle: "BRS narrative", at: [1, 3], config: { model: SONNET, instructions: "Prepare a bank reconciliation statement narrative: group unmatched bank lines (bank charges, interest, direct receipts) and unmatched ledger lines (cheques not presented, deposits in transit). Suggest the journal entry for each bank-only item. Be concise." } },
      { id: "f1", kind: "tool", title: "BRS workbook", subtitle: "artifact.create", appId: "sandbox", at: [1, 4], config: { action: "artifact.create", "input.kind": "sheet", "input.title": "Bank reconciliation {{ trigger.period ?? today() }}", "input.content": "{{ json(steps.r1) }}" } },
      { id: "s1", kind: "send", title: "Share with finance", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#finance-ops", message: "*Bank reconciliation* — {{ steps.r1.summary.matched }} matched, {{ steps.r1.summary.unmatchedBank }} bank-only, {{ steps.r1.summary.unmatchedLedger }} book-only (difference {{ inr(steps.r1.summary.difference) }})\n{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "l1"), e("l1", "r1"), e("r1", "a1"), e("a1", "f1"), e("f1", "s1")],
  },
);

const CASH = tpl(
  { id: "ae-cash-forecast", name: "Receivables & Cash Forecast", description: "Ages receivables every Monday, forecasts the next 4 weeks of collections and drafts reminders for overdue customers.", emoji: "💰", color: "#047857", category: "Finance", apps: ["zoho", "gmail", "slack"], interaction: "scheduled" },
  {
    trigger: "Every Monday 09:30 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Every Monday 09:30", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "30 9 * * MON", timezone: "Asia/Kolkata" } },
      { id: "z1", kind: "tool", title: "Open invoices", subtitle: "zoho.books.invoices.list", appId: "zoho", at: [1, 1], config: { action: "zoho.books.invoices.list", "input.status": "unpaid" } },
      { id: "g1", kind: "tool", title: "Age receivables", subtitle: "finance.ar.ageing", appId: "anvita", at: [1, 2], config: { action: "finance.ar.ageing", "input.invoices": "{{ steps.z1.invoices ?? [] }}" } },
      { id: "a1", kind: "agent", title: "Forecast & prioritise", at: [1, 3], config: { model: SONNET, instructions: "Using the ageing, estimate collections for each of the next 4 weeks (assume current invoices pay on due date, 1-30 days with 70% probability, older with 40%). List the 5 customers to chase first and why.", output: '{"weekly_forecast": "array", "chase": "array", "summary": "string"}' } },
      { id: "m1", kind: "map", title: "Draft reminders", subtitle: "Gmail drafts · top 5", at: [1, 4], config: { items: "{{ steps.a1.chase }}", mode: "tool", action: "gmail.drafts.create", "input.to": "{{ item.email ?? '' }}", "input.subject": "Payment reminder — {{ item.customer ?? item.name }}", "input.body": "Dear {{ item.customer ?? item.name }},\n\nA gentle reminder that {{ inr(item.outstanding ?? item.amount) }} is overdue. Could you share the expected payment date?\n\nThank you", max: 5, onError: "continue" } },
      { id: "s1", kind: "send", title: "Post forecast", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#finance", message: "*Receivables* {{ inr(steps.g1.totalOutstanding) }} (90+: {{ inr(steps.g1.buckets['90+']) }})\n{{ steps.a1.summary }}\nReminder drafts are waiting in Gmail for review." } },
    ],
    edges: [e("t1", "z1"), e("z1", "g1"), e("g1", "a1"), e("a1", "m1"), e("m1", "s1")],
  },
);

const CLOSE = tpl(
  { id: "ae-month-close", name: "Month-End Close Coordinator", description: "Runs the close checklist on day 1: pulls the month's vouchers, tests journals, lists open items and tracks sign-offs.", emoji: "📚", color: "#4338CA", category: "Finance", apps: ["tally", "slack"], interaction: "scheduled" },
  {
    trigger: "1st of every month 10:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "1st of the month", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 10 1 * *", timezone: "Asia/Kolkata" } },
      { id: "v1", kind: "tool", title: "Last month's vouchers", subtitle: "tally.vouchers.export", appId: "tally", at: [1, 1], config: { action: "tally.vouchers.export", "input.period": "last_month" } },
      { id: "j1", kind: "tool", title: "Journal tests", subtitle: "audit.journal.test", appId: "anvita", at: [1, 2], config: { action: "audit.journal.test", "input.entries": "{{ steps.v1.vouchers ?? [] }}", "input.approvalLimit": "{{ trigger.approval_limit ?? 100000 }}" } },
      { id: "k1", kind: "kb", title: "Close checklist", at: [0, 2], config: { kb: "Finance SOPs", query: "month end close checklist accruals prepaid depreciation", topK: 6 } },
      { id: "a1", kind: "agent", title: "Close status", subtitle: "Checklist + exceptions", at: [1, 3], config: { model: SONNET, instructions: "Build this month's close checklist from the SOP passages (accruals, prepaid, depreciation, GST/TDS provisions, bank recon, intercompany). Mark what the data shows as done, list flagged journal entries that need review, and name an owner for each open item." } },
      { id: "f1", kind: "tool", title: "Close tracker", subtitle: "artifact.create", appId: "sandbox", at: [1, 4], config: { action: "artifact.create", "input.kind": "doc", "input.title": "Month-end close — {{ date(days_ago(5)) }}", "input.content": "{{ steps.a1.text }}" } },
      { id: "s1", kind: "send", title: "Kick off close", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#finance", message: "*Month-end close started* · {{ steps.j1.flaggedEntries }} journal entries to review\n{{ truncate(steps.a1.text, 1500) }}" } },
    ],
    edges: [e("t1", "v1"), e("t1", "k1"), e("v1", "j1"), e("j1", "a1"), e("k1", "a1"), e("a1", "f1"), e("f1", "s1")],
  },
);

const EXPENSE = tpl(
  { id: "ae-expense-audit", name: "Expense Claim Auditor", description: "Checks every expense claim against the travel & expense policy, flags duplicates and out-of-policy items and routes them to the manager.", emoji: "🧳", color: "#B45309", category: "Finance", apps: ["slack"], interaction: "queue" },
  {
    trigger: "Expense claim submitted",
    nodes: [
      { id: "t1", kind: "trigger", title: "Claim submitted", subtitle: "Receipts + details", at: [1, 0], config: { triggerType: "queue" } },
      { id: "k1", kind: "kb", title: "T&E policy", at: [1, 1], config: { kb: "Finance SOPs", query: "travel expense policy limits per diem hotel meals {{ trigger.category ?? '' }}", topK: 5 } },
      { id: "a1", kind: "agent", title: "Audit claim", at: [1, 2], config: { model: SONNET, instructions: "Check each line of the claim against the policy passages: limits by grade and city, receipts present, GST invoice for amounts over ₹2,000, alcohol and personal items not reimbursable, weekend or duplicate receipts. Give the approvable amount.", output: '{"approvable_amount": "number", "claimed_amount": "number", "violations": "array", "decision": "approve | partial | reject", "note": "string"}' } },
      { id: "b1", kind: "branch", title: "Clean?", at: [1, 3], config: { rules: ["clean: steps.a1.decision = 'approve' and steps.a1.claimed_amount <= 10000", "review: else"] } },
      { id: "ap1", kind: "approval", title: "Manager approval", subtitle: "Manager · 48h", at: [2, 4], config: { approvers: "Role: Admin", timeout: "48h", preview: { Employee: "{{ trigger.employee ?? trigger.author }}", Claimed: "{{ inr(steps.a1.claimed_amount) }}", Approvable: "{{ inr(steps.a1.approvable_amount) }}", Issues: "{{ join(steps.a1.violations, '; ') }}" } } },
      { id: "s1", kind: "send", title: "Tell the employee", appId: "slack", at: [1, 5], config: { channel: "reply", message: "Your claim: {{ steps.a1.decision }} — {{ inr(steps.a1.approvable_amount) }} of {{ inr(steps.a1.claimed_amount) }}. {{ steps.a1.note }}" } },
    ],
    edges: [e("t1", "k1"), e("k1", "a1"), e("a1", "b1"), e("b1", "s1", "clean"), e("b1", "ap1", "review"), e("ap1", "s1", "approved"), e("ap1", "s1", "rejected")],
  },
);

const VENDOR_KYC = tpl(
  { id: "ae-vendor-kyc", name: "Vendor Onboarding & KYC", description: "Validates GSTIN and PAN, checks for duplicate vendors and bank accounts, and adds approved vendors to the vendor master.", emoji: "🪪", color: "#0F766E", category: "Finance", apps: ["tally", "gsheets", "slack"], interaction: "queue" },
  {
    trigger: "New vendor request",
    nodes: [
      { id: "t1", kind: "trigger", title: "New vendor request", subtitle: "Form · email", at: [1, 0], config: { triggerType: "queue" } },
      { id: "v1", kind: "tool", title: "Validate tax ids", subtitle: "tax.ids.validate", appId: "anvita", at: [0, 1], config: { action: "tax.ids.validate", "input.gstins": "{{ trigger.gstin ? [trigger.gstin] : [] }}", "input.pans": "{{ trigger.pan ? [trigger.pan] : [] }}" } },
      { id: "l1", kind: "tool", title: "Existing vendors", subtitle: "tally.ledgers.list", appId: "tally", at: [2, 1], config: { action: "tally.ledgers.list", "input.group": "Sundry Creditors" } },
      { id: "d1", kind: "tool", title: "Duplicate check", subtitle: "finance.vendors.duplicates", appId: "anvita", at: [1, 2], config: { action: "finance.vendors.duplicates", "input.vendors": "{{ steps.l1.ledgers ?? [] }}", "input.candidate": { name: "{{ trigger.name }}", gstin: "{{ trigger.gstin ?? '' }}", pan: "{{ trigger.pan ?? '' }}", bankAccount: "{{ trigger.bank_account ?? '' }}", ifsc: "{{ trigger.ifsc ?? '' }}" } } },
      { id: "a1", kind: "agent", title: "Risk summary", at: [1, 3], config: { model: SONNET, instructions: "Summarise vendor KYC: tax id validity, duplicate matches involving NEW, missing documents (cancelled cheque, MSME certificate if claimed), and a recommendation.", output: '{"recommendation": "approve | hold | reject", "summary": "string"}' } },
      { id: "ap1", kind: "approval", title: "Finance approval", subtitle: "Finance · 48h", at: [1, 4], config: { approvers: "Group: Finance", timeout: "48h", preview: { Vendor: "{{ trigger.name }}", GSTIN: "{{ trigger.gstin ?? '—' }}", Recommendation: "{{ steps.a1.recommendation }}", Summary: "{{ steps.a1.summary }}" } } },
      { id: "g1", kind: "tool", title: "Add to vendor master", subtitle: "gsheets.values.append", appId: "gsheets", at: [1, 5], config: { action: "gsheets.values.append", "input.spreadsheet_id": "{{ trigger.vendor_master_sheet ?? '' }}", "input.rows": "{{ [[today(), trigger.name, trigger.gstin ?? '', trigger.pan ?? '', trigger.bank_account ?? '', trigger.ifsc ?? '', 'Approved']] }}", onError: "continue" } },
      { id: "s1", kind: "send", title: "Confirm", appId: "slack", at: [1, 6], config: { channel: "slack", to: "#procurement", message: "Vendor {{ trigger.name }} approved and added to the master." } },
    ],
    edges: [e("t1", "v1"), e("t1", "l1"), e("v1", "d1"), e("l1", "d1"), e("d1", "a1"), e("a1", "ap1"), e("ap1", "g1", "approved"), e("g1", "s1")],
  },
);

// ─── Tax ───────────────────────────────────────────────────────────────────────

const GSTR2B = tpl(
  { id: "ae-gstr2b-recon", name: "GST Reconciliation Specialist", description: "Reconciles the purchase register with GSTR-2B each month, quantifies ITC at risk and drafts follow-ups to vendors who haven't filed.", emoji: "🧮", color: "#7C3AED", category: "Tax", apps: ["tally", "gmail", "slack"], interaction: "queue", popular: true },
  {
    trigger: "GSTR-2B downloaded (14th of the month)",
    instructions: "Claim input tax credit only on invoices that appear in GSTR-2B (section 16(2)(aa) of the CGST Act).",
    nodes: [
      { id: "t1", kind: "trigger", title: "GSTR-2B received", subtitle: "Upload · GSP webhook", at: [1, 0], config: { triggerType: "queue" } },
      { id: "p1", kind: "tool", title: "Purchase register", subtitle: "tally.vouchers.export", appId: "tally", at: [1, 1], config: { action: "tally.vouchers.export", "input.voucher_type": "Purchase", "input.period": "{{ trigger.period ?? 'last_month' }}" } },
      { id: "r1", kind: "tool", title: "Reconcile", subtitle: "tax.gstr2b.reconcile", appId: "anvita", at: [1, 2], config: { action: "tax.gstr2b.reconcile", "input.books": "{{ steps.p1.vouchers ?? trigger.books ?? [] }}", "input.gstr2b": "{{ trigger.gstr2b ?? [] }}" } },
      { id: "a1", kind: "agent", title: "Vendor follow-ups", at: [1, 3], config: { model: SONNET, instructions: "Group the invoices missing in GSTR-2B by vendor (GSTIN). For each vendor list the invoices and ITC at risk. Also summarise value mismatches and invoices in 2B not yet booked.", output: '{"vendors": "array", "summary": "string"}' } },
      { id: "m1", kind: "map", title: "Draft vendor emails", subtitle: "Gmail drafts", at: [1, 4], config: { items: "{{ steps.a1.vendors }}", mode: "tool", action: "gmail.drafts.create", "input.to": "{{ item.email ?? '' }}", "input.subject": "GSTR-1 not reflecting in our GSTR-2B — {{ item.vendor ?? item.gstin }}", "input.body": "Dear {{ item.vendor ?? 'Partner' }},\n\nThese invoices don't appear in our GSTR-2B for {{ trigger.period ?? 'the last month' }}: {{ join(pluck(item.invoices ?? [], 'invoiceNumber'), ', ') }}. Please file or amend your GSTR-1 so we can claim the credit.\n\nRegards", max: 50, onError: "continue" } },
      { id: "f1", kind: "tool", title: "Reconciliation workbook", subtitle: "artifact.create", appId: "sandbox", at: [2, 4], config: { action: "artifact.create", "input.kind": "sheet", "input.title": "GSTR-2B reconciliation {{ trigger.period ?? '' }}", "input.content": "{{ json(steps.r1) }}" } },
      { id: "s1", kind: "send", title: "Report to finance", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#tax", message: "*GSTR-2B recon* — {{ steps.r1.summary.matched }} matched · ITC at risk {{ inr(steps.r1.summary.itcAtRisk) }} · not booked {{ inr(steps.r1.summary.itcNotBooked) }}\n{{ steps.a1.summary }}" } },
    ],
    edges: [e("t1", "p1"), e("p1", "r1"), e("r1", "a1"), e("r1", "f1"), e("a1", "m1"), e("m1", "s1"), e("f1", "s1")],
  },
);

const TDS = tpl(
  { id: "ae-tds-officer", name: "TDS Compliance Officer", description: "Classifies last month's vendor payments by TDS section, computes TDS with thresholds, and prepares the challan and 26Q data before the 7th.", emoji: "🏛️", color: "#6D28D9", category: "Tax", apps: ["tally", "slack"], interaction: "scheduled" },
  {
    trigger: "3rd of every month 10:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "3rd of the month", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 10 3 * *", timezone: "Asia/Kolkata" } },
      { id: "p1", kind: "tool", title: "Vendor payments", subtitle: "tally.vouchers.export", appId: "tally", at: [1, 1], config: { action: "tally.vouchers.export", "input.voucher_type": "Payment", "input.period": "last_month" } },
      { id: "a1", kind: "agent", title: "Classify payments", subtitle: "Section per payment", at: [1, 2], config: { model: SONNET, instructions: "For each vendor payment choose the TDS section (194C, 194J, 194I, 194H, 194A, 194Q) or none, and the payee type. Use paidThisYear when the data shows earlier payments.", output: '{"payments": "array"}' } },
      { id: "x1", kind: "tool", title: "Compute TDS", subtitle: "tax.tds.compute", appId: "anvita", at: [1, 3], config: { action: "tax.tds.compute", "input.payments": "{{ steps.a1.payments }}" } },
      { id: "f1", kind: "tool", title: "Challan & 26Q workbook", subtitle: "artifact.create", appId: "sandbox", at: [1, 4], config: { action: "artifact.create", "input.kind": "sheet", "input.title": "TDS {{ date(days_ago(5)) }}", "input.content": "{{ json(steps.x1.rows) }}" } },
      { id: "ap1", kind: "approval", title: "Finance head sign-off", subtitle: "Owner · 72h", at: [1, 5], config: { approvers: "Role: Owner", timeout: "72h", preview: { "Total TDS": "{{ inr(steps.x1.totalTds) }}", Payments: "{{ len(steps.x1.rows) }}", "Due": "7th of this month (Challan 281)" } } },
      { id: "s1", kind: "send", title: "Payment reminder", appId: "slack", at: [1, 6], config: { channel: "slack", to: "#tax", message: "TDS of {{ inr(steps.x1.totalTds) }} approved — deposit via Challan 281 by the 7th. Workbook attached in Medha." } },
    ],
    edges: [e("t1", "p1"), e("p1", "a1"), e("a1", "x1"), e("x1", "f1"), e("f1", "ap1"), e("ap1", "s1", "approved")],
  },
);

const CALENDAR = tpl(
  { id: "ae-compliance-calendar", name: "Statutory Compliance Calendar", description: "On the 1st, lists every GST, TDS, PF/ESI, advance tax and ROC deadline for the month, assigns owners and puts them on the calendar.", emoji: "📅", color: "#9333EA", category: "Tax", apps: ["gcal", "slack"], interaction: "scheduled", popular: true },
  {
    trigger: "1st of every month 09:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "1st of the month", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 9 1 * *", timezone: "Asia/Kolkata" } },
      { id: "c1", kind: "tool", title: "This month's due dates", subtitle: "compliance.calendar", appId: "anvita", at: [1, 1], config: { action: "compliance.calendar", "input.gstScheme": "{{ trigger.gst_scheme ?? 'monthly' }}", "input.company": "{{ trigger.company ?? true }}", "input.employees": true, "input.tdsDeductor": true } },
      { id: "m1", kind: "map", title: "Add to calendar", subtitle: "gcal.events.create", at: [1, 2], config: { items: "{{ steps.c1.items }}", mode: "tool", action: "gcal.events.create", "input.title": "Due: {{ item.form }} — {{ item.obligation }}", "input.start": "{{ item.date }}T10:00:00+05:30", "input.description": "{{ item.law }} · for {{ item.for }}. Added by Medha.", concurrency: 4, onError: "continue" } },
      { id: "s1", kind: "send", title: "Post the calendar", appId: "slack", at: [1, 3], config: { channel: "slack", to: "#finance", message: "*Compliance calendar — {{ steps.c1.month }}*\n{{ join(steps.c1.items, '\\n') }}" } },
    ],
    edges: [e("t1", "c1"), e("c1", "m1"), e("m1", "s1")],
  },
);

const ITR_CODE = `# Old vs new regime for FY 2025-26 (individual, below 60). Deterministic; review before filing.
inc = inputs.get("trigger", {})
salary = float(inc.get("salary", 0)); other = float(inc.get("other_income", 0))
d80c = min(float(inc.get("deduction_80c", 0)), 150000); d80d = float(inc.get("deduction_80d", 0)); hra = float(inc.get("hra_exemption", 0)); home_int = min(float(inc.get("home_loan_interest", 0)), 200000)

def slab(x, slabs):
    tax, prev = 0.0, 0.0
    for limit, rate in slabs:
        if x > prev:
            tax += (min(x, limit) - prev) * rate
        prev = limit
    return tax

new_income = max(0, salary - 75000) + other
new_tax = slab(new_income, [(400000, 0), (800000, .05), (1200000, .10), (1600000, .15), (2000000, .20), (2400000, .25), (float("inf"), .30)])
if new_income <= 1200000: new_tax = max(0, new_tax - 60000)
old_income = max(0, salary - 50000 - hra) + other - d80c - d80d - home_int
old_income = max(0, old_income)
old_tax = slab(old_income, [(250000, 0), (500000, .05), (1000000, .20), (float("inf"), .30)])
if old_income <= 500000: old_tax = max(0, old_tax - 12500)
new_total, old_total = round(new_tax * 1.04), round(old_tax * 1.04)
return {"new_regime": {"taxable_income": round(new_income), "tax": new_total}, "old_regime": {"taxable_income": round(old_income), "tax": old_total}, "better": "new" if new_total <= old_total else "old", "saving": abs(new_total - old_total), "note": "Cess 4% included; surcharge not applied above ₹50 lakh."}`;

const ITR = tpl(
  { id: "ae-itr-prep", name: "Income Tax Return Prep", description: "Collects Form 16, AIS and deduction proofs, compares the old and new regimes with exact slab math and prepares the ITR summary for a CA to file.", emoji: "📝", color: "#5B21B6", category: "Tax", apps: ["gmail"], interaction: "queue" },
  {
    trigger: "ITR request with documents",
    nodes: [
      { id: "t1", kind: "trigger", title: "ITR request", subtitle: "Form 16 · AIS · proofs", at: [1, 0], config: { triggerType: "queue" } },
      { id: "a1", kind: "agent", title: "Read documents", at: [1, 1], config: { model: OPUS, instructions: "From Form 16, AIS/26AS and proofs, extract income and deduction figures in INR. Flag AIS income missing from Form 16 (interest, dividends, capital gains).", output: '{"salary": "number", "other_income": "number", "deduction_80c": "number", "deduction_80d": "number", "hra_exemption": "number", "home_loan_interest": "number", "tds_deducted": "number", "mismatches": "array"}' } },
      { id: "c1", kind: "code", title: "Regime comparison", subtitle: "Python · slab math", appId: "sandbox", at: [1, 2], config: { language: "python", code: ITR_CODE.replace('inputs.get("trigger", {})', 'inputs["steps"]["a1"]') } },
      { id: "a2", kind: "agent", title: "ITR summary", at: [1, 3], config: { model: SONNET, instructions: "Write the ITR preparation summary: income heads, deductions, recommended regime with the saving, tax payable or refund after TDS, and the AIS mismatches to resolve. State that a CA must review before filing." } },
      { id: "ap1", kind: "approval", title: "CA review", subtitle: "Role: Admin · 7d", at: [1, 4], config: { approvers: "Role: Admin", timeout: "7d", preview: { Recommended: "{{ steps.c1.better }} regime", Saving: "{{ inr(steps.c1.saving) }}", TDS: "{{ inr(steps.a1.tds_deducted) }}" } } },
      { id: "end", kind: "end", title: "Ready to file", at: [1, 5], config: { outcome: "{{ steps.c1.better }} regime" } },
    ],
    edges: [e("t1", "a1"), e("a1", "c1"), e("c1", "a2"), e("a2", "ap1"), e("ap1", "end", "approved")],
  },
);

// ─── Audit ─────────────────────────────────────────────────────────────────────

const JE_AUDIT = tpl(
  { id: "ae-je-audit", name: "Internal Auditor — Journal Entries", description: "Quarterly journal entry testing: Benford, weekend and after-hours postings, round sums, just-below-limit and duplicates, with a reproducible sample and working paper.", emoji: "🔎", color: "#BE123C", category: "Audit", apps: ["tally", "slack"], interaction: "scheduled" },
  {
    trigger: "Quarterly, 10th 10:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Quarterly", subtitle: "Jan · Apr · Jul · Oct", at: [1, 0], config: { triggerType: "schedule", cron: "0 10 10 1,4,7,10 *", timezone: "Asia/Kolkata" } },
      { id: "v1", kind: "tool", title: "Quarter's journals", subtitle: "tally.vouchers.export", appId: "tally", at: [1, 1], config: { action: "tally.vouchers.export", "input.voucher_type": "Journal", "input.period": "last_quarter" } },
      { id: "j1", kind: "tool", title: "Run tests", subtitle: "audit.journal.test", appId: "anvita", at: [1, 2], config: { action: "audit.journal.test", "input.entries": "{{ steps.v1.vouchers ?? [] }}", "input.approvalLimit": "{{ trigger.approval_limit ?? 100000 }}" } },
      { id: "s2", kind: "tool", title: "Sample flagged entries", subtitle: "audit.sample", appId: "anvita", at: [1, 3], config: { action: "audit.sample", "input.population": "{{ steps.j1.flags }}", "input.confidence": 95, "input.tolerableRate": 0.05 } },
      { id: "a1", kind: "agent", title: "Working paper", at: [1, 4], config: { model: OPUS, instructions: "Write the journal entry testing working paper: objective, population, tests performed, results by test, Benford conclusion, the sample selected (with seed for reproducibility) and the evidence to request for each sampled entry. Neutral, factual tone." } },
      { id: "f1", kind: "tool", title: "Save working paper", subtitle: "artifact.create", appId: "sandbox", at: [1, 5], config: { action: "artifact.create", "input.kind": "doc", "input.title": "JE testing working paper", "input.content": "{{ steps.a1.text }}" } },
      { id: "ap1", kind: "approval", title: "Audit lead review", subtitle: "Admin · 7d", at: [1, 6], config: { approvers: "Role: Admin", timeout: "7d" } },
      { id: "s1", kind: "send", title: "Notify audit", appId: "slack", at: [1, 7], config: { channel: "slack", to: "#internal-audit", message: "JE testing done: {{ steps.j1.flaggedEntries }} of {{ steps.j1.entries }} flagged · Benford {{ steps.j1.benford.conformity }} · sample {{ steps.s2.sampleSize }}" } },
    ],
    edges: [e("t1", "v1"), e("v1", "j1"), e("j1", "s2"), e("s2", "a1"), e("a1", "f1"), e("f1", "ap1"), e("ap1", "s1", "approved")],
  },
);

const CONTROLS = tpl(
  { id: "ae-controls-testing", name: "Controls Testing (IFC / SOX)", description: "Sizes the sample for a control, picks items reproducibly, and opens evidence requests for each owner.", emoji: "✅", color: "#9F1239", category: "Audit", apps: ["jira", "slack"], interaction: "queue" },
  {
    trigger: "Control test requested",
    nodes: [
      { id: "t1", kind: "trigger", title: "Control test", subtitle: "control, population, owner", at: [1, 0], config: { triggerType: "queue" } },
      { id: "s2", kind: "tool", title: "Size & select sample", subtitle: "audit.sample", appId: "anvita", at: [1, 1], config: { action: "audit.sample", "input.population": "{{ trigger.population ?? 100 }}", "input.confidence": "{{ trigger.confidence ?? 95 }}", "input.tolerableRate": "{{ trigger.tolerable_rate ?? 0.05 }}", "input.expectedDeviations": "{{ trigger.expected_deviations ?? 0 }}" } },
      { id: "k1", kind: "kb", title: "Control description", at: [0, 1], config: { kb: "Risk & control matrix", query: "{{ trigger.control ?? '' }}", topK: 4 } },
      { id: "a1", kind: "agent", title: "Evidence request", at: [1, 2], config: { model: SONNET, instructions: "Write the evidence request for the control owner: control objective, attributes to test, the selected items, and exactly which documents are needed per item." } },
      { id: "j1", kind: "tool", title: "Open evidence ticket", subtitle: "jira.issues.create", appId: "jira", at: [1, 3], config: { action: "jira.issues.create", "input.project_key": "{{ trigger.jira_project ?? 'AUD' }}", "input.summary": "Evidence: {{ trigger.control ?? 'control test' }} ({{ steps.s2.sampleSize }} items)", "input.description": "{{ steps.a1.text }}" } },
      { id: "s1", kind: "send", title: "Notify owner", appId: "slack", at: [1, 4], config: { channel: "slack", to: "{{ trigger.owner_channel ?? '#internal-audit' }}", message: "Evidence requested for {{ trigger.control }} — {{ steps.s2.sampleSize }} items. Ticket {{ steps.j1.key ?? '' }}" } },
    ],
    edges: [e("t1", "s2"), e("t1", "k1"), e("s2", "a1"), e("k1", "a1"), e("a1", "j1"), e("j1", "s1")],
  },
);

const VENDOR_AUDIT = tpl(
  { id: "ae-vendor-master-audit", name: "Vendor Master Audit", description: "Quarterly review of the vendor master: duplicate vendors and bank accounts, invalid GSTINs and dormant vendors.", emoji: "🗂️", color: "#E11D48", category: "Audit", apps: ["tally", "slack"], interaction: "scheduled" },
  {
    trigger: "Quarterly, 15th 11:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Quarterly", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 11 15 1,4,7,10 *", timezone: "Asia/Kolkata" } },
      { id: "l1", kind: "tool", title: "Vendor ledgers", subtitle: "tally.ledgers.list", appId: "tally", at: [1, 1], config: { action: "tally.ledgers.list", "input.group": "Sundry Creditors" } },
      { id: "d1", kind: "tool", title: "Duplicates", subtitle: "finance.vendors.duplicates", appId: "anvita", at: [0, 2], config: { action: "finance.vendors.duplicates", "input.vendors": "{{ steps.l1.ledgers ?? [] }}" } },
      { id: "v1", kind: "tool", title: "GSTIN validity", subtitle: "tax.ids.validate", appId: "anvita", at: [2, 2], config: { action: "tax.ids.validate", "input.gstins": "{{ pluck(where(steps.l1.ledgers ?? [], 'gstin'), 'gstin') }}" } },
      { id: "a1", kind: "agent", title: "Findings", at: [1, 3], config: { model: SONNET, instructions: "Write audit findings: duplicate vendor groups (risk of double payment), invalid GSTINs (ITC risk), and recommended clean-up actions with owners." } },
      { id: "s1", kind: "send", title: "Report", appId: "slack", at: [1, 4], config: { channel: "slack", to: "#internal-audit", message: "*Vendor master audit* — {{ steps.d1.duplicateGroups }} duplicate groups\n{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "l1"), e("l1", "d1"), e("l1", "v1"), e("d1", "a1"), e("v1", "a1"), e("a1", "s1")],
  },
);

// ─── Compliance ────────────────────────────────────────────────────────────────

const DPDP = tpl(
  { id: "ae-privacy-requests", name: "Privacy Requests Officer (DPDP)", description: "Handles data principal requests under India's DPDP Act — access, correction, erasure, grievance — finds the data across systems and tracks the deadline.", emoji: "🔐", color: "#0E7490", category: "Compliance", apps: ["hubspot", "zendesk", "gmail"], interaction: "chat" },
  {
    channels: ["Email", "Web widget"],
    trigger: "Privacy request received",
    instructions: "Treat every request as a legal obligation. Never disclose personal data before identity is verified. Keep a neutral, respectful tone.",
    nodes: [
      { id: "t1", kind: "trigger", title: "Privacy request", subtitle: "privacy@ · web form", at: [1, 0], config: { triggerType: "channel" } },
      { id: "a1", kind: "agent", title: "Classify request", at: [1, 1], config: { model: SONNET, instructions: "Classify the data principal's request under the DPDP Act 2023 and extract their identifiers.", output: '{"type": "access | correction | erasure | grievance | nomination | withdraw_consent | other", "email": "string?", "phone": "string?", "name": "string?", "details": "string"}' } },
      { id: "h1", kind: "tool", title: "Find in CRM", subtitle: "hubspot.contacts.search", appId: "hubspot", at: [0, 2], config: { action: "hubspot.contacts.search", "input.query": "{{ steps.a1.email ?? steps.a1.phone ?? steps.a1.name }}", onError: "continue" } },
      { id: "z1", kind: "tool", title: "Find in support", subtitle: "zendesk.tickets.search", appId: "zendesk", at: [2, 2], config: { action: "zendesk.tickets.search", "input.query": "{{ steps.a1.email ?? '' }}", onError: "continue" } },
      { id: "a2", kind: "agent", title: "Response plan", at: [1, 3], config: { model: SONNET, instructions: "Prepare the response: identity verification still needed, systems holding the person's data (from the searches), the action for this request type, data that must be retained under other laws (GST/tax records for 8 years), and a draft reply." } },
      { id: "ap1", kind: "approval", title: "DPO approval", subtitle: "Owner · 72h", at: [1, 4], config: { approvers: "Role: Owner", timeout: "72h", preview: { Request: "{{ steps.a1.type }}", Person: "{{ steps.a1.email ?? steps.a1.name }}", Plan: "{{ truncate(steps.a2.text, 600) }}" } } },
      { id: "s1", kind: "send", title: "Reply to the person", at: [1, 5], config: { channel: "reply", message: "{{ steps.a2.text }}" } },
      { id: "w1", kind: "wait", title: "Wait 7 days", subtitle: "Closure check", at: [1, 6], config: { duration: "7 days" } },
      { id: "s2", kind: "send", title: "Closure reminder", appId: "slack", at: [1, 7], config: { channel: "slack", to: "#privacy", message: "Check closure of the {{ steps.a1.type }} request from {{ steps.a1.email ?? steps.a1.name }} (opened 7 days ago)." } },
    ],
    edges: [e("t1", "a1"), e("a1", "h1"), e("a1", "z1"), e("h1", "a2"), e("z1", "a2"), e("a2", "ap1"), e("ap1", "s1", "approved"), e("s1", "w1"), e("w1", "s2")],
  },
);

const ATTEST = tpl(
  { id: "ae-policy-attestation", name: "Policy Attestation Tracker", description: "Sends the quarterly code of conduct and security policy attestation to every employee and follows up after a week.", emoji: "🖊️", color: "#0369A1", category: "Compliance", apps: ["darwinbox", "slack"], interaction: "scheduled" },
  {
    trigger: "Quarterly, 1st 10:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Quarterly", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 10 1 1,4,7,10 *", timezone: "Asia/Kolkata", maxDays: 21 } },
      { id: "d1", kind: "tool", title: "Active employees", subtitle: "darwinbox.employees.search", appId: "darwinbox", at: [1, 1], config: { action: "darwinbox.employees.search", "input.status": "active" } },
      { id: "s1", kind: "send", title: "Announce attestation", appId: "slack", at: [1, 2], config: { channel: "slack", to: "#general", message: "📜 Quarterly attestation: please read and acknowledge the Code of Conduct and Information Security policy by {{ date(days_ago(-7)) }}. {{ trigger.form_url ?? '' }}" } },
      { id: "w1", kind: "wait", title: "Wait 7 days", at: [1, 3], config: { duration: "7 days" } },
      { id: "a1", kind: "agent", title: "Follow-up list", at: [1, 4], config: { model: HAIKU, instructions: "Compare the employee list with the acknowledgements in the trigger (if provided) and list who hasn't attested, grouped by department, with a polite reminder message." } },
      { id: "s2", kind: "send", title: "Remind", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#people-managers", message: "{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "d1"), e("d1", "s1"), e("s1", "w1"), e("w1", "a1"), e("a1", "s2")],
  },
);

const REGWATCH = tpl(
  { id: "ae-regulatory-watch", name: "Regulatory Change Monitor", description: "Reads RBI, SEBI, CBIC and MCA updates every week and tells you which ones affect your policies and what to change.", emoji: "📡", color: "#155E75", category: "Compliance", apps: ["web", "slack"], interaction: "scheduled" },
  {
    trigger: "Every Friday 16:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Every Friday", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 16 * * FRI", timezone: "Asia/Kolkata" } },
      { id: "m1", kind: "map", title: "Read regulator updates", subtitle: "web.fetch", at: [1, 1], config: { items: "{{ trigger.sources ?? ['https://www.rbi.org.in/', 'https://www.sebi.gov.in/', 'https://www.cbic.gov.in/', 'https://www.mca.gov.in/'] }}", mode: "tool", action: "web.fetch", "input.url": "{{ item }}", concurrency: 4, onError: "continue" } },
      { id: "k1", kind: "kb", title: "Our policies", at: [0, 1], config: { query: "compliance policy obligations KYC data retention GST", topK: 6 } },
      { id: "a1", kind: "agent", title: "Impact analysis", at: [1, 2], config: { model: OPUS, instructions: "From the regulator pages, list this week's notifications, circulars and amendments. For each, say whether it affects the company (using the policy passages), what must change, by when, and the owner. Ignore items older than 14 days.", output: '{"changes": "array", "summary": "string"}' } },
      { id: "s1", kind: "send", title: "Post to #compliance", appId: "slack", at: [1, 3], config: { channel: "slack", to: "#compliance", message: "*Regulatory watch*\n{{ steps.a1.summary }}" } },
    ],
    edges: [e("t1", "m1"), e("t1", "k1"), e("m1", "a1"), e("k1", "a1"), e("a1", "s1")],
  },
);

const TPRM = tpl(
  { id: "ae-vendor-risk", name: "Third-Party Risk Assessor", description: "Scores vendor security questionnaires against your requirements, flags gaps and routes high-risk vendors to the CISO.", emoji: "⚠️", color: "#0F766E", category: "Compliance", apps: ["jira", "slack"], interaction: "queue" },
  {
    trigger: "Vendor questionnaire returned",
    nodes: [
      { id: "t1", kind: "trigger", title: "Questionnaire returned", subtitle: "Answers + certificates", at: [1, 0], config: { triggerType: "queue" } },
      { id: "k1", kind: "kb", title: "Vendor requirements", at: [1, 1], config: { kb: "Security policies", query: "third party vendor security requirements encryption access logging data residency SOC 2 ISO 27001", topK: 6 } },
      { id: "a1", kind: "agent", title: "Assess", at: [1, 2], config: { model: OPUS, instructions: "Assess the vendor's answers against each requirement. Score inherent risk (data sensitivity, access level) and residual risk. List gaps with required remediations and contract clauses.", output: '{"risk": "low | medium | high | critical", "score": "number", "gaps": "array", "summary": "string"}' } },
      { id: "b1", kind: "branch", title: "High risk?", at: [1, 3], config: { rules: ["high: steps.a1.risk = 'high' or steps.a1.risk = 'critical'", "else"] } },
      { id: "ap1", kind: "approval", title: "CISO decision", subtitle: "Owner · 5d", at: [0, 4], config: { approvers: "Role: Owner", timeout: "5d", preview: { Vendor: "{{ trigger.vendor }}", Risk: "{{ steps.a1.risk }} ({{ steps.a1.score }})", Gaps: "{{ len(steps.a1.gaps) }}" } } },
      { id: "j1", kind: "tool", title: "Remediation ticket", subtitle: "jira.issues.create", appId: "jira", at: [1, 5], config: { action: "jira.issues.create", "input.project_key": "{{ trigger.jira_project ?? 'SEC' }}", "input.summary": "Vendor risk: {{ trigger.vendor }} ({{ steps.a1.risk }})", "input.description": "{{ steps.a1.summary }}" } },
      { id: "s1", kind: "send", title: "Notify procurement", appId: "slack", at: [1, 6], config: { channel: "slack", to: "#procurement", message: "Vendor {{ trigger.vendor }}: {{ steps.a1.risk }} risk — {{ steps.a1.summary }}" } },
    ],
    edges: [e("t1", "k1"), e("k1", "a1"), e("a1", "b1"), e("b1", "ap1", "high"), e("b1", "j1", "else"), e("ap1", "j1", "approved"), e("j1", "s1")],
  },
);

// ─── Cyber security ────────────────────────────────────────────────────────────

const VULN = tpl(
  { id: "ae-vuln-triage", name: "Vulnerability Triage Analyst", description: "Scores new vulnerabilities with CVSS 3.1, sets patch-by dates by severity and opens tickets for critical and high findings.", emoji: "🛡️", color: "#DC2626", category: "Security", apps: ["github", "jira", "slack"], interaction: "scheduled", popular: true },
  {
    trigger: "Every day 08:30 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Daily", subtitle: "Schedule · scanner webhook", at: [1, 0], config: { triggerType: "schedule", cron: "30 8 * * *", timezone: "Asia/Kolkata" } },
      { id: "g1", kind: "tool", title: "New security findings", subtitle: "github.issues.search", appId: "github", at: [1, 1], config: { action: "github.issues.search", "input.query": "{{ trigger.query ?? 'is:open label:security created:>' + days_ago(1) }}" } },
      { id: "a1", kind: "agent", title: "Extract vectors", at: [1, 2], config: { model: SONNET, instructions: "For each finding (and any findings in the trigger), give the CVE, affected component and its CVSS v3.1 vector (from the advisory text; if missing, derive it conservatively and say so).", output: '{"findings": "array", "vectors": "array"}' } },
      { id: "c1", kind: "tool", title: "Score & set SLA", subtitle: "security.cvss.score", appId: "anvita", at: [1, 3], config: { action: "security.cvss.score", "input.vectors": "{{ steps.a1.vectors }}" } },
      { id: "m1", kind: "map", title: "Ticket critical & high", subtitle: "jira.issues.create", at: [1, 4], config: { items: "{{ where(steps.c1.results, 'baseScore') }}", mode: "tool", action: "jira.issues.create", "input.project_key": "{{ trigger.jira_project ?? 'SEC' }}", "input.summary": "[{{ item.severity }} {{ item.baseScore }}] patch by {{ item.patchBy }}", "input.description": "{{ item.vector }}", max: 50, onError: "continue" } },
      { id: "s1", kind: "send", title: "Daily digest", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#security", message: "*Vulnerability triage* — {{ len(steps.c1.results) }} findings scored: {{ join(pluck(steps.c1.results, 'severity'), ', ') }}" } },
    ],
    edges: [e("t1", "g1"), e("g1", "a1"), e("a1", "c1"), e("c1", "m1"), e("m1", "s1")],
  },
);

const PHISH = tpl(
  { id: "ae-phishing-response", name: "Phishing Response Analyst", description: "Analyses emails employees report, scores phishing indicators, finds other recipients and tells the reporter what to do — in minutes.", emoji: "🎣", color: "#B91C1C", category: "Security", apps: ["gmail", "jira", "slack"], interaction: "chat", popular: true },
  {
    channels: ["Email"],
    trigger: "Email forwarded to phishing@",
    nodes: [
      { id: "t1", kind: "trigger", title: "Reported email", subtitle: "phishing@ mailbox", at: [1, 0], config: { triggerType: "channel" } },
      { id: "a1", kind: "agent", title: "Parse the report", at: [1, 1], config: { model: SONNET, instructions: "From the forwarded email, extract the original sender, reply-to, subject, body text, links (shown text and real URL), attachment names and the Authentication-Results header.", output: '{"from": "string", "replyTo": "string?", "subject": "string", "body": "string", "links": "array", "attachments": "array", "authResults": "string?"}' } },
      { id: "p1", kind: "tool", title: "Score indicators", subtitle: "security.phishing.check", appId: "anvita", at: [1, 2], config: { action: "security.phishing.check", "input.from": "{{ steps.a1.from }}", "input.replyTo": "{{ steps.a1.replyTo }}", "input.subject": "{{ steps.a1.subject }}", "input.body": "{{ steps.a1.body }}", "input.links": "{{ steps.a1.links }}", "input.attachments": "{{ steps.a1.attachments }}", "input.authResults": "{{ steps.a1.authResults }}" } },
      { id: "b1", kind: "branch", title: "Phishing?", at: [1, 3], config: { rules: ["phish: steps.p1.score >= 60", "suspicious: steps.p1.score >= 30", "else"] } },
      { id: "q1", kind: "tool", title: "Other recipients", subtitle: "gmail.messages.search", appId: "gmail", at: [0, 4], config: { action: "gmail.messages.search", "input.query": "from:{{ email_domain(steps.a1.from) }} newer_than:3d", onError: "continue" } },
      { id: "j1", kind: "tool", title: "Incident ticket", subtitle: "jira.issues.create", appId: "jira", at: [0, 5], config: { action: "jira.issues.create", "input.project_key": "SEC", "input.summary": "Phishing: {{ steps.a1.subject }} from {{ steps.a1.from }}", "input.description": "Score {{ steps.p1.score }}. {{ join(pluck(steps.p1.signals, 'signal'), '; ') }}" } },
      { id: "s1", kind: "send", title: "Reply to reporter", at: [1, 6], config: { channel: "reply", message: "Thanks for reporting. Verdict: *{{ steps.p1.verdict }}* ({{ steps.p1.score }}/100). {{ steps.p1.recommendation }}. Don't click links or reply to the sender." } },
      { id: "s2", kind: "send", title: "Alert #security", appId: "slack", at: [0, 7], config: { channel: "slack", to: "#security", message: "🎣 Phishing reported: {{ steps.a1.subject }} ({{ steps.p1.score }}/100) — {{ len(steps.q1.messages ?? []) }} similar emails in 3 days" } },
    ],
    edges: [e("t1", "a1"), e("a1", "p1"), e("p1", "b1"), e("b1", "q1", "phish"), e("q1", "j1"), e("j1", "s2"), e("s2", "s1"), e("b1", "s1", "suspicious"), e("b1", "s1", "else")],
  },
);

const ACCESS = tpl(
  { id: "ae-access-review", name: "Quarterly Access Review", description: "Pulls users from Okta and HR, finds leavers still active, admins without MFA and dormant accounts, and opens clean-up tickets after sign-off.", emoji: "🗝️", color: "#991B1B", category: "Security", apps: ["okta", "darwinbox", "jira"], interaction: "scheduled" },
  {
    trigger: "Quarterly, 5th 10:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Quarterly", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 10 5 1,4,7,10 *", timezone: "Asia/Kolkata" } },
      { id: "o1", kind: "tool", title: "Identity accounts", subtitle: "okta.users.search", appId: "okta", at: [0, 1], config: { action: "okta.users.search", "input.query": "*" } },
      { id: "h1", kind: "tool", title: "HR exits", subtitle: "darwinbox.employees.search", appId: "darwinbox", at: [2, 1], config: { action: "darwinbox.employees.search", "input.status": "exited" } },
      { id: "r1", kind: "tool", title: "Review access", subtitle: "security.access.review", appId: "anvita", at: [1, 2], config: { action: "security.access.review", "input.accounts": "{{ steps.o1.users ?? [] }}", "input.leavers": "{{ pluck(steps.h1.employees ?? [], 'email') }}", "input.staleDays": 90 } },
      { id: "ap1", kind: "approval", title: "IT head sign-off", subtitle: "Admin · 5d", at: [1, 3], config: { approvers: "Role: Admin", timeout: "5d", preview: { Findings: "{{ steps.r1.findings }}", High: "{{ steps.r1.high }}", Admins: "{{ steps.r1.admins }}" } } },
      { id: "m1", kind: "map", title: "Clean-up tickets", subtitle: "jira.issues.create", at: [1, 4], config: { items: "{{ steps.r1.items }}", mode: "tool", action: "jira.issues.create", "input.project_key": "IT", "input.summary": "[Access review] {{ item.issue }} — {{ item.email }}", "input.description": "{{ item.action }}", max: 100, onError: "continue" } },
      { id: "end", kind: "end", title: "Evidence saved", at: [1, 5], config: { outcome: "{{ steps.r1.findings }} findings" } },
    ],
    edges: [e("t1", "o1"), e("t1", "h1"), e("o1", "r1"), e("h1", "r1"), e("r1", "ap1"), e("ap1", "m1", "approved"), e("m1", "end")],
  },
);

const QUESTIONNAIRE = tpl(
  { id: "ae-security-questionnaire", name: "Security Questionnaire Responder", description: "Answers customer security questionnaires from your policies and past answers, with citations and confidence, for a security lead to approve.", emoji: "📋", color: "#7F1D1D", category: "Security", apps: [], interaction: "queue" },
  {
    trigger: "Questionnaire uploaded",
    nodes: [
      { id: "t1", kind: "trigger", title: "Questionnaire uploaded", subtitle: "questions[]", at: [1, 0], config: { triggerType: "queue" } },
      { id: "m1", kind: "map", title: "Answer each question", subtitle: "Policies + past answers", at: [1, 1], config: { items: "{{ trigger.questions ?? [] }}", mode: "agent", kb: "Security policies", instructions: "Answer this security questionnaire question truthfully from the knowledge passages only: {{ item }}. Give Yes/No/Partial where applicable, a 1-3 sentence answer, the source document and a confidence 0-1. If the policies don't cover it, answer 'Needs input'.", concurrency: 6, max: 300 } },
      { id: "a1", kind: "agent", title: "Review pack", at: [1, 2], config: { model: SONNET, instructions: "Compile the answers into a table (question, answer, source, confidence). List the questions marked 'Needs input' or with confidence below 0.7 for the security lead." } },
      { id: "ap1", kind: "approval", title: "Security lead review", subtitle: "Admin · 3d", at: [1, 3], config: { approvers: "Role: Admin", timeout: "3d" } },
      { id: "f1", kind: "tool", title: "Export answers", subtitle: "artifact.create", appId: "sandbox", at: [1, 4], config: { action: "artifact.create", "input.kind": "doc", "input.title": "Security questionnaire — {{ trigger.customer ?? 'customer' }}", "input.content": "{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "m1"), e("m1", "a1"), e("a1", "ap1"), e("ap1", "f1", "approved")],
  },
);

const INCIDENT = tpl(
  { id: "ae-incident-commander", name: "Incident Response Coordinator", description: "Classifies an incident against your runbook, opens the ticket and war-room steps, and prompts status updates every hour until resolved.", emoji: "🚨", color: "#EF4444", category: "Security", apps: ["jira", "slack"], interaction: "chat" },
  {
    channels: ["Slack"],
    trigger: "Message in #incidents",
    nodes: [
      { id: "t1", kind: "trigger", title: "Message in #incidents", subtitle: "Slack", appId: "slack", at: [1, 0], config: { triggerType: "channel", maxDays: 3 } },
      { id: "k1", kind: "kb", title: "IR runbook", at: [0, 1], config: { kb: "Security policies", query: "incident response runbook severity classification containment {{ trigger.text }}", topK: 5 } },
      { id: "a1", kind: "agent", title: "Classify severity", at: [1, 2], config: { model: SONNET, instructions: "Classify the incident (SEV1-SEV4) per the runbook, name the incident type, and list the first 5 containment steps and who to page. Note CERT-In's 6-hour reporting requirement for reportable cyber incidents.", output: '{"severity": "SEV1 | SEV2 | SEV3 | SEV4", "type": "string", "steps": "array", "certin_reportable": "boolean", "summary": "string"}' } },
      { id: "j1", kind: "tool", title: "Incident ticket", subtitle: "jira.issues.create", appId: "jira", at: [1, 3], config: { action: "jira.issues.create", "input.project_key": "INC", "input.summary": "[{{ steps.a1.severity }}] {{ steps.a1.type }}", "input.description": "{{ steps.a1.summary }}\n\n{{ join(steps.a1.steps, '\\n') }}" } },
      { id: "s1", kind: "send", title: "War-room steps", at: [1, 4], config: { channel: "reply", message: "*{{ steps.a1.severity }} — {{ steps.a1.type }}* · ticket {{ steps.j1.key ?? '' }}\n{{ join(steps.a1.steps, '\\n') }}{{ steps.a1.certin_reportable ? '\\n⚠️ Likely CERT-In reportable within 6 hours.' : '' }}" } },
      { id: "w1", kind: "wait", title: "Wait 1 hour", at: [1, 5], config: { duration: "1h" } },
      { id: "s2", kind: "send", title: "Ask for status", at: [1, 6], config: { channel: "reply", message: "⏱ Hourly check-in: please post the current status, impact and next steps for {{ steps.j1.key ?? 'this incident' }}." } },
    ],
    edges: [e("t1", "k1"), e("t1", "a1"), e("k1", "a1"), e("a1", "j1"), e("j1", "s1"), e("s1", "w1"), e("w1", "s2")],
  },
);

// ─── HR ────────────────────────────────────────────────────────────────────────

const OFFBOARD = tpl(
  { id: "ae-offboarding", name: "Employee Offboarding", description: "When someone leaves: revoke access, recover assets, schedule the exit interview and start full & final settlement — with IT approval.", emoji: "👋", color: "#DB2777", category: "HR", apps: ["okta", "jira", "gmail", "slack"], interaction: "queue" },
  {
    trigger: "Exit confirmed in HRMS",
    nodes: [
      { id: "t1", kind: "trigger", title: "Exit confirmed", subtitle: "HRMS webhook · form", at: [1, 0], config: { triggerType: "queue" } },
      { id: "o1", kind: "tool", title: "Find accounts", subtitle: "okta.users.search", appId: "okta", at: [1, 1], config: { action: "okta.users.search", "input.query": "{{ trigger.email }}" } },
      { id: "a1", kind: "agent", title: "Exit checklist", at: [1, 2], config: { model: SONNET, instructions: "Build the offboarding checklist for this employee: accounts and app access to revoke on the last day, assets to recover, knowledge handover, notice period and leave encashment for F&F, PF transfer/withdrawal guidance and the experience letter.", output: '{"tasks": "array", "summary": "string"}' } },
      { id: "ap1", kind: "approval", title: "IT approval", subtitle: "Admin · 24h", at: [1, 3], config: { approvers: "Role: Admin", timeout: "24h", preview: { Employee: "{{ trigger.name }} ({{ trigger.email }})", "Last day": "{{ trigger.last_day }}", Tasks: "{{ len(steps.a1.tasks) }}" } } },
      { id: "m1", kind: "map", title: "Open tasks", subtitle: "jira.issues.create", at: [1, 4], config: { items: "{{ steps.a1.tasks }}", mode: "tool", action: "jira.issues.create", "input.project_key": "IT", "input.summary": "[Offboarding {{ trigger.name }}] {{ item.title ?? item }}", "input.description": "Due {{ trigger.last_day }}", onError: "continue" } },
      { id: "g1", kind: "tool", title: "Note to employee", subtitle: "gmail.drafts.create", appId: "gmail", at: [1, 5], config: { action: "gmail.drafts.create", "input.to": "{{ trigger.personal_email ?? trigger.email }}", "input.subject": "Your exit process and full & final settlement", "input.body": "Hi {{ trigger.name }},\n\n{{ steps.a1.summary }}\n\nBest wishes,\nPeople team" } },
      { id: "s1", kind: "send", title: "Notify HR", appId: "slack", at: [1, 6], config: { channel: "slack", to: "#people-ops", message: "Offboarding started for {{ trigger.name }} — {{ len(steps.a1.tasks) }} tasks opened." } },
    ],
    edges: [e("t1", "o1"), e("o1", "a1"), e("a1", "ap1"), e("ap1", "m1", "approved"), e("m1", "g1"), e("g1", "s1")],
  },
);

const PAYROLL = tpl(
  { id: "ae-payroll-precheck", name: "Payroll Pre-check", description: "Five days before payroll, checks every employee's PF, ESI, professional tax and wage-code compliance and flags issues for HR.", emoji: "💵", color: "#BE185D", category: "HR", apps: ["gsheets", "slack"], interaction: "scheduled", popular: true },
  {
    trigger: "25th of every month 11:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "25th of the month", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 11 25 * *", timezone: "Asia/Kolkata" } },
      { id: "g1", kind: "tool", title: "Payroll inputs", subtitle: "gsheets.values.get", appId: "gsheets", at: [1, 1], config: { action: "gsheets.values.get", "input.spreadsheet_id": "{{ trigger.payroll_sheet ?? '' }}", "input.range": "Inputs!A1:J2000" } },
      { id: "a1", kind: "agent", title: "Map rows", at: [1, 2], config: { model: HAIKU, instructions: "Turn the sheet rows into payroll records (id, name, state, basic, gross, gender, pfOptedOut, daysPaid, daysInMonth). Use the header row to map columns.", output: '{"employees": "array"}' } },
      { id: "p1", kind: "tool", title: "Statutory check", subtitle: "hr.payroll.check", appId: "anvita", at: [1, 3], config: { action: "hr.payroll.check", "input.employees": "{{ steps.a1.employees }}", "input.minimumWage": "{{ trigger.minimum_wage ?? 0 }}" } },
      { id: "a2", kind: "agent", title: "Exceptions report", at: [1, 4], config: { model: SONNET, instructions: "Summarise payroll exceptions by type with the employees affected and the fix, then the statutory totals (PF, ESI, PT) to deposit by the 15th." } },
      { id: "ap1", kind: "approval", title: "HR head review", subtitle: "Admin · 72h", at: [1, 5], config: { approvers: "Role: Admin", timeout: "72h", preview: { Employees: "{{ steps.p1.employees }}", Flagged: "{{ steps.p1.flagged }}", "PF (employee)": "{{ inr(steps.p1.totals.pfEmployee) }}", ESI: "{{ inr(steps.p1.totals.esiEmployee + steps.p1.totals.esiEmployer) }}" } } },
      { id: "s1", kind: "send", title: "Payroll go-ahead", appId: "slack", at: [1, 6], config: { channel: "slack", to: "#payroll", message: "Payroll pre-check approved — {{ steps.p1.flagged }} exceptions resolved/accepted." } },
    ],
    edges: [e("t1", "g1"), e("g1", "a1"), e("a1", "p1"), e("p1", "a2"), e("a2", "ap1"), e("ap1", "s1", "approved")],
  },
);

const HR_HELP = tpl(
  { id: "ae-hr-helpdesk", name: "HR Policy Helpdesk", description: "Answers employee questions on leave, policies and payslips in Slack or Teams, checks leave balances in the HRMS and hands sensitive cases to HR.", emoji: "🙋", color: "#EC4899", category: "HR", apps: ["darwinbox", "slack"], interaction: "chat", popular: true },
  {
    channels: ["Slack", "Teams"],
    trigger: "Message to the HR bot",
    instructions: "Be warm and precise. Never share another employee's data. Harassment, grievance or health matters go to a person.",
    nodes: [
      { id: "t1", kind: "trigger", title: "Employee question", subtitle: "Slack · Teams", at: [1, 0], config: { triggerType: "channel" } },
      { id: "a1", kind: "agent", title: "Understand", at: [1, 1], config: { model: HAIKU, instructions: "Classify the employee's message.", output: '{"intent": "leave_balance | policy | payslip | sensitive | other", "employee_id": "string?"}' } },
      { id: "b1", kind: "branch", title: "Route", at: [1, 2], config: { rules: ["leave: intent = 'leave_balance'", "sensitive: intent = 'sensitive'", "else"] } },
      { id: "l1", kind: "tool", title: "Leave balance", subtitle: "darwinbox.leaves.balance", appId: "darwinbox", at: [0, 3], config: { action: "darwinbox.leaves.balance", "input.employee_id": "{{ employee_id ?? trigger.employee_id ?? '' }}", onError: "continue" } },
      { id: "h1", kind: "handoff", title: "HR partner", at: [2, 3], config: { reason: "Sensitive employee matter", summary: "{{ trigger.text }}" } },
      { id: "a2", kind: "agent", title: "Answer", at: [1, 4], config: { model: SONNET, kb: "HR policies", instructions: "Answer the employee from the HR policy passages and the leave balance (if fetched). Quote the policy name. If unsure, say HR will confirm." } },
      { id: "s1", kind: "send", title: "Reply", at: [1, 5], config: { channel: "reply" } },
    ],
    edges: [e("t1", "a1"), e("a1", "b1"), e("b1", "l1", "leave"), e("b1", "h1", "sensitive"), e("b1", "a2", "else"), e("l1", "a2"), e("a2", "s1")],
  },
);

const INTERVIEWS = tpl(
  { id: "ae-interview-scheduler", name: "Interview Scheduler", description: "Finds free slots across the panel's calendars, sends the candidate options and books the interview once confirmed.", emoji: "🗓️", color: "#F472B6", category: "HR", apps: ["gcal", "gmail"], interaction: "queue" },
  {
    trigger: "Candidate moved to interview",
    nodes: [
      { id: "t1", kind: "trigger", title: "Candidate shortlisted", subtitle: "ATS webhook", at: [1, 0], config: { triggerType: "queue" } },
      { id: "f1", kind: "tool", title: "Panel availability", subtitle: "gcal.freebusy", appId: "gcal", at: [1, 1], config: { action: "gcal.freebusy", "input.attendees": "{{ trigger.panel ?? [] }}", "input.days": 5 } },
      { id: "a1", kind: "agent", title: "Pick 3 slots", at: [1, 2], config: { model: HAIKU, instructions: "Pick 3 one-hour slots in the next 5 working days (10:00-18:00 IST) when the whole panel is free.", output: '{"slots": "array"}' } },
      { id: "g1", kind: "tool", title: "Email candidate", subtitle: "gmail.drafts.create", appId: "gmail", at: [1, 3], config: { action: "gmail.drafts.create", "input.to": "{{ trigger.candidate_email }}", "input.subject": "Interview for {{ trigger.role }} — please pick a slot", "input.body": "Hi {{ trigger.candidate_name }},\n\nPlease reply with your preferred slot:\n{{ join(steps.a1.slots, '\\n') }}\n\nThanks!" } },
      { id: "end", kind: "end", title: "Awaiting reply", at: [1, 4], config: { outcome: "Slots offered" } },
    ],
    edges: [e("t1", "f1"), e("f1", "a1"), e("a1", "g1"), e("g1", "end")],
  },
);

// ─── Sales ─────────────────────────────────────────────────────────────────────

const DEAL_DESK = tpl(
  { id: "ae-deal-desk", name: "Deal Desk & Discount Approvals", description: "Reviews quotes against pricing policy, gets VP approval for deep discounts and updates the deal in the CRM.", emoji: "🤝", color: "#EA580C", category: "Sales", apps: ["hubspot", "slack"], interaction: "queue" },
  {
    trigger: "Quote submitted for review",
    nodes: [
      { id: "t1", kind: "trigger", title: "Quote submitted", subtitle: "deal_id, discount, terms", at: [1, 0], config: { triggerType: "queue" } },
      { id: "d1", kind: "tool", title: "Deal details", subtitle: "hubspot.deals.search", appId: "hubspot", at: [0, 1], config: { action: "hubspot.deals.search", "input.query": "{{ trigger.deal_id ?? trigger.deal }}" } },
      { id: "k1", kind: "kb", title: "Pricing policy", at: [2, 1], config: { kb: "Sales playbook", query: "pricing discount approval matrix payment terms", topK: 5 } },
      { id: "a1", kind: "agent", title: "Review quote", at: [1, 2], config: { model: SONNET, instructions: "Check the quote against the pricing policy: discount band, payment terms, contract length, non-standard clauses. Decide who must approve.", output: '{"within_policy": "boolean", "approver": "none | manager | vp", "issues": "array", "summary": "string"}' } },
      { id: "b1", kind: "branch", title: "Needs VP?", at: [1, 3], config: { rules: ["vp: steps.a1.approver = 'vp' or trigger.discount > 20", "ok: else"] } },
      { id: "ap1", kind: "approval", title: "VP Sales approval", subtitle: "Owner · 24h", at: [0, 4], config: { approvers: "Role: Owner", timeout: "24h", preview: { Deal: "{{ trigger.deal ?? trigger.deal_id }}", Discount: "{{ trigger.discount }}%", Issues: "{{ join(steps.a1.issues, '; ') }}" } } },
      { id: "u1", kind: "tool", title: "Update deal", subtitle: "hubspot.deals.update", appId: "hubspot", at: [1, 5], config: { action: "hubspot.deals.update", "input.deal_id": "{{ trigger.deal_id }}", "input.changes": { discount_approved: "yes", deal_desk_note: "{{ steps.a1.summary }}" } } },
      { id: "s1", kind: "send", title: "Tell the rep", appId: "slack", at: [1, 6], config: { channel: "slack", to: "{{ trigger.rep_channel ?? '#sales' }}", message: "Deal desk: {{ trigger.deal ?? trigger.deal_id }} approved. {{ steps.a1.summary }}" } },
    ],
    edges: [e("t1", "d1"), e("t1", "k1"), e("d1", "a1"), e("k1", "a1"), e("a1", "b1"), e("b1", "ap1", "vp"), e("b1", "u1", "ok"), e("ap1", "u1", "approved"), e("u1", "s1")],
  },
);

const CALL_NOTES = tpl(
  { id: "ae-call-to-crm", name: "Sales Call Notes to CRM", description: "Turns a call transcript into a summary, next steps and MEDDICC fields, updates the deal and drafts the follow-up email.", emoji: "📞", color: "#F97316", category: "Sales", apps: ["hubspot", "gmail"], interaction: "queue" },
  {
    trigger: "Call transcript ready",
    nodes: [
      { id: "t1", kind: "trigger", title: "Transcript ready", subtitle: "Meet · Zoom · upload", at: [1, 0], config: { triggerType: "queue" } },
      { id: "a1", kind: "agent", title: "Extract", at: [1, 1], config: { model: SONNET, instructions: "From the transcript extract a 5-bullet summary, next steps with owners and dates, and MEDDICC (metrics, economic buyer, decision criteria, decision process, identified pain, champion, competition).", output: '{"summary": "string", "next_steps": "array", "meddicc": "object", "stage": "string?", "close_date": "string?", "contact_email": "string?"}' } },
      { id: "u1", kind: "tool", title: "Update deal", subtitle: "hubspot.deals.update", appId: "hubspot", at: [1, 2], config: { action: "hubspot.deals.update", "input.deal_id": "{{ trigger.deal_id }}", "input.changes": { last_call_summary: "{{ steps.a1.summary }}", next_step: "{{ first(steps.a1.next_steps) }}", closedate: "{{ steps.a1.close_date ?? '' }}" } } },
      { id: "g1", kind: "tool", title: "Follow-up email", subtitle: "gmail.drafts.create", appId: "gmail", at: [1, 3], config: { action: "gmail.drafts.create", "input.to": "{{ steps.a1.contact_email ?? '' }}", "input.subject": "Thanks for today — next steps", "input.body": "Thanks for your time today. As discussed:\n{{ join(steps.a1.next_steps, '\\n') }}" } },
    ],
    edges: [e("t1", "a1"), e("a1", "u1"), e("u1", "g1")],
  },
);

const CRM_HYGIENE = tpl(
  { id: "ae-crm-hygiene", name: "CRM Hygiene Agent", description: "Every Friday finds stale deals, missing close dates and amounts, and nudges owners with a tidy list.", emoji: "🧹", color: "#FB923C", category: "Sales", apps: ["hubspot", "slack"], interaction: "scheduled" },
  {
    trigger: "Every Friday 15:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Every Friday", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 15 * * FRI", timezone: "Asia/Kolkata" } },
      { id: "d1", kind: "tool", title: "Open deals", subtitle: "hubspot.deals.search", appId: "hubspot", at: [1, 1], config: { action: "hubspot.deals.search", "input.stage": "open" } },
      { id: "a1", kind: "agent", title: "Find issues", at: [1, 2], config: { model: HAIKU, instructions: "List deals with no activity in 21+ days, past close dates, missing amount or next step, grouped by owner, with the fix for each." } },
      { id: "s1", kind: "send", title: "Nudge owners", appId: "slack", at: [1, 3], config: { channel: "slack", to: "#sales", message: "*CRM hygiene for the week*\n{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "d1"), e("d1", "a1"), e("a1", "s1")],
  },
);

const RENEWALS = tpl(
  { id: "ae-renewals", name: "Renewals & Expansion Agent", description: "Watches contracts renewing in the next 60 days, scores health from usage and tickets, and drafts renewal outreach.", emoji: "🔁", color: "#C2410C", category: "Sales", apps: ["hubspot", "zendesk", "gmail"], interaction: "scheduled" },
  {
    trigger: "Every Monday 10:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Every Monday", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 10 * * MON", timezone: "Asia/Kolkata" } },
      { id: "d1", kind: "tool", title: "Renewals due", subtitle: "hubspot.deals.search", appId: "hubspot", at: [0, 1], config: { action: "hubspot.deals.search", "input.query": "renewal", "input.close_before": "{{ days_ago(-60) }}" } },
      { id: "z1", kind: "tool", title: "Support load", subtitle: "zendesk.tickets.search", appId: "zendesk", at: [2, 1], config: { action: "zendesk.tickets.search", "input.query": "status<solved", onError: "continue" } },
      { id: "a1", kind: "agent", title: "Health & plays", at: [1, 2], config: { model: SONNET, instructions: "For each renewal, score health (green/amber/red) from open tickets and deal notes, suggest the play (renew, upsell, save) and draft a 3-line outreach.", output: '{"accounts": "array", "summary": "string"}' } },
      { id: "m1", kind: "map", title: "Draft outreach", subtitle: "gmail.drafts.create", at: [1, 3], config: { items: "{{ steps.a1.accounts }}", mode: "tool", action: "gmail.drafts.create", "input.to": "{{ item.email ?? '' }}", "input.subject": "Your renewal with us", "input.body": "{{ item.draft ?? item.message ?? '' }}", max: 30, onError: "continue" } },
    ],
    edges: [e("t1", "d1"), e("t1", "z1"), e("d1", "a1"), e("z1", "a1"), e("a1", "m1")],
  },
);

// ─── Marketing ─────────────────────────────────────────────────────────────────

const PERF_CODE = `# Channel table: spend, conversions, CPA and ROAS; chart for the deck.
import matplotlib.pyplot as plt
def f(d, *ks):
    for k in ks:
        v = (d or {}).get(k)
        if v not in (None, ""): return float(v)
    return 0.0
meta, gads, ga = steps.get("m1") or {}, steps.get("m2") or {}, steps.get("m3") or {}
rows = []
for name, d in (("Meta", meta), ("Google", gads)):
    spend, conv, rev = f(d, "spend", "spend_inr"), f(d, "purchases", "conversions"), f(d, "revenue", "purchase_value", "conversion_value")
    rows.append({"channel": name, "spend": spend, "conversions": conv, "cpa": round(spend / conv, 2) if conv else None, "roas": round(rev / spend, 2) if spend else None})
plt.figure(figsize=(6, 3)); plt.bar([r["channel"] for r in rows], [r["spend"] for r in rows], color=["#0866FF", "#FBBC04"]); plt.title("Spend by channel"); files.chart("spend.png")
return {"channels": rows, "sessions": f(ga, "sessions"), "total_spend": sum(r["spend"] for r in rows)}`;

const PERF = tpl(
  { id: "ae-marketing-analyst", name: "Marketing Performance Analyst", description: "Weekly cross-channel review of Meta, Google Ads and GA4 with exact CPA/ROAS math and a budget reallocation proposal for approval.", emoji: "📊", color: "#2563EB", category: "Marketing", apps: ["metaads", "googleads", "ga4", "slack"], interaction: "scheduled", popular: true },
  {
    trigger: "Every Monday 09:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Every Monday", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 9 * * MON", timezone: "Asia/Kolkata" } },
      { id: "m1", kind: "tool", title: "Meta Ads", subtitle: "metaads.insights", appId: "metaads", at: [0, 1], config: { action: "metaads.insights", "input.range": "last_7d" } },
      { id: "m2", kind: "tool", title: "Google Ads", subtitle: "googleads.report", appId: "googleads", at: [1, 1], config: { action: "googleads.report", "input.range": "last_7d" } },
      { id: "m3", kind: "tool", title: "GA4", subtitle: "ga4.report", appId: "ga4", at: [2, 1], config: { action: "ga4.report", "input.range": "last_7d" } },
      { id: "c1", kind: "code", title: "Channel math", subtitle: "Python · CPA/ROAS + chart", appId: "sandbox", at: [1, 2], config: { language: "python", code: PERF_CODE } },
      { id: "a1", kind: "agent", title: "Insights & reallocation", at: [1, 3], config: { model: SONNET, instructions: "Using the channel table (not your own arithmetic), give 3 insights and a budget reallocation for next week in rupees that keeps total spend the same. Explain the expected effect." } },
      { id: "ap1", kind: "approval", title: "Growth lead approval", subtitle: "Admin · 48h", at: [1, 4], config: { approvers: "Role: Admin", timeout: "48h" } },
      { id: "s1", kind: "send", title: "Post to #growth", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#growth", message: "*Weekly marketing review* — spend {{ inr(steps.c1.total_spend) }}\n{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "m1"), e("t1", "m2"), e("t1", "m3"), e("m1", "c1"), e("m2", "c1"), e("m3", "c1"), e("c1", "a1"), e("a1", "ap1"), e("ap1", "s1", "approved")],
  },
);

const CONTENT = tpl(
  { id: "ae-content-studio", name: "Content Studio", description: "Turns a brief into on-brand blog, LinkedIn and email copy, checks it against your brand guidelines and adds it to the content calendar.", emoji: "✍️", color: "#7C3AED", category: "Marketing", apps: ["gsheets", "slack"], interaction: "queue" },
  {
    trigger: "Content brief submitted",
    nodes: [
      { id: "t1", kind: "trigger", title: "Brief submitted", subtitle: "topic, audience, CTA", at: [1, 0], config: { triggerType: "queue" } },
      { id: "k1", kind: "kb", title: "Brand guidelines", at: [1, 1], config: { kb: "Brand & messaging", query: "brand voice tone messaging pillars claims we can't make", topK: 6 } },
      { id: "a1", kind: "agent", title: "Draft variants", at: [1, 2], config: { model: OPUS, instructions: "Write: a 700-word blog post, 2 LinkedIn posts and a 120-word email for the brief, in the brand voice. Avoid any claim the guidelines forbid. Add a one-line SEO title and meta description.", output: '{"blog": "string", "linkedin": "array", "email": "string", "seo_title": "string", "meta_description": "string"}' } },
      { id: "ap1", kind: "approval", title: "Brand review", subtitle: "Admin · 48h", at: [1, 3], config: { approvers: "Role: Admin", timeout: "48h", preview: { Title: "{{ steps.a1.seo_title }}", Topic: "{{ trigger.topic }}" } } },
      { id: "g1", kind: "tool", title: "Add to content calendar", subtitle: "gsheets.values.append", appId: "gsheets", at: [1, 4], config: { action: "gsheets.values.append", "input.spreadsheet_id": "{{ trigger.calendar_sheet ?? '' }}", "input.rows": "{{ [[today(), trigger.topic, steps.a1.seo_title, 'Approved']] }}", onError: "continue" } },
      { id: "s1", kind: "send", title: "Share drafts", appId: "slack", at: [1, 5], config: { channel: "slack", to: "#marketing", message: "Approved content ready: *{{ steps.a1.seo_title }}*" } },
    ],
    edges: [e("t1", "k1"), e("k1", "a1"), e("a1", "ap1"), e("ap1", "g1", "approved"), e("g1", "s1")],
  },
);

const SEO = tpl(
  { id: "ae-seo-brief", name: "SEO Brief Writer", description: "Reads the pages ranking for a keyword and writes a content brief: search intent, outline, questions to answer and internal links.", emoji: "🔍", color: "#6366F1", category: "Marketing", apps: ["web"], interaction: "queue" },
  {
    trigger: "Keyword requested",
    nodes: [
      { id: "t1", kind: "trigger", title: "Keyword requested", subtitle: "keyword, competitor_urls[]", at: [1, 0], config: { triggerType: "queue" } },
      { id: "m1", kind: "map", title: "Read ranking pages", subtitle: "web.fetch", at: [1, 1], config: { items: "{{ trigger.competitor_urls ?? [] }}", mode: "tool", action: "web.fetch", "input.url": "{{ item }}", concurrency: 4, max: 8, onError: "continue" } },
      { id: "a1", kind: "agent", title: "Write the brief", at: [1, 2], config: { model: SONNET, instructions: "Write an SEO content brief for '{{ trigger.keyword }}': intent, target reader, H1/H2 outline, questions to answer, gaps competitors miss, word count and internal links." } },
      { id: "f1", kind: "tool", title: "Save brief", subtitle: "artifact.create", appId: "sandbox", at: [1, 3], config: { action: "artifact.create", "input.kind": "doc", "input.title": "SEO brief — {{ trigger.keyword }}", "input.content": "{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "m1"), e("m1", "a1"), e("a1", "f1")],
  },
);

const COMPETITOR = tpl(
  { id: "ae-competitor-watch", name: "Competitor Watch", description: "Checks competitors' pricing and product pages weekly and tells sales and marketing what changed.", emoji: "👀", color: "#4F46E5", category: "Marketing", apps: ["web", "slack"], interaction: "scheduled" },
  {
    trigger: "Every Wednesday 11:00 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Every Wednesday", subtitle: "Schedule", at: [1, 0], config: { triggerType: "schedule", cron: "0 11 * * WED", timezone: "Asia/Kolkata" } },
      { id: "m1", kind: "map", title: "Read competitor pages", subtitle: "web.fetch", at: [1, 1], config: { items: "{{ trigger.urls ?? [] }}", mode: "tool", action: "web.fetch", "input.url": "{{ item }}", concurrency: 4, onError: "continue" } },
      { id: "r1", kind: "tool", title: "Last week's notes", subtitle: "memory.read", appId: "anvita", at: [0, 2], config: { action: "memory.read", "input.query": "competitor pricing features" } },
      { id: "a1", kind: "agent", title: "What changed", at: [1, 2], config: { model: SONNET, instructions: "Compare the pages with what we knew (memory). Report pricing, packaging, feature and messaging changes, and a talk track for sales. Say 'no material changes' when nothing changed." } },
      { id: "s1", kind: "send", title: "Post to #competition", appId: "slack", at: [1, 3], config: { channel: "slack", to: "#competition", message: "{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "m1"), e("t1", "r1"), e("m1", "a1"), e("r1", "a1"), e("a1", "s1")],
  },
);

// ─── Healthcare administration ─────────────────────────────────────────────────

const HEALTH_GUARD = "You support hospital and clinic administration only. Never diagnose, triage medically, recommend treatment or interpret results. For any emergency or worrying symptom tell the person to call 108 or go to the nearest emergency department. Share patient information only with the verified patient or staff.";

const APPOINTMENTS = tpl(
  { id: "ae-patient-appointments", name: "Patient Appointment Coordinator", description: "Books, reschedules and cancels appointments on WhatsApp in the patient's language, sends reminders and routes emergencies to 108 immediately.", emoji: "🏥", color: "#0891B2", category: "Healthcare", apps: ["whatsapp", "gcal"], interaction: "chat", popular: true },
  {
    channels: ["WhatsApp", "Web widget"],
    trigger: "Patient message",
    instructions: HEALTH_GUARD,
    nodes: [
      { id: "t1", kind: "trigger", title: "Patient message", subtitle: "WhatsApp · web", appId: "whatsapp", at: [1, 0], config: { triggerType: "channel", languages: ["English", "Hindi", "Tamil", "Telugu", "Kannada", "Marathi", "Bengali"] } },
      { id: "a1", kind: "agent", title: "Understand", at: [1, 1], config: { model: HAIKU, instructions: "Classify the patient's message. Anything suggesting an emergency (chest pain, breathlessness, severe bleeding, stroke signs, unconsciousness, suicidal thoughts) is 'emergency'.", output: '{"intent": "book | reschedule | cancel | report_status | billing | emergency | other", "department": "string?", "preferred_date": "string?", "language": "string"}' } },
      { id: "b1", kind: "branch", title: "Route", at: [1, 2], config: { rules: ["emergency: intent = 'emergency'", "book: intent = 'book' or intent = 'reschedule'", "else"] } },
      { id: "s0", kind: "send", title: "Emergency guidance", at: [0, 3], config: { channel: "reply", message: "⚠️ This may be an emergency. Please call 108 now or go to the nearest emergency department. Our emergency desk is also being alerted." } },
      { id: "h0", kind: "handoff", title: "Emergency desk", at: [0, 4], config: { reason: "Possible emergency reported on chat", summary: "{{ trigger.text }}" } },
      { id: "f1", kind: "tool", title: "Doctor availability", subtitle: "gcal.freebusy", appId: "gcal", at: [1, 3], config: { action: "gcal.freebusy", "input.calendar": "{{ department ?? 'OPD' }}", "input.days": 7 } },
      { id: "a2", kind: "agent", title: "Offer slots", at: [1, 4], config: { model: HAIKU, instructions: "Offer the patient up to 3 free slots for the department, in their language, and ask them to reply with a number. Don't ask for medical details." } },
      { id: "a3", kind: "agent", title: "Answer", at: [2, 3], config: { model: HAIKU, kb: "Hospital FAQs", instructions: "Answer from the hospital FAQ passages (timings, location, documents, billing). For report status or anything needing records, say the front desk will message them." } },
      { id: "s1", kind: "send", title: "Reply", at: [1, 5], config: { channel: "reply" } },
    ],
    edges: [e("t1", "a1"), e("a1", "b1"), e("b1", "s0", "emergency"), e("s0", "h0"), e("b1", "f1", "book"), e("f1", "a2"), e("a2", "s1"), e("b1", "a3", "else"), e("a3", "s1")],
  },
);

const PREAUTH = tpl(
  { id: "ae-insurance-preauth", name: "Insurance Pre-Auth & Claims Assistant", description: "Checks cashless and reimbursement claims for missing documents, drafts the pre-authorisation request from the doctor's notes and tracks TPA replies.", emoji: "📑", color: "#0E7490", category: "Healthcare", apps: ["gmail", "slack"], interaction: "queue" },
  {
    trigger: "Claim case opened",
    instructions: HEALTH_GUARD,
    nodes: [
      { id: "t1", kind: "trigger", title: "Claim case", subtitle: "Documents + notes", at: [1, 0], config: { triggerType: "queue", maxDays: 30 } },
      { id: "c1", kind: "tool", title: "Document checklist", subtitle: "health.claim.checklist", appId: "anvita", at: [1, 1], config: { action: "health.claim.checklist", "input.claimType": "{{ trigger.claim_type ?? 'cashless_preauth' }}", "input.planned": "{{ trigger.planned ?? false }}", "input.surgery": "{{ trigger.surgery ?? false }}", "input.accident": "{{ trigger.accident ?? false }}", "input.documents": "{{ trigger.documents ?? [] }}" } },
      { id: "b1", kind: "branch", title: "Complete?", at: [1, 2], config: { rules: ["missing: not steps.c1.complete", "ready: else"] } },
      { id: "s0", kind: "send", title: "Ask for documents", appId: "slack", at: [0, 3], config: { channel: "slack", to: "#tpa-desk", message: "Claim {{ trigger.case_id }}: missing {{ join(steps.c1.missing, ', ') }}" } },
      { id: "a1", kind: "agent", title: "Draft pre-auth letter", at: [1, 3], config: { model: OPUS, instructions: "Draft the pre-authorisation request from the treating doctor's notes exactly as documented (diagnosis, proposed treatment, estimated cost, expected stay). Don't add clinical content that isn't in the notes." } },
      { id: "ap1", kind: "approval", title: "Treating doctor sign-off", subtitle: "Admin · 12h", at: [1, 4], config: { approvers: "Role: Admin", timeout: "12h", preview: { Case: "{{ trigger.case_id }}", Insurer: "{{ trigger.insurer }}", Draft: "{{ truncate(steps.a1.text, 600) }}" } } },
      { id: "g1", kind: "tool", title: "Send to TPA", subtitle: "gmail.drafts.create", appId: "gmail", at: [1, 5], config: { action: "gmail.drafts.create", "input.to": "{{ trigger.tpa_email ?? '' }}", "input.subject": "Pre-authorisation request — {{ trigger.case_id }}", "input.body": "{{ steps.a1.text }}" } },
      { id: "w1", kind: "wait", title: "Wait 6 hours", subtitle: "TPA SLA check", at: [1, 6], config: { duration: "6h" } },
      { id: "s1", kind: "send", title: "Follow up", appId: "slack", at: [1, 7], config: { channel: "slack", to: "#tpa-desk", message: "Pre-auth {{ trigger.case_id }} sent 6 hours ago — check the TPA portal for a query or approval." } },
    ],
    edges: [e("t1", "c1"), e("c1", "b1"), e("b1", "s0", "missing"), e("b1", "a1", "ready"), e("a1", "ap1"), e("ap1", "g1", "approved"), e("g1", "w1"), e("w1", "s1")],
  },
);

const CODING = tpl(
  { id: "ae-medical-coding", name: "Medical Coding Reviewer", description: "Suggests ICD-10 codes from discharge summaries with the supporting text, checks code formats and queues them for a certified coder.", emoji: "🩺", color: "#155E75", category: "Healthcare", apps: ["gsheets"], interaction: "queue" },
  {
    trigger: "Discharge summary finalised",
    instructions: HEALTH_GUARD,
    nodes: [
      { id: "t1", kind: "trigger", title: "Discharge summary", subtitle: "HIS webhook · upload", at: [1, 0], config: { triggerType: "queue" } },
      { id: "a1", kind: "agent", title: "Suggest codes", at: [1, 1], config: { model: OPUS, instructions: "Suggest ICD-10 codes for the documented diagnoses only (principal first), each with the exact supporting phrase from the summary. Don't infer conditions that aren't documented.", output: '{"codes": "array", "evidence": "array"}' } },
      { id: "c1", kind: "tool", title: "Check formats", subtitle: "health.icd10.check", appId: "anvita", at: [1, 2], config: { action: "health.icd10.check", "input.codes": "{{ steps.a1.codes }}" } },
      { id: "ap1", kind: "approval", title: "Certified coder", subtitle: "Admin · 24h", at: [1, 3], config: { approvers: "Role: Admin", timeout: "24h", preview: { Case: "{{ trigger.case_id }}", Codes: "{{ join(steps.a1.codes, ', ') }}" } } },
      { id: "g1", kind: "tool", title: "Coding log", subtitle: "gsheets.values.append", appId: "gsheets", at: [1, 4], config: { action: "gsheets.values.append", "input.spreadsheet_id": "{{ trigger.coding_sheet ?? '' }}", "input.rows": "{{ [[today(), trigger.case_id, join(steps.a1.codes, ' '), 'Coder approved']] }}", onError: "continue" } },
    ],
    edges: [e("t1", "a1"), e("a1", "c1"), e("c1", "ap1"), e("ap1", "g1", "approved")],
  },
);

const DISCHARGE = tpl(
  { id: "ae-discharge-drafter", name: "Discharge Summary Drafter", description: "Drafts the discharge summary from clinical notes in the hospital's format for the treating doctor to edit and sign — never sent without sign-off.", emoji: "📄", color: "#0E7490", category: "Healthcare", apps: [], interaction: "queue" },
  {
    trigger: "Discharge initiated",
    instructions: HEALTH_GUARD,
    nodes: [
      { id: "t1", kind: "trigger", title: "Discharge initiated", subtitle: "Clinical notes", at: [1, 0], config: { triggerType: "queue" } },
      { id: "k1", kind: "kb", title: "Summary format", at: [0, 1], config: { kb: "Clinical documentation", query: "discharge summary format sections NABH", topK: 3 } },
      { id: "a1", kind: "agent", title: "Draft summary", at: [1, 1], config: { model: OPUS, instructions: "Draft the discharge summary using only facts in the notes, in the hospital's section format (diagnosis, history, investigations, treatment given, condition at discharge, medications as prescribed, follow-up). Mark anything missing as [TO CONFIRM]." } },
      { id: "ap1", kind: "approval", title: "Treating doctor sign-off", subtitle: "Required", at: [1, 2], config: { approvers: "Role: Admin", timeout: "12h", onTimeout: "escalate" } },
      { id: "f1", kind: "tool", title: "Save signed draft", subtitle: "artifact.create", appId: "sandbox", at: [1, 3], config: { action: "artifact.create", "input.kind": "doc", "input.title": "Discharge summary {{ trigger.case_id ?? '' }}", "input.content": "{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "k1"), e("t1", "a1"), e("k1", "a1"), e("a1", "ap1"), e("ap1", "f1", "approved")],
  },
);

// ─── Legal & procurement ───────────────────────────────────────────────────────

const CONTRACT = tpl(
  { id: "ae-contract-review", name: "Contract Review Assistant", description: "Reviews vendor and customer contracts against your playbook, flags risky clauses with suggested redlines and routes high-risk ones to legal.", emoji: "⚖️", color: "#334155", category: "Legal", apps: ["slack"], interaction: "queue", popular: true },
  {
    trigger: "Contract uploaded",
    nodes: [
      { id: "t1", kind: "trigger", title: "Contract uploaded", subtitle: "PDF · DOCX · email", at: [1, 0], config: { triggerType: "queue" } },
      { id: "k1", kind: "kb", title: "Legal playbook", at: [0, 1], config: { kb: "Legal playbook", query: "limitation of liability indemnity termination governing law data protection IP payment terms", topK: 8 } },
      { id: "a1", kind: "agent", title: "Clause review", at: [1, 1], config: { model: OPUS, instructions: "Review the contract against the playbook. For each deviation give the clause, why it's a risk, the playbook position and a suggested redline. Check DPDP data-processing terms, stamp duty and Indian governing law/jurisdiction.", output: '{"risk": "low | medium | high", "issues": "array", "summary": "string"}' } },
      { id: "b1", kind: "branch", title: "High risk?", at: [1, 2], config: { rules: ["high: steps.a1.risk = 'high'", "else"] } },
      { id: "ap1", kind: "approval", title: "Legal counsel", subtitle: "Owner · 3d", at: [0, 3], config: { approvers: "Role: Owner", timeout: "3d", preview: { Contract: "{{ trigger.title ?? 'Contract' }}", Risk: "{{ steps.a1.risk }}", Issues: "{{ len(steps.a1.issues) }}" } } },
      { id: "f1", kind: "tool", title: "Review memo", subtitle: "artifact.create", appId: "sandbox", at: [1, 4], config: { action: "artifact.create", "input.kind": "doc", "input.title": "Contract review — {{ trigger.title ?? 'contract' }}", "input.content": "{{ steps.a1.summary }}\n\n{{ json(steps.a1.issues) }}" } },
      { id: "s1", kind: "send", title: "Notify requester", appId: "slack", at: [1, 5], config: { channel: "slack", to: "{{ trigger.requester_channel ?? '#legal' }}", message: "Contract review: {{ steps.a1.risk }} risk — {{ steps.a1.summary }}" } },
    ],
    edges: [e("t1", "k1"), e("t1", "a1"), e("k1", "a1"), e("a1", "b1"), e("b1", "ap1", "high"), e("b1", "f1", "else"), e("ap1", "f1", "approved"), e("f1", "s1")],
  },
);

const PURCHASE = tpl(
  { id: "ae-purchase-requests", name: "Purchase Request Approver", description: "Checks purchase requests against budget and procurement policy, routes them by amount and logs approved POs.", emoji: "🛒", color: "#475569", category: "Operations", apps: ["gsheets", "slack"], interaction: "queue" },
  {
    trigger: "Purchase request raised",
    nodes: [
      { id: "t1", kind: "trigger", title: "Purchase request", subtitle: "item, amount, vendor, cost centre", at: [1, 0], config: { triggerType: "queue" } },
      { id: "k1", kind: "kb", title: "Procurement policy", at: [1, 1], config: { kb: "Finance SOPs", query: "procurement policy approval limits three quotes preferred vendors", topK: 5 } },
      { id: "a1", kind: "agent", title: "Policy check", at: [1, 2], config: { model: SONNET, instructions: "Check the request against the policy: quotes needed, preferred vendor, budget head, and the approval level by amount.", output: '{"compliant": "boolean", "issues": "array", "level": "manager | finance | owner"}' } },
      { id: "b1", kind: "branch", title: "Approval level", at: [1, 3], config: { rules: ["owner: trigger.amount > 500000 or steps.a1.level = 'owner'", "finance: trigger.amount > 50000", "manager: else"] } },
      { id: "ap1", kind: "approval", title: "Owner approval", subtitle: "Owner · 48h", at: [0, 4], config: { approvers: "Role: Owner", timeout: "48h", preview: { Item: "{{ trigger.item }}", Amount: "{{ inr(trigger.amount) }}", Vendor: "{{ trigger.vendor }}" } } },
      { id: "ap2", kind: "approval", title: "Finance approval", subtitle: "Finance · 48h", at: [1, 4], config: { approvers: "Group: Finance", timeout: "48h", preview: { Item: "{{ trigger.item }}", Amount: "{{ inr(trigger.amount) }}" } } },
      { id: "ap3", kind: "approval", title: "Manager approval", subtitle: "Admin · 24h", at: [2, 4], config: { approvers: "Role: Admin", timeout: "24h" } },
      { id: "g1", kind: "tool", title: "PO register", subtitle: "gsheets.values.append", appId: "gsheets", at: [1, 5], config: { action: "gsheets.values.append", "input.spreadsheet_id": "{{ trigger.po_sheet ?? '' }}", "input.rows": "{{ [[today(), trigger.item, trigger.vendor, trigger.amount, trigger.cost_centre ?? '', 'Approved']] }}", onError: "continue" } },
      { id: "s1", kind: "send", title: "Confirm", appId: "slack", at: [1, 6], config: { channel: "slack", to: "#procurement", message: "PR approved: {{ trigger.item }} · {{ inr(trigger.amount) }} · {{ trigger.vendor }}" } },
    ],
    edges: [e("t1", "k1"), e("k1", "a1"), e("a1", "b1"), e("b1", "ap1", "owner"), e("b1", "ap2", "finance"), e("b1", "ap3", "manager"), e("ap1", "g1", "approved"), e("ap2", "g1", "approved"), e("ap3", "g1", "approved"), e("g1", "s1")],
  },
);

// ─── Leadership ────────────────────────────────────────────────────────────────

const BRIEFING = tpl(
  { id: "ae-morning-briefing", name: "Founder's Morning Briefing", description: "Every weekday at 8:30 — yesterday's sales, cash, pipeline, support load, approvals waiting and today's meetings in one message.", emoji: "☀️", color: "#F59E0B", category: "Leadership", apps: ["shopify", "hubspot", "zendesk", "gcal", "slack"], interaction: "scheduled", popular: true },
  {
    trigger: "Weekdays 08:30 IST",
    nodes: [
      { id: "t1", kind: "trigger", title: "Weekdays 08:30", subtitle: "Schedule", at: [2, 0], config: { triggerType: "schedule", cron: "30 8 * * 1-5", timezone: "Asia/Kolkata" } },
      { id: "o1", kind: "tool", title: "Yesterday's orders", subtitle: "shopify.orders.search", appId: "shopify", at: [0, 1], config: { action: "shopify.orders.search", "input.range": "yesterday", onError: "continue" } },
      { id: "d1", kind: "tool", title: "Pipeline", subtitle: "hubspot.deals.search", appId: "hubspot", at: [1, 1], config: { action: "hubspot.deals.search", "input.range": "last_7d", onError: "continue" } },
      { id: "z1", kind: "tool", title: "Support queue", subtitle: "zendesk.tickets.search", appId: "zendesk", at: [2, 1], config: { action: "zendesk.tickets.search", "input.query": "status:open", onError: "continue" } },
      { id: "c1", kind: "tool", title: "Today's meetings", subtitle: "gcal.events.list", appId: "gcal", at: [3, 1], config: { action: "gcal.events.list", "input.days": 1, onError: "continue" } },
      { id: "x1", kind: "tool", title: "Due this month", subtitle: "compliance.calendar", appId: "anvita", at: [4, 1], config: { action: "compliance.calendar" } },
      { id: "a1", kind: "agent", title: "Write the briefing", at: [2, 2], config: { model: SONNET, instructions: "Write a crisp morning briefing (under 180 words): sales vs the previous day, pipeline movement, support backlog and anything urgent, today's meetings with one prep note each, and compliance deadlines in the next 7 days. End with the top 3 things to do today." } },
      { id: "s1", kind: "send", title: "DM the founder", appId: "slack", at: [2, 3], config: { channel: "slack", to: "{{ trigger.channel ?? '#leadership' }}", message: "☀️ *Good morning*\n{{ steps.a1.text }}" } },
    ],
    edges: [e("t1", "o1"), e("t1", "d1"), e("t1", "z1"), e("t1", "c1"), e("t1", "x1"), e("o1", "a1"), e("d1", "a1"), e("z1", "a1"), e("c1", "a1"), e("x1", "a1"), e("a1", "s1")],
  },
);

export const EMPLOYEE_TEMPLATES: WorkflowTemplate[] = [
  AP_CLERK, BANK_RECON, CASH, CLOSE, EXPENSE, VENDOR_KYC,
  GSTR2B, TDS, CALENDAR, ITR,
  JE_AUDIT, CONTROLS, VENDOR_AUDIT,
  DPDP, ATTEST, REGWATCH, TPRM,
  VULN, PHISH, ACCESS, QUESTIONNAIRE, INCIDENT,
  OFFBOARD, PAYROLL, HR_HELP, INTERVIEWS,
  DEAL_DESK, CALL_NOTES, CRM_HYGIENE, RENEWALS,
  PERF, CONTENT, SEO, COMPETITOR,
  APPOINTMENTS, PREAUTH, CODING, DISCHARGE,
  CONTRACT, PURCHASE, BRIEFING,
];
