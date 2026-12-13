// Sign in with Onion ID (2026-12-13).
//
// Onion ID (https://onion-id.blueblazer82.workers.dev) is Blaze's own
// identity service. It runs an authorize/code SSO flow: the hub sends
// the browser to /authorize?app=agenthub&redirect=<callback>&state=...,
// Onion ID signs the person in (or reuses their session), shows a
// consent screen, and returns a single-use code to the callback. The
// hub server then exchanges the code at POST /api/token and reads the
// identity back from GET /api/userinfo with the issued Bearer token —
// the identity is only ever trusted from Onion ID's own server
// responses, never from anything the browser supplies.
//
// This hub is private and single-user: only the Onion ID owner account
// (Blaze) is admitted. Any other Onion ID member is refused plainly
// and gets no session. The workspace-token unlock stays as fallback.
//
// KV-consistency hardening (field report 2026-12-13, sign-in loop):
// Cloudflare KV is eventually consistent across colos (~60s), and the
// first version of this flow read back three just-written KV records
// seconds later — the state here, the auth code inside Onion ID, and
// the session record on the unlock page's first API call. Any miss
// refused sign-in and bounced Blaze back to unlock. Fixes:
//   * state is a SIGNED value (auth.mjs signValue), verified with no
//     KV read; a KV copy is kept only as a best-effort replay guard.
//   * code exchange and userinfo retry for ~15s, riding out auth-code
//     / app-session propagation inside Onion ID's KV.
//   * the minted hub session is a signed token (auth.mjs), admitted
//     on any colo immediately.
//
// Service-binding fix (field report 2026-12-13, still looping after
// the KV fix): a Worker fetch() to another workers.dev Worker on the
// SAME account does not reach it (Cloudflare same-zone subrequest
// restriction) — every code exchange from inside this hub failed
// while the identical exchange from outside succeeded instantly,
// leaving Blaze's auth codes unconsumed. Server-to-server calls to
// Onion ID therefore go through the ONION_ID service binding, which
// is Cloudflare's supported Worker-to-Worker route. Plain fetch is
// only a fallback for local/test environments without the binding.

import { signValue, verifyValue, mintSignedSession, randomToken } from './auth.mjs';

const ONION_ID_ORIGIN = "https://onion-id.blueblazer82.workers.dev";
const ONION_APP_ID = "agenthub";
const OWNER_USERNAME = "blaze";
const OWNER_MEMBER_CODE = "OC-996KMQ";

// Test-deployment overrides (e2e harness, 2026-12-13): ONLY honored
// when HUB_TEST_MODE=1 is set in the Worker's vars, which production
// never sets. Lets an identical copy of this code run as
// free-ai-agent-hub-test with a diagnostic Onion ID account as its
// configured owner, so the real sign-in flow can be tested end to
// end without touching production's owner check.
function testConfig(env) {
  if (!env || env.HUB_TEST_MODE !== '1') return null;
  return {
    appId: env.HUB_ONION_APP_ID || ONION_APP_ID,
    username: String(env.HUB_OWNER_USERNAME || OWNER_USERNAME).toLowerCase(),
    memberCode: env.HUB_OWNER_MEMBER_CODE || OWNER_MEMBER_CODE,
    requireOwnerFlag: env.HUB_OWNER_REQUIRE_FLAG !== '0',
  };
}
function onionAppId(env) {
  const t = testConfig(env);
  return t ? t.appId : ONION_APP_ID;
}
const STATE_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const STATE_PREFIX = 'st1.';

const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const digest = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function isHubOwner(user, env = null) {
  if (!user || typeof user !== 'object') return false;
  const t = testConfig(env);
  const username = t ? t.username : OWNER_USERNAME;
  const memberCode = t ? t.memberCode : OWNER_MEMBER_CODE;
  const requireOwnerFlag = t ? t.requireOwnerFlag : true;
  return (!requireOwnerFlag || user.is_owner === true)
    && typeof user.username === 'string'
    && user.username.toLowerCase() === username
    && user.member_code === memberCode;
}

// Mint the same kind of hub session the one-time access link creates.
// Signed token, 30-day TTL matching the Onion ID session lifetime.
export async function mintHubSession(env, via, user) {
  return mintSignedSession(env, {
    via,
    username: user && user.username ? String(user.username) : null,
    member_code: user && user.member_code ? String(user.member_code) : null,
    ttlSeconds: SESSION_TTL_SECONDS,
  });
}

