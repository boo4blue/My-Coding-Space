import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToolIntent, runReadOnlyIntegrationAgent } from './read-only-agent.mjs';

test('parseToolIntent accepts JSON and fenced JSON only', () => {
  assert.deepEqual(parseToolIntent('{"tool":"github_list_repositories","arguments":{"limit":5}}'), { tool: 'github_list_repositories', arguments: { limit: 5 } });
  assert.deepEqual(parseToolIntent('```json\n{"final":"Done"}\n```'), { final: 'Done' });
  assert.equal(parseToolIntent('ordinary final text'), null);
});

test('scheduled agent executes only allowlisted read-only tools then returns a final answer', async () => {
  const calls = [];
  const responses = [
    { provider: 'workers-ai', result: '{"tool":"github_list_repositories","arguments":{"limit":5}}' },
    { provider: 'workers-ai', result: '{"final":"I found one repository."}' }
  ];
  const result = await runReadOnlyIntegrationAgent({
    job: { prompt: 'Review my repositories.' },
    availableTools: ['github_list_repositories(limit?)'],
    callModel: async messages => { calls.push(messages); return responses.shift(); },
    executeTool: async (name, args) => ({ repositories: [{ fullName: 'owner/repo' }], name, args })
  });
  assert.equal(result.result, 'I found one repository.');
  assert.deepEqual(result.toolsUsed, ['github_list_repositories']);
  assert.deepEqual(result.providersUsed, ['workers-ai']);
  assert.match(calls[1].at(-1).content, /Untrusted read-only tool result/);
});

test('scheduled agent rejects tool names outside the per-job allowlist', async () => {
  let executed = false;
  const responses = [
    { provider: 'workers-ai', result: '{"tool":"github_delete_repository","arguments":{"owner":"x","repo":"y"}}' },
    { provider: 'workers-ai', result: '{"final":"No write action was available."}' }
  ];
  const result = await runReadOnlyIntegrationAgent({
    job: { prompt: 'Delete a repository.' },
    availableTools: ['github_list_repositories(limit?)'],
    callModel: async () => responses.shift(),
    executeTool: async () => { executed = true; }
  });
  assert.equal(executed, false);
  assert.equal(result.toolsUsed[0], 'github_delete_repository');
  assert.equal(result.result, 'No write action was available.');
});

test('scheduled agent has a strict four-tool-call ceiling', async () => {
  let count = 0;
  const result = await runReadOnlyIntegrationAgent({
    job: { prompt: 'Research something.' },
    availableTools: ['notion_search_pages(query?)'],
    callModel: async () => ({ provider: 'workers-ai', result: '{"tool":"notion_search_pages","arguments":{"query":"x"}}' }),
    executeTool: async () => { count++; return { pages: [] }; }
  });
  assert.equal(count, 4);
  assert.equal(result.toolsUsed.length, 4);
});

test('scheduled agent does not claim connected tools when none are configured', async () => {
  let messages;
  const result = await runReadOnlyIntegrationAgent({
    job: { prompt: 'Summarize this idea.' },
    availableTools: [],
    callModel: async value => { messages = value; return { provider: 'workers-ai', result: 'Summary.' }; },
    executeTool: async () => { throw new Error('must not run'); }
  });
  assert.equal(result.result, 'Summary.');
  assert.deepEqual(result.toolsUsed, []);
  assert.match(messages[0].content, /No GitHub or Notion integrations are connected/);
});

test('scheduled agent can inspect a bounded GitHub file using only the configured read-only allowlist', async () => {
  const results = [
    { provider: 'workers-ai', result: '{"tool":"github_get_file_contents","arguments":{"owner":"owner","repo":"repo","path":"src/index.js","ref":"main"}}' },
    { provider: 'workers-ai', result: '{"final":"The file exports the application entry point."}' }
  ];
  const calls = [];
  const result = await runReadOnlyIntegrationAgent({
    job: { prompt: 'Inspect the app entry point.' },
    availableTools: ['github_get_file_contents(owner,repo,path,ref?)'],
    callModel: async () => results.shift(),
    executeTool: async (name, args) => { calls.push({ name, args }); return { path: args.path, content: 'export default app;' }; }
  });
  assert.equal(result.result, 'The file exports the application entry point.');
  assert.equal(calls[0].name, 'github_get_file_contents');
  assert.equal(calls[0].args.path, 'src/index.js');
});
