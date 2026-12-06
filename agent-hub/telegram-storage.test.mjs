import test from 'node:test';
import assert from 'node:assert/strict';
import { handleTelegramRequest, telegramStatus, getTelegramFileRecord } from './telegram-storage.mjs';

function makeEnv() {
  const values = new Map();
  return {
    MASTER_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
    VAULT: {
      get: async key => values.get(key) ?? null,
      put: async (key, value) => { values.set(key, value); },
      delete: async key => { values.delete(key); },
      list: async ({ prefix, limit }) => {
        const keys = [...values.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(name => ({ name }));
        return { keys, list_complete: true };
      }
    },
    values
  };
}

test('bot configuration validates with Telegram and encrypts the token at rest', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
  globalThis.fetch = async url => new Response(JSON.stringify({
    ok: true,
    result: { id: 123456, is_bot: true, first_name: 'Vault', username: 'BlazeCloudVaultBot' }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const request = new Request('https://hub.test/api/telegram/configure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: secret })
    });
    const response = await handleTelegramRequest(request, env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.botUsername, 'BlazeCloudVaultBot');
    assert.equal(env.values.get('telegram:bot_token').includes(secret), false);
    const status = await telegramStatus(env);
    assert.equal(status.configured, true);
    assert.equal(status.botUsername, 'BlazeCloudVaultBot');
    assert.equal(JSON.stringify(status).includes(secret), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('invalid bot tokens are rejected before Telegram is contacted', async () => {
  const env = makeEnv();
  const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'not-a-token' })
  }), env);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /valid Telegram bot token/);
});

test('channel discovery requires the exact private channel and administrator post permission', async () => {
  const env = makeEnv();
  const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const method = String(url).split('/').pop();
    let result;
    if (method === 'getMe') result = { id: 123456, is_bot: true, username: 'BlazeCloudVaultBot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'getUpdates') result = [{
      update_id: 88,
      channel_post: { chat: { id: -100123, type: 'channel', title: 'Blaze Cloud Vault' }, text: 'Storage channel ready' }
    }];
    else if (method === 'getChatMember') result = { status: 'administrator', can_post_messages: true };
    else throw new Error('Unexpected Telegram method: ' + method);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: secret })
    }), env);
    const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/discover', { method: 'POST' }), env);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.connected, true);
    assert.equal(result.channelTitle, 'Blaze Cloud Vault');
    const status = await telegramStatus(env);
    assert.equal(status.channelConnected, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('file listing returns indexed metadata only', async () => {
  const env = makeEnv();
  await env.VAULT.put('telegram:channel', JSON.stringify({ id: '-100123', title: 'Blaze Cloud Vault' }));
  await env.VAULT.put('telegram:file:abc', JSON.stringify({
    id: 'abc', filename: 'notes.txt', mimeType: 'text/plain', size: 123, uploadedAt: '2026-12-05T12:00:00.000Z',
    telegramFileId: 'private-file-id', caption: 'project notes'
  }));
  const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/files?q=notes', { method: 'GET' }), env);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].filename, 'notes.txt');
  assert.equal(JSON.stringify(result).includes('private-file-id'), false);
});

test('agent text reader allows text files and blocks secret-like filenames', async () => {
  const { readTelegramTextFile } = await import('./telegram-storage.mjs');
  const env = makeEnv();
  await env.VAULT.put('telegram:file:txt1', JSON.stringify({ id: 'txt1', filename: 'readme.md', size: 12, mimeType: 'text/markdown', telegramFileId: 'file-1' }));
  await env.VAULT.put('telegram:file:secret1', JSON.stringify({ id: 'secret1', filename: '.env.production', size: 10, mimeType: 'text/plain', telegramFileId: 'file-2' }));
  await env.VAULT.put('telegram:file:key1', JSON.stringify({ id: 'key1', filename: 'server.key', size: 10, mimeType: 'application/octet-stream', telegramFileId: 'file-3' }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 123456, is_bot: true, username: 'BlazeCloudVaultBot' } }), { status: 200 });
    if (String(url).includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'docs/readme.md' } }), { status: 200 });
    if (String(url).includes('/file/bot')) return new Response('hello from vault', { status: 200 });
    throw new Error('Unexpected request');
  };
  try {
    const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
    const tokenResponse = await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: secret })
    }), env);
    assert.equal(tokenResponse.status, 200);
    const result = await readTelegramTextFile(env, 'txt1');
    assert.equal(result.content, 'hello from vault');
    await assert.rejects(() => readTelegramTextFile(env, 'secret1'), /secrets file/);
    await assert.rejects(() => readTelegramTextFile(env, 'key1'), /Private-key/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('setup page gives clear feedback when no workspace token is available and supports saved-token auto unlock', async () => {
  const { telegramSetupHtml } = await import('./telegram-storage.mjs');
  assert.match(telegramSetupHtml, /No workspace token is available here/);
  assert.match(telegramSetupHtml, /function unlockWorkspace\(\)/);
  assert.match(telegramSetupHtml, /if\(token\)\{\$\("workspaceToken"\)\.value=token;unlockWorkspace\(\);\}/);
  assert.match(telegramSetupHtml, /addEventListener\("keydown"/);
});

test('channel discovery long-polls and accepts an edited channel post without requiring exact test text', async () => {
  const env = makeEnv();
  const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = String(url).split('/').pop();
    const body = options.body ? JSON.parse(options.body) : {};
    calls.push({ method, body });
    let result;
    if (method === 'getMe') result = { id: 123456, is_bot: true, username: 'BlazeCloudVaultBot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'getUpdates') result = [
      { update_id: 10, channel_post: { message_id: 1, chat: { id: -100123, type: 'channel', title: 'Blaze Cloud Vault' }, text: 'Earlier post' } },
      { update_id: 11, edited_channel_post: { message_id: 2, chat: { id: -100123, type: 'channel', title: 'Blaze Cloud Vault' }, text: 'A different post' } }
    ];
    else if (method === 'getChatMember') result = { status: 'administrator', can_post_messages: true };
    else throw new Error('Unexpected Telegram method: ' + method);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const configured = await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: secret })
    }), env);
    assert.equal(configured.status, 200);
    const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/discover', { method: 'POST' }), env);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.connected, true);
    const updates = calls.find(call => call.method === 'getUpdates');
    assert.equal(updates.body.timeout, 15);
    assert.deepEqual(updates.body.allowed_updates, ['channel_post', 'edited_channel_post']);
    assert.equal(calls.some(call => call.method === 'deleteWebhook'), false);
    assert.equal(JSON.parse(env.values.get('telegram:channel')).id, '-100123');
  } finally { globalThis.fetch = originalFetch; }
});

