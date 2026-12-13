import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createHubWave6, parsePrice, weatherCodeLabel, buildMorningBrief,
  reminderDueAt, isReminderDue, nextRepeatDue, describeCron, cronPreview,
  diffLines, jsonPathLite, runRegexTests, convertUnit, generatePassword,
  enqueueOffline, avatarSvg, aggregateActivity, sanitizeAuditEntry,
  filterAudit, DEFAULT_LOCATION, FREEBUFF_TEMPLATES, AVATAR_ROLES
} from "./hub-wave6.mjs";
import {
  createFreebuffJob, claimNextFreebuffJob, listFreebuffJobs,
  reorderFreebuffJobs, setFreebuffPriority, sortFreebuffQueue, sanitizePriority
} from "./freebuff-jobs.mjs";
import { QR_LIB_JS } from "./qr-lib.mjs";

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

const WEATHER_FIXTURE = {
  timezone: "America/Chicago",
  current: { time: "2026-12-13T08:00", temperature_2m: 41.2, apparent_temperature: 36.1,
    relative_humidity_2m: 55, weather_code: 2, wind_speed_10m: 9.4 },
  hourly: { time: ["2026-12-13T08:00", "2026-12-13T09:00"],
    temperature_2m: [41.2, 44.0], precipitation_probability: [10, 20], weather_code: [2, 1] },
  daily: { time: ["2026-12-13", "2026-12-14"], weather_code: [2, 61],
    temperature_2m_max: [58.1, 52.0], temperature_2m_min: [33.5, 40.0],
    precipitation_probability_max: [20, 80],
    sunrise: ["2026-12-13T07:20"], sunset: ["2026-12-13T17:15"] }
};

function makeWave6(overrides = {}) {
  const files = [], notifications = [], activities = [];
  const deps = {
    json,
    recordActivity: async (env, event) => { activities.push(event); },
    notify: async (env, text) => { notifications.push(text); return { delivered: true, queued: false }; },
    callRouted: async (env, opts) => {
      const prompt = opts.messages.at(-1).content;
      if (prompt.startsWith("Describe:")) {
        return { result: JSON.stringify({
          pattern: "\\d{3}-\\d{4}", flags: "g", explanation: "Three digits, dash, four digits.",
          tests: [{ input: "call 555-1234", shouldMatch: true }, { input: "no digits", shouldMatch: false }]
        }), provider: "test-provider", model: "test-model" };
      }
      return { result: JSON.stringify({ summary: "A test summary.", tags: ["testing", "hub"] }),
        provider: "test-provider", model: "test-model" };
    },
    uploadBytes: async (env, { bytes, filename, mimeType, caption }) => {
      const record = { id: "file-" + (files.length + 1), filename, mimeType, caption,
        size: bytes.length, text: new TextDecoder().decode(bytes) };
      files.push(record);
      return record;
    },
    guardedFetch: async (url) => {
      if (String(url).includes("shop.test")) {
        return { bytes: new TextEncoder().encode(
          '<html><head><title>Widget</title><script type="application/ld+json">' +
          '{"@type":"Product","offers":{"price":"42.50","priceCurrency":"USD"}}</script></head>' +
          "<body><h1>Widget</h1></body></html>"), finalUrl: String(url), status: 200 };
      }
      return { bytes: new TextEncoder().encode(
        "<html><head><title>An Article</title></head><body><main><p>" +
        "This article explains testing in depth. ".repeat(10) + "</p></main></body></html>"),
        finalUrl: String(url), status: 200 };
    },
    listJobs: async () => [{ id: "j1", name: "Morning job", cron: "0 14 * * *", enabled: true }],
    listActivity: async () => [{ at: new Date().toISOString(), kind: "job", title: "x", ok: true }],
    freebuff: {
      list: (env, limit) => listFreebuffJobs(env, limit),
      get: async (env, id) => (await listFreebuffJobs(env, 50)).find(j => j.id === id) || null,
      create: (env, input) => createFreebuffJob(env, input),
      reorder: (env, ids) => reorderFreebuffJobs(env, ids),
      setPriority: (env, id, p) => setFreebuffPriority(env, id, p)
    },
    notion: {
      searchPages: async () => ({ pages: [] }),
      appendBlocks: async () => ({}),
      createChildPage: async () => ({ id: "page-1", url: "https://notion.test/page-1" })
    },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes("geocoding-api.open-meteo.com")) {
        return Response.json({ results: [{ name: "Burkburnett", admin1: "Texas",
          country: "United States", latitude: 34.0959, longitude: -98.5739,
          timezone: "America/Chicago" }] });
      }
      if (u.includes("api.open-meteo.com")) return Response.json(WEATHER_FIXTURE);
      if (u.includes("frankfurter")) {
        return Response.json({ base: "USD", date: "2026-12-12", rates: { EUR: 0.92, GBP: 0.79 } });
      }
      throw new Error("unexpected fetch " + u);
    },
    ...overrides
  };
  return { wave6: createHubWave6(deps), files, notifications, activities };
}

