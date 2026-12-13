import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import {
  createHubWave3, BUILTIN_TEMPLATES, parseHm, inQuietWindow, isQuietAt,
  localParts, assertPublicHttpsUrl, parseFeed, parseIcs, zonedTimeToUtc,
  textToNotionBlocks, encryptPushPayload, vapidJwt, b64url, fromB64url,
  SERVICE_WORKER_JS
} from "./hub-wave3.mjs";
import { getProvider } from "./provider-registry.mjs";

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
        return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })) };
      }
    }
  };
}

// Fake seal (reversed), same convention as wave2 tests: plumbing proof,
// real AES lives in the worker and is exercised live.
const encryptValue = async (env, value) => ({ iv: "iv", data: [...value].reverse().join("") });
const decryptValue = async (env, item) => [...item.data].reverse().join("");

function makeWave3(overrides = {}) {
  const state = {
    jobs: [
      { id: "11111111-1111-4111-8111-111111111111", name: "Job A", cron: "0 13 * * *", enabled: true, lastRunAt: null, lastStatus: null },
      { id: "22222222-2222-4222-8222-222222222222", name: "Job B", cron: "0 14 * * *", enabled: true, lastRunAt: null, lastStatus: null }
    ],
    runs: [], telegram: [], modelCalls: []
  };
  const deps = {
    json, getProvider,
    recordActivity: async () => {},
    encryptValue, decryptValue,
    createScheduledJob: async (env, input) => {
      const job = { id: "33333333-3333-4333-8333-333333333333", enabled: true, ...input };
      state.jobs.push(job);
      return job;
    },
    listJobs: async () => state.jobs,
    runJob: async (env, jobId, trigger, extraInput) => {
      state.runs.push({ jobId, trigger, extraInput });
      const job = state.jobs.find(j => j.id === jobId);
      return { ok: true, record: { ok: true, output: "output of " + (job?.name || jobId), finishedAt: new Date().toISOString() } };
    },
    callModel: async (env, provider, messages) => {
      state.modelCalls.push(messages);
      return { provider: "workers-ai", result: "Summary from model." };
    },
    notifyTelegram: async (env, text) => { state.telegram.push(text); return true; },
    integrationStatus: async () => ({
      github: { configured: true }, notion: { configured: true }, forge3d: { configured: false }
    }),
    github: {
      listRepositories: async () => ({ repositories: [{ fullName: "boo4blue/My-Coding-Space" }] }),
      listCommits: async () => ({ commits: [{ sha: "abc1234def", message: "fix thing", author: "boo4blue", at: "2026-12-13T00:00:00Z" }] }),
      listPullRequests: async () => ({ pullRequests: [{ number: 7, title: "Add feature", author: "boo4blue" }] }),
      listIssues: async () => ({ issues: [] })
    },
    notion: {
      searchPages: async () => ({ pages: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Home" }] }),
      appendBlocks: async (env, pageId, blocks) => ({ appended: blocks.length }),
      createChildPage: async (env, parentId, title) => ({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", url: "https://notion.so/x", title })
    },
    listActivity: async () => [{ at: "2026-12-13T10:00:00Z", title: "Job A finished" }],
    usageSummary: async () => ({ rows: [{ id: "groq", label: "Groq", today: { requests: 3, ok: 3, failed: 0 } }] }),
    ...overrides
  };
  return { wave3: createHubWave3(deps), state, deps };
}

async function call(wave3, env, method, path, body, headers) {
  const request = new Request("https://hub.test" + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(headers || {}) },
    body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body))
  });
  const res = await wave3.handle(request, env, new URL(request.url));
  return { status: res.status, data: await res.json() };
}

// ---- quiet hours pure logic ------------------------------------------------

