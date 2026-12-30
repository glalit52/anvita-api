#!/usr/bin/env node
/**
 * Medha's code sandbox service, for hosts that can't start Docker containers (Railway).
 *
 * The API and worker connect over the private network (TCP), send one JSON line
 * `{"auth": SANDBOX_TOKEN, "language": "python" | "javascript"}`, then speak the same
 * line-delimited JSON protocol as a local sandbox: their lines go to the interpreter's stdin,
 * its stdout lines come back unchanged, stderr comes back as `{"t":"log","d":…}` and the end as
 * `{"t":"exit","code":…,"signal":…}`. `{"auth":…,"ping":true}` answers with the isolation in use.
 *
 * This service holds no secrets other than its token and no database access. Each run gets:
 *   - its own throwaway user id (setpriv), so runs can't read each other's files or this process,
 *   - its own empty work folder (mode 700),
 *   - CPU, memory, file-size, open-file and process limits (prlimit),
 *   - no network at all when the platform allows network namespaces (unshare --net),
 *   - a hard kill of everything it started when it ends, times out or the caller hangs up.
 * Dependency-free on purpose: the image holds only Python, Node and the data libraries.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, chown, cp, mkdtemp, readdir, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = process.env;
const PORT = Number(env.SANDBOX_PORT ?? 7070);
const TOKEN = env.SANDBOX_TOKEN ?? "";
const MAX = Math.max(1, Number(env.SANDBOX_MAX_CONCURRENCY ?? 4));
const TIMEOUT_MS = Number(env.SANDBOX_TIMEOUT_MS ?? 120_000);
const MEMORY_MB = Number(env.SANDBOX_MEMORY_MB ?? 1024);
const RUNTIME = env.SANDBOX_RUNTIME_DIR ? new URL(`file://${env.SANDBOX_RUNTIME_DIR.replace(/\/?$/, "/")}`) : new URL("./runtime/", import.meta.url);
const RUNNERS = {
  python: readFileSync(new URL("runner.py", RUNTIME), "utf8"),
  javascript: readFileSync(new URL("runner.mjs", RUNTIME), "utf8"),
};
/** Matplotlib's font cache, built into the image; each run gets a copy so its first chart is fast. */
const MPL_CACHE = env.SANDBOX_MPL_CACHE ?? "/usr/local/share/mpl";
const MAX_HELLO_BYTES = 4096;
const MAX_LOG_BYTES = 64 * 1024;

const log = (msg, extra = {}) => console.log(JSON.stringify({ level: "info", time: new Date().toISOString(), msg, ...extra }));
if (TOKEN.length < 32) {
  console.error("SANDBOX_TOKEN must be set to a random value of at least 32 characters");
  process.exit(1);
}

// ─── What this host lets us do ──────────────────────────────────────────────────

const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }).status === 0;
const root = process.getuid?.() === 0;
const isolation = {
  separateUsers: root && has("setpriv"),
  noNetwork: has("unshare") && spawnSync("unshare", root ? ["--net", "true"] : ["--user", "--map-root-user", "--net", "true"], { stdio: "ignore" }).status === 0,
  limits: has("prlimit"),
};
log("sandbox isolation", isolation);

// ─── Slots: one user id per concurrent run ──────────────────────────────────────

const free = Array.from({ length: MAX }, (_, i) => 20001 + i);
const waiting = [];
async function takeSlot() {
  if (free.length) return free.shift();
  return new Promise((resolve) => waiting.push(resolve));
}
function releaseSlot(uid) {
  const next = waiting.shift();
  if (next) next(uid);
  else free.push(uid);
}

function command(language, uid) {
  const interp =
    language === "python"
      ? ["python3", "-u", "-I", "-c", RUNNERS.python]
      : ["node", `--max-old-space-size=${Math.max(64, Math.floor(MEMORY_MB * 0.75))}`, "--input-type=module", "-e", RUNNERS.javascript];
  const limits = isolation.limits
    ? ["prlimit", `--cpu=${Math.ceil(TIMEOUT_MS / 1000) + 5}`, `--fsize=${512 * 1024 * 1024}`, "--nofile=256", ...(isolation.separateUsers ? ["--nproc=128"] : []), ...(language === "python" ? [`--as=${MEMORY_MB * 2 * 1024 * 1024}`] : []), "--"]
    : [];
  const user = isolation.separateUsers ? ["setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--"] : [];
  const network = isolation.noNetwork ? (root ? ["unshare", "--net", "--"] : ["unshare", "--user", "--map-root-user", "--net", "--"]) : [];
  return [...network, ...user, ...limits, ...interp];
}

const sameToken = (given) => {
  const a = createHash("sha256").update(String(given ?? "")).digest();
  const b = createHash("sha256").update(TOKEN).digest();
  return timingSafeEqual(a, b);
};