function req(method, path, body) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return new Request("https://hub.test" + path, init);
}
async function callJson(wave6, env, method, path, body) {
  const response = await wave6.handle(req(method, path, body), env, new URL("https://hub.test" + path));
  assert.ok(response, "route handled: " + method + " " + path);
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: response.status, data, response };
}

// ---- pure helpers ----

test("parsePrice reads JSON-LD, meta tags and visible text; refuses to guess", () => {
  const ld = parsePrice('<script type="application/ld+json">{"offers":{"price":"1,299.99","priceCurrency":"EUR"}}</script>');
  assert.equal(ld.price, 1299.99);
  assert.equal(ld.currency, "EUR");
  const meta = parsePrice('<meta property="og:price:amount" content="49.95"><meta property="og:price:currency" content="GBP">');
  assert.deepEqual([meta.price, meta.currency], [49.95, "GBP"]);
  const visible = parsePrice("<body><p>Was $80.00</p><p>Price now $59.99 today</p></body>");
  assert.equal(visible.price, 59.99);
  assert.match(visible.source, /best guess/);
  assert.equal(parsePrice("<body><p>No amounts here.</p></body>"), null);
});

test("weather labels and morning brief compose real fields", () => {
  assert.equal(weatherCodeLabel(0), "Clear sky");
  assert.equal(weatherCodeLabel(95), "Thunderstorm");
  const brief = buildMorningBrief({
    location: DEFAULT_LOCATION,
    weather: { label: "Partly cloudy", temperatureF: 41, feelsLikeF: 36, highF: 58, lowF: 34, precipChance: 20, windMph: 9 },
    remindersDue: [{ text: "Trash" }], jobsToday: [{ name: "Morning job" }],
    priceDrops: [], activityCount: 3
  });
  assert.match(brief, /Burkburnett/);
  assert.match(brief, /Trash/);
  assert.match(brief, /Morning job/);
  assert.equal(DEFAULT_LOCATION.name.includes("Burkburnett"), true);
});

test("reminder due/snooze/repeat logic", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const r = { status: "pending", dueAt: "2026-12-13T11:00:00Z", snoozedUntil: "2026-12-13T13:00:00Z", repeat: "daily" };
  assert.equal(reminderDueAt(r), Date.parse("2026-12-13T13:00:00Z"));
  assert.equal(isReminderDue(r, now), false);
  assert.equal(isReminderDue({ ...r, snoozedUntil: null }, now), true);
  assert.equal(isReminderDue({ ...r, status: "done", snoozedUntil: null }, now), false);
  assert.equal(nextRepeatDue(r, now), "2026-12-14T11:00:00.000Z");
  assert.equal(nextRepeatDue({ ...r, repeat: "none" }, now), null);
});

test("cron describe + preview produce real next runs in UTC", () => {
  assert.match(describeCron("0 14 * * 1-5"), /Monday to Friday/);
  assert.match(describeCron("bad"), /Not a valid cron/);
  const preview = cronPreview("30 9 * * *", 3, new Date("2026-12-13T00:00:00Z"));
  assert.equal(preview.nextRuns[0], "2026-12-13T09:30:00.000Z");
  assert.equal(preview.nextRuns.length, 3);
  assert.equal(preview.timezone, "UTC");
});

test("diffLines finds adds/removes and caps size", () => {
  const d = diffLines("a\nb\nc", "a\nx\nc\nd");
  assert.deepEqual(d.stats, { added: 2, removed: 1, same: 2 });
  assert.equal(d.ops.find(o => o.type === "add").text, "x");
  assert.throws(() => diffLines("x\n".repeat(3001), "y"), /capped at 3000/);
});

