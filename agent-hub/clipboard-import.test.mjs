import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');

test('Hub exposes a user-initiated clipboard-to-vault import without rendering the secret', () => {
  assert.match(source, /id="importClipboard"/);
  assert.match(source, /navigator\.clipboard\.readText\(\)/);
  assert.match(source, /\/api\/credentials/);
  assert.match(source, /clipboardSecret\s*=\s*""/);
  assert.match(source, /Key imported from clipboard and encrypted/);
  assert.match(source, /payload\?\.error\?\.message/);
  assert.match(source, /\[redacted\]/);
  assert.match(source, /Clipboard permission timed out/);
});
