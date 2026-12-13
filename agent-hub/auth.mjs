// Hub auth: workspace token, signed sessions, one-time links.
//
// Sessions are SIGNED tokens (HMAC-SHA256 with a key derived from
// MASTER_KEY), not random strings that only exist in KV. Field report
// 2026-12-13: Onion ID sign-in looped back to the unlock page. Root
// cause class: Cloudflare KV is eventually consistent — a value
// written in one colo can be invisible to a read in another colo for
// up to ~60s. The sign-in flow wrote state/code/session records and
// read them back seconds later from whichever colo served the next
// request, so reads intermittently missed and sign-in refused.
// Signed tokens verify anywhere with no KV read-your-write dependency.
// KV still holds an audit record per session and a revocation
// denylist for logout; both are best-effort, never load-bearing for
// admitting a freshly minted session.

const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0));
const digest = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const equal = (a, b) => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
};
export const randomToken = () => encode(crypto.getRandomValues(new Uint8Array(32)));

// Signing key material: MASTER_KEY (base64) when configured, else the
// bootstrap access token. Null when neither exists — signing then
// fails closed and callers fall back to legacy KV-only behaviour.
function keyMaterial(env) {
  if (env && typeof env.MASTER_KEY === 'string' && env.MASTER_KEY) {
    try { return decode(env.MASTER_KEY); } catch { /* fall through */ }
  }
  if (env && typeof env.APP_ACCESS_TOKEN === 'string' && env.APP_ACCESS_TOKEN) {
    return new TextEncoder().encode(env.APP_ACCESS_TOKEN);
  }
  return null;
}
async function hmacKey(env) {
  const material = keyMaterial(env);
  if (!material) return null;
  const derived = await crypto.subtle.digest('SHA-256',
    new Uint8Array([...new TextEncoder().encode('agent-hub-signing-v1:'), ...material]));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// Signed value format: <prefix><base64url(json)>.<base64url(hmac)>.
// Prefix carries the purpose ("s1." session, "st1." oauth state) and
// is part of the signed bytes, so values can't be replayed across
// purposes. The separator is "." because base64url itself contains
// "_" and "-" — an underscore delimiter would be ambiguous.
export async function signValue(env, prefix, payload) {
  const key = await hmacKey(env);
  if (!key) return null;
  const body = prefix + encode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return body + '.' + encode(sig);
}
export async function verifyValue(env, prefix, token) {
  if (typeof token !== 'string' || !token.startsWith(prefix)) return null;
  const cut = token.lastIndexOf('.');
  if (cut <= prefix.length) return null;
  const body = token.slice(0, cut);
  let sig;
  try { sig = decode(token.slice(cut + 1)); } catch { return null; }
  const key = await hmacKey(env);
  if (!key) return null;
  const ok = await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(body)).catch(() => false);
  if (!ok) return null;
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(decode(body.slice(prefix.length)))); } catch { return null; }
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null;
  return payload;
}

const SESSION_PREFIX = 's1.';
export async function mintSignedSession(env, { via, username = null, member_code = null, ttlSeconds }) {
  const payload = {
    via, u: username, m: member_code,
    exp: Date.now() + ttlSeconds * 1000,
    n: randomToken().slice(0, 16),
  };
  const token = await signValue(env, SESSION_PREFIX, payload);
  if (token) {
    // Audit record only — admission never waits on KV propagation.
    try {
      await env.VAULT.put('app:session:' + encode(await digest(token)), JSON.stringify({
        via, username, member_code, created_at: new Date().toISOString(),
      }), { expirationTtl: ttlSeconds });
    } catch { /* audit is best-effort */ }
    return token;
  }
  // No signing material configured: legacy KV-only session.
  const legacy = randomToken();
  await env.VAULT.put('app:session:' + encode(await digest(legacy)), '1', { expirationTtl: ttlSeconds });
  return legacy;
}

export async function authorizeToken(supplied, env) {
  if (typeof supplied !== 'string' || !supplied) return false;
  const storedHash = await env.VAULT.get('app:access_token_hash');
  if (storedHash && equal(await digest(supplied), decode(storedHash))) return true;
  if (!storedHash && env.APP_ACCESS_TOKEN && equal(await digest(supplied), await digest(env.APP_ACCESS_TOKEN))) return true;
  if (supplied.startsWith(SESSION_PREFIX)) {
    const payload = await verifyValue(env, SESSION_PREFIX, supplied);
    if (!payload) return false;
    // Logout denylist, best-effort: a revocation written in another
    // colo may take up to ~60s to be seen here; the client also
    // discards the token on logout.
    try {
      if (await env.VAULT.get('app:session_revoked:' + encode(await digest(supplied)))) return false;
    } catch { /* denylist read failure never locks out a valid session */ }
    return true;
  }
  return Boolean(await env.VAULT.get('app:session:' + encode(await digest(supplied))));
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function redeemOneTimeLink(code, env, opts = {}) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{40,128}$/.test(code)) return null;
  const magicKey = 'app:magic:' + encode(await digest(code));
  // The magic record may have been written seconds ago in another
  // colo; retry briefly before declaring the link dead.
  const sleep = opts.sleep || defaultSleep;
  let found = null;
  for (const delay of [0, 1000, 2000, 3000]) {
    if (delay) await sleep(delay);
    found = await env.VAULT.get(magicKey);
    if (found) break;
  }
  if (!found) return null;
  await env.VAULT.delete(magicKey);
  return mintSignedSession(env, { via: 'one-time-link', ttlSeconds: 1800 });
}

export async function rotateAccessToken(nextToken, currentToken, env) {
  if (typeof nextToken !== 'string' || nextToken.length < 32 || nextToken.length > 256) throw new Error('The new access token must be at least 32 characters.');
  if (nextToken === currentToken) throw new Error('The new access token must be different from the current token.');
  if (!await authorizeToken(currentToken, env)) throw new Error('Current access token is not authorized.');
  await env.VAULT.put('app:access_token_hash', encode(await digest(nextToken)));
  return { rotated: true };
}

// Logout for session credentials (Onion ID sign-in and one-time links):
// revokes only the supplied session. The workspace access token itself
// is never touched here.
export async function deleteSession(supplied, env) {
  if (typeof supplied !== 'string' || !supplied) return false;
  const sessionHash = encode(await digest(supplied));
  if (supplied.startsWith(SESSION_PREFIX)) {
    const payload = await verifyValue(env, SESSION_PREFIX, supplied);
    if (!payload) return false;
    const remaining = Math.max(60, Math.ceil((payload.exp - Date.now()) / 1000));
    try { await env.VAULT.put('app:session_revoked:' + sessionHash, '1', { expirationTtl: remaining }); } catch { /* best-effort */ }
    try { await env.VAULT.delete('app:session:' + sessionHash); } catch { /* best-effort */ }
    return true;
  }
  const sessionKey = 'app:session:' + sessionHash;
  if (!await env.VAULT.get(sessionKey)) return false;
  await env.VAULT.delete(sessionKey);
  return true;
}