// GET /auth/onion/start — issue a signed single-use state, then send
// the browser to Onion ID's authorize screen.
export async function startOnionSignIn(request, env) {
  const origin = new URL(request.url).origin;
  const signed = await signValue(env, STATE_PREFIX, {
    exp: Date.now() + STATE_TTL_SECONDS * 1000,
    n: randomToken().slice(0, 16),
  });
  const state = signed || randomToken();
  // Best-effort replay guard / legacy fallback record. Admission does
  // not depend on this write being visible to the callback's colo.
  try {
    await env.VAULT.put('app:onion_state:' + encode(await digest(state)), '1', { expirationTtl: STATE_TTL_SECONDS });
  } catch { /* signed state still verifies without KV */ }
  const target = new URL(ONION_ID_ORIGIN + '/authorize');
  target.searchParams.set('app', onionAppId(env));
  target.searchParams.set('redirect', origin + '/auth/onion/callback');
  target.searchParams.set('state', state);
  return new Response(null, {
    status: 302,
    headers: { location: target.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

function refuse(reason) {
  // Back to the unlock page with a plain-words flag the UI renders
  // prominently. No session is created on any refusal path.
  return new Response(null, {
    status: 302,
    headers: { location: '/?onion=' + reason, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

// Diagnostic breadcrumb: last callback outcome (step + reason enum,
// no codes/tokens/secrets) so a field failure can be pinpointed from
// KV instead of guessed at. Best-effort, never blocks sign-in.
async function recordAttempt(env, step, outcome) {
  try {
    await env.VAULT.put('app:onion_last_attempt', JSON.stringify({
      at: new Date().toISOString(), step, outcome,
    }), { expirationTtl: 7 * 24 * 60 * 60 });
  } catch { /* diagnostics only */ }
}

// Retry helper for Onion ID calls whose server-side KV record may not
// have propagated to the colo answering yet. `attempt` returns a
// result object, or null to signal "retry".
async function withPropagationRetries(attempt, sleep, delays = [0, 1000, 2000, 3000, 4000, 5000]) {
  for (const delay of delays) {
    if (delay) await sleep(delay);
    const result = await attempt();
    if (result) return result;
  }
  return null;
}

// GET /auth/onion/callback?code=...&state=... — verify state, exchange
// the code with Onion ID server-to-server, read the identity back from
// Onion ID, admit only the owner, then hand the browser a hub session
// through the same #access= fragment the one-time link uses.
export async function handleOnionCallback(request, env, fetchImpl = null, opts = {}) {
  const sleep = opts.sleep || defaultSleep;
  // Worker-to-Worker calls MUST use the service binding (see header):
  // plain fetch to a same-account workers.dev Worker never arrives.
  const oidFetch = fetchImpl
    || (env && env.ONION_ID && typeof env.ONION_ID.fetch === 'function'
      ? env.ONION_ID.fetch.bind(env.ONION_ID)
      : fetch);
  const url = new URL(request.url);
  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  if (!code || !state) { await recordAttempt(env, 'params', 'missing-code-or-state'); return refuse('failed'); }

  // State: signed value verifies anywhere. Legacy unsigned states
  // (issued before this fix, still in flight) fall back to the KV
  // record, with a short retry for propagation.
  const stateKey = 'app:onion_state:' + encode(await digest(state));
  const signedState = await verifyValue(env, STATE_PREFIX, state);
  if (!signedState) {
    const legacy = await withPropagationRetries(
      async () => (await env.VAULT.get(stateKey)) ? true : null,
      sleep, [0, 1000, 2000, 3000]);
    if (!legacy) { await recordAttempt(env, 'state', 'state-unverified'); return refuse('failed'); }
  }
  // Consume the replay-guard record when visible; never block on it.
  try { await env.VAULT.delete(stateKey); } catch { /* best-effort */ }

  // Code exchange. Onion ID stores the auth code in its KV at consent
  // time; this call can land in a colo that cannot see it yet and get
  // a 401 for a perfectly good code. Retry rides out propagation.
  // A genuinely forged/used code simply fails every attempt.
  const tokenBody = await withPropagationRetries(async () => {
    let res;
    try {
      res = await oidFetch(ONION_ID_ORIGIN + '/api/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app: onionAppId(env), code }),
      });
    } catch { return null; }
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    return body && typeof body.token === 'string' && body.token ? body : null;
  }, sleep);
  if (!tokenBody) { await recordAttempt(env, 'exchange', 'code-exchange-failed'); return refuse('failed'); }

  // Identity proof comes from Onion ID itself, not the exchange body
  // alone: read /api/userinfo with the issued token and require the
  // token to have been minted for this app. Same propagation retry:
  // the app-session record was written moments ago.
  const user = await withPropagationRetries(async () => {
    let res;
    try {
      res = await oidFetch(ONION_ID_ORIGIN + '/api/userinfo', {
        headers: { authorization: 'Bearer ' + tokenBody.token },
      });
    } catch { return null; }
    if (!res.ok) return null;
    return res.json().catch(() => null);
  }, sleep, [0, 1000, 2000, 3000, 4000]);
  if (!user || (user.app_id || user.app) !== onionAppId(env)) { await recordAttempt(env, 'userinfo', 'userinfo-or-app-mismatch'); return refuse('failed'); }
  if (!isHubOwner(user, env)) { await recordAttempt(env, 'owner', 'not-owner'); return refuse('not-owner'); }

  const session = await mintHubSession(env, 'onion-id', user);
  await recordAttempt(env, 'done', 'signed-in');
  return new Response(null, {
    status: 302,
    headers: { location: '/#access=' + session, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}
