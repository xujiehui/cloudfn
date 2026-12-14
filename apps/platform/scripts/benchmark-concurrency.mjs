import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { arch, availableParallelism, cpus, platform, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Isolated, authenticated HTTP load generator. No production URL, existing DB,
 * injected tenant identity, SQL edits, or quota bypass is accepted. The exported
 * harness is also used by the concurrency HTTP regression test.
 */
export const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const METRICS_PATH = "/api/metrics";
export const DEFAULT_CONFIGURATION = Object.freeze({
  EXECUTION_CONCURRENCY: "4",
  EXECUTION_QUEUE_LIMIT: "8",
  TENANT_QUEUE_LIMIT: "2",
  EXECUTION_QUEUE_BYTES_LIMIT: "2097152",
  EXECUTION_QUEUE_WAIT_MS: "500",
  HTTP_INFLIGHT_LIMIT: "64",
  HTTP_CONNECTION_LIMIT: "256",
  FILE_TRANSFER_CONCURRENCY: "4",
  HTTP_RATE_LIMIT_PER_MINUTE: "6000",
  HTTP_SOURCE_RATE_LIMIT_PER_MINUTE: "600",
  HTTP_SOURCE_KEYS_LIMIT: "4096",
  HTTP_BODY_TIMEOUT_MS: "15000",
  HTTP_BODY_IDLE_TIMEOUT_MS: "5000",
  INGRESS_PROTECTION_ENABLED: "true",
});

// Every write has a bounded key set. Conditional read/update remains real; a
// revision conflict is counted as a business error, never silently retried.
export const BENCHMARK_CODE = `export async function handler(event, context) {
  const body = event.body || {};
  const seq = Number(body.seq) || 0;
  const profile = body.profile || "noop";
  let result = null;
  if (profile === "read") {
    result = (await context.storage.get("bench:seed"))?.value;
  } else if (profile === "write") {
    const key = "bench:slot:" + (seq % 32);
    const before = await context.storage.get(key);
    result = await context.storage.set(key, { seq }, { ifRevision: before?.revision ?? null });
  } else if (profile === "operations") {
    for (let batch = 0; batch < 4; batch++) {
      await Promise.all([0, 1, 2, 3].map(() => context.storage.get("bench:seed")));
    }
    result = { operations: 16 };
  } else if (profile === "compute") {
    const data = new Uint8Array(16 * 1024 * 1024);
    data.fill(7);
    let checksum = 0;
    for (let i = 0; i < 100000; i++) checksum = (checksum + i) % 1000003;
    result = { allocationBytes: data.length, checksum, first: data[0], last: data[data.length - 1] };
  }
  return { ok: true, seq, profile, result };
}`;

function integer(value, name, min, max) {
  const number = Number(value);
  assert.ok(Number.isInteger(number) && number >= min && number <= max, `${name} must be an integer from ${min} to ${max}`);
  return number;
}
export const round = value => Math.round(value * 1000) / 1000;
async function optionalText(path) { try { return (await readFile(path, "utf8")).trim(); } catch { return null; } }

async function freePort() {
  const probe = createServer();
  await new Promise((yes, no) => { probe.once("error", no); probe.listen(0, "127.0.0.1", yes); });
  const port = probe.address().port;
  await new Promise(yes => probe.close(yes));
  return port;
}

export async function startIsolatedServer({ concurrency = 4, env = {}, name = "concurrency" } = {}) {
  integer(concurrency, "concurrency", 1, 8);
  await access(join(project, "selfhost-dist/index.html"));
  await access(join(project, "sandbox-dist/sandbox-worker.mjs"));
  const port = await freePort();
  const directory = await mkdtemp(join(tmpdir(), `cloudfn-${name}-`));
  const token = randomBytes(32).toString("hex");
  const origin = `http://127.0.0.1:${port}`;
  const configuration = { ...DEFAULT_CONFIGURATION, EXECUTION_CONCURRENCY: String(concurrency), ...env };
  const child = spawn(process.execPath, ["--import", "tsx", "deploy/server.ts"], {
    cwd: project,
    env: { ...process.env, ...configuration, NODE_ENV: "production", ADMIN_TOKEN: token,
      HOST: "127.0.0.1", PORT: new URL(origin).port, PUBLIC_ORIGIN: origin,
      DB_PATH: join(directory, "db.sqlite"), FILES_DIR: join(directory, "files"), STATIC_DIR: join(project, "selfhost-dist"),
      FILE_UPLOADS_ENABLED: "true", OIDC_ISSUER: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "", OIDC_CLIENT_AUTH_METHOD: "", OIDC_ALLOW_INSECURE_LOCALHOST: "false",
      TRUSTED_PROXY_IPS: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  const append = value => { diagnostics = (diagnostics + String(value)).slice(-6000); };
  child.stderr.on("data", append);
  child.stdout.on("data", append);
  let closed = false;
  async function stop() {
    if (closed) return;
    closed = true;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = new Promise(yes => child.once("exit", yes));
        child.kill("SIGTERM");
        const forced = setTimeout(() => child.kill("SIGKILL"), 10_000);
        try { await stopped; } finally { clearTimeout(forced); }
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  try {
    await new Promise((yes, no) => {
      const timer = setTimeout(() => finish(new Error(`Server readiness timeout: ${diagnostics}`)), 25_000);
      const ready = value => { if (String(value).includes("is listening")) finish(); };
      const exited = code => finish(new Error(`Server exited before readiness (${code}): ${diagnostics}`));
      const failed = error => finish(error);
      const finish = error => {
        clearTimeout(timer); child.stdout.off("data", ready); child.off("exit", exited); child.off("error", failed);
        if (error) no(error); else yes();
      };
      child.stdout.on("data", ready); child.once("exit", exited); child.once("error", failed);
    });
    function request(path, { method = "GET", body, token: accessToken = token, headers = {}, signal, bytes } = {}) {
      return fetch(origin + path, { method, redirect: "manual", signal: signal ?? AbortSignal.timeout(12_000),
        headers: { ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : bytes !== undefined ? { body: bytes } : {}),
      });
    }
    async function data(path, options = {}, expected = 200) {
      const response = await request(path, options);
      const text = await response.text();
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Error(`${path}: non-JSON HTTP ${response.status}`); }
      assert.equal(response.status, expected, `${options.method ?? "GET"} ${path}: HTTP ${response.status}; ${parsed?.error?.code ?? parsed?.code ?? "unexpected response"}`);
      return parsed;
    }
    let created = 0;
    async function tenant({ name = `Load tenant ${created + 1}`, codes = [BENCHMARK_CODE], keyCount = 1 } = {}) {
      const index = created++;
      assert.ok(index < 9, "A bootstrap owner can create at most 9 team tenants plus its personal tenant");
      const value = (await data("/api/tenants", { method: "POST", body: { name, slug: `bench-team-${index}` } }, 201)).tenant;
      const root = `/api/tenants/${value.id}`;
      const functions = [];
      for (let i = 0; i < codes.length; i++) {
        const fn = (await data(`${root}/functions`, { method: "POST", body: { name: `bench-function-${i}`, template: "blank" } }, 201)).function;
        const path = `${root}/functions/${fn.id}`;
        await data(`${path}/publish`, { method: "POST", body: { code: codes[i], expectedRevision: fn.revision } }, 201);
        await data(`${path}/storage/item`, { method: "PUT", body: { environment: "production", key: "bench:seed", value: { answer: 42 }, ifRevision: null } });
        functions.push({ ...fn, path });
      }
      const keys = [];
      for (let i = 0; i < keyCount; i++) {
        const key = await data(`${root}/keys`, { method: "POST", body: { name: `Load key ${i}`, functionIds: functions.map(fn => fn.id), environments: ["production"], scopes: ["functions:invoke"], expiresInDays: 1 } }, 201);
        keys.push(key.token);
      }
      return { ...value, root, functions, keys };
    }
    function invoke(value, body, { functionIndex = 0, keyIndex = 0, ...options } = {}) {
      return request(`${value.functions[functionIndex].path}/invoke?environment=production`, { method: "POST", body, token: value.keys[keyIndex], ...options });
    }
    return { origin, token, directory, child, configuration, request, data, tenant, invoke, stop,
      metrics: () => data(METRICS_PATH), diagnostics: () => diagnostics };
  } catch (error) { await stop(); throw error; }
}

// Fixed histogram memory regardless of test duration: all samples contribute to
// nearest-rank percentile estimates at 1 ms precision (overflow is explicit).
class Latency {
  bins = new Uint32Array(30_001);
  count = 0; sum = 0; minimum = Infinity; maximum = 0;
  add(value) {
    this.count++; this.sum += value; this.minimum = Math.min(this.minimum, value); this.maximum = Math.max(this.maximum, value);
    this.bins[Math.min(30_000, Math.ceil(value))]++;
  }
  snapshot() {
    const percentile = fraction => {
      if (!this.count) return null;
      const rank = Math.ceil(this.count * fraction); let seen = 0;
      for (let i = 0; i < this.bins.length; i++) { seen += this.bins[i]; if (seen >= rank) return i; }
      return null;
    };
    return { count: this.count, min: this.count ? round(this.minimum) : null, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99),
      max: this.count ? round(this.maximum) : null, mean: this.count ? round(this.sum / this.count) : null, overflowAt30Seconds: this.bins[30_000] };
  }
}

const workloads = new Set(["noop", "read", "write", "mixed", "operations", "compute"]);
function profileAt(profile, seq) { return profile === "mixed" ? ["noop", "read", "read", "write"][seq % 4] : profile; }

async function cgroupSnapshot() {
  const files = ["cpu.max", "cpu.stat", "memory.max", "memory.current", "memory.peak", "memory.swap.max", "memory.swap.current"];
  const values = await Promise.all(files.map(file => optionalText(`/sys/fs/cgroup/${file}`)));
  return Object.fromEntries(files.map((file, index) => [file, values[index]]));
}

export async function runLoad(server, tenants, { durationSeconds = 15, rate = 8, burst = 0, profile = "mixed", clientInflightLimit = 256 } = {}) {
  assert.ok(workloads.has(profile), "Unknown load profile");
  const allLatency = new Latency(), successLatency = new Latency(), arrivalLatency = new Latency();
  const arrivalLag = new Latency();
  const serverTimings = Object.fromEntries(["gateway_ready", "queue_wait", "execute", "log_commit"].map(name => [name, new Latency()]));
  const databaseCounts = { samples: 0, calls: 0, statements: 0 };
  const statusCounts = {}, codeCounts = {}, tenantCounts = tenants.map(() => ({ total: 0, success: 0, rejected: 0, failed: 0 }));
  const inflight = new Set();
  let networkErrors = 0, invalidSuccessBodies = 0, clientSkipped = 0, successes = 0, attempted = 0, peakInflight = 0;
  const metricSamples = [];
  let sampling = true;
  const metricsStart = await server.metrics();
  const started = performance.now();
  const sampler = (async () => {
    while (sampling) {
      try {
        const snapshot = await server.metrics();
        if (metricSamples.length < 3601) metricSamples.push({ elapsedMs: round(performance.now() - started), ...snapshot });
      } catch { /* A failed metrics read does not count as successful business throughput. */ }
      if (sampling) await delay(1000);
    }
  })();
  async function one(seq, targetAt) {
    const index = seq % tenants.length;
    const tenant = tenants[index];
    const began = performance.now();
    arrivalLag.add(Math.max(0, began - targetAt));
    tenantCounts[index].total++; attempted++;
    try {
      const response = await server.invoke(tenant, { seq, profile: profileAt(profile, seq) });
      const text = await response.text();
      let value;
      try { value = JSON.parse(text); } catch { value = null; }
      const completed = performance.now();
      allLatency.add(completed - began); arrivalLatency.add(completed - targetAt);
      const timing = response.headers.get("server-timing") ?? "";
      for (const [name, histogram] of Object.entries(serverTimings)) {
        const match = timing.match(new RegExp(`(?:^|,)\\s*${name};dur=([0-9.]+)`));
        if (match) histogram.add(Number(match[1]));
      }
      const calls = timing.match(/(?:^|,)\s*gateway_db_calls;desc="?(\d+)"?/);
      const statements = timing.match(/(?:^|,)\s*gateway_db_statements;desc="?(\d+)"?/);
      if (calls && statements) { databaseCounts.samples++; databaseCounts.calls += Number(calls[1]); databaseCounts.statements += Number(statements[1]); }
      statusCounts[response.status] = (statusCounts[response.status] ?? 0) + 1;
      if (response.status === 200 && value?.ok === true && value.seq === seq) {
        successes++; tenantCounts[index].success++; successLatency.add(completed - began);
      } else {
        if (response.status >= 200 && response.status < 300) invalidSuccessBodies++;
        const code = String(value?.error?.code ?? value?.code ?? `HTTP_${response.status}`).slice(0, 80);
        // Platform error codes are a finite vocabulary; cap unexpected values.
        const label = Object.hasOwn(codeCounts, code) || Object.keys(codeCounts).length < 64 ? code : "OTHER";
        codeCounts[label] = (codeCounts[label] ?? 0) + 1;
        tenantCounts[index][[429, 503].includes(response.status) ? "rejected" : "failed"]++;
      }
    } catch {
      const completed = performance.now(); allLatency.add(completed - began); arrivalLatency.add(completed - targetAt);
      networkErrors++; tenantCounts[index].failed++;
    }
  }
  function launch(seq, targetAt) {
    if (inflight.size >= clientInflightLimit) { clientSkipped++; return; }
    const pending = one(seq, targetAt).finally(() => inflight.delete(pending));
    inflight.add(pending); peakInflight = Math.max(peakInflight, inflight.size);
  }
  let finishedAt = started;
  try {
    for (let seq = 0; seq < burst; seq++) launch(seq, started);
    const arrivals = Math.ceil(durationSeconds * rate);
    for (let i = 0; i < arrivals; i++) {
      const at = started + (i + 1) * 1000 / rate;
      const remaining = at - performance.now();
      if (remaining > 0) await delay(remaining);
      launch(burst + i, at);
    }
    await Promise.allSettled([...inflight]);
    finishedAt = performance.now();
  } finally { sampling = false; await sampler; }
  const elapsedSeconds = (finishedAt - started) / 1000;
  const metricsEnd = await server.metrics();
  return {
    profile, scheduledWindowSeconds: durationSeconds, offeredPerSecond: rate, initialBurst: burst,
    elapsedSecondsIncludingDrain: round(elapsedSeconds), scheduled: burst + Math.ceil(durationSeconds * rate), attempted, clientSkipped, clientInflightLimit, peakClientInflight: peakInflight,
    successfulResponses: successes, successfulQpsIncludingDrain: round(successes / elapsedSeconds),
    successRatioOfAttempted: attempted ? Math.round(successes / attempted * 1_000_000) / 1_000_000 : null,
    statusCounts, errorCodeCounts: codeCounts, networkErrors, invalidSuccessBodies,
    latencyMs: { allCompletedRequests: allLatency.snapshot(), businessSuccesses: successLatency.snapshot(), fromScheduledArrival: arrivalLatency.snapshot(), loadGeneratorStartLag: arrivalLag.snapshot(), method: "All samples; nearest rank in 1 ms histogram bins; >=30 s is the overflow bucket." },
    serverTimingMs: Object.fromEntries(Object.entries(serverTimings).map(([name, histogram]) => [name, histogram.snapshot()])),
    gatewayDatabase: { ...databaseCounts, scope: "Only responses carrying gateway_db_calls/gateway_db_statements; includes gateway identity/authorization/lease/service/log operations. Counts do not measure DB-worker queue latency." },
    tenants: tenantCounts.map((value, index) => ({ tenantIndex: index, ...value })),
    resources: { peakObservedServerRssBytes: Math.max(metricsStart.process?.rssBytes ?? 0, metricsEnd.process?.rssBytes ?? 0, ...metricSamples.map(value => value.process?.rssBytes ?? 0)),
      resourceObservationSeconds: round((performance.now() - started) / 1000),
      averageCpuCoresDuringObservation: round(((metricsEnd.process?.cpuUserMicros ?? 0) + (metricsEnd.process?.cpuSystemMicros ?? 0) - (metricsStart.process?.cpuUserMicros ?? 0) - (metricsStart.process?.cpuSystemMicros ?? 0)) / 1_000_000 / ((performance.now() - started) / 1000)),
      metricsStart, metricsEnd, samples: metricSamples },
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    duration: { type: "string", default: "15" }, rate: { type: "string", default: "8" },
    concurrency: { type: "string", default: "4" }, tenants: { type: "string", default: "8" },
    profile: { type: "string", default: "mixed" }, burst: { type: "string", default: "0" },
    "queue-wait-ms": { type: "string", default: "500" }, "queue-limit": { type: "string", default: "8" },
    "source-rate-limit": { type: "string", default: "600" }, "global-rate-limit": { type: "string", default: "6000" },
    output: { type: "string", default: "../../docs/platform/concurrency-benchmark-v0.7.json" },
  } });
  const concurrency = integer(values.concurrency, "concurrency", 1, 8);
  const count = integer(values.tenants, "tenants", 1, 9);
  const durationSeconds = integer(values.duration, "duration", 1, 3600);
  const rate = Number(values.rate);
  assert.ok(Number.isFinite(rate) && rate > 0 && rate <= 1000, "rate must be >0 and <=1000 requests/s");
  const burst = integer(values.burst, "burst", 0, 1024);
  const profile = values.profile;
  assert.ok(workloads.has(profile), `profile must be one of ${[...workloads].join(", ")}`);
  const env = {
    EXECUTION_QUEUE_WAIT_MS: String(integer(values["queue-wait-ms"], "queue-wait-ms", 1, 5000)),
    EXECUTION_QUEUE_LIMIT: String(integer(values["queue-limit"], "queue-limit", 0, 128)),
    HTTP_SOURCE_RATE_LIMIT_PER_MINUTE: String(integer(values["source-rate-limit"], "source-rate-limit", 1, 1_000_000)),
    HTTP_RATE_LIMIT_PER_MINUTE: String(integer(values["global-rate-limit"], "global-rate-limit", 1, 1_000_000)),
  };
  const sources = ["lib/tenant-gateway.ts", "lib/service.ts", "lib/execution-scheduler.ts", "lib/ingress.ts", "lib/sandbox-core.ts",
    "deploy/server.ts", "deploy/sandbox-pool.ts", "deploy/database-client.ts", "deploy/database-worker.mjs", "deploy/sqlite.ts",
    "sandbox-dist/sandbox-worker.mjs", "scripts/benchmark-concurrency.mjs"];
  const digest = createHash("sha256");
  for (const path of sources) { digest.update(path); digest.update(await readFile(join(project, path))); }
  const fingerprint = digest.digest("hex");
  const cgroupBefore = await cgroupSnapshot();
  const server = await startIsolatedServer({ concurrency, env });
  try {
    const health = await server.data("/api/health", { token: null });
    const tenants = [];
    for (let i = 0; i < count; i++) tenants.push(await server.tenant());
    for (const tenant of tenants) {
      const response = await server.invoke(tenant, { profile: "noop", seq: -1 });
      assert.equal(response.status, 200, "Warmup call failed");
      assert.equal((await response.json()).ok, true);
    }
    const result = await runLoad(server, tenants, { durationSeconds, rate, burst, profile });
    const report = { schema: "cloudfn-concurrency-benchmark-v1", createdAt: new Date().toISOString(),
      application: { version: health.version, gitHead: execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim(),
        workingTreeDirty: Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: project, encoding: "utf8" }).trim()), sourceFingerprintSha256: fingerprint, fingerprintFiles: sources },
      environment: { node: process.version, platform: platform(), arch: arch(), cpuModel: cpus()[0]?.model ?? null,
        logicalCpus: cpus().length, availableParallelism: availableParallelism(), hostMemoryBytes: totalmem(), cgroupBefore, cgroupAfter: await cgroupSnapshot() },
      configuration: server.configuration,
      method: { transport: "loopback authenticated HTTP; bootstrap provisioning and scoped production API keys", database: "Fresh isolated SQLite and file directory", runtime: "Node with production compiled QuickJS workers",
        tenantCount: count, perTenantConcurrentExecutions: 2, perTenantInvocationsPerMinute: 60, warmupCallsPerTenant: 1,
        arrivalPattern: "Fixed scheduled arrival times plus an optional initial burst; no automatic request retries",
        cautions: ["This is a local implementation/load sample, not a measurement of the target 4 vCPU / 6 GB host or the hosted Cloudflare deployment.",
          "The unchanged 60/minute tenant quota can become the first bottleneck. Rejections are reported separately and never counted as success.",
          "Setup and warmup traffic consume real ingress and tenant quotas. Source-IP allowance is shared by all loopback tenants.",
          "The load generator shares this machine with the server. Inspect start lag and client-skipped requests before interpreting throughput.",
          "CPU/RSS snapshots and cgroup readings are observations; no synthetic container CPU/memory limit is imposed by this script.",
          "For the plan's target-host evaluation, run each 2/4/6/8-slot configuration for 10–15 minutes and the candidate for 30–60 minutes. A short sample does not establish a 99.9% SLO.",
          "This workload does not certify file-transfer saturation, all failure windows, disk exhaustion, or multi-instance capacity."] }, result };
    const output = resolve(project, values.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(report, null, 2) + "\n");
    console.log(`HTTP load complete: ${result.successfulResponses}/${result.attempted} business successes, ${result.successfulQpsIncludingDrain} success/s, P95(all) ${result.latencyMs.allCompletedRequests.p95} ms, P95(success) ${result.latencyMs.businessSuccesses.p95} ms.`);
    console.log(`Report: ${output}`);
  } finally { await server.stop(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