test("quiet window wraps midnight; start==end never quiet", () => {
  assert.equal(parseHm("22:00"), 1320);
  assert.equal(parseHm("7:05"), 425);
  assert.equal(parseHm("24:00"), null);
  assert.equal(inQuietWindow(23 * 60, 1320, 420), true);
  assert.equal(inQuietWindow(3 * 60, 1320, 420), true);
  assert.equal(inQuietWindow(12 * 60, 1320, 420), false);
  assert.equal(inQuietWindow(420, 1320, 420), false);
  assert.equal(inQuietWindow(600, 600, 600), false);
  assert.equal(inQuietWindow(800, 720, 780), false);
  assert.equal(inQuietWindow(750, 720, 780), true);
});

test("isQuietAt uses America/Chicago wall time incl DST", () => {
  const settings = { enabled: true, start: "22:00", end: "07:00", tz: "America/Chicago" };
  // 2026-12-13T05:00Z = 23:00 CST previous day -> quiet
  assert.equal(isQuietAt(new Date("2026-12-13T05:00:00Z"), settings), true);
  // 2026-12-13T18:00Z = 12:00 CST -> not quiet
  assert.equal(isQuietAt(new Date("2026-12-13T18:00:00Z"), settings), false);
  // summer: 2026-07-01T04:30Z = 23:30 CDT -> quiet
  assert.equal(isQuietAt(new Date("2026-07-01T04:30:00Z"), settings), true);
  assert.equal(isQuietAt(new Date("2026-12-13T05:00:00Z"), { ...settings, enabled: false }), false);
  assert.equal(localParts(new Date("2026-12-13T18:00:00Z"), "America/Chicago").dateKey, "2026-12-13");
});

test("notify queues during quiet hours and flush delivers the bundle", async () => {
  const env = mockEnv();
  const { wave3, state } = makeWave3();
  // Force quiet all day: 00:00-23:59 window via settings write through API
  let r = await call(wave3, env, "POST", "/api/quiet",
    { enabled: true, start: "00:00", end: "23:59", tz: "UTC" });
  assert.equal(r.status, 200);
  const held = await wave3.notify(env, "Job finished overnight");
  assert.equal(held.queued, true);
  assert.equal(state.telegram.length, 0);
  r = await call(wave3, env, "GET", "/api/quiet");
  assert.equal(r.data.queued, 1);
  // Morning: disable quiet, tick flushes
  await call(wave3, env, "POST", "/api/quiet", { enabled: false });
  const flushed = await wave3.flushQueue(env, false);
  assert.equal(flushed.flushed, 1);
  assert.match(state.telegram[0], /Morning bundle/);
  assert.match(state.telegram[0], /Job finished overnight/);
  r = await call(wave3, env, "GET", "/api/quiet");
  assert.equal(r.data.queued, 0);
});

// ---- templates ---------------------------------------------------------------

test("builtin templates are valid one-tap recipes", async () => {
  assert.ok(BUILTIN_TEMPLATES.length >= 6);
  const env = mockEnv();
  const { wave3, state } = makeWave3();
  const r = await call(wave3, env, "GET", "/api/templates");
  assert.equal(r.data.builtins.length, BUILTIN_TEMPLATES.length);
  const created = await call(wave3, env, "POST", "/api/templates/morning-brief/create");
  assert.equal(created.status, 201);
  assert.equal(created.data.job.name, "Morning brief");
  assert.equal(state.jobs.length, 3);
  const again = await call(wave3, env, "POST", "/api/templates/morning-brief/create");
  assert.equal(again.status, 409);
  const custom = await call(wave3, env, "POST", "/api/templates",
    { name: "Mine", prompt: "Do the thing", cron: "0 9 * * 1", provider: "auto" });
  assert.equal(custom.status, 201);
  const del = await call(wave3, env, "DELETE", "/api/templates/" + custom.data.template.id);
  assert.equal(del.status, 200);
  const delBuiltin = await call(wave3, env, "DELETE", "/api/templates/morning-brief");
  assert.equal(delBuiltin.status, 404);
});

