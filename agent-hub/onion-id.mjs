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

const ONION_ID_ORIGIN = "https://onion-id.blueblazer82.workers.dev";
const ONION_APP_ID = "agenthub";
const OWNER_USERNAME = "blaze";
const OWNER_MEMBER_CODE = "OC-996KMQ";
const STATE_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const digest = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const randomToken = () => encode(crypto.getRandomValues(new Uint8Array(32)));

export function isHubOwner(user) {
  if (!user || typeof user !== 'object') return false;
  return user.is_owner === true
    && typeof user.username === 'string'
    && user.username.toLowerCase() === OWNER_USERNAME
    && user.member_code === OWNER_MEMBER_CODE;
}

// Mint the same kind of hub session the one-time access link creates:
// a random token whose hash lives in VAULT as app:session:<hash>.
// authorizeToken() accepts it as a Bearer credential. 30-day TTL,
// matching the Onion ID session lifetime.
export async function mintHubSession(env, via, user) {
  const sessionToken = randomToken();
  const sessionKey = 'app:session:' + encode(await digest(sessionToken));
  await env.VAULT.put(sessionKey, JSON.stringify({
    via,
    username: user && user.username ? String(user.username) : null,
    member_code: user && user.member_code ? String(user.member_code) : null,
    created_at: new Date().toISOString(),
  }), { expirationTtl: SESSION_TTL_SECONDS });
  return sessionToken;
}

// GET /auth/onion/start — create a single-use state, then send the
// browser to Onion ID's authorize screen.
export async function startOnionSignIn(request, env) {
  const origin = new URL(request.url).origin;
  const state = randomToken();
  await env.VAULT.put('app:onion_state:' + encode(await digest(state)), '1', { expirationTtl: STATE_TTL_SECONDS });
  const target = new URL(ONION_ID_ORIGIN + '/authorize');
  target.searchParams.set('app', ONION_APP_ID);
  target.searchParams.set('redirect', origin + '/auth/onion/callback');
  target.searchParams.set('state', state);
  return new Response(null, {
    status: 302,
    headers: { location: target.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

function refuse(reason) {
  // Back to the unlock page with a plain-words flag the UI renders.
  // No session is created on any refusal path.
  return new Response(null, {
    status: 302,
    headers: { location: '/?onion=' + reason, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

// GET /auth/onion/callback?code=...&state=... — verify state, exchange
// the code with Onion ID server-to-server, read the identity back from
// Onion ID, admit only the owner, then hand the browser a hub session
// through the same #access= fragment the one-time link uses.
export async function handleOnionCallback(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  if (!code || !state) return refuse('failed');
  const stateKey = 'app:onion_state:' + encode(await digest(state));
  if (!await env.VAULT.get(stateKey)) return refuse('failed');
  await env.VAULT.delete(stateKey);

  let tokenBody;
  try {
    const tokenRes = await fetchImpl(ONION_ID_ORIGIN + '/api/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: ONION_APP_ID, code }),
    });
    if (!tokenRes.ok) return refuse('failed');
    tokenBody = await tokenRes.json().catch(() => null);
  } catch {
    return refuse('failed');
  }
  if (!tokenBody || typeof tokenBody.token !== 'string' || !tokenBody.token) return refuse('failed');

  // Identity proof comes from Onion ID itself, not the exchange body
  // alone: read /api/userinfo with the issued token and require the
  // token to have been minted for this app.
  let user;
  try {
    const infoRes = await fetchImpl(ONION_ID_ORIGIN + '/api/userinfo', {
      headers: { authorization: 'Bearer ' + tokenBody.token },
    });
    if (!infoRes.ok) return refuse('failed');
    user = await infoRes.json().catch(() => null);
  } catch {
    return refuse('failed');
  }
  if (!user || (user.app_id || user.app) !== ONION_APP_ID) return refuse('failed');
  if (!isHubOwner(user)) return refuse('not-owner');

  const session = await mintHubSession(env, 'onion-id', user);
  return new Response(null, {
    status: 302,
    headers: { location: '/#access=' + session, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}
