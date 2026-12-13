import test from "node:test";
import assert from "node:assert/strict";
import { createHubExtras, DEFAULT_AGENTS } from "./hub-extras.mjs";
import { plainError, recordProviderTest } from "./status.mjs";

const PROVIDERS = [
  { id: "workers-ai", label: "Cloudflare Workers AI", requiresKey: false, defaultModel: "w-model" },
  { id: "gemini", label: "Google Gemini API", requiresKey: true, defaultModel: "g-model" },
  { id: "groq", label: "Groq", requiresKey: true, defaultModel: "q-model" }
];

function mockEnv() {
  const values = new Map();
  return {
    values,
    VAULT: {
      async get(k) { return values.get(k) ?? null; },
      async put(k, v) { values.set(k, String(v)); },
      async delete(k) { values.delete(k); },
      async list({ prefix, limit = 1000 }) {
        const keys = [...values.keys()].filter(k => k.startsWith(prefix)).slice(0, limit);
        return { keys: keys.map(name => ({ name })), list_complete: true };
      }
    }
  };
}

function makeExtras(overrides = {}) {
  const calls = {
    activity: [], sent: [], providerCalls: [], cronIndex: [], dirty: 0, createdJobs: []
  };
  const deps = {
    json: (value, status = 200) => new Response(JSON.stringify(value), {
      status, headers: { "content-type": "application/json" }
    }),
    createAnalysisJob: async (env, input, fileRecord) => {
      calls.createdJobs.push({ input, fileRecord });
      return {
        id: "job-new", status: "queued", mode: input.mode || "inspect",
        filename: fileRecord.filename, size: fileRecord.size,
        createdAt: new Date().toISOString(), limit: input.limit ?? 100
      };
    },
    getAnalysisJob: async () => null,
    getDatasetRecord: async (env, fileId) => {
      if (fileId === "missing-file") throw new Error("The requested Telegram vault file was not found.");
      return { id: fileId, filename: "data.csv", size: 1234 };
    },
    recordActivity: async (env, event) => { calls.activity.push(event); },
    PROVIDERS,
    getProvider: id => PROVIDERS.find(p => p.id === id) ?? null,
    callProvider: async (env, id, messages, opts) => {
      calls.providerCalls.push({ id, messages, opts });
      return "OK";
    },
    recordProviderTest,
    plainError,
    getCronJobs: async env => {
      const listed = await env.VAULT.list({ prefix: "cron:job:" });
      const jobs = [];
      for (const k of listed.keys) jobs.push(JSON.parse(await env.VAULT.get(k.name)));
      return jobs;
    },
    writeCronIndex: async (env, jobs) => { calls.cronIndex.push(jobs.map(j => j.id)); },
    markCronIndexDirty: async () => { calls.dirty++; },
    integrationStatus: async () => ({
      github: { configured: true }, notion: { configured: false }, forge3d: { configured: true }
    }),
    sendTelegramText: async (env, chatId, text) => { calls.sent.push({ chatId, text }); },
    findTelegramPrivateChats: async () => ({
      chats: [{ id: 555123456, firstName: "Blaze", username: "blaze" }, { id: "bad", firstName: "X" }]
    }),
    ...overrides
  };
  return { extras: createHubExtras(deps), calls, deps };
}

