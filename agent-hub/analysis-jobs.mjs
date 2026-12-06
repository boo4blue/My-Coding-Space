import {
  ANALYSIS_RUNNER_DEFAULTS,
  validateAnalysisDatasetMetadata
} from "./analysis-runner.mjs";

const PREFIX = "analysis:job:";
const RUN_PREFIX = "analysis:run:";
const MAX_ACTIVE_JOBS = 10;
const MAX_RESULT_BYTES = ANALYSIS_RUNNER_DEFAULTS.maxResultBytes;

function nowIso(now) { return new Date(now).toISOString(); }

async function listAllJobKeys(env) {
  const keys = [];
  let cursor;
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const options = { prefix: PREFIX, limit: 1000 };
    if (cursor) options.cursor = cursor;
    const page = await env.VAULT.list(options);
    keys.push(...(page.keys || []));
    if (page.list_complete !== false) return keys;
    if (!page.cursor) throw new Error("Analysis queue index is incomplete; retry later.");
    cursor = page.cursor;
  }
  throw new Error("Analysis queue index is too large to scan safely.");
}

function runnerClaimKey(identity) {
  if (!/^\\d+$/.test(String(identity?.runId || "")) ||
      !Number.isSafeInteger(Number(identity?.runAttempt)) || Number(identity.runAttempt) < 1) {
    throw new Error("A valid GitHub workflow run identity is required.");
  }
  return RUN_PREFIX + String(identity.runId) + ":" + String(identity.runAttempt);
}

