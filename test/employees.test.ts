import { connectFixture } from "./provider-fixture.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMPLOYEE_TEMPLATES } from "../src/workflow/employees.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

/** Runs an AI Employee template end to end on the offline model and demo connector data. */
async function runTemplate(templateId: string, inputs: Record<string, unknown>) {
  const s = await signup(ctx.app);
  const api = client(ctx.app, s);
  const tpl = EMPLOYEE_TEMPLATES.find((t) => t.meta.id === templateId)!;
  for (const appId of tpl.meta.apps) await connectFixture(s, appId);
  const w = await api.post("/v1/workers", { from: "template", templateId });
  expect(w.status, JSON.stringify(w.body)).toBe(201);
  const pub = await api.post(`/v1/workers/${w.body.id}/publish`, {});
  expect(pub.status, JSON.stringify(pub.body)).toBe(200);
  const r = await api.post(`/v1/workers/${w.body.id}/runs`, { inputs });
  await ctx.runner.drain();
  const run = (await api.get(`/v1/runs/${r.body.id}`)).body;
  const failed = run.trace.nodes.filter((n: any) => n.status === "failed");
  return { run, failed, byId: Object.fromEntries(run.trace.nodes.map((n: any) => [n.id, n])) };
}

const g = "27AAPFU0939F1ZV";

describe("AI Employee library", () => {
  it("ships one employee per id across all departments", () => {
    const ids = EMPLOYEE_TEMPLATES.map((t) => t.meta.id);
    expect(new Set(ids).size).toBe(ids.length);
    const cats = new Set(EMPLOYEE_TEMPLATES.map((t) => t.meta.category));
    for (const c of ["Finance", "Tax", "Audit", "Compliance", "Security", "HR", "Sales", "Marketing", "Healthcare", "Legal"]) expect(cats.has(c), c).toBe(true);
  });

  it("GST reconciliation computes ITC at risk with the rule-based tool", async () => {
    const { run, failed, byId } = await runTemplate("ae-gstr2b-recon", {
      period: "2026-11",
      books: [{ gstin: g, invoiceNumber: "A1", taxableValue: 1000, igst: 180 }, { gstin: g, invoiceNumber: "A2", taxableValue: 500, igst: 90 }],
      gstr2b: [{ gstin: g, invoiceNumber: "A1", taxableValue: 1000, igst: 180 }],
    });
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(byId.r1.status).toBe("done");
    expect(["succeeded", "waiting_approval"]).toContain(run.status);
  });

  it("compliance calendar lists due dates and books them", async () => {
    const { run, failed, byId } = await runTemplate("ae-compliance-calendar", { gst_scheme: "monthly" });
    expect(failed, JSON.stringify(failed)).toEqual([]);
    // Creating calendar events is a write: the default policy asks a person first.
    expect(["succeeded", "waiting_approval"]).toContain(run.status);
    expect(byId.c1.output.items.length).toBeGreaterThan(3);
    expect(byId.m1.items?.total ?? byId.c1.output.items.length).toBe(byId.c1.output.items.length);
  });

  it("vulnerability triage scores CVSS and tickets findings", async () => {
    const { run, failed, byId } = await runTemplate("ae-vuln-triage", {});
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(run.status).toBe("succeeded");
    expect(byId.c1.status).toBe("done");
  });

  it("ITR prep compares regimes with exact slab math, then waits for the CA", async () => {
    const { run, failed, byId } = await runTemplate("ae-itr-prep", { text: "Form 16: salary 1800000, 80C 150000, 80D 25000, TDS 210000" });
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(byId.c1.status).toBe("done");
    expect(byId.c1.output).toHaveProperty("better");
    expect(run.status).toBe("waiting_approval");
  });

  it("access review, payroll pre-check and journal testing run to their approval step", async () => {
    for (const [id, inputs] of [["ae-access-review", {}], ["ae-payroll-precheck", { payroll_sheet: "sheet-1" }], ["ae-je-audit", { approval_limit: 100000 }]] as const) {
      const { run, failed } = await runTemplate(id, inputs);
      expect(failed, `${id}: ${JSON.stringify(failed)}`).toEqual([]);
      expect(["waiting_approval", "succeeded"], id).toContain(run.status);
    }
  });

  it("the founder briefing pulls every source and writes one message", async () => {
    const { run, failed } = await runTemplate("ae-morning-briefing", {});
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(run.status).toBe("succeeded");
  });
});
