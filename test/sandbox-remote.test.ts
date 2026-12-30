import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { pingSandboxService, runInSandbox, sandboxAvailable } from "../src/sandbox/index.js";

// The sandbox service (sandbox/server.mjs) as Railway runs it, reached the way the API and worker reach it.
const PORT = 17070 + Math.floor(Math.random() * 1000);
const TOKEN = randomBytes(24).toString("hex");
const mutable = config as { -readonly [K in keyof typeof config]: (typeof config)[K] };
const saved = { provider: config.SANDBOX_PROVIDER, url: config.SANDBOX_URL, token: config.SANDBOX_TOKEN };
let server: ChildProcess;

beforeAll(async () => {
  server = spawn(process.execPath, [fileURLToPath(new URL("../sandbox/server.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, SANDBOX_TOKEN: TOKEN, SANDBOX_PORT: String(PORT), SANDBOX_HOST: "127.0.0.1", SANDBOX_RUNTIME_DIR: fileURLToPath(new URL("../src/sandbox/runtime/", import.meta.url)), SANDBOX_TIMEOUT_MS: "20000" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    server.stdout!.on("data", (d: Buffer) => d.toString().includes("sandbox listening") && resolve());
    server.on("exit", (c) => reject(new Error(`sandbox service exited ${c}`)));
  });
  Object.assign(mutable, { SANDBOX_PROVIDER: "remote", SANDBOX_URL: `tcp://127.0.0.1:${PORT}`, SANDBOX_TOKEN: TOKEN });
});

afterAll(() => {
  Object.assign(mutable, { SANDBOX_PROVIDER: saved.provider, SANDBOX_URL: saved.url, SANDBOX_TOKEN: saved.token });
  server?.kill("SIGTERM");
});

describe("remote code sandbox (the service Railway runs)", () => {
  it("runs Python with inputs, tool calls and files, and JavaScript", async () => {
    expect(sandboxAvailable()).toBe(true);
    expect((await pingSandboxService()).ok).toBe(true);
    const py = await runInSandbox({
      language: "python",
      code: "deals = tools.hubspot.deals.search(range='last_7d')\nfiles.csv('deals.csv', deals['rows'])\nprint('working')\nreturn {'total': sum(r['amount'] for r in deals['rows']) * inputs['fx']}",
      inputs: { fx: 2 },
      onToolCall: async (action) => {
        expect(action).toBe("hubspot.deals.search");
        return { rows: [{ amount: 10 }, { amount: 5 }] };
      },
    });
    expect(py).toMatchObject({ ok: true, result: { total: 30 }, provider: "remote", toolCalls: 1 });
    expect(py.logs).toContain("working");
    expect(py.files.map((f) => f.name)).toEqual(["deals.csv"]);
    expect(py.files[0].data.toString()).toContain("amount");
    const js = await runInSandbox({ language: "javascript", code: "return inputs.a * 7", inputs: { a: 6 } });
    expect(js).toMatchObject({ ok: true, result: 42 });
  });

  it("reports code errors and timeouts, and runs more jobs than slots", async () => {
    const bad = await runInSandbox({ language: "python", code: "raise ValueError('bad data')" });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/ValueError: bad data/);
    const slow = await runInSandbox({ language: "python", code: "import time\ntime.sleep(30)", timeoutMs: 1500 });
    expect(slow.error).toMatch(/Timed out/);
    const many = await Promise.all(Array.from({ length: 6 }, (_, i) => runInSandbox({ language: "python", code: `return ${i} + 1` })));
    expect(many.map((r) => r.result)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("refuses callers without the token", async () => {
    mutable.SANDBOX_TOKEN = "x".repeat(40);
    try {
      expect((await pingSandboxService()).ok).toBe(false);
      const r = await runInSandbox({ language: "python", code: "return 1" });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/SANDBOX_TOKEN/);
    } finally {
      mutable.SANDBOX_TOKEN = TOKEN;
    }
  });
});
