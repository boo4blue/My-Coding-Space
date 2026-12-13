import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FREEBUFF_MODELS,
  createFreebuffJob,
  claimNextFreebuffJob,
  completeFreebuffJob,
  failFreebuffJob,
  freebuffStatus,
  sanitizeSessionMeter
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

test('FREEBUFF_MODELS lists auto + 1x models + warned 3x DeepSeek', () => {
  assert.deepEqual(FREEBUFF_MODELS.map(m => m.id),
    ['auto', 'Solar Mini 4.5', 'Solar Pro 4', 'Glyph Cluster', 'DeepSeek V4.1 Flash Fast']);
  assert.equal(FREEBUFF_MODELS[0].label, 'Auto (cheapest 1x)');
  const deepseek = FREEBUFF_MODELS.at(-1);
  assert.equal(deepseek.cost, '3x');
  assert.equal(deepseek.warn, true);
  for (const m of FREEBUFF_MODELS.slice(0, -1)) assert.equal(m.cost, '1x');
});

test('createFreebuffJob defaults model to auto and stores a valid pick', async () => {
  const env = mockEnv();
  const a = await createFreebuffJob(env, { title: 't1', prompt: 'do it' });
  assert.equal(a.model, 'auto');
  const b = await createFreebuffJob(env, { title: 't2', prompt: 'do it', model: 'Solar Pro 4' });
  assert.equal(b.model, 'Solar Pro 4');
  const c = await createFreebuffJob(env, { title: 't3', prompt: 'do it', model: '' });
  assert.equal(c.model, 'auto');
});

test('createFreebuffJob rejects an unknown model', async () => {
  const env = mockEnv();
  await assert.rejects(
    createFreebuffJob(env, { title: 't', prompt: 'p', model: 'GPT-9000' }),
    /Pick a model from the list/);
});

test('sanitizeSessionMeter accepts driver snake_case, truncates raw, rejects garbage', () => {
  const m = sanitizeSessionMeter({ hours_left: 0.983, raw: '59m left · 7.2K (5%)' });
  assert.equal(m.hoursLeft, 0.983);
  assert.equal(m.raw, '59m left · 7.2K (5%)');
  assert.ok(!Number.isNaN(Date.parse(m.at)));
  const long = sanitizeSessionMeter({ hoursLeft: 1, raw: 'x'.repeat(200) });
  assert.equal(long.raw.length, 80);
  assert.equal(sanitizeSessionMeter(null), null);
  assert.equal(sanitizeSessionMeter({ hours_left: null, raw: null }), null);
  assert.equal(sanitizeSessionMeter({ hoursLeft: 'soon', raw: '' }), null);
  const pctOnly = sanitizeSessionMeter({ hours_left: null, raw: '6.9K (1%)' });
  assert.equal(pctOnly.hoursLeft, null);
  assert.equal(pctOnly.raw, '6.9K (1%)');
});

test('completeFreebuffJob stores sanitized meter on result + KV latest, status exposes it', async () => {
  const env = mockEnv();
  const job = await createFreebuffJob(env, { title: 't', prompt: 'p', model: 'Solar Mini 4.5' });
  await claimNextFreebuffJob(env);
  const done = await completeFreebuffJob(env, job.id, {
    summary: 'ok', files: ['a.py'], durationSeconds: 42,
    model: 'Solar Mini 4.5',
    sessionMeter: { hours_left: 1, raw: '1h left · 7.8K (1%)' }
  });
  assert.equal(done.result.model, 'Solar Mini 4.5');
  assert.equal(done.result.sessionMeter.hoursLeft, 1);
  assert.equal(done.result.sessionMeter.raw, '1h left · 7.8K (1%)');
  const kv = JSON.parse(env.values.get('freebuff:meter'));
  assert.equal(kv.hoursLeft, 1);
  const status = await freebuffStatus(env);
  assert.equal(status.meter.hoursLeft, 1);
  assert.deepEqual(status.models, FREEBUFF_MODELS);
});

test('failFreebuffJob stores meter from the fail post', async () => {
  const env = mockEnv();
  const job = await createFreebuffJob(env, { title: 't', prompt: 'p' });
  await claimNextFreebuffJob(env);
  const failed = await failFreebuffJob(env, job.id, 'blocked modal',
    { hours_left: 0.783, raw: '47m left · 7K (5%)' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.sessionMeter.hoursLeft, 0.783);
  assert.equal(JSON.parse(env.values.get('freebuff:meter')).hoursLeft, 0.783);
  const status = await freebuffStatus(env);
  assert.equal(status.meter.raw, '47m left · 7K (5%)');
});

test('garbage/absent meter never overwrites the last good KV reading', async () => {
  const env = mockEnv();
  const j1 = await createFreebuffJob(env, { title: 't1', prompt: 'p' });
  await claimNextFreebuffJob(env);
  await completeFreebuffJob(env, j1.id, { summary: 'ok', sessionMeter: { hoursLeft: 2, raw: '2h left' } });
  const j2 = await createFreebuffJob(env, { title: 't2', prompt: 'p' });
  await claimNextFreebuffJob(env);
  const failed = await failFreebuffJob(env, j2.id, 'boom');
  assert.equal(failed.sessionMeter, undefined);
  assert.equal(JSON.parse(env.values.get('freebuff:meter')).hoursLeft, 2);
});

test('freebuffStatus meter is null before any reading', async () => {
  const env = mockEnv();
  const status = await freebuffStatus(env);
  assert.equal(status.meter, null);
  assert.equal(status.models.length, 5);
});
