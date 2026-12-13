// Freebuff task queue for the Agent Hub.
//
// Freebuff is a terminal coding agent that runs on Blaze's VM via the
// official CLI (terms forbid calling its free endpoints outside the
// official apps, so there is deliberately NO provider-registry API
// lane here). The Worker cannot run the CLI, so the hub holds a queue
// in KV and a local runner on the VM claims jobs, executes them in a
// sandbox through the headless driver, and posts results back.
//
// Auth: dashboard endpoints use normal hub auth. Runner endpoints use
// a dedicated runner token; only its SHA-256 hash lives in KV.

const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0));
const digest = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const equal = (a, b) => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
};

export const FREEBUFF_QUEUE_CAP = 10;
export const FREEBUFF_PROMPT_MAX = 4000;
export const FREEBUFF_JOB_TTL_MS = 24 * 60 * 60 * 1000; // queued jobs expire after a day
export const FREEBUFF_CLAIM_LEASE_MS = 15 * 60 * 1000; // a running job whose runner vanished (lost claim response, crash) becomes claimable again
const RECORD_TTL_SECONDS = 7 * 24 * 60 * 60; // KV cleanup for finished records
const RUNNER_HASH_KEY = 'freebuff:runner_token_hash';
const RUNNER_SEEN_KEY = 'freebuff:runner_seen_at';
const JOB_PREFIX = 'freebuff:job:';
const METER_KEY = 'freebuff:meter';

// Models the dashboard may request. "auto" = driver picks the cheapest
// 1x preferred model. DeepSeek V4.1 Flash Fast burns free hours at 3x
// (field-verified modal), so it carries a warning for the picker UI.
export const FREEBUFF_MODELS = [
  { id: 'auto', label: 'Auto (cheapest 1x)', cost: '1x' },
  { id: 'Solar Mini 4.5', label: 'Solar Mini 4.5', cost: '1x' },
  { id: 'Solar Pro 4', label: 'Solar Pro 4', cost: '1x' },
  { id: 'Glyph Cluster', label: 'Glyph Cluster', cost: '1x' },
  { id: 'DeepSeek V4.1 Flash Fast', label: 'DeepSeek V4.1 Flash Fast', cost: '3x', warn: true }
];

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export async function verifyFreebuffRunnerToken(supplied, env) {
  if (typeof supplied !== 'string' || supplied.length < 32) return false;
  const storedHash = await env.VAULT.get(RUNNER_HASH_KEY);
  if (!storedHash) return false;
  try { return equal(await digest(supplied), decode(storedHash)); }
  catch { return false; }
}

async function loadJobs(env) {
  const listed = await env.VAULT.list({ prefix: JOB_PREFIX, limit: 100 });
  const jobs = [];
  for (const key of listed.keys) {
    const raw = await env.VAULT.get(key.name);
    if (!raw) continue;
    try { jobs.push(JSON.parse(raw)); } catch { /* skip corrupt */ }
  }
  jobs.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return jobs;
}

// Lazily expire stale queued jobs so the dashboard never shows a job
// as waiting forever when no runner ever came.
async function expireStale(env, jobs, now = Date.now()) {
  for (const job of jobs) {
    if (job.status === 'queued' && now - Date.parse(job.createdAt) > FREEBUFF_JOB_TTL_MS) {
      job.status = 'expired';
      job.finishedAt = new Date(now).toISOString();
      job.error = 'Expired after 24 hours in the queue. Queue it again when the runner is available.';
      await env.VAULT.put(JOB_PREFIX + job.id, JSON.stringify(job), { expirationTtl: RECORD_TTL_SECONDS });
    }
  }
  return jobs;
}

export async function createFreebuffJob(env, input) {
  const title = String(input?.title || '').trim();
  const prompt = String(input?.prompt || '').trim();
  let sandbox = String(input?.sandbox || '').trim().toLowerCase();
  if (!title || title.length > 80) throw fail('Give the task a title (1-80 characters).');
  if (!prompt || prompt.length > FREEBUFF_PROMPT_MAX) throw fail('Describe the task (1-' + FREEBUFF_PROMPT_MAX + ' characters). Generic tasks only - Freebuff sees the prompt and code.');
  if (sandbox && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(sandbox)) throw fail('Sandbox name must be lowercase letters, numbers and dashes (max 40).');
  const model = input?.model == null || String(input.model).trim() === '' ? 'auto' : String(input.model).trim();
  if (!FREEBUFF_MODELS.some(m => m.id === model)) throw fail('Pick a model from the list: ' + FREEBUFF_MODELS.map(m => m.id).join(', ') + '.');
  const jobs = await expireStale(env, await loadJobs(env));
  const active = jobs.filter(j => j.status === 'queued' || j.status === 'running').length;
  if (active >= FREEBUFF_QUEUE_CAP) throw fail('The Freebuff queue is full (' + FREEBUFF_QUEUE_CAP + ' active tasks). Wait for some to finish.', 409);
  const id = crypto.randomUUID();
  if (!sandbox) sandbox = 'hub-' + id.slice(0, 8);
  const job = {
    id, title, prompt, sandbox, model,
    status: 'queued',
    createdAt: new Date().toISOString(),
    claimedAt: null, finishedAt: null,
    result: null, error: null
  };
  await env.VAULT.put(JOB_PREFIX + id, JSON.stringify(job), { expirationTtl: RECORD_TTL_SECONDS });
  return job;
}

