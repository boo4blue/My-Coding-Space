import test from "node:test";
import assert from "node:assert/strict";
import {
  validateAnalysisJobInput, createAnalysisJob, getAnalysisJob,
  claimNextAnalysisJob, getAnalysisJobForRunner, completeAnalysisJob,
  failAnalysisJob, ANALYSIS_JOB_LIMITS
} from "./analysis-jobs.mjs";

function memoryVault() {
  const values = new Map();
  return {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async list({ prefix = "", limit = 1000 } = {}) {
      return { keys: [...values.keys()].filter(k => k.startsWith(prefix)).slice(0, limit).map(name => ({ name })) };
    }
  };
}
const file = { id: "123e4567-e89b-42d3-a456-426614174099", filename: "sales.csv", size: 1200, mimeType: "text/csv" };
const runner = { runId: "991122", runAttempt: 1, actor: "boo4blue" };
const fixedNow = Date.parse("2026-12-06T12:00:00.000Z");

test("validates inspect and sample requests with bounded limits", () => {
  assert.equal(validateAnalysisJobInput({ mode: "inspect" }, file, fixedNow).mode, "inspect");
  assert.equal(validateAnalysisJobInput({ mode: "sample", limit: 25 }, file, fixedNow).limit, 25);
});

test("restricts query jobs to one SELECT from data", () => {
  const valid = validateAnalysisJobInput({ mode: "query", sql: "SELECT region, SUM(amount) FROM data GROUP BY region", limit: 20 }, file, fixedNow);
  assert.equal(valid.sql, "SELECT region, SUM(amount) FROM data GROUP BY region");
  for (const sql of [
    "DELETE FROM data",
    "SELECT * FROM data; DROP TABLE data",
    "SELECT * FROM read_csv_auto('/etc/passwd')",
    "SELECT * FROM data -- comment",
    "SELECT * FROM other_table",
    "SELECT * FROM data UNION SELECT * FROM data"
  ]) assert.throws(() => validateAnalysisJobInput({ mode: "query", sql }, file, fixedNow));
});

test("rejects unsupported or oversized datasets and invalid job settings", () => {
  assert.throws(() => validateAnalysisJobInput({ mode: "inspect" }, { ...file, filename: "credentials.csv" }, fixedNow));
  assert.throws(() => validateAnalysisJobInput({ mode: "inspect" }, { ...file, filename: "sales.exe" }, fixedNow));
  assert.throws(() => validateAnalysisJobInput({ mode: "inspect" }, { ...file, size: ANALYSIS_JOB_LIMITS.maxDatasetBytes + 1 }, fixedNow));
  assert.throws(() => validateAnalysisJobInput({ mode: "query", sql: "SELECT * FROM data", limit: 1001 }, file, fixedNow));
});

test("creates a private queued job and returns no Onion Core storage identifiers", async () => {
  const env = { VAULT: memoryVault() };
  const created = await createAnalysisJob(env, { mode: "inspect" }, file, { now: fixedNow, id: "123e4567-e89b-42d3-a456-426614174000" });
  assert.equal(created.status, "queued");
  assert.equal(created.filename, "sales.csv");
  assert.equal(JSON.stringify(created).includes(file.id), false);
  assert.equal((await getAnalysisJob(env, created.id, { now: fixedNow })).status, "queued");
});

test("claims oldest queued job and binds it to a single runner attempt", async () => {
  const env = { VAULT: memoryVault() };
  const first = await createAnalysisJob(env, { mode: "inspect" }, file, { now: fixedNow, id: "123e4567-e89b-42d3-a456-426614174000" });
  const second = await createAnalysisJob(env, { mode: "sample" }, file, { now: fixedNow + 1000, id: "123e4567-e89b-42d3-a456-426614174001" });
  const claimed = await claimNextAnalysisJob(env, runner, { now: fixedNow + 2000 });
  assert.equal(claimed.id, first.id);
  assert.equal(claimed.status, "running");
  assert.equal(claimed.runner.runId, runner.runId);
  const duplicateClaim = await claimNextAnalysisJob(env, runner, { now: fixedNow + 2500 });
  assert.equal(duplicateClaim.id, first.id);
  assert.equal((await getAnalysisJob(env, second.id, { now: fixedNow + 2000 })).status, "queued");
  await assert.rejects(() => getAnalysisJobForRunner(env, first.id, { ...runner, runId: "other" }, { now: fixedNow + 3000 }));
  const retryRunner = { runId: "991123", runAttempt: 1, actor: "boo4blue" };
  const reclaimed = await claimNextAnalysisJob(env, retryRunner, { now: fixedNow + 20 * 60 * 1000 });
  assert.equal(reclaimed.id, first.id);
  assert.equal(reclaimed.runner.runId, retryRunner.runId);
  await assert.rejects(() => getAnalysisJobForRunner(env, first.id, runner, { now: fixedNow + 20 * 60 * 1000 }));
});

test("stores bounded results and makes them visible only through the app-side job lookup", async () => {
  const env = { VAULT: memoryVault() };
  const created = await createAnalysisJob(env, { mode: "inspect" }, file, { now: fixedNow, id: "123e4567-e89b-42d3-a456-426614174002" });
  await claimNextAnalysisJob(env, runner, { now: fixedNow + 1000 });
  const nextJob = await createAnalysisJob(env, { mode: "inspect" }, file, { now: fixedNow + 1500, id: "123e4567-e89b-42d3-a456-426614174004" });
  const done = await completeAnalysisJob(env, created.id, runner, { ok: true, rows: 3 }, { now: fixedNow + 2000 });
  assert.equal(done.status, "succeeded");
  assert.deepEqual((await getAnalysisJob(env, created.id, { now: fixedNow + 2000 })).result, { ok: true, rows: 3 });
  assert.equal(await claimNextAnalysisJob(env, runner, { now: fixedNow + 3000 }), null);
  assert.equal((await getAnalysisJob(env, nextJob.id, { now: fixedNow + 3000 })).status, "queued");
  await assert.rejects(() => completeAnalysisJob(env, created.id, { ...runner, runId: "wrong" }, { ok: true }));
  await assert.rejects(() => completeAnalysisJob(env, created.id, runner, { ok: true, data: "x".repeat(ANALYSIS_JOB_LIMITS.maxResultBytes) }));
});

test("records sanitized runner failures and prevents a different run from failing a job", async () => {
  const env = { VAULT: memoryVault() };
  const created = await createAnalysisJob(env, { mode: "inspect" }, file, { now: fixedNow, id: "123e4567-e89b-42d3-a456-426614174003" });
  await claimNextAnalysisJob(env, runner, { now: fixedNow + 1000 });
  const failed = await failAnalysisJob(env, created.id, runner, "bad input\nstack trace", { now: fixedNow + 2000 });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.includes("\n"), false);
  await assert.rejects(() => failAnalysisJob(env, created.id, { ...runner, runId: "other" }, "no"));
});
