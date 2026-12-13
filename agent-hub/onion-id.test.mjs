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
// Signing material, shaped like the live MASTER_KEY secret (base64).
const MASTER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const makeEnv = () => ({ VAULT: makeVault(), MASTER_KEY });
const instant = { sleep: async () => {} };
const OWNER = { username: 'Blaze', display_name: 'Blaze', member_code: 'OC-996KMQ', email: 'blaze@onioncore.oc', is_owner: true, app: 'agenthub', app_id: 'agenthub' };
const MEMBER = { username: 'someoneelse', display_name: 'Someone', member_code: 'OC-ABC123', email: 'someone@onioncore.oc', is_owner: false, app: 'agenthub', app_id: 'agenthub' };

// Mock Onion ID: code exchange + userinfo, like the real endpoints.
const mockOnionId = user => {
  let codeSpent = false;
  return async (url, init = {}) => {
  if (String(url).endsWith('/api/token')) {
    const body = JSON.parse(init.body);
    if (body.app !== 'agenthub' || body.code !== 'good-code' || codeSpent) return new Response('{}', { status: 401 });
    codeSpent = true;
    return Response.json({ token: 'mock-app-token', token_type: 'Bearer', app: 'agenthub', user });
  }
  if (String(url).endsWith('/api/userinfo')) {
    if ((init.headers || {}).authorization !== 'Bearer mock-app-token') return new Response('{}', { status: 401 });
    return Response.json(user);
  }
  return new Response('{}', { status: 404 });
  };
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
  const env = makeEnv();
  const state = await startAndGetState(env);
  const onion = mockOnionId(OWNER);
  const res = await handleOnionCallback(callbackReq('good-code', state), env, onion, instant);
  assert.equal(res.status, 302);
  const loc = res.headers.get('location');
  assert.ok(loc.startsWith('/#access='));
  const session = loc.slice('/#access='.length);
  assert.equal(await authorizeToken(session, env), true);
  // Replay: the auth code is single-use at Onion ID, so the same
  // callback a second time cannot mint another session.
  const replay = await handleOnionCallback(callbackReq('good-code', state), env, onion, instant);
  assert.equal(replay.headers.get('location'), '/?onion=failed');
});

test('non-owner Onion ID member is refused and gets no session', async () => {
  const env = makeEnv();
  const state = await startAndGetState(env);
  const res = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId(MEMBER), instant);
  assert.equal(res.headers.get('location'), '/?onion=not-owner');
  assert.equal([...env.VAULT.values.keys()].filter(k => k.startsWith('app:session:')).length, 0);
});

test('forged or unverifiable identity is refused', async () => {
  const env = makeEnv();
  // bad code
  let state = await startAndGetState(env);
  let res = await handleOnionCallback(callbackReq('forged-code', state), env, mockOnionId(OWNER), instant);
  assert.equal(res.headers.get('location'), '/?onion=failed');
  // unknown state
  res = await handleOnionCallback(callbackReq('good-code', 'no-such-state-value-1234567890'), env, mockOnionId(OWNER), instant);
  assert.equal(res.headers.get('location'), '/?onion=failed');
  // token minted for a different app
  state = await startAndGetState(env);
  res = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId({ ...OWNER, app: 'hub', app_id: 'hub' }), instant);
  assert.equal(res.headers.get('location'), '/?onion=failed');
  // Onion ID unreachable
  state = await startAndGetState(env);
  res = await handleOnionCallback(callbackReq('good-code', state), env, async () => { throw new Error('down'); }, instant);
  assert.equal(res.headers.get('location'), '/?onion=failed');
  assert.equal([...env.VAULT.values.keys()].filter(k => k.startsWith('app:session:')).length, 0);
});

test('logout deletes the session but never the workspace token', async () => {
  const env = makeEnv();
  const state = await startAndGetState(env);
  const res = await handleOnionCallback(callbackReq('good-code', state), env, mockOnionId(OWNER), instant);
  const session = res.headers.get('location').slice('/#access='.length);
  assert.equal(await authorizeToken(session, env), true);
  assert.equal(await deleteSession(session, env), true);
  assert.equal(await authorizeToken(session, env), false);
  assert.equal(await deleteSession('not-a-session', env), false);
});

// Regression: Blaze's sign-in loop (2026-12-13). Cloudflare KV reads
// in a different colo missed just-written records: state here, the
// auth code inside Onion ID, and the session on first API call.
test('sign-in survives KV propagation misses at every step', async () => {
  const env = makeEnv();
  const state = await startAndGetState(env);
  // Simulate the callback colo seeing an empty VAULT (state record
  // not propagated) — signed state must still verify.
  env.VAULT.values.clear();
  // Simulate Onion ID: auth code invisible for the first two
  // exchange attempts, app session invisible on first userinfo.
  let tokenCalls = 0, infoCalls = 0;
  const flakyOnionId = async (url, init = {}) => {
    if (String(url).endsWith('/api/token')) {
      tokenCalls++;
      if (tokenCalls <= 2) return new Response('{"error":"That sign-in code is not valid."}', { status: 401 });
      return Response.json({ token: 'mock-app-token', token_type: 'Bearer', app: 'agenthub', user: OWNER });
    }
    if (String(url).endsWith('/api/userinfo')) {
      infoCalls++;
      if (infoCalls <= 1) return new Response('{"error":"invalid token"}', { status: 401 });
      return Response.json(OWNER);
    }
    return new Response('{}', { status: 404 });
  };
  const res = await handleOnionCallback(callbackReq('good-code', state), env, flakyOnionId, instant);
  const loc = res.headers.get('location');
  assert.ok(loc.startsWith('/#access='), 'expected session redirect, got ' + loc);
  const session = loc.slice('/#access='.length);
  // Session admitted even though its KV audit record is invisible:
  env.VAULT.values.clear();
  assert.equal(await authorizeToken(session, env), true);
  // Forged signed-looking session is refused:
  const forged = session.slice(0, -4) + 'AAAA';
  assert.equal(await authorizeToken(forged, env), false);
});

test('tampered or expired signed state is refused', async () => {
  const env = makeEnv();
  const state = await startAndGetState(env);
  const tampered = state.slice(0, -4) + 'AAAA';
  const res = await handleOnionCallback(callbackReq('good-code', tampered), env, mockOnionId(OWNER), instant);
  assert.equal(res.headers.get('location'), '/?onion=failed');
  assert.equal([...env.VAULT.values.keys()].filter(k => k.startsWith('app:session:')).length, 0);
});

test('callback uses the ONION_ID service binding when no fetch is injected (same-account workers.dev fetch never arrives)', async () => {
  const env = makeEnv();
  const state = await startAndGetState(env);
  const onion = mockOnionId(OWNER);
  let bindingCalls = 0;
  env.ONION_ID = { fetch: async (url, init) => { bindingCalls++; return onion(url, init); } };
  const res = await handleOnionCallback(callbackReq('good-code', state), env, null, instant);
  assert.equal(res.status, 302);
  assert.ok(res.headers.get('location').startsWith('/#access='));
  assert.equal(bindingCalls, 2); // token exchange + userinfo, both via binding
  const diag = JSON.parse(env.VAULT.values.get('app:onion_last_attempt'));
  assert.equal(diag.outcome, 'signed-in');
});
