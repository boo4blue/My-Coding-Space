import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from './mcp-handler.mjs';

const deps = {
  getStatus: async () => ({ providers: [{ id: 'workers-ai', configured: true }], agents: ['Coordinator','Researcher','Coder','Reviewer','Verifier'] }),
  runAgents: async ({ task, provider }) => ({ provider, model: 'test-model', outputs: [{ agent: 'Coordinator', output: `planned: ${task}` }] }),
  testProvider: async ({ provider }) => ({ ok: true, provider, model: 'test-model', latencyMs: 12 }),
  telegramStatus: async () => ({ configured: true, channelConnected: true, channelTitle: 'Blaze Cloud Vault', botUsername: 'BlazeCloudVaultBot' }),
  telegramListFiles: async ({ query, limit }) => ({ files: [{ id: 'f1', filename: 'notes.txt', size: 12 }], query, limit }),
  telegramReadTextFile: async ({ id }) => ({ file: { id, filename: 'notes.txt' }, content: 'hello vault', truncated: false }),
  analysisSubmitJob: async args => ({ id: '123e4567-e89b-42d3-a456-426614174099', status: 'queued', ...args }),
  analysisGetJob: async ({ job_id }) => ({ id: job_id, status: 'succeeded', result: { ok: true, row_count: 12 } }),
  browserStatus: async () => ({ configured: true, active: false, limits: { dailyMinutes: 10 } }),
  browserOpen: async ({ url, allow_domains }) => ({ url, allow_domains: allow_domains || [], title: 'Example Domain', liveViewUrl: 'https://live.browser.run/short-lived-token' }),
  browserNavigate: async ({ url }) => ({ url, title: 'Example Domain' }),
  browserInspect: async () => ({ url: 'https://example.com', title: 'Example Domain', text: 'Example' }),
  browserScreenshot: async () => ({ data: 'aGVsbG8=', mimeType: 'image/jpeg', title: 'Example Domain', url: 'https://example.com', bytes: 5 }),
  browserClickLink: async ({ name }) => ({ clicked: name }),
  browserFill: async ({ selector }) => ({ filled: true, selector, submitCalled: false }),
  browserClose: async () => ({ closed: true }),
  githubStatus: async () => ({ configured: true }),
  githubListRepositories: async () => ({ repositories: [{ fullName: 'owner/repo' }] }),
  githubGetRepository: async ({ owner, repo }) => ({ fullName: owner + '/' + repo }),
  githubListRepositoryContents: async ({ path }) => ({ directory: true, path: path || '', entries: [{ name: 'index.js', path: 'src/index.js', type: 'file' }] }),
  githubGetFileContents: async ({ path }) => ({ path, content: 'export default 1;', redacted: false }),
  githubListPullRequests: async () => ({ pullRequests: [{ number: 1 }] }),
  githubListIssues: async () => ({ issues: [{ number: 2 }] }),
  notionStatus: async () => ({ configured: true }),
  notionSearchPages: async ({ query }) => ({ pages: [{ title: query }] }),
  notionReadPage: async ({ page_id }) => ({ id: page_id, title: 'Agent Hub', blocks: ['Notes'] })
};
const request = body => new Request('https://example.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('initialize returns the supported MCP protocol and tools capability', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }), deps);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.protocolVersion, '2025-06-18');
  assert.deepEqual(body.result.capabilities, { tools: {} });
  assert.equal(body.result.serverInfo.version, '1.7.0');
});
test('tools/list exposes only the documented safe Hub operations', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), deps);
  const body = await response.json();
  assert.deepEqual(body.result.tools.map(tool => tool.name), ['telegram_storage_status', 'telegram_read_text_file', 'telegram_search_files', 'analysis_submit_job', 'analysis_get_job', 'get_hub_status', 'test_provider_connection', 'run_specialist_team', 'browser_status', 'browser_open', 'browser_navigate', 'browser_inspect', 'browser_screenshot', 'browser_click_link', 'browser_fill', 'browser_close', 'github_status', 'github_list_repositories', 'github_get_repository', 'github_list_repository_contents', 'github_get_file_contents', 'github_list_pull_requests', 'github_list_issues', 'forge3d_status', 'forge3d_run_improvement', 'notion_status', 'notion_search_pages', 'notion_read_page']);
  assert.equal(body.result.tools.some(tool => /credential|secret|key/i.test(tool.name)), false);
});
test('analysis_submit_job validates file IDs and queues a private analysis request', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: {
    name: 'analysis_submit_job', arguments: { file_id: '123e4567-e89b-42d3-a456-426614174099', mode: 'query', sql: 'SELECT region FROM data', limit: 25 }
  } }), deps);
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.status, 'queued');
  assert.equal(payload.mode, 'query');
  assert.equal(payload.limit, 25);
});