async function call(extras, env, method, path, body) {
  const request = new Request("https://hub.test" + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const response = await extras.handle(request, env, new URL(request.url));
  return { response, body: response ? await response.json() : null };
}

const future = () => new Date(Date.now() + 3600000).toISOString();
const past = () => new Date(Date.now() - 3600000).toISOString();

function seedAnalysisJob(env, job) {
  return env.VAULT.put("analysis:job:" + job.id, JSON.stringify({
    status: "queued", mode: "inspect", limit: 100, error: null,
    createdAt: past(), updatedAt: past(), expiresAt: future(),
    dataset: { filename: "a.csv", size: 10, fileId: "secret-file-id-123" },
    runner: { runId: "1", runAttempt: 1 }, sql: "SELECT 1",
    ...job
  }));
}

// ---- analysis -------------------------------------------------------------

test("analysis list: newest first, public fields only, fileId never leaks", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  await seedAnalysisJob(env, { id: "old", createdAt: "2026-12-01T00:00:00.000Z" });
  await seedAnalysisJob(env, {
    id: "new", createdAt: "2026-12-02T00:00:00.000Z", status: "succeeded",
    completedAt: "2026-12-02T01:00:00.000Z", result: { ok: true, rows: [[1]] }
  });
  await seedAnalysisJob(env, { id: "expired", createdAt: "2026-12-03T00:00:00.000Z", expiresAt: past() });
  await env.VAULT.put("analysis:job:corrupt", "{nope");

  const { response, body } = await call(extras, env, "GET", "/api/analysis/jobs");
  assert.equal(response.status, 200);
  assert.deepEqual(body.jobs.map(j => j.id), ["new", "old"]);
  assert.equal(body.jobs[0].hasResult, true);
  assert.equal(body.jobs[1].hasResult, false);
  assert.equal(body.jobs[0].filename, "a.csv");
  assert.equal(body.jobs[0].completedAt, "2026-12-02T01:00:00.000Z");
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes("secret-file-id-123"), "dataset.fileId must not leak");
  assert.ok(!raw.includes("fileId"));
  assert.ok(!raw.includes("runner"));
  assert.ok(!("result" in body.jobs[0]), "list carries hasResult, not the result");
});

test("analysis create: resolves dataset, creates job, records activity", async () => {
  const env = mockEnv();
  const { extras, calls } = makeExtras();
  const { response, body } = await call(extras, env, "POST", "/api/analysis/jobs",
    { file_id: "file-1", mode: "query", sql: "SELECT * FROM data", limit: 25 });
  assert.equal(response.status, 201);
  assert.equal(body.job.id, "job-new");
  assert.deepEqual(calls.createdJobs[0].input, { mode: "query", sql: "SELECT * FROM data", limit: 25 });
  assert.equal(calls.createdJobs[0].fileRecord.filename, "data.csv");
  assert.equal(calls.activity.length, 1);
  assert.equal(calls.activity[0].kind, "analysis");

  const missing = await call(extras, env, "POST", "/api/analysis/jobs", { mode: "inspect" });
  assert.equal(missing.response.status, 400);
  const notFound = await call(extras, env, "POST", "/api/analysis/jobs", { file_id: "missing-file" });
  assert.equal(notFound.response.status, 404);
});

test("analysis get: 404 for missing/malformed, job when found", async () => {
  const env = mockEnv();
  const { extras } = makeExtras({
    getAnalysisJob: async (env2, id) => {
      if (id === "bad") throw new Error("A valid analysis job ID is required.");
      return id === "known" ? { id, status: "succeeded", result: { ok: true } } : null;
    }
  });
  assert.equal((await call(extras, env, "GET", "/api/analysis/jobs/nope")).response.status, 404);
  assert.equal((await call(extras, env, "GET", "/api/analysis/jobs/bad")).response.status, 404);
  const found = await call(extras, env, "GET", "/api/analysis/jobs/known");
  assert.equal(found.response.status, 200);
  assert.equal(found.body.job.status, "succeeded");
});

// ---- notify ---------------------------------------------------------------

test("notify settings: masked view, validation, bot hint", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  await env.VAULT.put("telegram:bot", JSON.stringify({ id: 1, username: "onioncore_ai_bot" }));

  const empty = await call(extras, env, "GET", "/api/notify/settings");
  assert.deepEqual(
    { c: empty.body.configured, e: empty.body.enabled, m: empty.body.chatIdMasked, b: empty.body.botHint },
    { c: false, e: false, m: null, b: "@onioncore_ai_bot" }
  );

  for (const chatId of ["abc", "123", "", "@blaze", "12 34567"]) {
    const bad = await call(extras, env, "POST", "/api/notify/settings", { chatId, enabled: true });
    assert.equal(bad.response.status, 400, "rejects " + JSON.stringify(chatId));
  }

  const saved = await call(extras, env, "POST", "/api/notify/settings",
    { chatId: "-1001234567890", enabled: true });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.configured, true);
  assert.equal(saved.body.enabled, true);
  assert.ok(saved.body.chatIdMasked.endsWith("7890"));
  assert.ok(!JSON.stringify(saved.body).includes("-1001234567890"), "full chat id stays server-side");
});

