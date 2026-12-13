import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const src = await readFile(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');
test('v1.11.0 wires hub-extras routes, health schedule, notify hooks', () => {
  assert.match(src, /version:"1\.11\.0"/);
  assert.match(src, /hubExtras\.handle\(request,env,url\)/);
  assert.match(src, /getUTCMinutes\(\)===7/);
  assert.match(src, /runProviderHealth/);
  assert.match(src, /Scheduled job finished/);
  assert.match(src, /Freebuff task failed/);
});
test('job cap 25 enforced with plain warning', () => {
  assert.match(src, /maxJobs:25/);
  assert.match(src, /Job cap reached: the hub allows up to 25/);
  assert.match(src, /near the 25-job cap/);
});
test('new UI sections present, zero password fields', () => {
  for (const id of ['fbModel','fbMeter','vaultFiles','analysisSubmit','notifyDiscover','backupExport','healthRun','agentsSave'])
    assert.ok(src.includes('id="'+id+'"'), id);
  assert.equal(src.includes('type="password"'), false);
  assert.match(src, /burns free hours at 3x/);
  assert.match(src, /bot download limit is 20 MB/);
});
test('agents run uses saved config with per-agent provider', () => {
  assert.match(src, /agents:config/);
  assert.match(src, /DEFAULT_AGENTS/);
  assert.match(src, /stepProvider/);
});