async function chownTree(dir, uid) {
  await chown(dir, uid, uid);
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await chownTree(p, uid);
    else await chown(p, uid, uid).catch(() => {});
  }
}

// ─── One connection = one run ───────────────────────────────────────────────────

let running = 0;
let total = 0;

function serve(socket) {
  socket.setNoDelay(true);
  let hello = "";
  let started = false;
  const reject = (error) => {
    socket.end(`${JSON.stringify({ t: "exit", code: 2, signal: null, error })}\n`);
  };
  const helloTimer = setTimeout(() => !started && socket.destroy(), 10_000);
  socket.on("error", () => {});

  const onHello = (chunk) => {
    hello += chunk.toString("utf8");
    const nl = hello.indexOf("\n");
    if (nl < 0) {
      if (hello.length > MAX_HELLO_BYTES) socket.destroy();
      return;
    }
    socket.off("data", onHello);
    socket.pause();
    clearTimeout(helloTimer);
    started = true;
    let msg;
    try {
      msg = JSON.parse(hello.slice(0, nl));
    } catch {
      return reject("Bad request");
    }
    if (!sameToken(msg.auth)) {
      log("rejected connection", { remote: socket.remoteAddress });
      return socket.destroy();
    }
    if (msg.ping) return socket.end(`${JSON.stringify({ pong: true, isolation, running, total })}\n`);
    if (msg.language !== "python" && msg.language !== "javascript") return reject("Unknown language");
    const rest = Buffer.from(hello.slice(nl + 1), "utf8");
    void run(socket, msg.language, rest);
  };
  socket.on("data", onHello);
}

async function run(socket, language, firstBytes) {
  const uid = await takeSlot();
  running++;
  total++;
  let work = null;
  let child = null;
  let done = false;
  const t0 = Date.now();
  const finish = async (code, signal) => {
    if (done) return;
    done = true;
    clearTimeout(hardStop);
    if (child?.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    }
    if (isolation.separateUsers) {
      // Anything the run left behind: processes that escaped its group, files in shared temp folders.
      spawnSync("pkill", ["-KILL", "-u", String(uid)], { stdio: "ignore" });
      spawnSync("find", ["/tmp", "/var/tmp", "/dev/shm", "-xdev", "-user", String(uid), "-delete"], { stdio: "ignore" });
    }
    if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
    running--;
    releaseSlot(uid);
    if (!socket.destroyed) socket.end(`${JSON.stringify({ t: "exit", code, signal })}\n`);
    log("run finished", { language, code, signal, ms: Date.now() - t0 });
  };
  // Backstop: the caller enforces its own timeout; this one covers a caller that vanished silently.
  const hardStop = setTimeout(() => void finish(null, "SIGKILL"), TIMEOUT_MS + 15_000);

  try {
    work = await mkdtemp(join(tmpdir(), "medha-run-"));
    await cp(MPL_CACHE, join(work, ".mpl"), { recursive: true }).catch(() => {});
    if (isolation.separateUsers) await chownTree(work, uid);
    await chmod(work, 0o700);
  } catch (e) {
    socket.write(`${JSON.stringify({ t: "log", d: `Couldn't prepare the run folder: ${e.message}\n` })}\n`);
    return finish(1, null);
  }

  const cmd = command(language, uid);
  child = spawn(cmd[0], cmd.slice(1), {
    cwd: work,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: env.PATH, HOME: work, TMPDIR: work, LANG: "C.UTF-8", ANVITA_WORK: work, MPLBACKEND: "Agg", MPLCONFIGDIR: join(work, ".mpl"), PYTHONDONTWRITEBYTECODE: "1" },
  });
  child.on("error", (e) => {
    socket.write(`${JSON.stringify({ t: "log", d: `Couldn't start the interpreter: ${e.message}\n` })}\n`);
    void finish(127, null);
  });
  child.stdin.on("error", () => {});
  child.stdout.pipe(socket, { end: false });
  let logBytes = 0;
  child.stderr.on("data", (d) => {
    if (logBytes >= MAX_LOG_BYTES) return;
    const s = d.toString("utf8").slice(0, MAX_LOG_BYTES - logBytes);
    logBytes += s.length;
    if (!socket.destroyed) socket.write(`${JSON.stringify({ t: "log", d: s })}\n`);
  });
  child.on("close", (code, signal) => void finish(code, signal));

  if (firstBytes.length) child.stdin.write(firstBytes);
  socket.on("data", (d) => {
    if (!child.stdin.destroyed) child.stdin.write(d);
  });
  socket.on("close", () => void finish(null, "SIGKILL"));
  socket.resume();
}

const server = net.createServer(serve);
server.maxConnections = MAX * 8;
// "::" also accepts IPv4 where the host allows; Railway's private network is IPv6.
server.listen({ port: PORT, host: env.SANDBOX_HOST ?? "::" }, () => log("sandbox listening", { port: PORT, slots: MAX }));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
