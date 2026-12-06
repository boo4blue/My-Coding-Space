import test from 'node:test';
import assert from 'node:assert/strict';
import {
  browserOpen, browserStatus, browserNavigate, browserInspect, browserScreenshot,
  browserClickLink, browserFill, browserClose
} from './browser-automation.mjs';

function mockEnv() {
  const store = new Map();
  const calls = [];
  const acquisitions = [];
  const env = {
    VAULT: {
      get: async key => store.get(key) ?? null,
      put: async (key, value) => { store.set(key, value); },
      delete: async key => { store.delete(key); }
    },
    BROWSER: {
      acquire: async options => { acquisitions.push(options); return { sessionId: 'session-123', targets: [{ id: 'target-456', type: 'page' }] }; },
      script: async (code, options) => {
        calls.push({ code, options });
        const headers = options.sessionId ? {} : {
          'cf-browser-session-id': 'session-123',
          'cf-browser-target-id': 'target-456'
        };
        if (code.includes('input[type=password]')) return new Response(JSON.stringify({ success: false, error: 'Password fields must be entered directly in Live View.' }), { status: 200, headers });
        const result = code.includes('page.screenshot') ? { data: 'aGVsbG8=', mimeType: 'image/jpeg', title: 'Example Domain', url: 'https://example.com/', bytes: 5 } : { title: 'Example Domain', url: 'https://example.com/' };
        return new Response(JSON.stringify({ success: true, result }), { status: 200, headers });
      },
      getLiveView: async () => ({ devtoolsFrontendUrl: 'https://live.browser.run/inspector?token=private' }),
      getSession: async () => ({ sessionId: 'session-123' }),
      limits: async () => ({ dailyMinutes: 10 }),
      closeSession: async () => 'closed'
    }
  };
  return { env, store, calls, acquisitions };
}

test('browser URL validation rejects non-web schemes, local hosts, IP literals, and embedded credentials', async () => {
  const { env } = mockEnv();
  for (const url of ['javascript:alert(1)', 'http://localhost', 'https://127.0.0.1', 'https://user:pass@example.com', 'http://router.local', 'http://intranet']) {
    await assert.rejects(() => browserOpen(env, { url }));
  }
});

test('browserOpen creates a private reusable session and returns a short-lived Live View URL', async () => {
  const { env, store, calls, acquisitions } = mockEnv();
  const result = await browserOpen(env, { url: 'https://example.com' });
  assert.equal(result.title, 'Example Domain');
  assert.equal(result.reusedSession, false);
  assert.match(result.liveViewUrl, /live\.browser\.run/);
  assert.ok(store.has('browser:active_session'));
  assert.equal(acquisitions[0].keepAlive, 300000);
  assert.equal(acquisitions[0].liveViewUrlExpiresInMs, 300000);
  assert.deepEqual(acquisitions[0].guardrails.allowedDomains, ['example.com', '*.example.com']);
  assert.equal(JSON.parse(store.get('browser:active_session')).sessionId, 'session-123');
});

test('browser actions reuse the same session and do not expose typed field values', async () => {
  const { env, calls } = mockEnv();
  await browserOpen(env, { url: 'https://example.com', allow_domains: ['example.org'] });
  const inspect = await browserInspect(env);
  assert.equal(inspect.title, 'Example Domain');
  await browserNavigate(env, { url: 'https://example.org' });
  await browserClickLink(env, { name: 'Documentation' });
  const fill = await browserFill(env, { selector: 'input[name="q"]', value: 'private input value' });
  assert.equal(fill.submitCalled, false);
  assert.equal(fill.filled, true);
  assert.ok(calls.slice(1).every(call => call.options.sessionId === 'session-123'));
  assert.equal(fill.note.includes('private input value'), false);
  assert.ok(calls.at(-1).code.includes('private input value'));
});

test('browserStatus returns aggregate limits and no session identifier', async () => {
  const { env } = mockEnv();
  await browserOpen(env, { url: 'https://example.com' });
  const status = await browserStatus(env);
  assert.equal(status.configured, true);
  assert.equal(status.active, true);
  assert.equal(status.limits.dailyMinutes, 10);
  assert.equal(JSON.stringify(status).includes('session-123'), false);
});

test('browserClose releases the session and removes its private reference', async () => {
  const { env, store } = mockEnv();
  await browserOpen(env, { url: 'https://example.com' });
  const result = await browserClose(env);
  assert.equal(result.closed, true);
  assert.equal(store.has('browser:active_session'), false);
});

test('browser sessions enforce the configured hostname allowlist', async () => {
  const { env } = mockEnv();
  await browserOpen(env, { url: 'https://example.com' });
  await assert.rejects(() => browserNavigate(env, { url: 'https://outside.example.net' }), /outside the active browser session allowlist/);
});

test('browser_open accepts only bounded public hostname patterns in allow_domains', async () => {
  const { env } = mockEnv();
  await assert.rejects(() => browserOpen(env, { url: 'https://example.com', allow_domains: ['https://evil.example'] }));
  await assert.rejects(() => browserOpen(env, { url: 'https://example.com', allow_domains: ['127.0.0.1'] }));
  await assert.rejects(() => browserOpen(env, { url: 'https://example.com', allow_domains: Array(21).fill('example.org') }));
});

test('browserScreenshot captures a bounded image from the active session', async () => {
  const { env, calls } = mockEnv();
  await browserOpen(env, { url: 'https://example.com' });
  const screenshot = await browserScreenshot(env);
  assert.equal(screenshot.data, 'aGVsbG8=');
  assert.equal(screenshot.mimeType, 'image/jpeg');
  assert.equal(screenshot.title, 'Example Domain');
  assert.ok(calls.at(-1).code.includes('page.screenshot'));
});

test('browserFill blocks password and one-time-code fields for direct user entry', async () => {
  const { env } = mockEnv();
  await browserOpen(env, { url: 'https://example.com' });
  await assert.rejects(
    () => browserFill(env, { selector: 'input[type=password]', value: 'private-test-value' }),
    /Password fields must be entered directly in Live View/
  );
});
