import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeToken, rotateAccessToken } from './auth.mjs';
const makeVault = () => {
  const values = new Map();
  return { values, get: async key => values.get(key) ?? null, put: async (key, value) => values.set(key, value) };
};
test('bootstrap token authorizes only while no rotated token hash exists', async () => {
  const env = { APP_ACCESS_TOKEN: 'initial-token-that-is-long-enough-for-test-123456', VAULT: makeVault() };
  assert.equal(await authorizeToken(env.APP_ACCESS_TOKEN, env), true);
  assert.equal(await authorizeToken('wrong-secret', env), false);
});
test('rotating access token invalidates the old token and authorizes the new one', async () => {
  const oldToken = 'initial-token-that-is-long-enough-for-test-123456';
  const next = 'replacement-token-that-is-long-enough-123456';
  const env = { APP_ACCESS_TOKEN: oldToken, VAULT: makeVault() };
  assert.deepEqual(await rotateAccessToken(next, oldToken, env), { rotated: true });
  assert.equal(await authorizeToken(oldToken, env), false);
  assert.equal(await authorizeToken(next, env), true);
});
test('rotation rejects short or unchanged tokens without changing the active token', async () => {
  const oldToken = 'initial-token-that-is-long-enough-for-test-123456';
  const env = { APP_ACCESS_TOKEN: oldToken, VAULT: makeVault() };
  await assert.rejects(() => rotateAccessToken('short', oldToken, env), /at least 32 characters/);
  await assert.rejects(() => rotateAccessToken(oldToken, oldToken, env), /must be different/);
  assert.equal(await authorizeToken(oldToken, env), true);
  assert.equal(env.VAULT.values.size, 0);
});
test('rotation stores only a SHA-256 hash and never stores the raw token', async () => {
  const oldToken = 'initial-token-that-is-long-enough-for-test-123456';
  const next = 'replacement-token-that-is-long-enough-123456';
  const env = { APP_ACCESS_TOKEN: oldToken, VAULT: makeVault() };
  await rotateAccessToken(next, oldToken, env);
  const stored = env.VAULT.values.get('app:access_token_hash');
  assert.equal(typeof stored, 'string');
  assert.notEqual(stored, next);
  assert.equal(stored.length, 43);
});