test("notify(): gated by configured+enabled, caps text, never throws", async () => {
  const env = mockEnv();
  const { extras, calls } = makeExtras();
  assert.equal(await extras.notify(env, "hello"), false); // unconfigured

  await env.VAULT.put("notify:settings", JSON.stringify({ chatId: "555123456", enabled: false }));
  assert.equal(await extras.notify(env, "hello"), false); // disabled
  assert.equal(calls.sent.length, 0);

  await env.VAULT.put("notify:settings", JSON.stringify({ chatId: "555123456", enabled: true }));
  assert.equal(await extras.notify(env, "x".repeat(1500)), true);
  assert.equal(calls.sent[0].chatId, "555123456");
  assert.equal(calls.sent[0].text.length, 1000);
  assert.equal(await extras.notify(env, "   "), false);

  const failing = makeExtras({
    sendTelegramText: async () => { throw new Error("telegram down"); }
  });
  assert.equal(await failing.extras.notify(env, "hello"), false); // swallowed
});

test("notify test + discover", async () => {
  const env = mockEnv();
  const { extras, calls } = makeExtras();
  const unconfigured = await call(extras, env, "POST", "/api/notify/test", {});
  assert.equal(unconfigured.response.status, 400);
  assert.equal(unconfigured.body.plain.headline, "Not set up");
  assert.match(unconfigured.body.error, /not set up/i);

  // Test sends even while notifications are disabled — that is its job.
  await env.VAULT.put("notify:settings", JSON.stringify({ chatId: "555123456", enabled: false }));
  const sent = await call(extras, env, "POST", "/api/notify/test", {});
  assert.equal(sent.response.status, 200);
  assert.equal(sent.body.ok, true);
  assert.equal(calls.sent.length, 1);

  const discovered = await call(extras, env, "POST", "/api/notify/discover", {});
  assert.equal(discovered.response.status, 200);
  assert.deepEqual(discovered.body.chats, [{ id: "555123456", firstName: "Blaze", username: "blaze" }]);
});

// ---- backup ---------------------------------------------------------------

const cronJob = (over = {}) => ({
  id: "job-1", name: "Morning brief", prompt: "Summarize overnight status.",
  cron: "0 7 * * *", provider: "auto", useIntegrations: false, enabled: true,
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  lastRunAt: null, lastStatus: null, ...over
});

test("backup export: full config, zero secret values", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  await env.VAULT.put("cron:job:job-1", JSON.stringify(cronJob()));
  await env.VAULT.put("provider:gemini", JSON.stringify({ iv: "x", data: "ENCRYPTED-KEY-BLOB" }));
  await env.VAULT.put("integration:github", JSON.stringify({ iv: "x", data: "ENCRYPTED-TOKEN-BLOB" }));
  await env.VAULT.put("provider:last_test:gemini", JSON.stringify({
    ok: false, at: past(), latencyMs: 900, model: "g-model",
    error: { headline: "Key invalid", detail: "rejected key sk-abcdefghijklmnopqrstuv", fix: "f", label: "Gemini" }
  }));
  await env.VAULT.put("notify:settings", JSON.stringify({ chatId: "555123456", enabled: true }));

  const { response, body } = await call(extras, env, "GET", "/api/backup/export");
  assert.equal(response.status, 200);
  assert.equal(body.kind, "agent-hub-backup");
  assert.equal(body.version, 1);
  assert.equal(body.cronJobs[0].prompt, "Summarize overnight status.");
  assert.equal(body.agentsConfig.agents.length, 5);
  assert.deepEqual(body.notifySettings, { chatId: "555123456", enabled: true });
  assert.deepEqual(body.integrations, {
    github: { configured: true }, notion: { configured: false }, forge3d: { configured: true }
  });
  assert.equal(body.providerLastTests.gemini.error.headline, "Key invalid");
  assert.match(body.note, /NOT included/);
  const raw = JSON.stringify(body);
  for (const secret of ["ENCRYPTED-KEY-BLOB", "ENCRYPTED-TOKEN-BLOB", "sk-abcdefghijklmnopqrstuv"]) {
    assert.ok(!raw.includes(secret), "backup must not contain " + secret);
  }
});

