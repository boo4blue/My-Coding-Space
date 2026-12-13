import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createHubWave2, maskHint, isRotatable, quotaView,
  summarizeUsage, latencySeries, leaderboardRows,
  nextDailyReset, nextMonthlyReset
} from "./hub-wave2.mjs";
import { PROVIDERS, getProvider } from "./provider-registry.mjs";

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" }
});

function mockEnv() {
  const store = new Map();
  return {
    store,
    VAULT: {
      async get(k) { return store.has(k) ? store.get(k) : null; },
      async put(k, v) { store.set(k, String(v)); },
      async delete(k) { store.delete(k); },
      async list({ prefix }) {
        return {
          keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })),
          list_complete: true
        };
      }
    }
  };
}

// Fake seal: proves plumbing without pretending to be AES (real crypto is
// in the main worker and exercised live). Value is reversed, never plain.
const encryptValue = async (env, value) => ({ iv: "iv", data: [...value].reverse().join("") });
const decryptValue = async (env, item) => [...item.data].reverse().join("");

function makeWave2() {
  return createHubWave2({
    json, PROVIDERS, getProvider,
    recordActivity: async () => {},
    encryptValue, decryptValue,
    plainError: (label, e) => ({ headline: "Failed", detail: String(e?.message || e), fix: null, label })
  });
}

async function call(wave2, env, method, path, body) {
  const request = new Request("https://hub.test" + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const res = await wave2.handle(request, env, new URL(request.url));
  return { status: res.status, data: await res.json() };
}

test("maskHint shows only last 4, isRotatable covers auth+429 only", () => {
  assert.equal(maskHint("sk-abcdefgh1234"), "…1234");
  assert.equal(maskHint("ab"), "…");
  assert.equal(isRotatable(429), true);
  assert.equal(isRotatable(401), true);
  assert.equal(isRotatable(403), true);
  assert.equal(isRotatable(500), false);
  assert.equal(isRotatable(402), false);
  assert.equal(isRotatable(0), false);
});

test("quotaView never invents a pct for unknown or unmeasurable limits", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const unknown = quotaView(getProvider("gemini"), 500, now);
  assert.equal(unknown.pct, null);
  assert.equal(unknown.known, "unknown");
  const neurons = quotaView(getProvider("workers-ai"), 500, now);
  assert.equal(neurons.pct, null); // neurons not measurable from requests
  assert.equal(neurons.resetAt, "2026-12-14T00:00:00.000Z");
  const or = quotaView(getProvider("openrouter"), 45, now);
  assert.equal(or.pct, 90);
  assert.match(or.warning, /Close to/);
  const over = quotaView(getProvider("openrouter"), 60, now);
  assert.equal(over.pct, 100);
  assert.match(over.warning, /over the recorded limit/);
  assert.equal(nextDailyReset(now), "2026-12-14T00:00:00.000Z");
  assert.equal(nextMonthlyReset(now), "2026-01-01T00:00:00.000Z".replace("2026-01", "2027-01"));
});

test("summarizeUsage windows, tokens only when reported", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const entries = [
    { at: "2026-12-13T08:00:00Z", provider: "groq", ok: true, latencyMs: 500, kind: "call", usageReported: true, tokensIn: 100, tokensOut: 50, tokensTotal: 150 },
    { at: "2026-12-13T09:00:00Z", provider: "groq", ok: false, latencyMs: 200, kind: "test", usageReported: false },
    { at: "2026-12-01T09:00:00Z", provider: "groq", ok: true, latencyMs: 700, kind: "call", usageReported: false },
    { at: "2026-11-20T09:00:00Z", provider: "groq", ok: true, latencyMs: 700, kind: "call", usageReported: false }
  ];
  const { rows, trackingSince, recordedCalls } = summarizeUsage(entries, PROVIDERS, now);
  const groq = rows.find(r => r.id === "groq");
  assert.equal(groq.today.requests, 2);
  assert.equal(groq.today.tests, 1);
  assert.equal(groq.month.requests, 3);
  assert.equal(groq.month.tokensTotal, 150);
  assert.equal(groq.month.callsWithUsage, 1);
  assert.equal(trackingSince, "2026-11-20T09:00:00Z");
  assert.equal(recordedCalls, 4);
  const cohere = rows.find(r => r.id === "cohere");
  assert.equal(cohere.quota.limit, 1000);
  assert.equal(cohere.quota.pct, 0);
});

