// Regression (2026-12-13 field loop): the unlock page HTML is a
// template literal. A regex escape written as \+ inside it collapses
// to + when the template renders, serving .replace(/+/g,...) — a
// SyntaxError that kills the ENTIRE inline script. Boot never runs,
// the #access= session fragment is never consumed, no error can
// render, and Onion ID sign-in silently loops to the unlock page
// (token unlock dead too). Any single backslash in the template
// that isn't escaping a backslash/backtick/${ is eaten on render
// and corrupts the served script — forbid the whole class.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');

test('no template-eaten escapes inside the html template literal', () => {
  const start = src.indexOf('const html = `');
  assert.ok(start > -1, 'html template found');
  const end = src.indexOf('\n`;', start);
  assert.ok(end > start, 'html template end found');
  const template = src.slice(start, end);
  const bad = [...template.matchAll(/(?<!\\)\\(?![\\`$])/g)]
    .map(m => template.slice(Math.max(0, m.index - 30), m.index + 30));
  assert.deepEqual(bad, [], `template-eaten escapes: ${bad.join(' | ')}`);
});
