import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://free-ai-agent-hub.blueblazer82.workers.dev";
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(ROOT, "local-analysis", "analysis_cli.py");
const MAX_RESULT_BYTES = 1024 * 1024;

class RunnerHttpError extends Error {
  constructor(status) { super(`HTTP ${status}`); this.status = status; }
}

async function oidcToken() {
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) throw new Error("GitHub Actions OIDC is unavailable.");
  const url = new URL(requestUrl);
  url.searchParams.set("audience", API + "/analysis-runner");
  const response = await fetch(url, { headers: { authorization: "Bearer " + requestToken, accept: "application/json" } });
  if (!response.ok) throw new Error("GitHub Actions could not issue a runner identity token.");
  const body = await response.json();
  if (typeof body.value !== "string" || body.value.length < 100) throw new Error("GitHub Actions returned an invalid runner token.");
  return body.value;
}

async function runnerRequest(pathname, options = {}) {
  const token = await oidcToken();
  const response = await fetch(API + pathname, {
    method: options.method || "GET",
    headers: { authorization: "Bearer " + token, ...(options.body ? { "content-type": "application/json" } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(90000)
  });
  if (!response.ok) throw new RunnerHttpError(response.status);
  return response;
}

async function readLimitedResponse(response, maxBytes) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("The private dataset exceeds the runner download limit.");
  if (!response.body) throw new Error("The private dataset response was empty.");
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("The private dataset exceeds the runner download limit.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

class PermanentJobError extends Error {}

async function reportFailure(jobId, message) {
  try {
    await runnerRequest("/api/analysis/runner/jobs/" + encodeURIComponent(jobId) + "/fail", {
      method: "POST", body: { error: String(message || "Analysis failed.").slice(0, 300) }
    });
  } catch {
    throw new Error("Analysis failed and the private service could not record the failure.");
  }
}

async function main() {
  const claimResponse = await runnerRequest("/api/analysis/runner/claim", { method: "POST" });
  const claimed = await claimResponse.json();
  const job = claimed.job;
  if (!job) {
    process.stdout.write("No queued analysis jobs.\n");
    return;
  }

  let tempDirectory;
  try {
    tempDirectory = await mkdtemp(path.join(tmpdir(), "private-analysis-"));
    const extension = path.extname(job.filename).toLowerCase();
    const datasetPath = path.join(tempDirectory, "dataset" + extension);
    const datasetResponse = await runnerRequest("/api/analysis/runner/jobs/" + encodeURIComponent(job.id) + "/dataset");
    const bytes = await readLimitedResponse(datasetResponse, 20 * 1024 * 1024);
    if (bytes.byteLength !== job.size) {
      throw new PermanentJobError("The downloaded dataset size did not match the queued file metadata.");
    }
    await writeFile(datasetPath, bytes, { mode: 0o600 });

    const args = [CLI];
    if (job.mode === "query") {
      args.push("query", datasetPath, "--sql", job.sql, "--limit", String(job.limit));
    } else if (job.mode === "sample") {
      args.push("sample", datasetPath, "--rows", String(job.limit));
    } else {
      args.push("inspect", datasetPath, "--rows", String(Math.min(job.limit, 100)));
    }

    const execution = spawnSync("python", args, {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 10 * 60 * 1000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: { PATH: process.env.PATH, HOME: tempDirectory, TMPDIR: tempDirectory, TEMP: tempDirectory, TMP: tempDirectory, PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" }
    });
    if (execution.error) throw new PermanentJobError("The analysis process could not complete within its resource limits.");
    let result;
    try { result = JSON.parse(execution.stdout || ""); }
    catch { throw new PermanentJobError("The analysis engine returned an invalid result."); }
    if (execution.status !== 0 || result?.ok !== true) {
      await reportFailure(job.id, result?.error || "Dataset analysis failed.");
      process.stdout.write("Analysis job failed; details were stored privately.\n");
      return;
    }
    result.file = job.filename;
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RESULT_BYTES) {
      throw new PermanentJobError("The result is larger than the private result limit; submit a smaller row limit.");
    }
    await runnerRequest("/api/analysis/runner/jobs/" + encodeURIComponent(job.id) + "/result", {
      method: "POST", body: { result }
    });
    process.stdout.write("One private analysis job completed.\n");
  } catch (error) {
    if (error instanceof PermanentJobError) {
      await reportFailure(job.id, error.message);
      process.stdout.write("Analysis job failed; details were stored privately.\n");
    } else {
      // Network and service failures stay retryable; the server lease expires naturally.
      process.stdout.write("Runner infrastructure error; the job will be eligible for retry after its lease expires.\n");
    }
  } finally {
    if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
  }
}

main().catch(error => {
  const category = error instanceof RunnerHttpError ? "HTTP " + error.status : "network_or_oidc";
  process.stderr.write("Private analysis runner could not contact the authenticated job service (" + category + ").\\n");
  process.exitCode = 1;
});