test("jsonPathLite queries and refuses unsupported syntax honestly", () => {
  const doc = { items: [{ name: "a" }, { name: "b" }], meta: { count: 2 } };
  assert.deepEqual(jsonPathLite(doc, "$.items[*].name"), ["a", "b"]);
  assert.deepEqual(jsonPathLite(doc, "$.items[0].name"), ["a"]);
  assert.deepEqual(jsonPathLite(doc, "$.meta.count"), [2]);
  assert.deepEqual(jsonPathLite(doc, "$.missing"), []);
  assert.throws(() => jsonPathLite(doc, "$..name"), /not in JSONPath-lite/);
  assert.throws(() => jsonPathLite(doc, "$.items[?(@.name)]"), /not in JSONPath-lite/);
});

test("runRegexTests reports pass/fail and compile errors", () => {
  const run = runRegexTests("\\d{3}-\\d{4}", "g", [
    { input: "call 555-1234", shouldMatch: true },
    { input: "no digits", shouldMatch: false },
    { input: "555-1234", shouldMatch: false }
  ]);
  assert.equal(run.passed, 2);
  assert.equal(run.results[0].matches[0].match, "555-1234");
  assert.equal(runRegexTests("(", "g", []).ok, false);
});

test("convertUnit handles groups, temperature and rejects mismatches", () => {
  assert.ok(Math.abs(convertUnit(1, "mi", "km") - 1.609344) < 1e-9);
  assert.equal(convertUnit(32, "F", "C"), 0);
  assert.equal(convertUnit(100, "C", "F"), 212);
  assert.ok(Math.abs(convertUnit(1, "GiB", "MB") - 1073.741824) < 1e-9);
  assert.throws(() => convertUnit(1, "mi", "kg"), /do not convert/);
});

test("generatePassword uses crypto.getRandomValues and honors options", () => {
  const out = generatePassword({ length: 24, lower: true, upper: true, digits: true, symbols: true });
  assert.equal(out.password.length, 24);
  assert.ok(out.entropyBits > 100);
  const digitsOnly = generatePassword({ length: 12, lower: false, upper: false, digits: true, symbols: false });
  assert.match(digitsOnly.password, /^[23456789]{12}$/);
  assert.throws(() => generatePassword({ lower: false, upper: false, digits: false, symbols: false }),
    /at least one/);
  // Source audit: the generator itself must contain no network call.
  const src = generatePassword.toString();
  assert.equal(/fetch|XMLHttpRequest|WebSocket/.test(src), false);
  assert.match(src, /crypto\.getRandomValues/);
});

test("enqueueOffline dedupes and caps", () => {
  let q = enqueueOffline([], { clientId: "a", type: "note", payload: { text: "x" } });
  q = enqueueOffline(q, { clientId: "a", type: "note", payload: { text: "x" } });
  assert.equal(q.length, 1);
  for (let i = 0; i < 60; i++) q = enqueueOffline(q, { clientId: "c" + i, type: "note", payload: {} });
  assert.equal(q.length, 50);
});

test("avatarSvg is drawn SVG per role with editable identity", () => {
  for (const role of AVATAR_ROLES) {
    const svg = avatarSvg(role, null);
    assert.match(svg, /^<svg /);
    assert.equal(svg.includes("<img"), false);
  }
  assert.match(avatarSvg("Coder", { name: "Zed", hue: 10, style: "shield" }), /Zed avatar/);
});

test("aggregateActivity buckets by day and kind", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const graph = aggregateActivity([
    { at: "2026-12-13T01:00:00Z", kind: "job", ok: true },
    { at: "2026-12-13T02:00:00Z", kind: "job", ok: false },
    { at: "2026-12-12T02:00:00Z", kind: "life", ok: true },
    { at: "2026-11-01T02:00:00Z", kind: "life", ok: true }
  ], 7, now);
  assert.equal(graph.total, 3);
  assert.equal(graph.okTotal, 2);
  assert.equal(graph.failTotal, 1);
  assert.equal(graph.byKind.job, 2);
});

test("audit sanitize strips query strings and filters", () => {
  const entry = sanitizeAuditEntry({ method: "post", path: "/api/life/notes?token=secret", status: 201 });
  assert.equal(entry.path, "/api/life/notes");
  assert.equal(entry.ok, true);
  assert.equal(filterAudit([entry], "notes").length, 1);
  assert.equal(filterAudit([entry], "reminders").length, 0);
});