test("recordUsage persists and /api/usage serves the meter", async () => {
  const env = mockEnv();
  const wave2 = makeWave2();
  await wave2.recordUsage(env, { provider: "pollinations", ok: true, latencyMs: 900, kind: "call", usageReported: true, tokensIn: 10, tokensOut: 5, tokensTotal: 15 });
  await wave2.recordUsage(env, { provider: "groq", ok: false, latencyMs: 100, kind: "test", errorHeadline: "Rate limited" });
  const { status, data } = await call(wave2, env, "GET", "/api/usage");
  assert.equal(status, 200);
  const pol = data.rows.find(r => r.id === "pollinations");
  assert.equal(pol.today.requests, 1);
  assert.equal(pol.month.tokensTotal, 15);
  assert.equal(pol.requiresKey, false);
  const mistral = data.rows.find(r => r.id === "mistral");
  assert.equal(mistral.today.requests, 0);
});

test("key rotation: add/list masked, legacy migration, delete, cap, no secret leaks", async () => {
  const env = mockEnv();
  const wave2 = makeWave2();
  // legacy single key present (pre-Wave-2 shape)
  env.store.set("provider:groq", JSON.stringify({ iv: "iv", data: [..."legacy-key-9999"].reverse().join("") }));
  let view = await call(wave2, env, "GET", "/api/keys");
  let groq = view.data.providers.find(p => p.id === "groq");
  assert.equal(groq.configured, true);
  assert.equal(groq.keys.length, 1);
  assert.equal(groq.keys[0].hint, "…"); // legacy hint unknown, not invented

  const added = await call(wave2, env, "POST", "/api/keys",
    { provider: "groq", apiKey: "gsk_backupkey-abcd", label: "backup" });
  assert.equal(added.status, 201);
  assert.equal(added.data.keys.length, 2);
  assert.equal(added.data.keys[1].hint, "…abcd");
  assert.equal(added.data.keys[1].label, "backup");
  assert.ok(!JSON.stringify(added.data).includes("gsk_backupkey"));
  assert.ok(!env.store.get("provider:keys:groq").includes("gsk_backupkey-abcd"));
  // legacy mirror still points at first key for old configured-checks
  assert.ok(env.store.get("provider:groq"));

  const forCall = await wave2.getKeysForCall(env, "groq");
  assert.deepEqual(forCall.map(k => k.value), ["legacy-key-9999", "gsk_backupkey-abcd"]);

  await wave2.markKeyResult(env, "groq", forCall[0].id, false, "Rate limited");
  await wave2.markKeyResult(env, "groq", forCall[1].id, true, null);
  view = await call(wave2, env, "GET", "/api/keys");
  groq = view.data.providers.find(p => p.id === "groq");
  assert.equal(groq.keys[0].health.failCount, 1);
  assert.equal(groq.keys[0].health.lastError, "Rate limited");
  assert.equal(groq.keys[1].health.okCount, 1);

  const removed = await call(wave2, env, "DELETE",
    "/api/keys?provider=groq&id=" + added.data.keys[1].id);
  assert.equal(removed.data.keys.length, 1);

  // needs-key provider with no keys is labeled, never faked connected
  const mistral = view.data.providers.find(p => p.id === "mistral");
  assert.equal(mistral.configured, false);
  assert.deepEqual(mistral.keys, []);
  // keyless providers do not appear in the key list at all
  assert.equal(view.data.providers.some(p => p.id === "pollinations"), false);

  // validation + cap
  assert.equal((await call(wave2, env, "POST", "/api/keys", { provider: "pollinations", apiKey: "whatever-1234" })).status, 400);
  assert.equal((await call(wave2, env, "POST", "/api/keys", { provider: "groq", apiKey: "short" })).status, 400);
  for (let i = 0; i < 4; i++) {
    await call(wave2, env, "POST", "/api/keys", { provider: "groq", apiKey: "gsk_extra-" + i + "wxyz" });
  }
  const capped = await call(wave2, env, "POST", "/api/keys", { provider: "groq", apiKey: "gsk_onetoomany-zzzz" });
  assert.equal(capped.status, 409);
});

test("setPrimaryKey replaces list, removeAllKeys clears mirror too", async () => {
  const env = mockEnv();
  const wave2 = makeWave2();
  await wave2.addKey(env, "cohere", "cohere-key-one-1111", "one");
  await wave2.addKey(env, "cohere", "cohere-key-two-2222", "two");
  await wave2.setPrimaryKey(env, "cohere", "cohere-fresh-3333");
  const keys = await wave2.getKeysForCall(env, "cohere");
  assert.deepEqual(keys.map(k => k.value), ["cohere-fresh-3333"]);
  await wave2.removeAllKeys(env, "cohere");
  assert.equal(env.store.has("provider:cohere"), false);
  assert.equal(env.store.get("provider:keys:cohere"), "[]"); // tombstone vs KV lag
  assert.deepEqual(await wave2.getKeysForCall(env, "cohere"), []);
});

