import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, sandboxProvider } from "../config.js";

/**
 * Code sandbox (architecture §4.6). Each run gets a fresh interpreter in an isolated environment
 * with no network; the only way out is a line-delimited JSON protocol on stdin/stdout through
 * which code calls workspace tools (policy-checked by the host) and returns its result and files.
 */

export type SandboxLanguage = "python" | "javascript";

export interface SandboxFile {
  name: string;
  data: Buffer;
}

export interface SandboxRequest {
  language: SandboxLanguage;
  code: string;
  inputs?: unknown;
  files?: SandboxFile[];
  timeoutMs?: number;
  /** Called for every `tools.<app>.<action>(...)` the code makes. Throw to fail that call. */
  onToolCall?: (action: string, input: Record<string, unknown>) => Promise<unknown>;
}

export interface SandboxResult {
  ok: boolean;
  result: unknown;
  error: string | null;
  logs: string;
  files: SandboxFile[];
  durationMs: number;
  toolCalls: number;
  provider: string;
}

const RUNNERS = {
  python: readFileSync(new URL("./runtime/runner.py", import.meta.url), "utf8"),
  javascript: readFileSync(new URL("./runtime/runner.mjs", import.meta.url), "utf8"),
};
const MAX_LOG_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 40 * 1024 * 1024;
const MAX_TOOL_CALLS = 200;

export class SandboxUnavailableError extends Error {}

// ─── Concurrency gate ──────────────────────────────────────────────────────────

let active = 0;
const queue: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= config.SANDBOX_MAX_CONCURRENCY) await new Promise<void>((r) => queue.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    queue.shift()?.();
  }
}

// ─── Providers ─────────────────────────────────────────────────────────────────

interface Launch {
  cmd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  kill?: () => void;
  cleanup?: () => Promise<void>;
}

function interpreter(language: SandboxLanguage, python: string): string[] {
  return language === "python" ? [python, "-u", "-I", "-c", RUNNERS.python] : ["node", `--max-old-space-size=${Math.max(64, Math.floor(config.SANDBOX_MEMORY_MB * 0.75))}`, "--input-type=module", "-e", RUNNERS.javascript];
}

function dockerLaunch(language: SandboxLanguage): Launch {
  const name = `anvita-sbx-${randomBytes(6).toString("hex")}`;
  const mem = `${config.SANDBOX_MEMORY_MB}m`;
  return {
    cmd: config.SANDBOX_DOCKER_BIN,
    args: [
      "run", "--rm", "-i", "--name", name,
      "--network", "none",
      "--memory", mem, "--memory-swap", mem,
      "--cpus", String(config.SANDBOX_CPUS),
      "--pids-limit", "256",
      "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
      "--tmpfs", "/work:rw,nosuid,nodev,size=512m,uid=10001,gid=10001",
      "--user", "10001:10001",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--ulimit", "nofile=256:256",
      "-e", "ANVITA_WORK=/work", "-e", "HOME=/tmp", "-e", "MPLBACKEND=Agg", "-e", "MPLCONFIGDIR=/tmp",
      config.SANDBOX_IMAGE,
      ...interpreter(language, "python"),
    ],
    kill: () => void spawn(config.SANDBOX_DOCKER_BIN, ["kill", name], { stdio: "ignore" }).on("error", () => {}),
  };
}

let unshareOk: boolean | null = null;
function canUnshare() {
  unshareOk ??= spawnSync("unshare", ["--user", "--map-root-user", "--net", "true"], { stdio: "ignore" }).status === 0;
  return unshareOk;
}

async function processLaunch(language: SandboxLanguage): Promise<Launch> {
  const work = await mkdtemp(join(tmpdir(), "anvita-sbx-"));
  const cmd = interpreter(language, "python3");
  // Separate user + network namespace (no network at all) when the kernel allows it, plus rlimits.
  const limits = ["prlimit", `--cpu=${Math.ceil(config.SANDBOX_TIMEOUT_MS / 1000) + 5}`, `--fsize=${512 * 1024 * 1024}`, "--nofile=256", ...(language === "python" ? [`--as=${config.SANDBOX_MEMORY_MB * 2 * 1024 * 1024}`] : []), "--"];
  const wrapped = [...(canUnshare() ? ["unshare", "--user", "--map-root-user", "--net", "--"] : []), ...limits, ...cmd];
  return {
    cmd: wrapped[0],
    args: wrapped.slice(1),
    cwd: work,
    env: { PATH: process.env.PATH, HOME: work, LANG: "C.UTF-8", ANVITA_WORK: work, MPLBACKEND: "Agg", MPLCONFIGDIR: work, PYTHONDONTWRITEBYTECODE: "1" },
    cleanup: () => rm(work, { recursive: true, force: true }),
  };
}