test('channel discovery explains when Telegram returned posts from another channel', async () => {
  const env = makeEnv();
  const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const method = String(url).split('/').pop();
    let result;
    if (method === 'getMe') result = { id: 123456, is_bot: true, username: 'BlazeCloudVaultBot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'getUpdates') result = [{ update_id: 12, channel_post: { chat: { id: -100456, type: 'channel', title: 'Another Channel' }, text: 'Hello' } }];
    else throw new Error('Unexpected Telegram method: ' + method);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  };
  try {
    await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: secret })
    }), env);
    const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/discover', { method: 'POST' }), env);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Channel titles received: Another Channel/);
    assert.equal(env.values.has('telegram:channel'), false);
  } finally { globalThis.fetch = originalFetch; }
});

test('channel discovery never removes or replaces a pre-existing webhook', async () => {
  const env = makeEnv();
  const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
  const originalFetch = globalThis.fetch;
  const methods = [];
  globalThis.fetch = async url => {
    const method = String(url).split('/').pop();
    methods.push(method);
    let result;
    if (method === 'getMe') result = { id: 123456, is_bot: true, username: 'BlazeCloudVaultBot' };
    else if (method === 'getWebhookInfo') result = { url: 'https://example.com/telegram-webhook' };
    else throw new Error('Unexpected Telegram method: ' + method);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  };
  try {
    await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: secret })
    }), env);
    const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/discover', { method: 'POST' }), env);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /already has a webhook configured/);
    assert.deepEqual(methods, ['getMe', 'getWebhookInfo']);
  } finally { globalThis.fetch = originalFetch; }
});