export async function listFreebuffJobs(env, limit = 20) {
  const jobs = await expireStale(env, await loadJobs(env));
  return jobs.slice(-limit).reverse();
}

export async function getFreebuffJob(env, id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return null;
  const raw = await env.VAULT.get(JOB_PREFIX + id);
  if (!raw) return null;
  try {
    const [job] = await expireStale(env, [JSON.parse(raw)]);
    return job;
  } catch { return null; }
}

export async function cancelFreebuffJob(env, id) {
  const job = await getFreebuffJob(env, id);
  if (!job) throw fail('Freebuff task not found.', 404);
  if (job.status !== 'queued') throw fail('Only a queued task can be cancelled.', 409);
  job.status = 'cancelled';
  job.finishedAt = new Date().toISOString();
  await env.VAULT.put(JOB_PREFIX + job.id, JSON.stringify(job), { expirationTtl: RECORD_TTL_SECONDS });
  return job;
}

export async function claimNextFreebuffJob(env) {
  await env.VAULT.put(RUNNER_SEEN_KEY, new Date().toISOString());
  const jobs = await expireStale(env, await loadJobs(env));
  const now = Date.now();
  const next = jobs.find(j => j.status === 'queued')
    || jobs.find(j => j.status === 'running' && j.claimedAt && now - Date.parse(j.claimedAt) > FREEBUFF_CLAIM_LEASE_MS);
  if (!next) return null;
  next.status = 'running';
  next.claimedAt = new Date().toISOString();
  await env.VAULT.put(JOB_PREFIX + next.id, JSON.stringify(next), { expirationTtl: RECORD_TTL_SECONDS });
  return next;
}

function capText(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) + '\n[truncated]' : text;
}

// Accept the driver's snake_case ({hours_left, raw}) or camelCase.
// Returns null for empty/garbage so a bad reading never overwrites
// the last good meter in KV.
export function sanitizeSessionMeter(input) {
  if (!input || typeof input !== 'object') return null;
  const rawHours = input.hoursLeft ?? input.hours_left;
  const hours = rawHours == null || rawHours === '' ? NaN : Number(rawHours);
  const hoursLeft = Number.isFinite(hours) && hours >= 0 && hours <= 24 * 365
    ? Math.round(hours * 1000) / 1000 : null;
  const raw = input.raw ? String(input.raw).slice(0, 80) : null;
  if (hoursLeft == null && !raw) return null;
  return { hoursLeft, raw, at: new Date().toISOString() };
}

async function storeSessionMeter(env, input) {
  const meter = sanitizeSessionMeter(input);
  if (meter) await env.VAULT.put(METER_KEY, JSON.stringify(meter));
  return meter;
}

export async function completeFreebuffJob(env, id, result) {
  const job = await getFreebuffJob(env, id);
  if (!job) throw fail('Freebuff task not found.', 404);
  if (job.status !== 'running') throw fail('Freebuff task is not running.', 409);
  const files = Array.isArray(result?.files) ? result.files.slice(0, 50).map(f => String(f).slice(0, 200)) : [];
  job.status = 'completed';
  job.finishedAt = new Date().toISOString();
  job.result = {
    summary: capText(result?.summary, 2000),
    files,
    diff: capText(result?.diff, 8000),
    transcriptExcerpt: capText(result?.transcriptExcerpt, 4000),
    durationSeconds: typeof result?.durationSeconds === 'number' ? Math.round(result.durationSeconds) : null,
    model: result?.model ? String(result.model).slice(0, 80) : null,
    sessionMeter: await storeSessionMeter(env, result?.sessionMeter ?? result?.session_meter)
  };
  await env.VAULT.put(JOB_PREFIX + job.id, JSON.stringify(job), { expirationTtl: RECORD_TTL_SECONDS });
  return job;
}

export async function failFreebuffJob(env, id, errorMessage, sessionMeter) {
  const job = await getFreebuffJob(env, id);
  if (!job) throw fail('Freebuff task not found.', 404);
  if (job.status !== 'running' && job.status !== 'queued') throw fail('Freebuff task is already finished.', 409);
  job.status = 'failed';
  job.finishedAt = new Date().toISOString();
  job.error = capText(errorMessage || 'The runner reported a failure.', 500);
  const meter = await storeSessionMeter(env, sessionMeter);
  if (meter) job.sessionMeter = meter;
  await env.VAULT.put(JOB_PREFIX + job.id, JSON.stringify(job), { expirationTtl: RECORD_TTL_SECONDS });
  return job;
}

export async function freebuffStatus(env) {
  const [jobs, runnerSeenAt, meterRaw] = await Promise.all([
    expireStale(env, await loadJobs(env)),
    env.VAULT.get(RUNNER_SEEN_KEY),
    env.VAULT.get(METER_KEY)
  ]);
  let meter = null;
  if (meterRaw) { try { meter = JSON.parse(meterRaw); } catch { meter = null; } }
  const queued = jobs.filter(j => j.status === 'queued').length;
  const running = jobs.filter(j => j.status === 'running').length;
  const last = jobs.length ? jobs[jobs.length - 1] : null;
  return {
    lane: 'freebuff-cli',
    queued, running,
    queueCap: FREEBUFF_QUEUE_CAP,
    runnerSeenAt: runnerSeenAt || null,
    meter,
    models: FREEBUFF_MODELS,
    lastJob: last ? { id: last.id, title: last.title, status: last.status, createdAt: last.createdAt, finishedAt: last.finishedAt } : null,
    jobs: jobs.slice(-5).reverse()
  };
}