// ---- chains --------------------------------------------------------------------

test("chain runs steps in order passing output forward; trigger + loop guard", async () => {
  const env = mockEnv();
  const { wave3, state } = makeWave3();
  const [a, b] = state.jobs;
  const created = await call(wave3, env, "POST", "/api/chains",
    { name: "A then B", steps: [b.id], triggerJobId: a.id });
  assert.equal(created.status, 201);
  const chainId = created.data.chain.id;
  const loop = await call(wave3, env, "POST", "/api/chains",
    { name: "Loop", steps: [a.id], triggerJobId: a.id });
  assert.equal(loop.status, 400);
  const frequent = await call(wave3, env, "POST", "/api/chains",
    { name: "Too often", steps: [a.id, b.id], cron: "0 * * * *" });
  assert.equal(frequent.status, 400);
  // Trigger: Job A finishes -> chain runs Job B with A's output
  await wave3.onJobFinished(env, a, { ok: true, output: "A says hi" }, "scheduled");
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].jobId, b.id);
  assert.equal(state.runs[0].extraInput, "A says hi");
  // Manual two-step chain: output of step 1 feeds step 2
  const two = await call(wave3, env, "POST", "/api/chains",
    { name: "Both", steps: [a.id, b.id] });
  const run = await call(wave3, env, "POST", "/api/chains/" + two.data.chain.id + "/run");
  assert.equal(run.status, 200);
  assert.equal(run.data.run.ok, true);
  assert.equal(state.runs.at(-1).extraInput, "output of Job A");
  assert.ok(chainId);
});

// ---- webhooks ---------------------------------------------------------------------

test("webhook secret shown once, header + GitHub HMAC verified, rate limited", async () => {
  const env = mockEnv();
  const { wave3, state } = makeWave3();
  await call(wave3, env, "POST", "/api/quiet", { enabled: false });
  const created = await call(wave3, env, "POST", "/api/webhooks",
    { name: "push hook", jobId: state.jobs[0].id });
  assert.equal(created.status, 201);
  const { webhook, secret } = created.data;
  assert.ok(secret.length >= 32);
  const list = await call(wave3, env, "GET", "/api/webhooks");
  assert.equal(JSON.stringify(list.data).includes(secret), false);
  assert.equal(env.store.get("w3:webhooks").includes(secret), false);

  const fire = async (headers, body) => {
    const request = new Request("https://hub.test/hooks/" + webhook.id, {
      method: "POST", headers, body
    });
    const res = await wave3.handlePublic(request, env, new URL(request.url), null);
    return { status: res.status, data: await res.json() };
  };
  const bad = await fire({ "x-hub-secret": "wrong" }, "{}");
  assert.equal(bad.status, 401);
  const payload = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "boo4blue/My-Coding-Space" }, commits: [{ message: "ship it" }] });
  const ok = await fire({ "x-hub-secret": secret, "x-github-event": "push" }, payload);
  assert.equal(ok.status, 200);
  assert.equal(state.runs.length, 1);
  assert.match(state.runs[0].extraInput, /ship it/);
  // Immediate second hit is rate limited
  const limited = await fire({ "x-hub-secret": secret }, payload);
  assert.equal(limited.status, 429);
  // GitHub HMAC path on a fresh webhook
  const second = await call(wave3, env, "POST", "/api/webhooks", { name: "gh", jobId: null });
  const sig = "sha256=" + createHmac("sha256", second.data.secret).update(payload).digest("hex");
  const request = new Request("https://hub.test/hooks/" + second.data.webhook.id, {
    method: "POST",
    headers: { "x-hub-signature-256": sig, "x-github-event": "ping" },
    body: payload
  });
  const res = await wave3.handlePublic(request, env, new URL(request.url), null);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).pong, true);
  const badSig = new Request("https://hub.test/hooks/" + second.data.webhook.id, {
    method: "POST",
    headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64), "x-github-event": "push" },
    body: payload
  });
  const res2 = await wave3.handlePublic(badSig, env, new URL(badSig.url), null);
  assert.equal(res2.status, 401);
});

