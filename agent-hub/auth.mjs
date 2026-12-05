const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0));
const digest = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const equal = (a, b) => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
};
export async function authorizeToken(supplied, env) {
  if (typeof supplied !== 'string' || !supplied) return false;
  const storedHash = await env.VAULT.get('app:access_token_hash');
  if (storedHash) return equal(await digest(supplied), decode(storedHash));
  if (!env.APP_ACCESS_TOKEN) return false;
  return equal(await digest(supplied), await digest(env.APP_ACCESS_TOKEN));
}
export async function rotateAccessToken(nextToken, currentToken, env) {
  if (typeof nextToken !== 'string' || nextToken.length < 32 || nextToken.length > 256) throw new Error('The new access token must be at least 32 characters.');
  if (nextToken === currentToken) throw new Error('The new access token must be different from the current token.');
  if (!await authorizeToken(currentToken, env)) throw new Error('Current access token is not authorized.');
  await env.VAULT.put('app:access_token_hash', encode(await digest(nextToken)));
  return { rotated: true };
}