test("vendored QR lib carries both licenses and generators", () => {
  assert.match(QR_LIB_JS, /qrcode-generator 1\.4\.4/);
  assert.match(QR_LIB_JS, /MIT license/);
  assert.match(QR_LIB_JS, /jsQR/);
  assert.ok(QR_LIB_JS.length > 300000);
});

test("freebuff queue order: priority, then manual order, then oldest", async () => {
  const env = mockEnv();
  const a = await createFreebuffJob(env, { title: "A", prompt: "a" });
  const b = await createFreebuffJob(env, { title: "B", prompt: "b" });
  const c = await createFreebuffJob(env, { title: "C", prompt: "c", priority: 5 });
  assert.equal(sanitizePriority(99), 5);
  assert.equal(sanitizePriority("x"), 0);
  let queued = sortFreebuffQueue(await listFreebuffJobs(env, 10));
  assert.deepEqual(queued.map(j => j.title), ["C", "A", "B"]);
  await reorderFreebuffJobs(env, [b.id, a.id]);
  queued = sortFreebuffQueue(await listFreebuffJobs(env, 10));
  assert.deepEqual(queued.map(j => j.title), ["C", "B", "A"]);
  assert.deepEqual(queued.map(j => j.queuePosition), [1, 2, 3]);
  await setFreebuffPriority(env, a.id, 5);
  const claimed = await claimNextFreebuffJob(env);
  assert.equal(claimed.title, "C"); // highest priority, earliest manual order among 5s
  const claimed2 = await claimNextFreebuffJob(env);
  assert.equal(claimed2.title, "A");
});

// ---- routes ----

test("price watch create checks, alerts on target, SSRF refused", async () => {
  const env = mockEnv();
  const { wave6, notifications } = makeWave6();
  const created = await callJson(wave6, env, "POST", "/api/life/prices",
    { url: "https://shop.test/widget", label: "Widget", targetPrice: 50 });
  assert.equal(created.status, 201);
  assert.equal(created.data.item.lastPrice, 42.5);
  const check = await callJson(wave6, env, "POST",
    "/api/life/prices/" + created.data.item.id + "/check", {});
  assert.equal(check.data.belowTarget, true);
  assert.equal(notifications.length, 1);
  const ssrf = await callJson(wave6, env, "POST", "/api/life/prices",
    { url: "http://169.254.169.254/latest/meta-data/" });
  assert.equal(ssrf.status, 400);
});

test("weather defaults to Burkburnett, search + settings + brief work", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const view = await callJson(wave6, env, "GET", "/api/life/weather");
  assert.match(view.data.location.name, /Burkburnett/);
  assert.equal(view.data.weather.current.label, "Partly cloudy");
  assert.match(view.data.weather.source, /Open-Meteo/);
  const search = await callJson(wave6, env, "GET", "/api/life/weather/search?q=Burkburnett");
  assert.equal(search.data.places[0].latitude, 34.0959);
  const brief = await callJson(wave6, env, "GET", "/api/life/brief");
  assert.match(brief.data.brief, /Weather for Burkburnett/);
  assert.match(brief.data.brief, /Morning job/);
  const send = await callJson(wave6, env, "POST", "/api/life/brief/send", {});
  assert.equal(send.data.notify.delivered, true);
});

test("reminders create, snooze, fire through gate, delete+undo", async () => {
  const env = mockEnv();
  const { wave6, notifications } = makeWave6();
  const created = await callJson(wave6, env, "POST", "/api/life/reminders",
    { text: "Trash out", dueAt: new Date(Date.now() - 60000).toISOString() });
  assert.equal(created.status, 201);
  const id = created.data.item.id;
  const snoozed = await callJson(wave6, env, "POST", "/api/life/reminders/" + id + "/snooze", { minutes: 60 });
  assert.ok(snoozed.data.item.snoozedUntil);
  const fired = await callJson(wave6, env, "POST", "/api/life/reminders/" + id + "/fire", {});
  assert.equal(fired.data.item.status, "fired");
  assert.match(notifications[0], /Reminder: Trash out/);
  const deleted = await callJson(wave6, env, "DELETE", "/api/life/reminders/" + id);
  assert.equal(deleted.data.deleted, true);
  const restored = await callJson(wave6, env, "POST", "/api/life/reminders/" + id + "/restore",
    { item: deleted.data.item });
  assert.equal(restored.data.restored, true);
});

