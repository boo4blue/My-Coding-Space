import test from "node:test";
import assert from "node:assert/strict";
import { createForge3DBridge, validateForge3DChange } from "./forge3d-bridge.mjs";
test("rejects writes outside Forge3D source and test files", () => {
  assert.throws(() => validateForge3DChange({ title: "Improve model face", summary: "This patch improves the cartoon face model.", files: [{ path: ".github/workflows/ci.yml", content: "bad" }] }), /limited to source and test/);
  assert.throws(() => validateForge3DChange({ title: "Improve model face", summary: "This patch improves the cartoon face model.", files: [{ path: "src/.env", content: "bad" }] }), /limited to source and test/);
});
test("creates a draft pull request on a generated branch and never merges", async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    if (url.endsWith("/git/ref/heads/feature/silly-cartoon-character")) return new Response(JSON.stringify({ object: { sha: "base-sha" } }), { status: 200 });
    if (url.endsWith("/git/refs")) return new Response(JSON.stringify({ ref: "refs/heads/agent/created" }), { status: 201 });
    if (url.includes("/contents/src/silly-cartoon.ts?")) return new Response(JSON.stringify({ sha: "file-sha" }), { status: 200 });
    if (url.includes("/contents/src/silly-cartoon.ts") && opts.method === "PUT") return new Response(JSON.stringify({ commit: { sha: "commit-sha" } }), { status: 201 });
    if (url.endsWith("/pulls")) return new Response(JSON.stringify({ number: 42, html_url: "https://github.com/boo4blue/Forge3D/pull/42", draft: true }), { status: 201 });
    throw new Error("Unexpected request " + url + " " + opts.method);
  };
  const bridge = createForge3DBridge({ readToken: async () => "write-token", callModel: async () => ({ provider: "workers-ai", result: "{}" }), fetchImpl });
  const result = await bridge.createDraftPullRequest({}, { title: "Improve cartoon head shape", summary: "Refine the oversized cartoon head silhouette and preserve current controls.", files: [{ path: "src/silly-cartoon.ts", content: "export const x = 1;" }] });
  assert.equal(result.pullRequest, 42); assert.equal(result.draft, true); assert.equal(result.merged, false); assert.equal(result.deployed, false);
  assert.ok(calls.some(call => call.method === "POST" && call.url.endsWith("/pulls") && call.body.draft === true));
});
test("runs five agent passes, constrains changed paths, and opens a draft PR", async () => {
  let pass = 0;
  const fetchImpl = async (url, opts = {}) => {
    if (url.includes("/contents/src/silly-cartoon.ts?")) return new Response(JSON.stringify({ type: "file", encoding: "base64", sha: "source-sha", content: btoa("export const model = 1;") }), { status: 200 });
    if (url.endsWith("/git/ref/heads/feature/silly-cartoon-character")) return new Response(JSON.stringify({ object: { sha: "base-sha" } }), { status: 200 });
    if (url.endsWith("/git/refs")) return new Response("{}", { status: 201 });
    if (url.includes("/contents/src/silly-cartoon.ts") && opts.method === "PUT") return new Response("{}", { status: 201 });
    if (url.endsWith("/pulls")) return new Response(JSON.stringify({ number: 43, html_url: "https://github.com/boo4blue/Forge3D/pull/43", draft: true }), { status: 201 });
    throw new Error("Unexpected request " + url + " " + opts.method);
  };
  const patch = { title: "Improve cartoon model silhouette", summary: "Improve the silhouette and retain existing animation controls. Build/tests still pending.", files: [{ path: "src/silly-cartoon.ts", content: "export const model = 2;" }] };
  const callModel = async () => { pass++; if (pass === 1) return { provider: "workers-ai", result: "Plan" }; if (pass === 2) return { provider: "workers-ai", result: "Source constraints" }; return { provider: "workers-ai", result: JSON.stringify(patch) }; };
  const bridge = createForge3DBridge({ readToken: async () => "write-token", callModel, fetchImpl });
  const result = await bridge.runImprovement({}, { task: "Improve the cartoon head silhouette without changing animation behavior.", paths: ["src/silly-cartoon.ts"] });
  assert.equal(pass, 5); assert.equal(result.pullRequest, 43); assert.equal(result.reviewRequired, true);
  assert.equal(result.testStatus, "not run by the Agent Hub; GitHub Actions/build must verify the draft PR");
});
