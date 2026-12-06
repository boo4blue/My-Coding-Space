import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');
const wrangler = JSON.parse(await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));

test('Worker exposes an authenticated cron status endpoint', () => {
  assert.match(source, /url\.pathname===["']\/api\/cron\/status["']/);
  assert.match(source, /system:cron:last_tick/);
  assert.match(source, /jobs:\{total:totalJobs,enabled:enabledJobs,max:100\}/);
  assert.match(source, /version:"1.6.3"/);
  assert.ok(source.indexOf('url.pathname==="/api/cron/status"') < source.indexOf('if(!env.APP_ACCESS_TOKEN'), 'status route is public and read-only');
});

test('Worker exports a scheduled handler and records trigger metadata', () => {
  assert.match(source, /async scheduled\(controller,env,ctx\)/);
  assert.match(source, /controller\.cron/);
  assert.match(source, /async scheduled\(controller,env,ctx\)\{const previousRaw=await env\.VAULT\.get\("system:cron:last_tick"\)/);
  assert.ok(source.indexOf('await runDueCronJobs(controller,env,ctx,previous);await recordCronTick(controller,env);') > 0);
  assert.match(source, /controller\.scheduledTime/);
  assert.match(source, /version:"1\.6\.3"/);
  assert.match(source, /system:cron:last_tick/);
});

test('cron status never returns secrets or provider credentials', () => {
  const route = source.match(/if\(request\.method===["']GET["']&&url\.pathname===["']\/api\/cron\/status["']\)\{([\s\S]*?)\n  \}/);
  assert.ok(route, 'cron status route exists');
  assert.doesNotMatch(route[1], /apiKey|MASTER_KEY|APP_ACCESS_TOKEN|provider:/);
  assert.match(route[1], /Scheduled jobs run AI inference only/);
});

import { parseCron, cronMatches, cronNext } from './cron-utils.mjs';

test('cron parser accepts wildcards, lists, ranges and steps', () => {
  assert.equal(parseCron('*/15 9-17 * * 1-5').length, 5);
  assert.equal(cronMatches('*/15 9-17 * * 1-5', new Date('2026-12-07T09:30:00Z')), true);
});
test('cron matching uses UTC and standard restricted day OR semantics', () => {
  assert.equal(cronMatches('0 8 * * *', new Date('2026-12-05T08:00:00Z')), true);
  assert.equal(cronMatches('0 8 * * *', new Date('2026-12-05T08:01:00Z')), false);
  assert.equal(cronMatches('0 8 5 * 1', new Date('2026-12-07T08:00:00Z')), true);
});
test('cron parser rejects malformed and out-of-range expressions', () => {
  assert.throws(() => parseCron('* * * *'));
  assert.throws(() => parseCron('60 * * * *'));
  assert.throws(() => parseCron('*/0 * * * *'));
  assert.throws(() => parseCron('8-2 * * * *'));
});
test('next cron occurrence advances to the next minute in UTC', () => {
  assert.equal(cronNext('*/5 * * * *', new Date('2026-12-05T08:01:37Z')).toISOString(), '2026-12-05T08:05:00.000Z');
});
test('Worker exposes authenticated job CRUD, history and manual execution routes', () => {
  assert.match(source, /url\.pathname==="\/api\/cron\/jobs"&&request\.method==="GET"/);
  assert.match(source, /url\.pathname==="\/api\/cron\/jobs"&&request\.method==="POST"/);
  assert.match(source, /cronJobMatch=url\.pathname\.match/);
  assert.match(source, /async function runDueCronJobs/);
  assert.match(source, /export class ScheduledJobWorkflow extends WorkflowEntrypoint/);
  assert.match(source, /retries:\{limit:3,delay:"30 seconds",backoff:"exponential"\}/);
  assert.match(source, /ctx\?\.exports\?\.ScheduledJobWorkflow/);
  assert.match(source, /workflow\.create\(\{id:instanceId/);
  assert.match(source, /workflow\.get\(instanceId\)/);
  assert.doesNotMatch(source, /cron:claim:/);
  assert.match(source, /async function executeCronJob/);
  assert.match(source, /maxJobs:100/);
  assert.match(source, /prompt\.length>12000/);
});

test('Wrangler config registers the durable scheduled-job Workflow and preserves core bindings', () => {
  assert.equal(wrangler.name, 'free-ai-agent-hub');
  assert.equal(wrangler.main, 'cloudflare-worker.js');
  assert.deepEqual(wrangler.triggers.crons, ['* * * * *']);
  assert.ok(wrangler.ai.binding === 'AI');
  assert.ok(wrangler.kv_namespaces.some(binding => binding.binding === 'VAULT' && binding.id));
  assert.deepEqual(wrangler.exports.ScheduledJobWorkflow, {
    type: 'workflow',
    name: 'agent-hub-scheduled-job',
    concurrency: { limit: 100 },
    default_retention: { success_retention: '3 days', error_retention: '7 days' }
  });
});