/** What `execute` needs from a running interpreter: a local child process or the sandbox service. */
interface SandboxChild {
  stdin: { write(s: string): unknown; destroyed: boolean; on(ev: "error", fn: () => void): unknown };
  stdout: NodeJS.ReadableStream & { setEncoding(e: BufferEncoding): unknown };
  stderr: NodeJS.ReadableStream & { setEncoding(e: BufferEncoding): unknown };
  exitCode: number | null;
  kill(signal?: NodeJS.Signals): unknown;
  on(ev: "error", fn: (e: Error) => void): unknown;
  on(ev: "close", fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

/**
 * The sandbox service (sandbox/server.mjs) over the private network: one TCP connection per run.
 * After a hello line with the token, it relays the runner's stdin/stdout unchanged; stderr arrives
 * as {"t":"log"} lines and the end as {"t":"exit"}.
 */
function remoteChild(language: SandboxLanguage): SandboxChild {
  if (!config.SANDBOX_URL || !config.SANDBOX_TOKEN) throw new SandboxUnavailableError("The code sandbox service isn't configured (SANDBOX_URL and SANDBOX_TOKEN)");
  const url = new URL(config.SANDBOX_URL.replace(/^tcp:/, "http:"));
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const sock = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) });
  sock.setNoDelay(true);
  let ended = false;
  const child: SandboxChild = {
    stdin: {
      get destroyed() {
        return sock.destroyed;
      },
      write: (s: string) => sock.write(s),
      on: () => undefined,
    },
    stdout,
    stderr,
    exitCode: null,
    kill: () => sock.destroy(),
    on: (ev: string, fn: (...a: never[]) => void) => events.on(ev, fn as (...a: unknown[]) => void),
  } as SandboxChild;
  const end = (code: number | null, signal: NodeJS.Signals | null) => {
    if (ended) return;
    ended = true;
    child.exitCode = code;
    stdout.end();
    stderr.end();
    // Let the last stdout lines reach the parser before "close".
    setImmediate(() => events.emit("close", code, signal));
  };
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (d: string) => {
    buf += d;
    if (buf.length > MAX_LINE_BYTES + 1024) {
      stderr.write("Sandbox output too large\n");
      sock.destroy();
      return;
    }
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.startsWith('{"t":"log"')) {
        try {
          stderr.write(String((JSON.parse(line) as { d?: unknown }).d ?? ""));
        } catch {}
      } else if (line.startsWith('{"t":"exit"')) {
        try {
          const m = JSON.parse(line) as { code?: number | null; signal?: NodeJS.Signals | null; error?: string };
          if (m.error) stderr.write(`${m.error}\n`);
          end(m.code ?? null, m.signal ?? null);
        } catch {
          end(1, null);
        }
      } else stdout.write(`${line}\n`);
    }
  });
  let connected = false;
  sock.on("connect", () => (connected = true));
  sock.on("error", (e) => {
    if (!connected) events.emit("error", e);
  });
  sock.on("close", () => {
    if (!ended) {
      stderr.write("Lost the connection to the code sandbox service (it restarted, or SANDBOX_TOKEN doesn't match)\n");
      end(1, null);
    }
  });
  sock.write(`${JSON.stringify({ auth: config.SANDBOX_TOKEN, language })}\n`);
  return child;
}

/** Ask the sandbox service whether it's up and how it isolates runs (for health checks and ops). */
export async function pingSandboxService(timeoutMs = 5000): Promise<{ ok: boolean; isolation?: Record<string, boolean>; error?: string }> {
  if (!config.SANDBOX_URL || !config.SANDBOX_TOKEN) return { ok: false, error: "not configured" };
  const url = new URL(config.SANDBOX_URL.replace(/^tcp:/, "http:"));
  return new Promise((resolve) => {
    const sock = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) });
    let buf = "";
    const done = (r: { ok: boolean; isolation?: Record<string, boolean>; error?: string }) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: false, error: "timed out" }), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => {
      buf += d;
      if (!buf.includes("\n")) return;
      try {
        const m = JSON.parse(buf.slice(0, buf.indexOf("\n"))) as { pong?: boolean; isolation?: Record<string, boolean> };
        done(m.pong ? { ok: true, isolation: m.isolation } : { ok: false, error: "unexpected answer" });
      } catch {
        done({ ok: false, error: "unexpected answer" });
      }
    });
    sock.on("error", (e) => done({ ok: false, error: e.message }));
    sock.on("close", () => done({ ok: false, error: "closed (wrong token?)" }));
    sock.write(`${JSON.stringify({ auth: config.SANDBOX_TOKEN, ping: true })}\n`);
  });
}

// ─── Run ───────────────────────────────────────────────────────────────────────

export function sandboxAvailable() {
  const p = sandboxProvider();
  return p === "remote" ? !!(config.SANDBOX_URL && config.SANDBOX_TOKEN) : p !== "disabled";
}

export async function runInSandbox(req: SandboxRequest): Promise<SandboxResult> {
  const provider = sandboxProvider();
  if (provider === "disabled") throw new SandboxUnavailableError("Code execution is disabled on this deployment (SANDBOX_PROVIDER=disabled)");
  return slot(() => execute(req, provider));
}

