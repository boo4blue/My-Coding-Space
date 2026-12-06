import test from 'node:test';
import assert from 'node:assert/strict';
import {
  saveIntegrationToken, deleteIntegrationToken, integrationStatus, testIntegration,
  githubListRepositories, githubGetRepository, githubListPullRequests, githubListIssues,
  notionSearchPages, notionReadPage
} from './integrations.mjs';

function mockEnv() {
  const values = new Map();
  const env = {
    MASTER_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    VAULT: {
      get: async key => values.get(key) ?? null,
      put: async (key, value) => { values.set(key, value); },
      delete: async key => { values.delete(key); }
    }
  };
  return { env, values };
}

function mockFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = original; };
}

test('integration tokens are encrypted at rest and never returned by status', async () => {
  const { env, values } = mockEnv();
  await saveIntegrationToken(env, 'github', 'ghp_example_private_token_123456789');
  const stored = values.get('integration:github');
  assert.ok(stored);
  assert.equal(stored.includes('ghp_example_private_token'), false);
  const status = await integrationStatus(env);
  assert.deepEqual(status, { github: { configured: true }, notion: { configured: false } });
});

test('integration credential validation rejects unknown services and short tokens', async () => {
  const { env } = mockEnv();
  await assert.rejects(() => saveIntegrationToken(env, 'unknown', 'a'.repeat(30)));
  await assert.rejects(() => saveIntegrationToken(env, 'github', 'short'));
});

test('GitHub connection test returns account metadata without the token', async () => {
  const { env } = mockEnv();
  await saveIntegrationToken(env, 'github', 'ghp_example_private_token_123456789');
  const restore = mockFetch(async (url, options) => {
    assert.equal(String(url), 'https://api.github.com/user');
    assert.equal(options.headers.Authorization, 'Bearer ghp_example_private_token_123456789');
    return Response.json({ login: 'test-account' });
  });
  try {
    const result = await testIntegration(env, 'github');
    assert.deepEqual(result, { ok: true, integration: 'github', account: 'test-account', scopes: null });
    assert.equal(JSON.stringify(result).includes('ghp_example_private_token'), false);
  } finally { restore(); }
});

test('Notion connection test sends the current Notion-Version header and returns safe metadata', async () => {
  const { env } = mockEnv();
  await saveIntegrationToken(env, 'notion', 'ntn_example_private_token_123456789');
  const restore = mockFetch(async (url, options) => {
    assert.equal(String(url), 'https://api.notion.com/v1/users/me');
    assert.equal(options.headers['Notion-Version'], '2026-03-11');
    assert.equal(options.headers.Authorization, 'Bearer ntn_example_private_token_123456789');
    return Response.json({ name: 'Agent Hub', bot: { owner: { type: 'workspace' }, workspace_name: 'Private Workspace' } });
  });
  try {
    const result = await testIntegration(env, 'notion');
    assert.deepEqual(result, { ok: true, integration: 'notion', name: 'Agent Hub', ownerType: 'workspace', workspace: 'Private Workspace' });
  } finally { restore(); }
});

test('GitHub read tools return bounded repository, pull request, and issue metadata', async () => {
  const { env } = mockEnv();
  await saveIntegrationToken(env, 'github', 'ghp_example_private_token_123456789');
  const restore = mockFetch(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/user/repos') return Response.json([{ name: 'repo', full_name: 'owner/repo', private: true, default_branch: 'main', updated_at: '2026-01-01', html_url: 'https://github.com/owner/repo' }]);
    if (path === '/repos/owner/repo') return Response.json({ name: 'repo', full_name: 'owner/repo', private: true, description: 'A repo', default_branch: 'main', open_issues_count: 2, updated_at: '2026-01-01', html_url: 'https://github.com/owner/repo' });
    if (path === '/repos/owner/repo/pulls') return Response.json([{ number: 3, title: 'Fix', state: 'open', draft: true, user: { login: 'dev' }, updated_at: '2026-01-01', html_url: 'https://github.com/owner/repo/pull/3' }]);
    if (path === '/repos/owner/repo/issues') return Response.json([{ number: 4, title: 'Bug', state: 'open', user: { login: 'dev' }, updated_at: '2026-01-01', html_url: 'https://github.com/owner/repo/issues/4' }, { number: 3, pull_request: {}, title: 'PR' }]);
    throw new Error('Unexpected URL ' + url);
  });
  try {
    assert.equal((await githubListRepositories(env)).repositories[0].fullName, 'owner/repo');
    assert.equal((await githubGetRepository(env, { owner: 'owner', repo: 'repo' })).defaultBranch, 'main');
    assert.equal((await githubListPullRequests(env, { owner: 'owner', repo: 'repo' })).pullRequests[0].number, 3);
    assert.equal((await githubListIssues(env, { owner: 'owner', repo: 'repo' })).issues.length, 1);
  } finally { restore(); }
});

test('Notion search and page read return bounded page text without credentials', async () => {
  const { env } = mockEnv();
  await saveIntegrationToken(env, 'notion', 'ntn_example_private_token_123456789');
  const pageId = '12345678-1234-1234-1234-123456789abc';
  const restore = mockFetch(async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/search') {
      const body = JSON.parse(options.body);
      assert.equal(body.query, 'Agent Hub');
      return Response.json({ results: [{ id: pageId, url: 'https://notion.so/page', last_edited_time: '2026-01-01', properties: { Name: { type: 'title', title: [{ plain_text: 'Agent Hub' }] } } }], has_more: false });
    }
    if (path === '/v1/pages/' + pageId) return Response.json({ id: pageId, url: 'https://notion.so/page', properties: { Name: { type: 'title', title: [{ plain_text: 'Agent Hub' }] } } });
    if (path === '/v1/blocks/' + pageId + '/children') return Response.json({ results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'Read-only notes' }] } }], has_more: false });
    throw new Error('Unexpected URL ' + url);
  });
  try {
    assert.equal((await notionSearchPages(env, { query: 'Agent Hub' })).pages[0].title, 'Agent Hub');
    const page = await notionReadPage(env, { page_id: pageId });
    assert.equal(page.title, 'Agent Hub');
    assert.deepEqual(page.blocks, ['Read-only notes']);
  } finally { restore(); }
});

test('Notion page ID validation rejects malformed identifiers', async () => {
  const { env } = mockEnv();
  await assert.rejects(() => notionReadPage(env, { page_id: 'not-a-page-id' }));
});

test('integration token deletion removes only the selected integration', async () => {
  const { env, values } = mockEnv();
  await saveIntegrationToken(env, 'github', 'ghp_example_private_token_123456789');
  await saveIntegrationToken(env, 'notion', 'ntn_example_private_token_123456789');
  await deleteIntegrationToken(env, 'github');
  assert.equal(values.has('integration:github'), false);
  assert.equal(values.has('integration:notion'), true);
});