test("tick fires due reminders and repeats daily", async () => {
  const env = mockEnv();
  const { wave6, notifications } = makeWave6();
  await callJson(wave6, env, "POST", "/api/life/reminders",
    { text: "Daily standup", dueAt: new Date(Date.now() - 60000).toISOString(), repeat: "daily" });
  await wave6.tick(env, Date.now());
  assert.equal(notifications.length, 1);
  const list = await callJson(wave6, env, "GET", "/api/life/reminders");
  assert.equal(list.data.items[0].status, "pending");
  assert.ok(Date.parse(list.data.items[0].dueAt) > Date.now());
});

test("notes CRUD, search, pin, honest local-only Notion state", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const created = await callJson(wave6, env, "POST", "/api/life/notes",
    { title: "Groceries", text: "Milk and eggs" });
  const id = created.data.item.id;
  const search = await callJson(wave6, env, "GET", "/api/life/notes?q=milk");
  assert.equal(search.data.items.length, 1);
  const pinned = await callJson(wave6, env, "PATCH", "/api/life/notes/" + id, { pinned: true });
  assert.equal(pinned.data.item.pinned, true);
  const notion = await callJson(wave6, env, "POST", "/api/life/notes/" + id + "/notion", {});
  assert.equal(notion.data.synced, false);
  assert.match(notion.data.note, /stays local/);
});

test("note Notion sync creates a page when one is shared", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6({
    notion: {
      searchPages: async () => ({ pages: [{ id: "shared-1", title: "Hub notes" }] }),
      appendBlocks: async () => ({}),
      createChildPage: async (env2, parent, title) => ({ id: "child-1", url: "https://notion.test/child-1", title })
    }
  });
  const created = await callJson(wave6, env, "POST", "/api/life/notes", { text: "Sync me" });
  const notion = await callJson(wave6, env, "POST",
    "/api/life/notes/" + created.data.item.id + "/notion", {});
  assert.equal(notion.data.synced, true);
  assert.equal(notion.data.item.notion.url, "https://notion.test/child-1");
});

test("bookmark saves with AI summary and tags; SSRF refused", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const created = await callJson(wave6, env, "POST", "/api/life/bookmarks",
    { url: "https://example.com/article" });
  assert.equal(created.status, 201);
  assert.equal(created.data.item.title, "An Article");
  assert.equal(created.data.item.summary, "A test summary.");
  assert.deepEqual(created.data.item.tags, ["testing", "hub"]);
  const ssrf = await callJson(wave6, env, "POST", "/api/life/bookmarks",
    { url: "http://localhost:8080/admin" });
  assert.equal(ssrf.status, 400);
});

test("regex builder validates model output and runs tests", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const built = await callJson(wave6, env, "POST", "/api/life/regex",
    { describe: "phone numbers" });
  assert.equal(built.data.pattern, "\\d{3}-\\d{4}");
  assert.equal(built.data.run.passed, 2);
  const tested = await callJson(wave6, env, "POST", "/api/life/regex/test",
    { pattern: "^a+$", flags: "", tests: [{ input: "aaa", shouldMatch: true }] });
  assert.equal(tested.data.passed, 1);
});

test("cron preview and diff routes mirror the client tools", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const preview = await callJson(wave6, env, "POST", "/api/life/cron-preview",
    { cron: "0 14 * * 1-5", count: 2 });
  assert.match(preview.data.description, /Monday to Friday/);
  assert.equal(preview.data.nextRuns.length, 2);
  const bad = await callJson(wave6, env, "POST", "/api/life/cron-preview", { cron: "nope" });
  assert.equal(bad.status, 400);
  const diff = await callJson(wave6, env, "POST", "/api/life/diff", { a: "x\ny", b: "x\nz" });
  assert.deepEqual(diff.data.stats, { added: 1, removed: 1, same: 1 });
});

test("currency rates are labeled ECB daily and cached", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const first = await callJson(wave6, env, "GET", "/api/life/currency?base=USD");
  assert.equal(first.data.rates.EUR, 0.92);
  assert.match(first.data.source, /European Central Bank/);
  assert.equal(first.data.date, "2026-12-12");
  const second = await callJson(wave6, env, "GET", "/api/life/currency?base=USD");
  assert.equal(second.data.cached, true);
});