async function execute(req: SandboxRequest, provider: "remote" | "docker" | "process"): Promise<SandboxResult> {
  const launch: Launch | null = provider === "remote" ? null : provider === "docker" ? dockerLaunch(req.language) : await processLaunch(req.language);
  const started = Date.now();
  const timeoutMs = Math.min(req.timeoutMs ?? config.SANDBOX_TIMEOUT_MS, config.SANDBOX_TIMEOUT_MS);
  let logs = "";
  let logsTruncated = false;
  let toolCalls = 0;

  try {
    return await new Promise<SandboxResult>((resolve) => {
      const child: SandboxChild = launch ? (spawn(launch.cmd, launch.args, { cwd: launch.cwd, env: launch.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] }) as unknown as SandboxChild) : remoteChild(req.language);
      let settled = false;
      let pending = "";
      const finish = (r: Omit<SandboxResult, "logs" | "durationMs" | "toolCalls" | "provider">) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child.exitCode === null) {
          launch?.kill?.();
          child.kill("SIGKILL");
        }
        resolve({ ...r, logs: logsTruncated ? `${logs}\n… [logs truncated]` : logs, durationMs: Date.now() - started, toolCalls, provider });
      };
      const fail = (error: string) => finish({ ok: false, result: null, error, files: [] });
      const timer = setTimeout(() => fail(`Timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs);

      const write = (msg: unknown) => {
        if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(msg)}\n`);
      };

      child.on("error", (e) =>
        fail(
          provider === "remote"
            ? `Couldn't reach the code sandbox service: ${e.message}`
            : provider === "docker"
              ? `Couldn't start the sandbox container: ${e.message}. Is Docker available and ${config.SANDBOX_IMAGE} pulled?`
              : `Couldn't start the interpreter: ${e.message}`,
        ),
      );
      child.stdin.on("error", () => {});
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        if (logs.length < MAX_LOG_BYTES) logs += d.slice(0, MAX_LOG_BYTES - logs.length);
        else logsTruncated = true;
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        pending += d;
        if (pending.length > MAX_LINE_BYTES) return fail("Sandbox output too large");
        let i: number;
        while ((i = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, i);
          pending = pending.slice(i + 1);
          let msg: { t?: string; id?: number; action?: string; input?: Record<string, unknown>; ok?: boolean; result?: unknown; error?: string; files?: { name: string; b64: string }[] };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.t === "tool") {
            const id = msg.id;
            if (++toolCalls > MAX_TOOL_CALLS) {
              write({ id, ok: false, error: `Too many tool calls (limit ${MAX_TOOL_CALLS})` });
              continue;
            }
            if (!req.onToolCall) {
              write({ id, ok: false, error: "Tools aren't available in this sandbox" });
              continue;
            }
            req
              .onToolCall(String(msg.action ?? ""), msg.input ?? {})
              .then((output) => write({ id, ok: true, output: output ?? null }))
              .catch((e: unknown) => write({ id, ok: false, error: e instanceof Error ? e.message : String(e) }));
          } else if (msg.t === "done") {
            finish({ ok: !!msg.ok, result: msg.result ?? null, error: msg.ok ? null : msg.error ?? "Failed", files: (msg.files ?? []).map((f) => ({ name: f.name, data: Buffer.from(f.b64, "base64") })) });
          }
        }
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        const tail = logs.trim().split("\n").slice(-6).join("\n");
        fail(code === 137 || signal === "SIGKILL" ? `The sandbox was killed (out of memory or CPU time)${tail ? `\n${tail}` : ""}` : `The sandbox exited unexpectedly (code ${code ?? signal})${tail ? `\n${tail}` : ""}`);
      });

      write({ code: req.code, inputs: req.inputs ?? {}, files: (req.files ?? []).map((f) => ({ name: f.name, b64: f.data.toString("base64") })), limits: { maxFilesBytes: 25 * 1024 * 1024 } });
    });
  } finally {
    await launch?.cleanup?.();
  }
}

// ─── Helpers for callers ───────────────────────────────────────────────────────

const EXT_MIME: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  md: "text/markdown",
  txt: "text/plain",
  html: "text/html",
  xml: "application/xml",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
};

export function describeFile(name: string): { mime: string; kind: "pdf" | "sheet" | "chart" | "dashboard" | "doc" | "app"; text: boolean } {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const mime = EXT_MIME[ext] ?? "application/octet-stream";
  const kind = ext === "pdf" ? "pdf" : ["csv", "tsv", "xlsx", "xls"].includes(ext) ? "sheet" : ["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext) ? "chart" : ext === "html" ? "dashboard" : "doc";
  const text = /^text\//.test(mime) || ["application/json", "application/xml", "image/svg+xml"].includes(mime);
  return { mime, kind, text };
}