// ---- repo + RSS watch ----------------------------------------------------------------

test("repo watch: baseline first, then only new items summarized + notified", async () => {
  const env = mockEnv();
  let commits = [{ sha: "aaa111", message: "first", author: "boo", at: "2026-12-13T00:00:00Z" }];
  const { wave3, state } = makeWave3({
    github: {
      listRepositories: async () => ({ repositories: [] }),
      listCommits: async () => ({ commits }),
      listPullRequests: async () => ({ pullRequests: [] }),
      listIssues: async () => ({ issues: [] })
    }
  });
  await call(wave3, env, "POST", "/api/quiet", { enabled: false });
  const added = await call(wave3, env, "POST", "/api/repo-watch",
    { owner: "boo4blue", repo: "My-Coding-Space", intervalMin: 60 });
  assert.equal(added.status, 201);
  assert.match(added.data.watch.lastSummary, /Baseline/);
  assert.equal(state.telegram.length, 0);
  const id = added.data.watch.id;
  const noNew = await call(wave3, env, "POST", "/api/repo-watch/" + id + "/check");
  assert.equal(noNew.data.fresh, 0);
  commits = [{ sha: "bbb222", message: "second", author: "boo", at: "2026-12-13T01:00:00Z" }, ...commits];
  const fresh = await call(wave3, env, "POST", "/api/repo-watch/" + id + "/check");
  assert.equal(fresh.data.fresh, 1);
  assert.equal(fresh.data.watch.lastSummary, "Summary from model.");
  assert.equal(state.telegram.length, 1);
  assert.match(state.modelCalls[0][1].content, /second/);
});

const RSS_XML = `<?xml version="1.0"?><rss version="2.0"><channel>
<title>Example Feed</title>
<item><title>Post One</title><link>https://example.com/1</link><guid>g1</guid><description>First &amp; best</description></item>
<item><title>Post Two</title><link>https://example.com/2</link><guid>g2</guid><description>Second</description></item>
</channel></rss>`;