test("avatars list, edit, reset", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const list = await callJson(wave6, env, "GET", "/api/life/avatars");
  assert.equal(list.data.avatars.length, 5);
  assert.match(list.data.avatars[0].svg, /^<svg /);
  const edited = await callJson(wave6, env, "POST", "/api/life/avatars/Coder",
    { name: "Zed", personality: "Ships it.", hue: 10, style: "shield" });
  assert.equal(edited.data.item.name, "Zed");
  assert.equal(edited.data.item.customized, true);
  const reset = await callJson(wave6, env, "POST", "/api/life/avatars/Coder", { reset: true });
  assert.equal(reset.data.item.name, "Anvil");
});

test("activity graph and audit log with labeled backfill + export", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  await env.VAULT.put("activity:000000000000001:a",
    JSON.stringify({ id: "a", at: new Date().toISOString(), kind: "job", title: "Job done", ok: true }));
  const graph = await callJson(wave6, env, "GET", "/api/life/activity-graph?days=7");
  assert.equal(graph.data.total, 1);
  assert.match(graph.data.note, /real hub activity/);
  const audit = await callJson(wave6, env, "GET", "/api/life/audit");
  assert.equal(audit.data.backfilled, 1);
  assert.equal(audit.data.entries[0].source, "backfill-activity");
  await wave6.audit(env, { method: "POST", path: "/api/life/notes", status: 201 });
  const searched = await callJson(wave6, env, "GET", "/api/life/audit?q=notes");
  assert.equal(searched.data.entries.length, 1);
  assert.equal(searched.data.entries[0].source, "live");
  const csv = await wave6.handle(req("GET", "/api/life/audit/export?format=csv"),
    env, new URL("https://hub.test/api/life/audit/export?format=csv"));
  assert.match(await csv.text(), /"POST","\/api\/life\/notes","201"/);
});

test("freebuff templates queue, custom template CRUD, queue reorder routes", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  const templates = await callJson(wave6, env, "GET", "/api/life/freebuff/templates");
  assert.equal(templates.data.templates.length, FREEBUFF_TEMPLATES.length);
  const queued = await callJson(wave6, env, "POST", "/api/life/freebuff/templates/bug-fix/queue",
    { details: "The parser crashes on empty input.", priority: 2 });
  assert.equal(queued.status, 201);
  assert.match(queued.data.job.prompt, /parser crashes/);
  assert.equal(queued.data.job.priority, 2);
  const custom = await callJson(wave6, env, "POST", "/api/life/freebuff/templates",
    { name: "Mine", prompt: "Do the thing: " });
  assert.equal(custom.status, 201);
  const queue = await callJson(wave6, env, "GET", "/api/life/freebuff/queue");
  assert.equal(queue.data.queued.length, 1);
  assert.equal(queue.data.queued[0].queuePosition, 1);
});

test("freebuff files browse, download bundle/diff, send to vault", async () => {
  const env = mockEnv();
  const { wave6, files } = makeWave6();
  const job = await createFreebuffJob(env, { title: "Done task", prompt: "x" });
  const stored = JSON.parse(await env.VAULT.get("freebuff:job:" + job.id));
  stored.status = "completed";
  stored.finishedAt = new Date().toISOString();
  stored.result = { summary: "Built it.", files: ["index.js"], diff: "+hello",
    transcriptExcerpt: "ran tests", durationSeconds: 12, model: "auto", sessionMeter: null };
  await env.VAULT.put("freebuff:job:" + job.id, JSON.stringify(stored));
  const view = await callJson(wave6, env, "GET", "/api/life/freebuff/files");
  assert.equal(view.data.jobs[0].files[0], "index.js");
  assert.match(view.data.note, /sandbox files live on your computer/);
  const download = await wave6.handle(
    req("GET", "/api/life/freebuff/files/" + job.id + "/download?kind=diff"),
    env, new URL("https://hub.test/api/life/freebuff/files/" + job.id + "/download?kind=diff"));
  assert.equal(await download.text(), "+hello");
  const vault = await callJson(wave6, env, "POST",
    "/api/life/freebuff/files/" + job.id + "/to-vault", {});
  assert.match(vault.data.file.filename, /freebuff-.*-result\.md/);
  assert.match(files[0].text, /Built it/);
});

