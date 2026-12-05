import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from './mcp-handler.mjs';

const deps = {
  getStatus: async () => ({ providers: [{ id: 'workers-ai', configured: true }], agents: ['Coordinator','Researcher','Coder','Reviewer','Verifier'] }),
  runAgents: async ({ task, provider }) => ({ provider, model: 'test-model', outputs: [{ agent: 'Coordinator', output: `planned: ${task}` }] }),
  testProvider: async ({ provider }) => ({ ok: true, provider, model: 'test-model', latencyMs: 12 })
};
const request = body => new Request('https://example.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('initialize returns the supported MCP protocol and tools capability', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }), deps);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.protocolVersion, '2025-06-18');
  assert.deepEqual(body.result.capabilities, { tools: {} });
});
test('tools/list exposes only the documented safe Hub operations', async () => {
  const response = await handleMcp(request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), deps);
  const body = await response.json();
  assert.deepEqual(body.result.tools.map(tool => tool.name), ['get_hub_status', 'run_specialist_team']);
  assert.equal(body.result.tools.some(tool => /credential|secret|key/i.test(tool.name)), false);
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