test('analysis_get_job returns the private job status and result', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: {
    name: 'analysis_get_job', arguments: { job_id: '123e4567-e89b-42d3-a456-426614174099' }
  } }), deps);
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.status, 'succeeded');
  assert.equal(payload.result.row_count, 12);
});

test('get_hub_status returns configured status without credential values', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_hub_status', arguments: {} } }), deps);
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.providers[0].configured, true);
  assert.equal(JSON.stringify(payload).includes('apiKey'), false);
});
test('run_specialist_team validates task and returns specialist output', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'run_specialist_team', arguments: { task: 'Plan a mobile prototype', provider: 'workers-ai' } } }), deps);
  const body = await response.json();
  assert.match(body.result.content[0].text, /planned: Plan a mobile prototype/);
});
test('run_specialist_team rejects empty tasks without invoking the agent runner', async () => {
  let called = false;
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'run_specialist_team', arguments: { task: '   ' } } }), { ...deps, runAgents: async () => { called = true; } });
  const body = await response.json();
  assert.equal(body.result.isError, true);
  assert.equal(called, false);
});
test('unknown JSON-RPC methods return method-not-found', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 6, method: 'not/a/method' }), deps);
  const body = await response.json();
  assert.equal(body.error.code, -32601);
});

test('run_specialist_team accepts every free provider and auto routing', async () => {
 const allowed=['auto','workers-ai','gemini','groq','cohere','sambanova','nvidia','openrouter'];
 for(const provider of allowed){const response=await handleMcp(request({jsonrpc:'2.0',id:20,method:'tools/call',params:{name:'run_specialist_team',arguments:{task:'Test',provider}}}),{...deps,runAgents:async({provider})=>({provider})});const body=await response.json();assert.equal(body.result.isError,undefined,provider);}
});

test('tools/list includes a credential-safe provider connection test', async () => {
 const response=await handleMcp(request({jsonrpc:'2.0',id:30,method:'tools/list'}),deps);
 const body=await response.json();
 assert.ok(body.result.tools.some(tool=>tool.name==='test_provider_connection'));
});
test('test_provider_connection returns only provider, model and latency', async () => {
 const response=await handleMcp(request({jsonrpc:'2.0',id:31,method:'tools/call',params:{name:'test_provider_connection',arguments:{provider:'groq'}}}),deps);
 const body=await response.json();
 const result=JSON.parse(body.result.content[0].text);
 assert.deepEqual(result,{ok:true,provider:'groq',model:'test-model',latencyMs:12});
 assert.equal(JSON.stringify(result).includes('apiKey'),false);
});

test('telegram_storage_status returns connection metadata without credentials', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'telegram_storage_status', arguments: {} } }), deps);
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.channelConnected, true);
  assert.equal(payload.channelTitle, 'Blaze Cloud Vault');
  assert.equal(JSON.stringify(payload).includes('token'), false);
});
test('telegram_search_files returns indexed metadata and validates query length', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'telegram_search_files', arguments: { query: 'notes', limit: 10 } } }), deps);
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.files[0].filename, 'notes.txt');
  assert.equal(payload.query, 'notes');
  const invalid = await handleMcp(request({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'telegram_search_files', arguments: { query: 'x'.repeat(201) } } }), deps);
  assert.equal((await invalid.json()).result.isError, true);
});

test('telegram_read_text_file returns bounded text content', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 43, method: 'tools/call', params: { name: 'telegram_read_text_file', arguments: { file_id: 'f1' } } }), deps);
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.file.filename, 'notes.txt');
  assert.equal(payload.content, 'hello vault');
  assert.equal(payload.truncated, false);
});

test('browser_open validates URL and returns a Live View URL without exposing session credentials', async () => {
  const invalid = await handleMcp(request({jsonrpc:'2.0',id:50,method:'tools/call',params:{name:'browser_open',arguments:{url:'javascript:alert(1)'}}}),deps);
  assert.equal((await invalid.json()).result.isError,true);
  const valid = await handleMcp(request({jsonrpc:'2.0',id:51,method:'tools/call',params:{name:'browser_open',arguments:{url:'https://example.com'}}}),deps);
  const result = JSON.parse((await valid.json()).result.content[0].text);
  assert.equal(result.url,'https://example.com/');
  assert.match(result.liveViewUrl,/live\.browser\.run/);
});

