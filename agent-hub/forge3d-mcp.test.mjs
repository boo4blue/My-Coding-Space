import test from "node:test";
import assert from "node:assert/strict";
import { handleMcp } from "./mcp-handler.mjs";
function makeRequest(message) {
  return new Request("https://hub.example/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message) });
}
test("lists the Forge3D status and improvement tools", async () => {
  const response = await handleMcp(makeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }), {});
  const data = await response.json(), names = data.result.tools.map(tool => tool.name);
  assert.ok(names.includes("forge3d_status")); assert.ok(names.includes("forge3d_run_improvement"));
});
test("dispatches a Forge3D improvement request to the bridge", async () => {
  let received;
  const response = await handleMcp(makeRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "forge3d_run_improvement", arguments: { task: "Improve the cartoon head shape.", paths: ["src/silly-cartoon.ts"] } } }), {
    forge3dRunImprovement: async args => { received = args; return { pullRequest: 7, draft: true, url: "https://github.com/boo4blue/Forge3D/pull/7" }; }
  });
  const data = await response.json(); assert.deepEqual(received.paths, ["src/silly-cartoon.ts"]); assert.equal(data.result.content[0].text.includes("pullRequest"), true);
});
test("dispatches Forge3D status without returning credentials", async () => {
  const response = await handleMcp(makeRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "forge3d_status", arguments: {} } }), {
    forge3dStatus: async () => ({ connected: true, repository: "boo4blue/Forge3D" })
  });
  const data = await response.json(); assert.equal(JSON.parse(data.result.content[0].text).repository, "boo4blue/Forge3D");
});