test("backup import: merge by id, collision gets new id, invalid skipped, restores config", async () => {
  const env = mockEnv();
  const { extras, calls } = makeExtras();
  await env.VAULT.put("cron:job:job-1", JSON.stringify(cronJob()));
  const agents = DEFAULT_AGENTS.map(a => ({ ...a, tools: [...a.tools], instruction: a.instruction + " Extra rule." }));

  const { response, body } = await call(extras, env, "POST", "/api/backup/import", {
    backup: {
      kind: "agent-hub-backup", version: 1,
      cronJobs: [
        cronJob(), // same id + same name -> skipped
        cronJob({ name: "Different job, same id" }), // collision -> new id
        cronJob({ id: "job-2", name: "Weekly review", cron: "0 9 * * 1", provider: "gemini" }),
        cronJob({ id: "job-3", name: "", prompt: "x" }), // invalid name
        cronJob({ id: "job-4", name: "Bad cron", cron: "not a cron" }),
        cronJob({ id: "job-5", name: "Bad provider", provider: "nope" })
      ],
      agentsConfig: { agents },
      notifySettings: { chatId: "555123456", enabled: true }
    }
  });
  assert.equal(response.status, 200);
  assert.deepEqual(body.imported, { cronJobs: 2, skipped: 4, agents: true, notify: true });

  const stored = await makeExtras().deps.getCronJobs(env);
  assert.equal(stored.length, 3);
  const renamed = stored.find(j => j.name === "Different job, same id");
  assert.ok(renamed && renamed.id !== "job-1", "collision imported under a fresh id");
  assert.equal(calls.dirty, 1);
  assert.equal(calls.cronIndex.length, 1);
  assert.equal(calls.cronIndex[0].length, 3);
  assert.equal(calls.activity.at(-1).kind, "backup");

  const config = await call(extras, env, "GET", "/api/agents/config");
  assert.match(config.body.agents[0].instruction, /Extra rule\.$/);
  const notifyView = await call(extras, env, "GET", "/api/notify/settings");
  assert.equal(notifyView.body.configured, true);
  assert.equal(notifyView.body.enabled, true);
});

test("backup import: total cron jobs capped at 25; bad kind/version rejected", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  for (let i = 0; i < 24; i++) {
    await env.VAULT.put("cron:job:seed-" + i,
      JSON.stringify(cronJob({ id: "seed-" + i, name: "Seed " + i })));
  }
  const incoming = [0, 1, 2].map(i => cronJob({ id: "new-" + i, name: "New " + i }));
  const { body } = await call(extras, env, "POST", "/api/backup/import",
    { backup: { kind: "agent-hub-backup", version: 1, cronJobs: incoming } });
  assert.deepEqual(body.imported, { cronJobs: 1, skipped: 2, agents: false, notify: false });

  for (const backup of [
    { kind: "other", version: 1 }, { kind: "agent-hub-backup", version: 2 }, null, "x"
  ]) {
    const bad = await call(extras, env, "POST", "/api/backup/import", { backup });
    assert.equal(bad.response.status, 400);
  }
});

// ---- agents config ----------------------------------------------------------

