import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFreebuffJob, listFreebuffJobs, getFreebuffJob, cancelFreebuffJob,
  claimNextFreebuffJob, completeFreebuffJob, failFreebuffJob,
  freebuffStatus, verifyFreebuffRunnerToken,
  FREEBUFF_QUEUE_CAP, FREEBUFF_PROMPT_MAX
} from './freebuff-jobs.mjs';

function mockEnv() {
  const values = new Map();
  return {
    values,
    VAULT: {
      async get(k) { return values.get(k) ?? null; },
      async put(k, v) { values.set(k, v); },
      async delete(k) { values.delete(k); },
      async list({ prefix }) {
        return { keys: [...values.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })) };
      }
    }
  };
}

const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

test('runner token verifies only against its stored hash', async () => {
  const env = mockEnv();
  const token = 'r'.repeat(48);
  assert.equal(await verifyFreebuffRunnerToken(token, env), false); // no hash stored yet
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  await env.VAULT.put('freebuff:runner_token_hash', encode(hash));
  assert.equal(await verifyFreebuffRunnerToken(token, env), true);
  assert.equal(await verifyFreebuffRunnerToken('x'.repeat(48), env), false);
  assert.equal(await verifyFreebuffRunnerToken('short', env), false);
  assert.equal(await verifyFreebuffRunnerToken(null, env), false);
});

test('create validates title, prompt cap and sandbox slug', async () => {
  const env = mockEnv();
  await assert.rejects(createFreebuffJob(env, { title: '', prompt: 'x' }), /title/);
  await assert.rejects(createFreebuffJob(env, { title: 't', prompt: '' }), /Describe/);
  await assert.rejects(createFreebuffJob(env, { title: 't', prompt: 'x'.repeat(FREEBUFF_PROMPT_MAX + 1) }), /Describe/);
  await assert.rejects(createFreebuffJob(env, { title: 't', prompt: 'x', sandbox: '../etc' }), /Sandbox/);
  const job = await createFreebuffJob(env, { title: 'Hello', prompt: 'make hello.py' });
  assert.equal(job.status, 'queued');
  assert.match(job.sandbox, /^hub-[a-f0-9]{8}$/);
});

test('queue cap refuses beyond the active limit', async () => {
  const env = mockEnv();
  for (let i = 0; i < FREEBUFF_QUEUE_CAP; i++) {
    await createFreebuffJob(env, { title: 't' + i, prompt: 'p' });
  }
  await assert.rejects(createFreebuffJob(env, { title: 'overflow', prompt: 'p' }), /queue is full/);
});

test('claim is oldest-first, completion stores capped result', async () => {
  const env = mockEnv();
  const a = await createFreebuffJob(env, { title: 'first', prompt: 'p1' });
  await createFreebuffJob(env, { title: 'second', prompt: 'p2' });
  const claimed = await claimNextFreebuffJob(env);
  assert.equal(claimed.id, a.id);
  assert.equal(claimed.status, 'running');
  const done = await completeFreebuffJob(env, a.id, {
    summary: 's'.repeat(3000), files: ['hello.py'], diff: 'd'.repeat(9000),
    transcriptExcerpt: 'tail', durationSeconds: 54.4, model: 'DeepSeek V4.1 Flash Fast'
  });
  assert.equal(done.status, 'completed');
  assert.ok(done.result.summary.length <= 2015);
  assert.ok(done.result.diff.length <= 8015);
  assert.equal(done.result.durationSeconds, 54);
  await assert.rejects(completeFreebuffJob(env, a.id, {}), /not running/);
  const status = await freebuffStatus(env);
  assert.equal(status.queued, 1);
  assert.equal(status.running, 0);
  assert.ok(status.runnerSeenAt);
});

test('fail and cancel transitions are honest', async () => {
  const env = mockEnv();
  const a = await createFreebuffJob(env, { title: 'a', prompt: 'p' });
  const cancelled = await cancelFreebuffJob(env, a.id);
  assert.equal(cancelled.status, 'cancelled');
  await assert.rejects(cancelFreebuffJob(env, a.id), /Only a queued/);
  const b = await createFreebuffJob(env, { title: 'b', prompt: 'p' });
  await claimNextFreebuffJob(env);
  const failed = await failFreebuffJob(env, b.id, 'driver timeout');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'driver timeout');
  assert.equal(await getFreebuffJob(env, 'not-an-id'), null);
  assert.equal((await listFreebuffJobs(env)).length, 2);
});

test('stale queued jobs expire instead of waiting forever', async () => {
  const env = mockEnv();
  const job = await createFreebuffJob(env, { title: 'old', prompt: 'p' });
  const raw = JSON.parse(await env.VAULT.get('freebuff:job:' + job.id));
  raw.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  await env.VAULT.put('freebuff:job:' + job.id, JSON.stringify(raw));
  const listed = await listFreebuffJobs(env);
  assert.equal(listed[0].status, 'expired');
  assert.equal(await claimNextFreebuffJob(env), null);
});

test('a running job whose runner vanished is reclaimable after the lease', async () => {
  const env = mockEnv();
  const job = await createFreebuffJob(env, { title: 'stuck', prompt: 'p' });
  const claimed = await claimNextFreebuffJob(env);
  assert.equal(claimed.id, job.id);
  assert.equal(await claimNextFreebuffJob(env), null); // lease still fresh
  const raw = JSON.parse(await env.VAULT.get('freebuff:job:' + job.id));
  raw.claimedAt = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  await env.VAULT.put('freebuff:job:' + job.id, JSON.stringify(raw));
  const reclaimed = await claimNextFreebuffJob(env);
  assert.equal(reclaimed.id, job.id);
  assert.equal(reclaimed.status, 'running');
});
