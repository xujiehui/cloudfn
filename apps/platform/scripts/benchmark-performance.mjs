import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { cpus, platform, tmpdir, arch } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Compares the committed v0.4 server with the v0.5 working tree. Every scenario
// has an isolated SQLite database, object directory, token and loopback port.
const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: {
  "baseline-ref": { type: "string", default: "b04ea2a1b54c8bc495bb90287b11d88afda80fd3" },
  samples: { type: "string", default: "30" },
  output: { type: "string", default: "../../docs/platform/performance-benchmark-v0.5.json" },
} });
const samples = Number(values.samples);
assert.ok(Number.isInteger(samples) && samples >= 10 && samples <= 45, "samples must be 10–45 (below the account rate limit)");
const warmup = 5;
const concurrency = 2;
const staticRoot = resolve(project, "selfhost-dist");
await access(join(staticRoot, "index.html"));
await access(resolve(project, "sandbox-dist/sandbox-worker.mjs"));
const temp = await mkdtemp(join(tmpdir(), "cloudfn-performance-"));
const baseline = join(temp, "baseline");
const results = [];
const executionOrder = [];
const scenarios = [
  { name: "no-op", code: "export function handler(){return {ok:true}}", expected: { ok: true } },
  { name: "json-read", code: 'export async function handler(event,context){const item=await context.storage.get("bench:key");return {value:item.value}}', expected: { value: { answer: 42 } }, seed: true },
  { name: "files-list", code: "export async function handler(event,context){const page=await context.files.list({limit:20});return {count:page.items.length}}", expected: { count: 0 } },
];
const round = value => Math.round(value * 1000) / 1000;
function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return { count: values.length, min: round(sorted[0]), p50: percentile(0.5), p95: percentile(0.95), max: round(sorted.at(-1)), mean: round(values.reduce((sum, value) => sum + value, 0) / values.length) };
}
function serverMetric(header, name, field) {
  const value = header?.split(",").map(part => part.trim()).find(part => part.startsWith(name + ";"));
  const match = value?.match(field === "dur" ? /;dur=([\d.]+)/ : /;desc="?(\d+)"?/);
  return match ? Number(match[1]) : null;
}
async function freePort() {
  const probe = createServer();
  await new Promise((yes, no) => { probe.once("error", no); probe.listen(0, "127.0.0.1", yes); });
  const port = probe.address().port;
  await new Promise(yes => probe.close(yes));
  return port;
}
async function runScenario(cwd, version, scenario) {
  const directory = await mkdtemp(join(temp, "case-"));
  const token = randomBytes(32).toString("hex");
  const origin = `http://127.0.0.1:${await freePort()}`;
  const started = performance.now();
  const child = spawn(process.execPath, ["--import", "tsx", "deploy/server.ts"], {
    cwd, env: { ...process.env, ADMIN_TOKEN: token, HOST: "127.0.0.1", PORT: new URL(origin).port,
      PUBLIC_ORIGIN: origin, DB_PATH: join(directory, "db.sqlite"), FILES_DIR: join(directory, "files"),
      FILE_UPLOADS_ENABLED: "true", EXECUTION_CONCURRENCY: String(concurrency), STATIC_DIR: staticRoot, NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.on("data", value => { diagnostics = (diagnostics + String(value)).slice(-4000); });
  async function call(path, { method = "GET", body } = {}) {
    return fetch(origin + path, { method, signal: AbortSignal.timeout(12_000),
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function data(path, options, expected = 200) {
    const response = await call(path, options); const text = await response.text();
    assert.equal(response.status, expected, text); return JSON.parse(text);
  }
  try {
    await new Promise((yes, no) => {
      const timer = setTimeout(() => no(new Error(`Readiness timeout: ${diagnostics}`)), 20_000);
      child.stdout.on("data", value => { if (String(value).includes("is listening")) { clearTimeout(timer); yes(); } });
      child.once("exit", code => { clearTimeout(timer); no(new Error(`Server exited ${code}: ${diagnostics}`)); });
      child.once("error", error => { clearTimeout(timer); no(error); });
    });
    const serverReadyMs = round(performance.now() - started);
    assert.equal((await data("/api/health")).version, version);
    const fn = (await data("/api/functions", { method: "POST", body: { name: "perf-bench", template: "blank" } }, 201)).function;
    if (scenario.seed) await data(`/api/functions/${fn.id}/storage/item`, { method: "PUT", body: { environment: "production", key: "bench:key", value: { answer: 42 }, ifRevision: null } });
    await data(`/api/functions/${fn.id}/publish`, { method: "POST", body: { code: scenario.code, expectedRevision: fn.revision } }, 201);
    const times = []; const serverTimes = []; const counts = [];
    let firstAfterPublishMs;
    for (let index = 0; index < warmup + samples; index++) {
      const before = performance.now();
      const response = await call("/f/perf-bench");
      const value = await response.json();
      const duration = performance.now() - before;
      assert.equal(response.status, 200, JSON.stringify(value));
      assert.deepEqual(value, scenario.expected);
      if (index === 0) firstAfterPublishMs = round(duration);
      if (index >= warmup) {
        times.push(duration);
        const timing = response.headers.get("server-timing");
        const readyMs = serverMetric(timing, "response_ready", "dur");
        if (readyMs !== null) serverTimes.push(readyMs);
        counts.push({ calls: serverMetric(timing, "db_calls", "desc"), statements: serverMetric(timing, "db_statements", "desc") });
      }
    }
    const detail = await data(`/api/functions/${fn.id}`);
    const perfLogs = detail.logs.filter(log => log.performance).slice(0, samples);
    return { version, scenario: scenario.name, serverReadyMs, firstAfterPublishMs,
      latencyMs: distribution(times), responseReadyMs: serverTimes.length ? distribution(serverTimes) : null,
      database: counts[0]?.calls !== null ? { calls: [...new Set(counts.map(item => item.calls))], statements: [...new Set(counts.map(item => item.statements))] } : null,
      recentLogMetrics: perfLogs.length ? { records: perfLogs.length,
        staticCacheHits: perfLogs.filter(log => log.performance.execution?.validationCacheHit === true).length,
        workerReused: perfLogs.filter(log => log.performance.execution?.workerReused === true).length,
        engineCold: perfLogs.filter(log => log.performance.execution?.engineCold === true).length } : null,
      successfulMeasuredResponses: times.length, errors: 0,
      samplesMs: times.map(round) };
  } finally {
    if (child.exitCode === null) {
      const stopped = new Promise(yes => child.once("exit", yes));
      child.kill("SIGTERM"); const forced = setTimeout(() => child.kill("SIGKILL"), 5000);
      await stopped; clearTimeout(forced);
    }
  }
}
try {
  await mkdir(baseline);
  const baselineCommit = execFileSync("git", ["rev-parse", `${values["baseline-ref"]}^{commit}`], { cwd: project, encoding: "utf8" }).trim();
  const archive = execFileSync("git", ["archive", "--format=tar", baselineCommit], { cwd: project, maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", baseline], { input: archive });
  await symlink(resolve(project, "node_modules"), join(baseline, "node_modules"), "dir");
  const versions = [{ cwd: baseline, version: "0.4.0" }, { cwd: project, version: "0.5.0" }];
  for (let index = 0; index < scenarios.length; index++) {
    for (const target of index % 2 ? versions.toReversed() : versions) {
      const result = await runScenario(target.cwd, target.version, scenarios[index]);
      executionOrder.push(`${target.version}/${scenarios[index].name}`); results.push(result);
      console.log(`${result.version} ${result.scenario}: p50=${result.latencyMs.p50} ms p95=${result.latencyMs.p95} ms (${samples} successful responses)`);
    }
  }
  const sources = ["lib/sandbox-core.ts", "lib/cloudflare-sandbox.ts", "lib/service.ts", "lib/file-service.ts", "deploy/sandbox-pool.ts", "sandbox-dist/sandbox-worker.mjs"];
  const digest = createHash("sha256");
  for (const source of sources) { digest.update(source); digest.update(await readFile(resolve(project, source))); }
  const report = { schema: "cloudfn-local-performance-v1", createdAt: new Date().toISOString(),
    baselineCommit, candidate: { version: "0.5.0", state: "working tree before release commit", sourceFingerprintSha256: digest.digest("hex"), fingerprintFiles: sources },
    environment: { node: process.version, platform: platform(), arch: arch(), logicalCpus: cpus().length },
    method: { transport: "loopback HTTP", runtime: "Node self-hosted", concurrency, simultaneousRequests: 1,
      samplesPerScenario: samples, warmupPerScenario: warmup, percentile: "nearest rank", database: "isolated SQLite per version and scenario",
      candidateWorker: "precompiled production worker", baselineDependencies: "same installed packages; no dependency changes", executionOrder,
      caveats: ["Local measurements, not hosted production latency or a service-level guarantee.", "Server startup includes v0.5 worker prewarming. Publishing occurs before the first measured call.", "No-op and JSON-read are tiny workloads. Files-list uses an empty namespace.", "Only 35 calls per default scenario; this is not a saturation, large-log or multi-tenant benchmark.", "No p99 estimate from this small sample. Baseline does not expose per-call database metrics."] }, results };
  const output = resolve(project, values.output);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(`Benchmark report written: ${output}`);
} finally { await rm(temp, { recursive: true, force: true }); }