test("agents config: defaults served, PUT validates and persists", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  const { body } = await call(extras, env, "GET", "/api/agents/config");
  assert.deepEqual(body.agents.map(a => a.role),
    ["Coordinator", "Researcher", "Coder", "Reviewer", "Verifier"]);
  assert.deepEqual(body.providers, ["auto", "workers-ai", "gemini", "groq"]);
  const researcher = body.agents.find(a => a.role === "Researcher");
  assert.deepEqual(researcher.tools, ["github_read", "notion_read"]);
  for (const agent of body.agents) {
    assert.equal(agent.provider, "auto");
    assert.ok(agent.instruction.length >= 200, agent.role + " instruction is detailed");
    if (agent.role !== "Researcher") assert.deepEqual(agent.tools, []);
  }

  // Reordered input is stored in canonical role order.
  const edited = [...body.agents].reverse().map(a => ({ ...a, provider: "gemini" }));
  const put = await call(extras, env, "PUT", "/api/agents/config", { agents: edited });
  assert.equal(put.response.status, 200);
  assert.deepEqual(put.body.agents.map(a => a.role),
    ["Coordinator", "Researcher", "Coder", "Reviewer", "Verifier"]);
  assert.ok(put.body.agents.every(a => a.provider === "gemini"));
  const again = await call(extras, env, "GET", "/api/agents/config");
  assert.ok(again.body.agents.every(a => a.provider === "gemini"));
});

test("agents config: validation rejects bad role/instruction/provider/tools", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  const base = DEFAULT_AGENTS.map(a => ({ ...a, tools: [...a.tools] }));
  const variants = [
    base.slice(0, 4), // missing role
    [...base, { ...base[0] }], // duplicate role
    base.map((a, i) => i === 0 ? { ...a, role: "Boss" } : a),
    base.map((a, i) => i === 0 ? { ...a, instruction: "too short" } : a),
    base.map((a, i) => i === 0 ? { ...a, instruction: "x".repeat(2001) } : a),
    base.map((a, i) => i === 0 ? { ...a, provider: "nope" } : a),
    base.map((a, i) => i === 0 ? { ...a, tools: ["shell"] } : a)
  ];
  for (const agents of variants) {
    const bad = await call(extras, env, "PUT", "/api/agents/config", { agents });
    assert.equal(bad.response.status, 400, JSON.stringify(agents.map(a => a.role)));
  }
  assert.equal(await env.VAULT.get("agents:config"), null, "nothing persisted on failure");
});

// ---- provider health --------------------------------------------------------

test("health run: checks configured only, records history + last test, skips when fresh", async () => {
  const env = mockEnv();
  await env.VAULT.put("provider:gemini", "encrypted"); // groq stays unconfigured
  const { extras, calls } = makeExtras({
    callProvider: async (env2, id, messages, opts) => {
      calls.providerCalls.push({ id, messages, opts });
      if (id === "gemini") {
        const err = new Error("Gemini request failed: API key not valid. sk-abcdefghijklmnopqrstuv");
        err.status = 400;
        throw err;
      }
      return "OK";
    }
  });

  const result = await extras.runProviderHealth(env, {});
  assert.deepEqual(result.checked.map(c => [c.id, c.ok]),
    [["workers-ai", true], ["gemini", false]]);
  assert.equal(result.checked[1].error, "Key invalid");
  assert.deepEqual(calls.providerCalls[0].messages, [{ role: "user", content: "Reply with exactly: OK" }]);
  assert.deepEqual(calls.providerCalls[0].opts, { test: true });

  const geminiHistory = JSON.parse(await env.VAULT.get("provider:health:gemini"));
  assert.equal(geminiHistory.length, 1);
  assert.equal(geminiHistory[0].ok, false);
  assert.equal(geminiHistory[0].error.headline, "Key invalid");
  assert.ok(!JSON.stringify(geminiHistory).includes("sk-abcdefghijklmnopqrstuv"), "detail redacted");
  assert.equal(await env.VAULT.get("provider:health:groq"), null);
  const lastTest = JSON.parse(await env.VAULT.get("provider:last_test:workers-ai"));
  assert.equal(lastTest.ok, true);
  assert.ok(await env.VAULT.get("provider:health:last_run"));

  const skipped = await extras.runProviderHealth(env, {});
  assert.equal(skipped.skipped, true);
  assert.equal(calls.providerCalls.length, 2, "fresh run does not re-check");

  const forced = await extras.runProviderHealth(env, { force: true });
  assert.equal(forced.checked.length, 2);
  assert.equal(JSON.parse(await env.VAULT.get("provider:health:gemini")).length, 2);
});

