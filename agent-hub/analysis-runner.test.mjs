import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  validateGitHubRunnerClaims,
  verifyGitHubRunnerToken,
  validateAnalysisDatasetMetadata,
  ANALYSIS_RUNNER_DEFAULTS
} from "./analysis-runner.mjs";

const now = 1_800_000_000;
const claims = {
  iss: "https://token.actions.githubusercontent.com",
  aud: ANALYSIS_RUNNER_DEFAULTS.audience,
  repository: ANALYSIS_RUNNER_DEFAULTS.repository,
  repository_id: ANALYSIS_RUNNER_DEFAULTS.repositoryId,
  event_name: "workflow_dispatch",
  ref: ANALYSIS_RUNNER_DEFAULTS.branchRef,
  ref_type: "branch",
  workflow_ref: ANALYSIS_RUNNER_DEFAULTS.repository + "/" + ANALYSIS_RUNNER_DEFAULTS.workflowPath + "@" + ANALYSIS_RUNNER_DEFAULTS.branchRef,
  sub: "repo:" + ANALYSIS_RUNNER_DEFAULTS.repository + ":ref:" + ANALYSIS_RUNNER_DEFAULTS.branchRef,
  workflow_sha: "abc123",
  run_id: "12345",
  run_attempt: "1",
  actor: "boo4blue",
  iat: now - 30,
  exp: now + 240
};

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}
function jsonPart(value) {
  return b64url(Buffer.from(JSON.stringify(value)));
}
async function signedToken() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  jwk.kid = "test-key";
  jwk.use = "sig";
  jwk.alg = "RS256";
  const header = jsonPart({ alg: "RS256", typ: "JWT", kid: "test-key" });
  const payload = jsonPart(claims);
  const signingInput = header + "." + payload;
  const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, Buffer.from(signingInput));
  return { token: signingInput + "." + b64url(signature), jwks: { keys: [jwk] } };
}

test("accepts only the exact trusted workflow identity", () => {
  const identity = validateGitHubRunnerClaims(claims, {}, now);
  assert.equal(identity.repository, "boo4blue/My-Coding-Space");
  assert.equal(identity.runId, "12345");
  assert.equal(identity.workflowSha, "abc123");
});

test("rejects pull request events, other branches, repositories and workflow files", () => {
  for (const patch of [
    { event_name: "pull_request" },
    { event_name: "workflow_run" },
    { sub: "repo:attacker/repo:ref:refs/heads/main" },
    { ref: "refs/heads/feature/untrusted" },
    { repository: "attacker/fork" },
    { workflow_ref: "attacker/fork/.github/workflows/evil.yml@refs/heads/main" }
  ]) {
    assert.throws(() => validateGitHubRunnerClaims({ ...claims, ...patch }, {}, now));
  }
});

test("accepts scheduled polling only on the trusted default branch", () => {
  const identity = validateGitHubRunnerClaims({ ...claims, event_name: "schedule" }, {}, now);
  assert.equal(identity.runId, "12345");
});

test("rejects expired, overlong and future-issued tokens", () => {
  assert.throws(() => validateGitHubRunnerClaims({ ...claims, exp: now }, {}, now), /expired/);
  assert.throws(() => validateGitHubRunnerClaims({ ...claims, exp: now + 3600 }, {}, now), /lifetime/);
  assert.throws(() => validateGitHubRunnerClaims({ ...claims, iat: now + 120 }, {}, now), /issue time/);
  assert.throws(() => validateGitHubRunnerClaims({ ...claims, nbf: "not-a-time" }, {}, now), /not active/);
});

test("verifies an RSA-signed GitHub OIDC token and rejects tampering", async () => {
  const signed = await signedToken();
  const verified = await verifyGitHubRunnerToken(signed.token, {
    crypto: webcrypto,
    nowSeconds: now,
    fetchImpl: async () => new Response(JSON.stringify(signed.jwks), { status: 200, headers: { "content-type": "application/json" } }),\n    jwksCache: new Map()
  });
  assert.equal(verified.runId, "12345");
  const jwksWithoutOptionalUse = { keys: signed.jwks.keys.map(({ use, ...key }) => key) };
  const verifiedWithoutUse = await verifyGitHubRunnerToken(signed.token, {
    crypto: webcrypto,
    nowSeconds: now,
    fetchImpl: async () => new Response(JSON.stringify(jwksWithoutOptionalUse), { status: 200 }),\n    jwksCache: new Map()
  });
  assert.equal(verifiedWithoutUse.runId, "12345");
  const parts = signed.token.split(".");
  parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  const tampered = parts.join(".");
  await assert.rejects(() => verifyGitHubRunnerToken(tampered, {
    crypto: webcrypto,
    nowSeconds: now,
    fetchImpl: async () => new Response(JSON.stringify(signed.jwks), { status: 200 })
  }));
});

test("rejects invalid claims before fetching GitHub signing keys and caches valid JWKS", async () => {
  const signed = await signedToken();
  let fetchCount = 0;
  const cache = new Map();
  const fetchImpl = async () => {
    fetchCount++;
    return new Response(JSON.stringify(signed.jwks), { status: 200 });
  };
  await assert.rejects(() => verifyGitHubRunnerToken(signed.token, {
    crypto: webcrypto, nowSeconds: now, expected: { repository: "attacker/fork" },
    fetchImpl, jwksCache: cache
  }));
  assert.equal(fetchCount, 0);
  await verifyGitHubRunnerToken(signed.token, { crypto: webcrypto, nowSeconds: now, fetchImpl, jwksCache: cache });
  await verifyGitHubRunnerToken(signed.token, { crypto: webcrypto, nowSeconds: now, fetchImpl, jwksCache: cache });
  assert.equal(fetchCount, 1);
});

test("allows supported datasets under 20 MiB", () => {
  assert.deepEqual(validateAnalysisDatasetMetadata({ filename: "sales.csv", size: 100 }), {
    filename: "sales.csv", size: 100, extension: "csv"
  });
});

test("rejects secret-like, unsupported, malformed and oversized datasets", () => {
  for (const file of [
    { filename: ".env", size: 100 },
    { filename: "private_sales.csv", size: 100 },
    { filename: "sales.exe", size: 100 },
    { filename: "sales.csv", size: 20 * 1024 * 1024 + 1 },
    { filename: "../sales.csv", size: 100 },
    { filename: "sales.csv", size: 0 }
  ]) assert.throws(() => validateAnalysisDatasetMetadata(file));
});
