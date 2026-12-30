import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { processIsolation, runInSandbox, SandboxUnavailableError } from "../src/sandbox/index.js";

/** The "process" provider: the interpreter inside this container (what Railway uses). */
const mutable = config as unknown as Record<string, unknown>;
const saved = { provider: config.SANDBOX_PROVIDER, env: config.NODE_ENV };
afterEach(() => Object.assign(mutable, { SANDBOX_PROVIDER: saved.provider, NODE_ENV: saved.env }));

describe("process sandbox", () => {
  it("runs Python and JavaScript with tool calls, logs and files", async () => {
    mutable.SANDBOX_PROVIDER = "process";
    const py = await runInSandbox({
      language: "python",
      code: `print("hello log")\nr = tools.sheets.read({"id": 1})\nfiles.save("out.txt", "hi")\nreturn {"total": sum(r["values"])}`,
      onToolCall: async (action) => (action === "sheets.read" ? { values: [10, 20] } : null),
    });
    expect(py).toMatchObject({ ok: true, result: { total: 30 }, provider: "process", toolCalls: 1 });
    expect(py.logs).toContain("hello log");
    expect(py.files.map((f) => f.name)).toContain("out.txt");

    const js = await runInSandbox({ language: "javascript", code: "return 6 * 7;" });
    expect(js).toMatchObject({ ok: true, result: 42 });
  });

  it("hides the server's settings from code", async () => {
    mutable.SANDBOX_PROVIDER = "process";
    process.env.SANDBOX_SECRET_PROBE = "must-not-leak";
    try {
      const r = await runInSandbox({ language: "python", code: `import os\nreturn os.environ.get("SANDBOX_SECRET_PROBE")` });
      expect(r).toMatchObject({ ok: true, result: null });
    } finally {
      delete process.env.SANDBOX_SECRET_PROBE;
    }
  });

  it("refuses code in production without a separate user, no network and limits", async () => {
    mutable.SANDBOX_PROVIDER = "process";
    mutable.NODE_ENV = "production";
    const iso = processIsolation();
    const full = iso.separateUsers && iso.noNetwork && iso.limits;
    const run = runInSandbox({ language: "python", code: "return 1" });
    if (full) await expect(run).resolves.toMatchObject({ ok: true, result: 1 });
    else await expect(run).rejects.toBeInstanceOf(SandboxUnavailableError);
  });
});
