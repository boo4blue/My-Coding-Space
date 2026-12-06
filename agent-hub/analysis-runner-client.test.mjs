import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const clientPath = fileURLToPath(new URL("./analysis-runner-client.mjs", import.meta.url));

test("private runner client parses and uses a temporary isolated workspace", async () => {
  const checked = spawnSync(process.execPath, ["--check", clientPath], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr || "Runner client syntax check failed.");
  const source = await readFile(clientPath, "utf8");
  assert.match(source, /ACTIONS_ID_TOKEN_REQUEST_URL/);
  assert.match(source, /mkdtemp/);
  assert.match(source, /readLimitedResponse/);
  assert.match(source, /finally/);
  assert.match(source, /rm\(tempDirectory/);
  assert.doesNotMatch(source, /upload-artifact|actions\/upload-artifact/);
});
