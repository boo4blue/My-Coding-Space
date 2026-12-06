const ISSUER = "https://token.actions.githubusercontent.com";
const DEFAULT_AUDIENCE = "https://free-ai-agent-hub.blueblazer82.workers.dev/analysis-runner";
const JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const sharedJwksCache = new Map();

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function decodeJsonPart(value) {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
}

function audienceMatches(actual, expected) {
  return Array.isArray(actual) ? actual.includes(expected) : actual === expected;
}

export function validateGitHubRunnerClaims(claims, expected = {}, nowSeconds = Math.floor(Date.now() / 1000)) {
  const audience = expected.audience || DEFAULT_AUDIENCE;
  const repository = expected.repository || "boo4blue/My-Coding-Space";
  const repositoryId = String(expected.repositoryId || "1227071854");
  const branchRef = expected.branchRef || "refs/heads/claude/custom-ai-chatbot-hKAeP";
  const workflowPath = expected.workflowPath || ".github/workflows/private-analysis-runner.yml";
  const workflowRef = repository + "/" + workflowPath + "@" + branchRef;

  if (claims.iss !== ISSUER) throw new Error("Runner token issuer is not GitHub Actions.");
  if (!audienceMatches(claims.aud, audience)) throw new Error("Runner token audience is invalid.");
  if (claims.repository !== repository || String(claims.repository_id) !== repositoryId) {
    throw new Error("Runner token repository is not authorized.");
  }
  if (!["workflow_dispatch", "schedule"].includes(claims.event_name) || claims.ref !== branchRef || claims.ref_type !== "branch") {
    throw new Error("Only scheduled or manually dispatched runs from the trusted default branch are authorized.");
  }
  if (claims.workflow_ref !== workflowRef) throw new Error("Runner workflow identity is not authorized.");
  const expectedSubject = "repo:" + repository + ":ref:" + branchRef;
  if (claims.sub !== expectedSubject) throw new Error("Runner subject is not authorized.");
  if (!Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= nowSeconds) {
    throw new Error("Runner token is expired.");
  }
  if (Number(claims.exp) - nowSeconds > 10 * 60) throw new Error("Runner token lifetime is unexpectedly long.");
  if (!Number.isFinite(Number(claims.iat)) || Number(claims.iat) > nowSeconds + 60 || nowSeconds - Number(claims.iat) > 10 * 60) {
    throw new Error("Runner token issue time is invalid.");
  }
  if (claims.nbf !== undefined && (!Number.isFinite(Number(claims.nbf)) || Number(claims.nbf) > nowSeconds + 60)) {
    throw new Error("Runner token is not active yet.");
  }
  if (!/^\d+$/.test(String(claims.run_id || "")) || !Number.isSafeInteger(Number(claims.run_attempt)) || Number(claims.run_attempt) < 1 || typeof claims.actor !== "string" || !claims.actor || claims.actor.length > 100) {
    throw new Error("Runner token is missing valid workflow identity claims.");
  }
  return {
    repository: claims.repository,
    repositoryId: String(claims.repository_id),
    workflowRef: claims.workflow_ref,
    workflowSha: String(claims.workflow_sha || ""),
    runId: String(claims.run_id),
    runAttempt: Number(claims.run_attempt),
    actor: String(claims.actor)
  };
}

export async function verifyGitHubRunnerToken(token, options = {}) {
  if (typeof token !== "string" || token.length < 100 || token.length > 12000) {
    throw new Error("A valid GitHub Actions OIDC token is required.");
  }
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Runner token is malformed.");
  const header = decodeJsonPart(parts[0]);
  const claims = decodeJsonPart(parts[1]);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length > 200) {
    throw new Error("Runner token signing algorithm is not supported.");
  }

  // Reject invalid repository, audience, branch and workflow claims before any outbound key lookup.
  const identity = validateGitHubRunnerClaims(claims, options.expected || {}, options.nowSeconds);
  const fetchImpl = options.fetchImpl || fetch;
  const jwksUrl = options.jwksUrl || JWKS_URL;
  const cache = options.jwksCache || sharedJwksCache;
  const nowMs = options.nowMs ?? Date.now();
  let cached = cache.get(jwksUrl);
  if (!cached || cached.expiresAt <= nowMs) {
    const response = await fetchImpl(jwksUrl, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("GitHub signing keys could not be retrieved.");
    const value = await response.json();
    if (!Array.isArray(value?.keys)) throw new Error("GitHub signing keys response is invalid.");
    cached = { value, expiresAt: nowMs + JWKS_CACHE_TTL_MS };
    cache.set(jwksUrl, cached);
  }
  const jwks = cached.value;
  const jwk = Array.isArray(jwks.keys) ? jwks.keys.find(key => key.kid === header.kid && key.kty === "RSA" && (key.use === undefined || key.use === "sig") && (key.alg === undefined || key.alg === "RS256")) : null;
  if (!jwk) throw new Error("GitHub signing key was not found.");

  const cryptoApi = options.crypto || crypto;
  const publicKey = await cryptoApi.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
  );
  const valid = await cryptoApi.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    decodeBase64Url(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1])
  );
  if (!valid) throw new Error("Runner token signature is invalid.");

  return { ...identity, claims };
}

const ALLOWED_DATASET_EXTENSIONS = new Set([
  "csv", "tsv", "txt", "parquet", "json", "jsonl", "ndjson", "xlsx", "xlsm"
]);
const BLOCKED_FILENAME_TERMS = [
  "private", "secret", "credential", "password", "token", "api_key",
  "access_key", "id_rsa", "id_ed25519", ".env"
];

export function validateAnalysisDatasetMetadata(file, maxBytes = 20 * 1024 * 1024) {
  if (!file || typeof file !== "object") throw new Error("A stored dataset file is required.");
  const filename = String(file.filename || "").trim();
  const size = Number(file.size);
  const lower = filename.toLowerCase();
  const extension = lower.includes(".") ? lower.split(".").pop() : "";
  if (!filename || filename.length > 180 || /[\\/\0\r\n]/.test(filename)) {
    throw new Error("Dataset filename is invalid.");
  }
  if (BLOCKED_FILENAME_TERMS.some(term => lower.includes(term))) {
    throw new Error("Secret-like filenames cannot be submitted for analysis.");
  }
  if (!ALLOWED_DATASET_EXTENSIONS.has(extension)) throw new Error("This dataset format is not supported.");
  if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) {
    throw new Error("Dataset size must be between 1 byte and 20 MiB.");
  }
  return { filename, size, extension };
}

export const ANALYSIS_RUNNER_DEFAULTS = Object.freeze({
  repository: "boo4blue/My-Coding-Space",
  repositoryId: "1227071854",
  branchRef: "refs/heads/claude/custom-ai-chatbot-hKAeP",
  workflowPath: ".github/workflows/private-analysis-runner.yml",
  audience: DEFAULT_AUDIENCE,
  maxDatasetBytes: 20 * 1024 * 1024,
  maxResultBytes: 1024 * 1024,
  jobTtlSeconds: 24 * 60 * 60
});