test('browser_fill is explicitly non-submitting and browser click tool only targets links', async () => {
  const fill = await handleMcp(request({jsonrpc:'2.0',id:52,method:'tools/call',params:{name:'browser_fill',arguments:{selector:'input[name="q"]',value:'hello'}}}),deps);
  assert.equal(JSON.parse((await fill.json()).result.content[0].text).submitCalled,false);
  const click = await handleMcp(request({jsonrpc:'2.0',id:53,method:'tools/call',params:{name:'browser_click_link',arguments:{name:'Docs'}}}),deps);
  assert.equal(JSON.parse((await click.json()).result.content[0].text).clicked,'Docs');
});

test('browser tools expose status, inspect, navigate, and close', async () => {
  for (const [id,name,args] of [[54,'browser_status',{}],[55,'browser_inspect',{}],[56,'browser_navigate',{url:'https://example.org'}],[57,'browser_close',{}]]) {
    const response = await handleMcp(request({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}}),deps);
    assert.ok((await response.json()).result.content[0].text);
  }
});

test('GitHub and Notion MCP tools are read-only and return bounded results', async () => {
  const cases = [
    [60, 'github_status', {}],
    [61, 'github_list_repositories', { limit: 10 }],
    [62, 'github_get_repository', { owner: 'owner', repo: 'repo' }],
    [63, 'github_list_pull_requests', { owner: 'owner', repo: 'repo', state: 'open' }],
    [64, 'github_list_issues', { owner: 'owner', repo: 'repo', state: 'open' }],
    [65, 'notion_status', {}],
    [66, 'notion_search_pages', { query: 'Agent Hub' }],
    [67, 'notion_read_page', { page_id: '12345678-1234-1234-1234-123456789abc' }]
  ];
  for (const [id, name, args] of cases) {
    const response = await handleMcp(request({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}}),deps);
    const body = await response.json();
    assert.ok(body.result.content[0].text, name);
  }
  const listed = await handleMcp(request({jsonrpc:'2.0',id:68,method:'tools/list'}),deps);
  const names = (await listed.json()).result.tools.map(tool=>tool.name);
  assert.equal(names.some(name=>/create|update|delete|merge|write/i.test(name)), false);
});

test('GitHub repository browsing and file reading are exposed as read-only MCP tools', async () => {
  const list = await handleMcp(request({ jsonrpc: '2.0', id: 80, method: 'tools/call', params: { name: 'github_list_repository_contents', arguments: { owner: 'owner', repo: 'repo', path: 'src', ref: 'main' } } }), deps);
  const listed = JSON.parse((await list.json()).result.content[0].text);
  assert.equal(listed.entries[0].path, 'src/index.js');
  const read = await handleMcp(request({ jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name: 'github_get_file_contents', arguments: { owner: 'owner', repo: 'repo', path: 'src/index.js', ref: 'main' } } }), deps);
  const file = JSON.parse((await read.json()).result.content[0].text);
  assert.equal(file.content, 'export default 1;');
});

test('GitHub file-reading MCP tool requires a path and rejects overlong paths', async () => {
  const missing = await handleMcp(request({ jsonrpc: '2.0', id: 82, method: 'tools/call', params: { name: 'github_get_file_contents', arguments: { owner: 'owner', repo: 'repo' } } }), deps);
  assert.equal((await missing.json()).result.isError, true);
  const long = await handleMcp(request({ jsonrpc: '2.0', id: 83, method: 'tools/call', params: { name: 'github_list_repository_contents', arguments: { owner: 'owner', repo: 'repo', path: 'x'.repeat(513) } } }), deps);
  assert.equal((await long.json()).result.isError, true);
});

test('browser_screenshot returns an MCP image content item and safe page metadata', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 84, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } }), deps);
  const result = (await response.json()).result;
  assert.equal(result.content[0].type, 'image');
  assert.equal(result.content[0].mimeType, 'image/jpeg');
  assert.equal(result.content[0].data, 'aGVsbG8=');
  assert.match(result.content[1].text, /Example Domain/);
});
