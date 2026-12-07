import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');

test('provider API key field accepts native mobile paste without displaying the secret', () => {
  const input = source.match(/<input id="apiKey"[^>]*>/)?.[0];
  assert.ok(input, 'API key input exists');
  assert.match(input, /type="text"/);
  assert.match(input, /autocapitalize="off"/);
  assert.match(input, /autocorrect="off"/);
  assert.match(input, /spellcheck="false"/);
  assert.match(source, /\.secret-input\s*\{[^}]*-webkit-text-security:\s*disc/);
});

test('Paste into field fills the API key input without saving automatically', () => {
  assert.match(source, /<button id="pasteKey"[^>]*>Paste into field<\/button>/);
  assert.match(source, /\$\("pasteKey"\)\.onclick\s*=\s*async\s*\(\)\s*=>/);
  assert.match(source, /navigator\.clipboard\.readText\(\)/);
  assert.match(source, /\$\("apiKey"\)\.value\s*=\s*clipboardText/);
});
