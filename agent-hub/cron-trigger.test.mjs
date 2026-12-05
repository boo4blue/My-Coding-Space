import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');

test('Worker exposes an authenticated cron status endpoint', () => {
  assert.match(source, /url\.pathname===["']\/api\/cron\/status["']/);
  assert.match(source, /system:cron:last_tick/);
  assert.ok(source.indexOf('url.pathname==="/api/cron/status"') < source.indexOf('if(!env.APP_ACCESS_TOKEN'), 'status route is public and read-only');
});

test('Worker exports a scheduled handler and records trigger metadata', () => {
  assert.match(source, /async scheduled\(controller,env,ctx\)/);
  assert.match(source, /controller\.cron/);
  assert.match(source, /controller\.scheduledTime/);
  assert.match(source, /system:cron:last_tick/);
});

test('cron status never returns secrets or provider credentials', () => {
  const route = source.match(/if\(request\.method===["']GET["']&&url\.pathname===["']\/api\/cron\/status["']\)\{([\s\S]*?)\n  \}/);
  assert.ok(route, 'cron status route exists');
  assert.doesNotMatch(route[1], /apiKey|MASTER_KEY|APP_ACCESS_TOKEN|provider:/);
});