function safeJobId(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
function assertRunner(job, identity, now = Date.now()) {
  if (!job || job.status !== "running") throw new Error("Analysis job is not running.");
  if (job.runner?.runId !== identity.runId || job.runner?.runAttempt !== identity.runAttempt) {
    throw new Error("This runner is not authorized for the analysis job.");
  }
  if (Date.parse(job.expiresAt) <= now) throw new Error("Analysis job has expired.");
  if (!job.leaseExpiresAt || Date.parse(job.leaseExpiresAt) <= now) throw new Error("Analysis runner lease has expired.");
}
function publicJob(job, includeResult = false) {
  if (!job) return null;
  const view = {
    id: job.id, status: job.status, mode: job.mode, filename: job.dataset.filename,
    size: job.dataset.size, createdAt: job.createdAt, updatedAt: job.updatedAt,
    expiresAt: job.expiresAt, limit: job.limit,
    runner: job.runner ? { runId: job.runner.runId, runAttempt: job.runner.runAttempt } : null,
    error: job.error || null
  };
  if (job.sql) view.sql = job.sql;
  if (includeResult && job.result !== undefined) view.result = job.result;
  if (job.completedAt) view.completedAt = job.completedAt;
  return view;
}

export function validateAnalysisJobInput(input, fileRecord, now = Date.now()) {
  if (!input || typeof input !== "object") throw new Error("Analysis job input is required.");
  const dataset = validateAnalysisDatasetMetadata(fileRecord, ANALYSIS_RUNNER_DEFAULTS.maxDatasetBytes);
  const mode = input.mode || "inspect";
  if (!["inspect", "sample", "query"].includes(mode)) throw new Error("Mode must be inspect, sample, or query.");
  const limit = input.limit === undefined ? 100 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Result limit must be between 1 and 1,000.");
  let sql;
  if (mode === "query") {
    sql = typeof input.sql === "string" ? input.sql.trim() : "";
    if (!sql || sql.length > 4000 || !/^SELECT\b/i.test(sql) || sql.includes(";") ||
        /--|\/\*|\b(ATTACH|DETACH|COPY|EXPORT|IMPORT|INSTALL|LOAD|PRAGMA|CALL|CREATE|DROP|INSERT|UPDATE|DELETE|ALTER|SET|RESET|READ_CSV|READ_PARQUET|READ_JSON|HTTPFS|GLOB|GETENV|JOIN|UNION|INTERSECT|EXCEPT|UNNEST)\b/i.test(sql)) {
      throw new Error("Only a single, restricted SELECT query against the uploaded dataset is allowed.");
    }
    if (!/\bFROM\s+data\b/i.test(sql)) throw new Error("Query must read from the provided data table.");
  } else if (input.sql !== undefined) {
    throw new Error("SQL is accepted only in query mode.");
  }
  return {
    mode, limit, sql,
    dataset: { filename: dataset.filename, size: dataset.size, extension: dataset.extension },
    createdAt: nowIso(now)
  };
}

export async function createAnalysisJob(env, input, fileRecord, options = {}) {
  const now = options.now ?? Date.now();
  if (!fileRecord || typeof fileRecord.id !== "string" || !/^[a-f0-9-]{36}$/i.test(fileRecord.id)) throw new Error("A verified Onion Core storage file record is required.");
  const validated = validateAnalysisJobInput(input, fileRecord, now);
  const keys = await listAllJobKeys(env);
  let active = 0;
  for (const key of keys) {
    const raw = await env.VAULT.get(key.name);
    if (!raw) continue;
    try {
      const item = JSON.parse(raw);
      if (["queued", "running"].includes(item.status) && Date.parse(item.expiresAt) > now) active++;
    } catch {}
  }
  if (active >= MAX_ACTIVE_JOBS) throw new Error("The private analysis queue is full. Wait for a job to finish.");
  const id = options.id || crypto.randomUUID();
  if (!safeJobId(id)) throw new Error("Could not create a valid analysis job identifier.");
  const expiresAt = now + ANALYSIS_RUNNER_DEFAULTS.jobTtlSeconds * 1000;
  const job = {
    id, status: "queued", mode: validated.mode, sql: validated.sql || null,
    limit: validated.limit, dataset: { ...validated.dataset, fileId: String(fileRecord.id || "") },
    createdAt: validated.createdAt, updatedAt: validated.createdAt,
    expiresAt: nowIso(expiresAt), runner: null
  };
  await env.VAULT.put(PREFIX + id, JSON.stringify(job), {
    expirationTtl: ANALYSIS_RUNNER_DEFAULTS.jobTtlSeconds
  });
  return publicJob(job);
}

export async function getAnalysisJob(env, id, options = {}) {
  if (!safeJobId(id)) throw new Error("A valid analysis job ID is required.");
  const raw = await env.VAULT.get(PREFIX + id);
  if (!raw) return null;
  const job = JSON.parse(raw);
  if (Date.parse(job.expiresAt) <= (options.now ?? Date.now())) return null;
  return publicJob(job, true);
}

export async function claimNextAnalysisJob(env, identity, options = {}) {
  const now = options.now ?? Date.now();
  const claimKey = runnerClaimKey(identity);
  const priorClaimRaw = await env.VAULT.get(claimKey);
  if (priorClaimRaw) {
    try {
      const priorClaim = JSON.parse(priorClaimRaw);
      const priorRaw = await env.VAULT.get(PREFIX + priorClaim.jobId);
      if (!priorRaw) return null;
      const priorJob = JSON.parse(priorRaw);
      if (priorJob.status === "running" &&
          priorJob.runner?.runId === identity.runId &&
          priorJob.runner?.runAttempt === identity.runAttempt &&
          Date.parse(priorJob.expiresAt) > now &&
          Date.parse(priorJob.leaseExpiresAt || 0) > now) {
        return publicJob(priorJob);
      }
      // A workflow run may claim at most one job, even after that job is terminal.
      return null;
    } catch {
      throw new Error("The runner claim record is invalid.");
    }
  }

  const keys = await listAllJobKeys(env);
  const jobs = [];
  let alreadyClaimed = null;
  for (const key of keys) {
    const raw = await env.VAULT.get(key.name);
    if (!raw) continue;
    try {
      const job = JSON.parse(raw);
      if (Date.parse(job.expiresAt) <= now) continue;
      if (job.status === "running" && Date.parse(job.leaseExpiresAt || 0) > now && job.runner?.runId === identity.runId && job.runner?.runAttempt === identity.runAttempt) {
        alreadyClaimed = job;
      } else if (job.status === "queued" || (job.status === "running" && Date.parse(job.leaseExpiresAt || 0) <= now)) {
        jobs.push(job);
      }
    } catch {}
  }
  if (alreadyClaimed) {
    await env.VAULT.put(claimKey, JSON.stringify({ jobId: alreadyClaimed.id }), {
      expirationTtl: Math.max(60, Math.floor((Date.parse(alreadyClaimed.expiresAt) - now) / 1000))
    });
    return publicJob(alreadyClaimed);
  }
  jobs.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const job = jobs[0];
  if (!job) return null;
  job.status = "running";
  job.runner = { runId: identity.runId, runAttempt: identity.runAttempt, actor: identity.actor };
  job.startedAt = nowIso(now);
  job.leaseExpiresAt = nowIso(now + 16 * 60 * 1000);
  job.updatedAt = nowIso(now);
  const ttl = Math.max(60, Math.floor((Date.parse(job.expiresAt) - now) / 1000));
  await env.VAULT.put(PREFIX + job.id, JSON.stringify(job), { expirationTtl: ttl });
  await env.VAULT.put(claimKey, JSON.stringify({ jobId: job.id }), { expirationTtl: ttl });
  return publicJob(job);
}

export async function getAnalysisJobForRunner(env, id, identity, options = {}) {
  if (!safeJobId(id)) throw new Error("A valid analysis job ID is required.");
  const raw = await env.VAULT.get(PREFIX + id);
  if (!raw) throw new Error("Analysis job was not found.");
  const job = JSON.parse(raw);
  assertRunner(job, identity, options.now ?? Date.now());
  if (Date.parse(job.expiresAt) <= (options.now ?? Date.now())) throw new Error("Analysis job has expired.");
  return job;
}

export async function completeAnalysisJob(env, id, identity, result, options = {}) {
  const now = options.now ?? Date.now();
  const job = await getAnalysisJobForRunner(env, id, identity, { now });
  if (!result || typeof result !== "object" || Array.isArray(result) || result.ok !== true) {
    throw new Error("A successful structured analysis result is required.");
  }
  const serialized = JSON.stringify(result);
  if (new TextEncoder().encode(serialized).byteLength > MAX_RESULT_BYTES) {
    throw new Error("Analysis result exceeds the 1 MiB storage limit. Reduce the row limit and retry.");
  }
  job.status = "succeeded";
  job.result = result;
  job.completedAt = nowIso(now);
  job.updatedAt = job.completedAt;
  await env.VAULT.put(PREFIX + id, JSON.stringify(job), {
    expirationTtl: Math.max(60, Math.floor((Date.parse(job.expiresAt) - now) / 1000))
  });
  return publicJob(job, true);
}

export async function failAnalysisJob(env, id, identity, message, options = {}) {
  const now = options.now ?? Date.now();
  const job = await getAnalysisJobForRunner(env, id, identity, { now });
  job.status = "failed";
  job.error = String(message || "Analysis failed.").replace(/[\r\n\0]/g, " ").slice(0, 300);
  job.completedAt = nowIso(now);
  job.updatedAt = job.completedAt;
  await env.VAULT.put(PREFIX + id, JSON.stringify(job), {
    expirationTtl: Math.max(60, Math.floor((Date.parse(job.expiresAt) - now) / 1000))
  });
  return publicJob(job);
}

export async function authenticateAnalysisRunner(request, options = {}) {
  const authorization = request.headers.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new Error("Runner authentication is required.");
  return verifyGitHubRunnerToken(match[1], options);
}

export function analysisRunnerResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...headers
    }
  });
}

export const ANALYSIS_JOB_LIMITS = Object.freeze({
  maxActiveJobs: MAX_ACTIVE_JOBS,
  maxResultBytes: MAX_RESULT_BYTES,
  maxDatasetBytes: ANALYSIS_RUNNER_DEFAULTS.maxDatasetBytes,
  ttlSeconds: ANALYSIS_RUNNER_DEFAULTS.jobTtlSeconds
});