test("overview aggregates life counts and defaults", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  await callJson(wave6, env, "POST", "/api/life/notes", { text: "hello" });
  const overview = await callJson(wave6, env, "GET", "/api/wave6/overview");
  assert.equal(overview.data.counts.notes, 1);
  assert.match(overview.data.weather.location.name, /Burkburnett/);
  assert.equal(overview.data.avatars.length, 5);
});

test("worker wires wave6: version, Life view, audit, tick, QR route, no password fields", async () => {
  const worker = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  assert.match(worker, /version:"1\.16\.0"/);
  assert.match(worker, /id="view-life"/);
  assert.match(worker, /data-view="life"/);
  assert.match(worker, /hubWave6\.handle/);
  assert.match(worker, /hubWave6\.tick/);
  assert.match(worker, /hubWave6\.audit/);
  assert.match(worker, /\/vendor\/qr\.js/);
  assert.equal(worker.includes('type="password"'), false);
  // Password generator embedded verbatim from the tested module.
  assert.match(worker, /w6GeneratePassword/);
  assert.match(worker, /crypto\.getRandomValues/);
  for (const card of ["weatherCard", "remindersCard", "notesCard", "bookmarksCard",
    "priceCard", "regexCard", "cronCard", "diffCard", "jsonCard", "qrCard",
    "passwordCard", "convertCard", "avatarsCard", "activityCard", "auditCard",
    "fbQueueCard", "fbFilesCard", "fbTemplatesCard", "offlineBar"]) {
    assert.ok(worker.includes('id="' + card + '"'), card);
  }
});

test("audit entries survive concurrent writes (per-entry keys)", async () => {
  const env = mockEnv();
  const { wave6 } = makeWave6();
  await Promise.all([
    wave6.audit(env, { method: "POST", path: "/api/life/notes", status: 201 }),
    wave6.audit(env, { method: "POST", path: "/api/life/reminders", status: 201 }),
    wave6.audit(env, { method: "DELETE", path: "/api/life/notes/x", status: 200 })
  ]);
  const view = await callJson(wave6, env, "GET", "/api/life/audit");
  assert.equal(view.data.total, 3);
});

test("freebuff reorder works when KV list lags new jobs", async () => {
  const env = mockEnv();
  const a = await createFreebuffJob(env, { title: "Lag A", prompt: "a" });
  const b = await createFreebuffJob(env, { title: "Lag B", prompt: "b" });
  const realList = env.VAULT.list.bind(env.VAULT);
  env.VAULT.list = async (opts) => opts.prefix === "freebuff:job:"
    ? { keys: [] } : realList(opts);
  const reordered = await reorderFreebuffJobs(env, [b.id, a.id]);
  assert.deepEqual(reordered.map(j => j.title), ["Lag B", "Lag A"]);
});

test("page script escapes survive the template literal", async () => {
  const worker = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  // In the template-literal source these must be double-escaped so the
  // rendered page gets split("\n"), not a literal newline in the string.
  assert.ok(worker.includes('value.split("\\\\n")'));
  assert.ok(worker.includes('input).join("\\\\n")'));
});

test("bookmark and regex survive messy model output", async () => {
  const env = mockEnv();
  let regexCalls = 0;
  const { wave6 } = makeWave6({
    callRouted: async (env2, opts) => {
      const prompt = opts.messages.at(-1).content;
      if (prompt.includes("regex") || prompt.startsWith("Describe:")) {
        regexCalls++;
        if (regexCalls === 1) return { result: "Sure! Here is a regex for you.", provider: "messy", model: "m" };
        return { result: 'Here you go: {"pattern":"\\\\d{5}","flags":"g","explanation":"five digits","tests":[{"input":"12345","shouldMatch":true}]} hope that helps',
          provider: "messy", model: "m" };
      }
      return { result: JSON.stringify({ summary: { text: "Nested summary." }, tags: [{ name: "x" }] }),
        provider: "messy", model: "m" };
    }
  });
  const bm = await callJson(wave6, env, "POST", "/api/life/bookmarks",
    { url: "https://example.com/article" });
  assert.equal(bm.data.item.summary, "Nested summary.");
  assert.deepEqual(bm.data.item.tags, ["x"]);
  const rx = await callJson(wave6, env, "POST", "/api/life/regex", { describe: "zip codes" });
  assert.equal(rx.data.pattern, "\\d{5}");
  assert.equal(rx.data.run.passed, 1);
});