test('analysis metadata access requires a verified channel and an indexed vault file', async () => {
  const env = makeEnv();
  const id = '123e4567-e89b-42d3-a456-426614174099';
  await assert.rejects(() => getTelegramFileRecord(env, id), /verify the Telegram storage channel/);
  await env.VAULT.put('telegram:channel', JSON.stringify({ id: '-100123', title: 'Blaze Cloud Vault', verifiedAt: '2026-12-06T00:00:00.000Z' }));
  await assert.rejects(() => getTelegramFileRecord(env, id), /not found/);
  await env.VAULT.put('telegram:file:' + id, JSON.stringify({
    id, filename: 'sales.csv', mimeType: 'text/csv', size: 1200, telegramFileId: 'private-telegram-file-id'
  }));
  const record = await getTelegramFileRecord(env, id);
  assert.deepEqual(record, { id, filename: 'sales.csv', mimeType: 'text/csv', size: 1200 });
  assert.equal(JSON.stringify(record).includes('private-telegram-file-id'), false);
  await assert.rejects(() => getTelegramFileRecord(env, 'bad-id'), /valid Telegram vault file ID/);
});


test('Telegram diagnostics reports an existing webhook without polling or revealing its URL', async () => {
  const env = makeEnv();
  const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
  const originalFetch = globalThis.fetch;
  const methods = [];
  globalThis.fetch = async url => {
    const method = String(url).split('/').pop();
    methods.push(method);
    let result;
    if (method === 'getMe') result = { id: 123456, is_bot: true, username: 'BlazeCloudVaultBot' };
    else if (method === 'getWebhookInfo') result = { url: 'https://private.example/telegram/secret-path', pending_update_count: 4 };
    else throw new Error('Unexpected Telegram method: ' + method);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  };
  try {
    await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: secret })
    }), env);
    methods.length = 0;
    const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/diagnostics'), env);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.webhookConfigured, true);
    assert.equal(result.updatesChecked, false);
    assert.equal(result.pendingUpdateCount, 4);
    assert.deepEqual(methods, ['getWebhookInfo']);
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(JSON.stringify(result).includes('private.example'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Telegram diagnostics counts pending posts and checks permissions without consuming updates', async () => {
  const env = makeEnv();
  const secret = '123456:abcdefghijklmnopqrstuvwxyzABCDEFG';
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = String(url).split('/').pop();
    const body = options.body ? JSON.parse(options.body) : {};
    calls.push({ method, body });
    let result;
    if (method === 'getMe') result = { id: 123456, is_bot: true, username: 'BlazeCloudVaultBot' };
    else if (method === 'getWebhookInfo') result = { url: '', pending_update_count: 3 };
    else if (method === 'getUpdates') result = [
      { update_id: 20, channel_post: { message_id: 1, chat: { id: '-100123', type: 'channel', title: 'Blaze Cloud Vault' } } },
      { update_id: 21, edited_channel_post: { message_id: 2, chat: { id: '-100123', type: 'channel', title: 'Blaze Cloud Vault' } } },
      { update_id: 22, channel_post: { message_id: 3, chat: { id: '-100456', type: 'channel', title: 'Another Channel' } } }
    ];
    else if (method === 'getChatMember') result = { status: 'administrator', can_post_messages: true };
    else throw new Error('Unexpected Telegram method: ' + method);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  };
  try {
    await handleTelegramRequest(new Request('https://hub.test/api/telegram/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: secret })
    }), env);
    calls.length = 0;
    const response = await handleTelegramRequest(new Request('https://hub.test/api/telegram/diagnostics'), env);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.webhookConfigured, false);
    assert.equal(result.updatesChecked, true);
    assert.equal(result.pendingUpdateCount, 3);
    assert.equal(result.pendingChannelPostCount, 3);
    assert.equal(result.matchingVaultChannelPostCount, 2);
    assert.equal(result.otherChannelPostCount, 1);
    assert.equal(result.botAdmin, true);
    assert.equal(result.botCanPostMessages, true);
    assert.equal(calls.some(call => call.method === 'deleteWebhook'), false);
    assert.equal(calls.find(call => call.method === 'getUpdates').body.timeout, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Telegram setup page exposes a private channel diagnostics action', async () => {
  const { telegramSetupHtml } = await import('./telegram-storage.mjs');
  assert.match(telegramSetupHtml, /id="diagnose"/);
  assert.match(telegramSetupHtml, /\/api\/telegram\/diagnostics/);
});
