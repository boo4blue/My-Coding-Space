import test from "node:test";
import assert from "node:assert/strict";
import { createAnalysisStorageAdapter } from "./analysis-storage.mjs";

const fileId = "123e4567-e89b-42d3-a456-426614174099";

test("uses the existing Onion Core storage service and exposes sanitized metadata", async () => {
  const calls = [];
  const storage = createAnalysisStorageAdapter({
    getFileRecord: async (env, id) => { calls.push(["metadata", id]); return { id, filename: "sales.csv", mimeType: "text/csv", size: 1200, telegramFileId: "must-not-escape" }; },
    downloadFile: async (id, env) => { calls.push(["download", id]); return new Response("a,b\n1,2", { headers: { "content-length": "7" } }); }
  });
  const meta = await storage.getDataset({}, fileId);
  assert.deepEqual(meta, { id: fileId, filename: "sales.csv", mimeType: "text/csv", size: 1200 });
  assert.equal(JSON.stringify(meta).includes("must-not-escape"), false);
  const response = await storage.downloadDataset({}, fileId);
  assert.equal(await response.text(), "a,b\n1,2");
  assert.deepEqual(calls, [["metadata", fileId], ["download", fileId]]);
});

test("rejects invalid IDs and datasets larger than the shared storage download cap", async () => {
  const storage = createAnalysisStorageAdapter({
    getFileRecord: async (env, id) => ({ id, filename: "large.csv", size: 20 * 1024 * 1024 + 1 }),
    downloadFile: async () => new Response("x")
  });
  await assert.rejects(() => storage.getDataset({}, "not-an-id"), /valid Onion Core storage file ID/);
  await assert.rejects(() => storage.getDataset({}, fileId), /20 MiB/);
});

test("rejects oversized download responses before returning them", async () => {
  const storage = createAnalysisStorageAdapter({
    getFileRecord: async () => ({}),
    downloadFile: async () => new Response("x", { headers: { "content-length": String(20 * 1024 * 1024 + 1) } })
  });
  await assert.rejects(() => storage.downloadDataset({}, fileId), /20 MiB/);
});
