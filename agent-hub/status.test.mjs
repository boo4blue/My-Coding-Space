import test from 'node:test';
import assert from 'node:assert/strict';
import { plainError, recordProviderTest, providerStatusList, recordActivity, listActivity } from './status.mjs';
import { PROVIDERS } from './provider-registry.mjs';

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

test('plainError names an invalid Gemini key in plain words with a fix', () => {
  const err = new Error('Gemini request failed (HTTP 400): API key not valid. Please pass a valid API key.');
  err.status = 400;
  const plain = plainError('Google Gemini API', err);
  assert.equal(plain.headline, 'Key invalid');
  assert.match(plain.fix, /fresh key/);
});

test('plainError names payment demands and rate limits honestly', () => {
  const pay = new Error('Provider request failed (HTTP 402): A payment method is required');
  pay.status = 402;
  assert.equal(plainError('X', pay).headline, 'Payment required');
  const rate = new Error('Provider request failed (HTTP 429)');
  rate.status = 429;
  assert.equal(plainError('X', rate).headline, 'Rate limited');
});

test('provider status is honest: untested, working, slow, failing, not-connected', async () => {
  const env = mockEnv();
  await env.VAULT.put('provider:groq', 'encrypted');
  await env.VAULT.put('provider:gemini', 'encrypted');
  await env.VAULT.put('provider:openrouter', 'encrypted');
  await recordProviderTest(env, 'groq', { ok: true, latencyMs: 300, model: 'm', label: 'Groq' });
  await recordProviderTest(env, 'openrouter', { ok: true, latencyMs: 26000, model: 'm', label: 'OpenRouter' });
  const bad = new Error('Gemini request failed (HTTP 400): API key not valid.');
  bad.status = 400;
  await recordProviderTest(env, 'gemini', { ok: false, model: 'm', label: 'Gemini', error: bad });
  const list = await providerStatusList(env, PROVIDERS);
  const byId = Object.fromEntries(list.map(p => [p.id, p]));
  assert.equal(byId['workers-ai'].state, 'untested');
  assert.equal(byId.groq.state, 'working');
  assert.equal(byId.openrouter.state, 'slow');
  assert.equal(byId.gemini.state, 'failing');
  assert.equal(byId.gemini.lastTest.error.headline, 'Key invalid');
  assert.equal(byId.cohere.state, 'not-connected');
  for (const p of list) assert.equal(typeof p.model, 'string');
});

test('activity feed merges recorded events and job history, newest first', async () => {
  const env = mockEnv();
  await recordActivity(env, { kind: 'provider-test', title: 'Groq test passed', detail: '300 ms', ok: true });
  await env.VAULT.put('cron:history:job1:1:x', JSON.stringify({
    id: 'x', jobId: 'job1', ok: false, error: 'boom',
    startedAt: '2020-01-01T00:00:00.000Z', finishedAt: '2020-01-01T00:01:00.000Z'
  }));
  const feed = await listActivity(env, [{ id: 'job1', name: 'Weekly review' }], 40);
  assert.equal(feed[0].title, 'Groq test passed');
  assert.equal(feed[1].title, 'Weekly review failed');
  assert.equal(feed[1].ok, false);
});

test('SambaNova lane is removed from the registry', () => {
  assert.equal(PROVIDERS.some(p => p.id === 'sambanova'), false);
});
