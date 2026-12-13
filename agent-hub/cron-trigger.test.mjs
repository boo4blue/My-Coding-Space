import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');
const readOnlyAgent = await readFile(new URL('./read-only-agent.mjs', import.meta.url), 'utf8');

test('Worker exposes an authenticated cron status endpoint', () => {
  assert.match(source, /url\.pathname===["']\/api\/cron\/status["']/);
  assert.match(source, /system:cron:last_tick/);
  assert.match(source, /jobs:\{total:jobs\.length,enabled:enabledJobs,max:25\}/);
  assert.match(source, /const budget=getSchedulerBudget\(jobs\)/);
  assert.match(source, /version:"1\.\d+\.\d+"/);
  assert.ok(source.indexOf('url.pathname==="/api/cron/status"') < source.indexOf('if(!env.APP_ACCESS_TOKEN'), 'status route is public and read-only');
});

test('Worker exports a scheduled handler and records trigger metadata', () => {
  assert.match(source, /async scheduled\(controller,env,ctx\)/);
  assert.match(source, /controller\.cron/);
  assert.match(source, /async scheduled\(controller,env,ctx\)\{const previousRaw=await env\.VAULT\.get\("system:cron:last_tick"\)/);
  assert.ok(source.indexOf('await runDueCronJobs(controller,env,ctx,previous);await hubWave3.tick(env,Number(controller.scheduledTime||Date.now()));await hubWave6.tick(env,Number(controller.scheduledTime||Date.now()));await recordCronTick(controller,env);') > 0);
  assert.match(source, /controller\.scheduledTime/);
  assert.match(source, /version:"1\.\d+\.\d+"/);
  assert.match(source, /system:cron:last_tick/);
});

test('cron status never returns secrets or provider credentials', () => {
  const route = source.match(/if\(request\.method===["']GET["']&&url\.pathname===["']\/api\/cron\/status["']\)\{([\s\S]*?)\n  \}/);
  assert.ok(route, 'cron status route exists');
  assert.doesNotMatch(route[1], /apiKey|MASTER_KEY|APP_ACCESS_TOKEN|provider:/);
  assert.match(route[1], /up to four allowlisted read-only GitHub\/Notion API calls/);
  assert.doesNotMatch(route[1], /cannot browse or invoke external connectors/);
});

import { parseCron, cronMatches, cronNext, cronMaxDailyRuns, estimateWorkflowStepsPerDay } from './cron-utils.mjs';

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
  assert.match(source, /maxJobs:25/);
  assert.match(source, /prompt\.length>12000/);
});

test('scheduled jobs can opt into bounded read-only GitHub and Notion lookups', () => {
  assert.match(source, /job\.useIntegrations/);
  assert.match(source, /runToolEnabledJob\(env,job\)/);
  assert.match(source, /useIntegrations:body\?\.useIntegrations===true/);
  assert.match(source, /Allow read-only GitHub and Notion lookups for this job/);
  assert.match(readOnlyAgent, /at most four tool calls/);
  assert.match(readOnlyAgent, /never create, update, delete, merge, deploy/);
});

test('Wrangler metadata registers the Workflow and Browser Run bindings safely', async () => {
  const config = JSON.parse(await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.name, 'free-ai-agent-hub');
  assert.equal(config.main, 'cloudflare-worker.js');
  assert.equal(config.compatibility_date, '2026-12-05');
  assert.ok(config.compatibility_flags.includes('enable_ctx_exports'));
  assert.equal(config.ai.binding, 'AI');
  assert.equal(config.browser.binding, 'BROWSER');
  assert.ok(config.kv_namespaces.some(binding => binding.binding === 'VAULT' && binding.id === '76dd51ea9b2746e5ab95d516f69567b2'));
  assert.deepEqual(config.triggers.crons, ['* * * * *']);
  assert.deepEqual(config.exports.ScheduledJobWorkflow, {
    type: 'workflow',
    name: 'agent-hub-scheduled-job',
    concurrency: { limit: 10 },
    default_retention: { success_retention: '3 days', error_retention: '3 days' }
  });
});

test('daily Workflow step estimate is a conservative upper bound and ignores disabled jobs', () => {
  assert.equal(cronMaxDailyRuns('* * * * *'), 1440);
  assert.equal(cronMaxDailyRuns('0 * * * *'), 24);
  assert.equal(cronMaxDailyRuns('0 9 * * 1'), 1);
  assert.equal(cronMaxDailyRuns('*/5 * * * 1'), 288);
  assert.equal(estimateWorkflowStepsPerDay([
    { enabled: true, cron: '0 9 * * 1' },
    { enabled: true, cron: '0 * * * *' },
    { enabled: false, cron: '* * * * *' }
  ]), 25);
});

test('Worker enforces a daily Workflow budget before dispatching or enabling jobs', () => {
  assert.match(source, /WORKFLOW_DAILY_STEP_BUDGET = 2700/);
  assert.match(source, /function getWorkflowStepBudget\(jobs\)/);
  assert.match(source, /if\(budget\.exceeded\)fail\(schedulerBudgetError\(budget\),409,budget\)/);
  assert.match(source, /if\(body\.enabled&&!job\.enabled&&budget\.exceeded\)/);
  assert.ok(source.indexOf('if(budget.exceeded){') < source.indexOf('await workflow.create('));
  assert.match(source, /system:cron:last_error/);
  assert.match(source, /budget:getSchedulerBudget\(storedJobs\)/);
});

test('KV usage guard keeps the free-tier scheduler below daily write and list limits', () => {
  assert.match(source, /KV_SAFE_DAILY_SCHEDULED_RUNS = 40/);
  assert.match(source, /function getKvRunBudget\(jobs\)/);
  assert.match(source, /function getSchedulerBudget\(jobs\)/);
  assert.match(source, /async function getCronIndex\(env\)/);
  assert.match(source, /expirationTtl:900/);
  assert.match(source, /getCronIndex\(env\)/);
  assert.match(source, /getUTCMinutes\(\)%10!==0/);
  assert.match(source, /await writeCronIndex\(env,candidate\)/);
});