test("health summary: dead-key, slow, failing, untested, not-connected", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  await env.VAULT.put("provider:gemini", "encrypted");
  await env.VAULT.put("provider:groq", "encrypted");
  const entry = (ok, headline, latencyMs = 500) => ({
    at: past(), ok, latencyMs,
    error: ok ? null : { headline, detail: "", fix: null, label: null }
  });
  // gemini: last two are auth failures -> dead-key (3 in a row total)
  await env.VAULT.put("provider:health:gemini", JSON.stringify([
    entry(true, null), entry(false, "Rate limited"),
    entry(false, "Key invalid"), entry(false, "Key rejected")
  ]));
  // groq: configured, never checked -> untested. workers-ai: slow success.
  await env.VAULT.put("provider:health:workers-ai", JSON.stringify([entry(true, null, 15000)]));
  await env.VAULT.put("provider:health:last_run", past());

  const { body } = await call(extras, env, "GET", "/api/providers/health");
  assert.equal(body.summary.gemini.state, "dead-key");
  assert.equal(body.summary.gemini.failuresInRow, 3);
  assert.ok(body.summary.gemini.lastOkAt);
  assert.equal(body.summary.groq.state, "untested");
  assert.equal(body.summary["workers-ai"].state, "slow");
  assert.equal(body.history.gemini.length, 4);
  assert.ok(body.lastRunAt);

  // One auth failure alone is failing, not dead-key; no key = not-connected.
  await env.VAULT.put("provider:health:groq", JSON.stringify([entry(false, "Key invalid")]));
  await env.VAULT.delete("provider:gemini");
  const again = await call(extras, env, "GET", "/api/providers/health");
  assert.equal(again.body.summary.groq.state, "failing");
  assert.equal(again.body.summary.gemini.state, "not-connected");
});

test("health run route forces a check", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  await env.VAULT.put("provider:health:last_run", new Date().toISOString());
  const { response, body } = await call(extras, env, "POST", "/api/providers/health/run", {});
  assert.equal(response.status, 200);
  assert.deepEqual(body.checked.map(c => c.id), ["workers-ai"]);
});

test("overviewExtras: notify, failing vs deadKeys disjoint, agent count", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  await env.VAULT.put("notify:settings", JSON.stringify({ chatId: "555123456", enabled: true }));
  const entry = (ok, headline) => ({
    at: past(), ok, latencyMs: 100,
    error: ok ? null : { headline, detail: "", fix: null, label: null }
  });
  await env.VAULT.put("provider:health:gemini", JSON.stringify([
    entry(false, "Key invalid"), entry(false, "No key saved")
  ]));
  await env.VAULT.put("provider:health:groq", JSON.stringify([entry(false, "Rate limited")]));
  await env.VAULT.put("provider:health:workers-ai", JSON.stringify([entry(true, null)]));
  await env.VAULT.put("provider:health:last_run", past());

  const overview = await extras.overviewExtras(env);
  assert.deepEqual(overview.notify, { configured: true, enabled: true });
  assert.deepEqual(overview.health.deadKeys, ["gemini"]);
  assert.deepEqual(overview.health.failing, ["groq"]);
  assert.ok(overview.health.lastRunAt);
  assert.equal(overview.agents.count, 5);
});

// ---- routing ----------------------------------------------------------------

test("unknown paths return null; known path with wrong method is 405", async () => {
  const env = mockEnv();
  const { extras } = makeExtras();
  assert.equal((await call(extras, env, "GET", "/api/overview")).response, null);
  assert.equal((await call(extras, env, "POST", "/api/agents/run", {})).response, null);
  assert.equal((await call(extras, env, "DELETE", "/api/notify/settings")).response.status, 405);
  assert.equal((await call(extras, env, "GET", "/api/backup/import")).response.status, 405);
});
