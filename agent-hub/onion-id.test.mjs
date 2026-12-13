// Onion ID sign-in tests. Onion ID responses here are MOCKS shaped
// like the real service (POST /api/token, GET /api/userinfo) — these
// prove the hub's owner-only enforcement logic, not a live sign-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startOnionSignIn, handleOnionCallback, isHubOwner } from './onion-id.mjs';
import { authorizeToken, deleteSession } from './auth.mjs';

const makeVault = () => {
  const values = new Map();
  return { values, get: async key => values.get(key) ?? null, put: async (key, value) => values.set(key, value), delete: async key => values.delete(key) };
};
const OWNER = { username: 'Blaze', display_name: 'Blaze', member_code: 'OC-996KMQ', email: 'blaze@onioncore.oc', is_owner: true, app: 'agenthub', app_id: 'agenthub' };
const MEMBER = { username: 'someoneelse', display_name: 'Someone', member_code: 'OC-ABC123', email: 'someone@onioncore.oc', is_owner: false, app: 'agenthub', app_id: 'agenthub' };

// Mock Onion ID: code exchange + userinfo, like the real endpoints.
const mockOnionId = user => async (url, init = {}) => {
  if (String(url).endsWith('/api/token')) {
    const body = JSON.parse(init.body);
    if (body.app !== 'agenthub' || body.code !== 'good-code') return new Response('{}', { status: 401 });
    return Response.json({ token: 'mock-app-token', token_type: 'Bearer', app: 'agenthub', user });
  }
  if (String(url).endsWith('/api/userinfo')) {
    if ((init.headers || {}).authorization !== 'Bearer mock-app-token') return new Response('{}', { status: 401 });
    return Response.json(user);
  }
  return new Response('{}', { status: 404 });
};

async function startAndGetState(env) {
  const res = await startOnionSignIn(new Request('https://free-ai-agent-hub.blueblazer82.workers.dev/auth/onion/start'), env);
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get('location'));
  assert.equal(target.origin + target.pathname, 'https://onion-id.blueblazer82.workers.dev/authorize');
  assert.equal(target.searchParams.get('app'), 'agenthub');
  assert.equal(target.searchParams.get('redirect'), 'https://free-ai-agent-hub.blueblazer82.workers.dev/auth/onion/callback');
  const state = target.searchParams.get('state');
  assert.ok(state && state.length >= 32);
  return state;
}
const callbackReq = (code, state) => new Request(`https://free-ai-agent-hub.blueblazer82.workers.dev/auth/onion/callback?code=${code}&state=${state}`);

test('isHubOwner accepts only the owner account', () => {
  assert.equal(isHubOwner(OWNER), true);
  assert.equal(isHubOwner({ ...OWNER, username: 'blaze' }), true);
  assert.equal(isHubOwner(MEMBER), false);
  assert.equal(isHubOwner({ ...OWNER, is_owner: false }), false);
  assert.equal(isHubOwner({ ...OWNER, member_code: 'OC-XXXXXX' }), false);
  assert.equal(isHubOwner({ ...OWNER, username: 'notblaze' }), false);
  assert.equal(isHubOwner(null), false);
  assert.equal(isHubOwner('Blaze'), false);
});

test('owner Onion ID sign-in mints a working hub session', async () => {
  const env = { VAULT: makeVault() };
  const state = await startAndGetState(env);
  const res = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId(OWNER));
  assert.equal(res.status, 302);
  const loc = res.headers.get('location');
  assert.ok(loc.startsWith('/#access='));
  const session = loc.slice('/#access='.length);
  assert.equal(await authorizeToken(session, env), true);
  // state is single-use
  const replay = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId(OWNER));
  assert.equal(replay.headers.get('location'), '/?onion=failed');
});

test('non-owner Onion ID member is refused and gets no session', async () => {
  const env = { VAULT: makeVault() };
  const state = await startAndGetState(env);
  const res = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId(MEMBER));
  assert.equal(res.headers.get('location'), '/?onion=not-owner');
  assert.equal([...env.VAULT.values.keys()].filter(k => k.startsWith('app:session:')).length, 0);
});

test('forged or unverifiable identity is refused', async () => {
  const env = { VAULT: makeVault() };
  // bad code
  let state = await startAndGetState(env);
  let res = await handleOnionCallback(callbackReq('forged-code', state), env, mockOnionId(OWNER));
  assert.equal(res.headers.get('location'), '/?onion=failed');
  // unknown state
  res = await handleOnionCallback(callbackReq('good-code', 'no-such-state-value-1234567890'), env, mockOnionId(OWNER));
  assert.equal(res.headers.get('location'), '/?onion=failed');
  // token minted for a different app
  state = await startAndGetState(env);
  res = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId({ ...OWNER, app: 'hub', app_id: 'hub' }));
  assert.equal(res.headers.get('location'), '/?onion=failed');
  // Onion ID unreachable
  state = await startAndGetState(env);
  res = await handleOnionCallback(callbackReq('good-code', state), env, async () => { throw new Error('down'); });
  assert.equal(res.headers.get('location'), '/?onion=failed');
  assert.equal([...env.VAULT.values.keys()].filter(k => k.startsWith('app:session:')).length, 0);
});

test('logout deletes the session but never the workspace token', async () => {
  const env = { VAULT: makeVault() };
  const state = await startAndGetState(env);
  const res = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId(OWNER));
  const session = res.headers.get('location').slice('/#access='.length);
  assert.equal(await authorizeToken(session, env), true);
  assert.equal(await deleteSession(session, env), true);
  assert.equal(await authorizeToken(session, env), false);
  assert.equal(await deleteSession('not-a-session', env), false);
});