test("latencySeries merges health + real calls, excludes tests, p50 honest", () => {
  const health = { groq: [
    { at: "2026-12-13T07:00:00Z", ok: true, latencyMs: 400 },
    { at: "2026-12-13T08:00:00Z", ok: false, latencyMs: 30000 }
  ] };
  const entries = [
    { at: "2026-12-13T09:00:00Z", provider: "groq", ok: true, latencyMs: 600, kind: "call" },
    { at: "2026-12-13T09:05:00Z", provider: "groq", ok: true, latencyMs: 9999, kind: "test" }
  ];
  const series = latencySeries(health, entries, PROVIDERS);
  const groq = series.find(s => s.id === "groq");
  assert.equal(groq.samples, 3);
  assert.equal(groq.p50Ms, 600);
  assert.equal(groq.fastestMs, 400);
  const empty = series.find(s => s.id === "mistral");
  assert.equal(empty.samples, 0);
  assert.equal(empty.p50Ms, null);
});

test("leaderboard ranks from real data, unranked without data, small-sample labeled", () => {
  const entries = [];
  for (let i = 0; i < 12; i++) {
    entries.push({ at: "2026-12-13T0" + (i % 10) + ":00:00Z", provider: "groq", ok: i !== 0, latencyMs: 500, kind: "call" });
  }
  entries.push({ at: "2026-12-13T10:00:00Z", provider: "gemini", ok: true, latencyMs: 9000, kind: "call" });
  const rows = leaderboardRows({
    entries, healthByProvider: {}, tally: { groq: 3 },
    routerLog: [{ used: "groq" }, { used: "groq" }, { used: null }],
    providers: PROVIDERS
  });
  assert.equal(rows[0].id, "groq");
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[0].votes, 3);
  assert.equal(rows[0].routerPicks, 2);
  assert.equal(rows[0].smallSample, false);
  const gemini = rows.find(r => r.id === "gemini");
  assert.equal(gemini.smallSample, true);
  assert.match(gemini.sampleNote, /Small sample/);
  const mistral = rows.find(r => r.id === "mistral");
  assert.equal(mistral.ranked, false);
  assert.equal(mistral.score, null);
  assert.equal(mistral.rank, null);
});

test("/api/latency and /api/leaderboard serve merged real records", async () => {
  const env = mockEnv();
  const wave2 = makeWave2();
  env.store.set("provider:health:workers-ai", JSON.stringify([
    { at: new Date().toISOString(), ok: true, latencyMs: 800 }
  ]));
  env.store.set("compare:tally", JSON.stringify({ "workers-ai": 2 }));
  await wave2.recordUsage(env, { provider: "workers-ai", ok: true, latencyMs: 700, kind: "call" });
  const lat = await call(wave2, env, "GET", "/api/latency");
  assert.equal(lat.status, 200);
  assert.equal(lat.data.series.find(s => s.id === "workers-ai").samples, 2);
  const board = await call(wave2, env, "GET", "/api/leaderboard");
  assert.equal(board.status, 200);
  const top = board.data.rows[0];
  assert.equal(top.id, "workers-ai");
  assert.equal(top.votes, 2);
  assert.match(board.data.scoring, /success rate/);
});

test("unknown wave2 route returns null so other handlers still run", async () => {
  const env = mockEnv();
  const wave2 = makeWave2();
  const request = new Request("https://hub.test/api/overview");
  assert.equal(await wave2.handle(request, env, new URL(request.url)), null);
});

test("v1.14.0 worker wires wave2 routes, UI cards, zero password fields", async () => {
  const src = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  assert.match(src, /version:"1\.14\.0"/);
  assert.match(src, /createHubWave2/);
  assert.match(src, /hubWave2\.handle\(request,env,url\)/);
  assert.match(src, /isRotatable\(Number\(error\?\.status/);
  assert.match(src, /recordUsage/);
  for (const id of ["costList", "costNote", "latencyChart", "latencyProvider",
    "leaderList", "keysList", "keysProvider", "keysInput", "keysAdd"]) {
    assert.ok(src.includes('id="' + id + '"'), id);
  }
  assert.equal(src.includes('type="password"'), false);
  assert.ok(!src.includes("sambanova") && !src.includes("SambaNova"));
});