test("parseFeed handles RSS + Atom; rss watch baselines then summarizes new", async () => {
  const parsed = parseFeed(RSS_XML);
  assert.equal(parsed.title, "Example Feed");
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].summary, "First & best");
  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title>
    <entry><title>Entry</title><link href="https://example.com/a"/><id>e1</id><summary>Hi</summary></entry></feed>`);
  assert.equal(atom.items[0].link, "https://example.com/a");
  assert.throws(() => parseFeed("<html>nope</html>"), /RSS or Atom/);

  const env = mockEnv();
  let xml = RSS_XML;
  const { wave3, state } = makeWave3({
    fetchImpl: async () => new Response(xml, { status: 200 })
  });
  await call(wave3, env, "POST", "/api/quiet", { enabled: false });
  const added = await call(wave3, env, "POST", "/api/rss-watch",
    { url: "https://example.com/feed.xml", intervalMin: 60 });
  assert.equal(added.status, 201);
  assert.match(added.data.feed.lastSummary, /Baseline/);
  xml = RSS_XML.replace("</channel>",
    "<item><title>Post Three</title><link>https://example.com/3</link><guid>g3</guid></item></channel>");
  const check = await call(wave3, env, "POST", "/api/rss-watch/" + added.data.feed.id + "/check");
  assert.equal(check.data.fresh, 1);
  assert.equal(state.telegram.length, 1);
  const ssrf = await call(wave3, env, "POST", "/api/rss-watch", { url: "https://127.0.0.1/feed" });
  assert.equal(ssrf.status, 400);
  assert.throws(() => assertPublicHttpsUrl("http://example.com/feed"), /https/);
  assert.throws(() => assertPublicHttpsUrl("https://192.168.1.1/feed"), /Private/);
});

// ---- Notion sync -----------------------------------------------------------------------

test("notion blocks chunk safely; dry-run writes nothing; real append works", async () => {
  const blocks = textToNotionBlocks("Title", "x".repeat(5000));
  assert.ok(blocks.length >= 4);
  for (const b of blocks) {
    assert.ok(b[b.type].rich_text[0].text.content.length <= 1900);
  }
  const env = mockEnv();
  let appended = 0;
  const { wave3 } = makeWave3({
    notion: {
      searchPages: async () => ({ pages: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Home" }] }),
      appendBlocks: async (e, pageId, blks) => { appended += blks.length; return { appended: blks.length }; },
      createChildPage: async () => ({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", url: null, title: "Agent Hub sync" })
    }
  });
  const noPage = await call(wave3, env, "POST", "/api/notion-sync/run",
    { source: "digest", dryRun: true });
  assert.equal(noPage.status, 409);
  await call(wave3, env, "POST", "/api/notion-sync",
    { pageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", pageTitle: "Home", enabled: true });
  const dry = await call(wave3, env, "POST", "/api/notion-sync/run",
    { source: "digest", dryRun: true });
  assert.equal(dry.data.dryRun, true);
  assert.equal(appended, 0);
  const real = await call(wave3, env, "POST", "/api/notion-sync/run", { source: "digest" });
  assert.equal(real.data.dryRun, false);
  assert.ok(appended > 0);
});

// ---- calendar -----------------------------------------------------------------------------

const ICS = [
  "BEGIN:VCALENDAR", "VERSION:2.0",
  "BEGIN:VEVENT", "UID:1", "SUMMARY:Dentist",
  "DTSTART;TZID=America/Chicago:20261214T090000",
  "DTEND;TZID=America/Chicago:20261214T100000", "LOCATION:Clinic", "END:VEVENT",
  "BEGIN:VEVENT", "UID:2", "SUMMARY:Standup",
  "DTSTART:20261214T150000Z", "DTEND:20261214T153000Z",
  "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4", "END:VEVENT",
  "BEGIN:VEVENT", "UID:3", "SUMMARY:Old event",
  "DTSTART:20260101T150000Z", "END:VEVENT",
  "BEGIN:VEVENT", "UID:4", "SUMMARY:Holiday", "DTSTART;VALUE=DATE:20261225", "END:VEVENT",
  "END:VCALENDAR"
].join("\r\n");

test("parseIcs: TZID, UTC, weekly BYDAY recurrence, all-day, window filter", () => {
  const events = parseIcs(ICS, new Date("2026-12-13T12:00:00Z"), 14);
  const titles = events.map(e => e.title);
  assert.ok(titles.includes("Dentist"));
  assert.ok(titles.includes("Holiday"));
  assert.equal(titles.includes("Old event"), false);
  const dentist = events.find(e => e.title === "Dentist");
  assert.equal(dentist.start, "2026-12-14T15:00:00.000Z"); // 9am CST
  const standups = events.filter(e => e.title === "Standup");
  assert.equal(standups.length, 4);
  assert.equal(zonedTimeToUtc(2026, 7, 1, 9, 0, 0, "America/Chicago").toISOString(),
    "2026-07-01T14:00:00.000Z"); // CDT
});

test("calendar needs-connect is honest; connected ICS feeds agent answers", async () => {
  const env = mockEnv();
  const { wave3, state } = makeWave3({
    fetchImpl: async () => new Response(ICS, { status: 200 })
  });
  let r = await call(wave3, env, "GET", "/api/calendar/events");
  assert.equal(r.data.connected, false);
  assert.equal(r.data.events.length, 0);
  const askEarly = await call(wave3, env, "POST", "/api/calendar/ask",
    { question: "What is tomorrow?" });
  assert.equal(askEarly.status, 409);
  r = await call(wave3, env, "POST", "/api/calendar",
    { icsUrl: "https://calendar.example.com/private/basic.ics" });
  assert.equal(r.status, 200);
  assert.equal(r.data.connected, true);
  assert.equal(env.store.get("w3:calendar").includes("calendar.example.com"), false);
  r = await call(wave3, env, "GET", "/api/calendar/events?days=14");
  assert.equal(r.data.connected, true);
  const ask = await call(wave3, env, "POST", "/api/calendar/ask",
    { question: "When is the dentist?" });
  assert.equal(ask.status, 200);
  assert.match(state.modelCalls.at(-1)[1].content, /Dentist/);
});

// ---- digest ---------------------------------------------------------------------------------

test("digest preview builds from real hub data; email needs-connect is honest", async () => {
  const env = mockEnv();
  const { wave3, state } = makeWave3();
  await call(wave3, env, "POST", "/api/quiet", { enabled: false });
  const preview = await call(wave3, env, "GET", "/api/digest/preview");
  assert.match(preview.data.text, /Scheduled jobs/);
  assert.match(preview.data.text, /Job A/);
  assert.match(preview.data.text, /Groq: 3 request/);
  assert.match(preview.data.text, /Calendar/);
  assert.equal(preview.data.settings.emailConnected, false);
  // Email channel on but no key: not faked as sent
  await call(wave3, env, "POST", "/api/digest",
    { enabled: true, channels: { telegram: false, email: true }, emailTo: "blaze@example.com" });
  let sent = await call(wave3, env, "POST", "/api/digest/send");
  assert.equal(sent.data.sent, false);
  assert.deepEqual(sent.data.results.needsConnect, ["email"]);
  // Telegram channel delivers
  await call(wave3, env, "POST", "/api/digest",
    { channels: { telegram: true, email: false } });
  sent = await call(wave3, env, "POST", "/api/digest/send");
  assert.equal(sent.data.sent, true);
  assert.match(state.telegram.at(-1), /Agent Hub digest/);
});

// ---- push --------------------------------------------------------------------------------------

test("push payload encrypts/decrypts round-trip (RFC 8291) and VAPID JWT verifies", async () => {
  // Receiver (browser) side
  const uaPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", uaPair.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const subscription = { keys: { p256dh: b64url(uaPublic), auth: b64url(authSecret) } };
  const body = await encryptPushPayload(subscription, JSON.stringify({ title: "Hi", body: "there" }));
  const salt = body.slice(0, 16);
  const asPublic = body.slice(21, 86);
  const cipher = body.slice(86);
  const asKey = await crypto.subtle.importKey("raw", asPublic,
    { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: asKey }, uaPair.privateKey, 256));
  const hkdf = async (saltIn, ikm, info, len) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: saltIn, info },
    await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), len * 8));
  const info = new Uint8Array([
    ...new TextEncoder().encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(authSecret, ecdh, info, 32);
  const cek = await hkdf(salt, ikm, new TextEncoder().encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce }, aesKey, cipher));
  assert.equal(plain.at(-1), 2);
  assert.equal(JSON.parse(new TextDecoder().decode(plain.slice(0, -1))).title, "Hi");

  // VAPID JWT: ES256 signature verifies against the public key
  const vapidPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", vapidPair.privateKey);
  const jwt = await vapidJwt("https://push.example.com/send/abc", privateJwk);
  const [h, p, s] = jwt.split(".");
  const payload = JSON.parse(new TextDecoder().decode(fromB64url(p)));
  assert.equal(payload.aud, "https://push.example.com");
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, vapidPair.publicKey,
    fromB64url(s), new TextEncoder().encode(h + "." + p));
  assert.equal(valid, true);
  assert.match(SERVICE_WORKER_JS, /showNotification/);
});

test("push subscribe/test honest with zero devices; send prunes gone subs", async () => {
  const env = mockEnv();
  const { wave3 } = makeWave3({
    fetchImpl: async () => new Response(null, { status: 410 })
  });
  let r = await call(wave3, env, "GET", "/api/push/status");
  assert.ok(r.data.vapidPublicKey.length > 40);
  assert.equal(r.data.subscriptions, 0);
  r = await call(wave3, env, "POST", "/api/push/test");
  assert.equal(r.data.sent, 0);
  assert.match(r.data.note, /No device subscribed/);
  const uaPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", uaPair.publicKey));
  r = await call(wave3, env, "POST", "/api/push/subscribe", {
    subscription: {
      endpoint: "https://push.example.com/send/xyz",
      keys: { p256dh: b64url(uaPublic), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) }
    },
    label: "Test phone"
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.subscriptions, 1);
  r = await call(wave3, env, "POST", "/api/push/test");
  assert.equal(r.data.failed, 1);
  r = await call(wave3, env, "GET", "/api/push/status");
  assert.equal(r.data.subscriptions, 0); // 410 pruned
});

// ---- tick + wiring --------------------------------------------------------------------------------

test("tick runs due repo/rss checks and scheduled digest once", async () => {
  const env = mockEnv();
  const { wave3, state } = makeWave3({
    fetchImpl: async () => new Response(RSS_XML, { status: 200 })
  });
  await call(wave3, env, "POST", "/api/quiet", { enabled: false });
  await call(wave3, env, "POST", "/api/rss-watch",
    { url: "https://example.com/feed.xml", intervalMin: 30 });
  const nowUtc = new Date();
  const hhmm = String(nowUtc.getUTCHours()).padStart(2, "0") + ":" +
    String(nowUtc.getUTCMinutes()).padStart(2, "0");
  await call(wave3, env, "POST", "/api/digest",
    { enabled: true, time: hhmm, tz: "UTC", channels: { telegram: true, email: false } });
  await wave3.tick(env, Date.now());
  assert.ok(state.telegram.some(t => t.includes("Agent Hub digest")));
  const count = state.telegram.length;
  await wave3.tick(env, Date.now());
  assert.equal(state.telegram.length, count); // digest not resent same day
});

test("wave3 overview aggregates all ten features without secrets", async () => {
  const env = mockEnv();
  const { wave3 } = makeWave3();
  const created = await call(wave3, env, "POST", "/api/webhooks", { name: "h", jobId: null });
  const r = await call(wave3, env, "GET", "/api/wave3/overview");
  for (const key of ["templates", "chains", "webhooks", "repo", "rss", "notion",
                     "calendar", "digest", "push", "quiet"]) {
    assert.ok(r.data[key], key);
  }
  assert.equal(JSON.stringify(r.data).includes(created.data.secret), false);
  assert.equal(r.data.calendar.connected, false);
  assert.equal(r.data.digest.emailConnected, false);
  const notOurs = await wave3.handle(
    new Request("https://hub.test/api/overview"), env, new URL("https://hub.test/api/overview"));
  assert.equal(notOurs, null);
});

test("v1.14.0 worker wires wave3 routes, UI cards, zero password fields", async () => {
  const src = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  assert.match(src, /version:"1\.14\.0"/);
  assert.match(src, /createHubWave3/);
  assert.match(src, /hubWave3\.handle\(request,env,url\)/);
  assert.match(src, /hubWave3\.handlePublic\(request,env,url,ctx\)/);
  assert.match(src, /hubWave3\.tick\(env/);
  assert.match(src, /hubWave3\.onJobFinished/);
  assert.match(src, /"\/sw\.js"/);
  for (const id of ["tplList", "chainList", "chainSteps", "hookList", "repoList",
    "rssList", "notionSyncStatus", "calUrl", "digestPreview", "pushEnable",
    "quietStart", "quietEnd", "quietTz"]) {
    assert.ok(src.includes('id="' + id + '"'), id);
  }
  assert.equal(src.includes('type="password"'), false);
});
