import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');
const telegramSource = readFileSync(new URL('./telegram-storage.mjs', import.meta.url), 'utf8');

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

test('workspace unlock token field accepts native mobile paste without displaying the secret', () => {
  const input = source.match(/<input[^>]*id="token"[^>]*>/)?.[0];
  assert.ok(input, 'token input exists');
  assert.match(input, /type="text"/);
  assert.match(input, /class="secret-input"/);
  assert.match(input, /autocapitalize="off"/);
  assert.match(input, /autocorrect="off"/);
  assert.match(input, /spellcheck="false"/);
  assert.doesNotMatch(input, /type="password"/);
});

test('Paste token button fills the unlock field without unlocking automatically', () => {
  assert.match(source, /<button id="pasteToken"[^>]*>Paste token<\/button>/);
  assert.match(source, /\$\("pasteToken"\)\.onclick\s*=\s*async\s*\(\)\s*=>/);
  assert.match(source, /\$\("token"\)\.value\s*=\s*clipboardText/);
});

test('no secret field uses type=password (mobile paste blocker)', () => {
  assert.doesNotMatch(source, /type="password"/);
});

test('telegram setup secret fields accept native mobile paste', () => {
  assert.doesNotMatch(telegramSource, /type="password"/);
  assert.match(telegramSource, /<input class="secret-input" id="workspaceToken" type="text"/);
  assert.match(telegramSource, /<button id="pasteToken"[^>]*>Paste token<\/button>/);
  assert.match(telegramSource, /\.secret-input\s*\{[^}]*-webkit-text-security:\s*disc/);
});
