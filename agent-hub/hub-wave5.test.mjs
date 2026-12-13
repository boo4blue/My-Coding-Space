import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import {
  createHubWave5, assertPublicUrl, cleanHeaders, extractHtmlText,
  parsePageSpec, parseCsv, chartData, buildRunnerSource, parseToUnicode,
  textFromContentStream, pdfInfo, mergePdfs, splitPdf, extractPdfText,
  LIMITS5, LANGUAGES
} from "./hub-wave5.mjs";
import { PDFLib } from "./pdf-lib.mjs";

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" }
});

function mockEnv(ai) {
  const store = new Map();
  return {
    store, AI: ai,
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

function makeWave5(overrides = {}) {
  const files = [];
  const deps = {
    json,
    recordActivity: async () => {},
    uploadBytes: async (env, { bytes, filename, mimeType, caption }) => {
      const record = { id: "00000000-0000-4000-8000-" + String(files.length + 1).padStart(12, "0"),
        filename, mimeType, caption, size: bytes.length, text: new TextDecoder().decode(bytes) };
      files.push(record);
      return record;
    },
    getProviderKeys: async () => [],
    getDefaultModel: () => null,
    callRouted: async (env, opts) => ({
      result: "AI-ANSWER to: " + opts.messages.at(-1).content.slice(0, 120),
      provider: "test-provider", model: "test-model"
    }),
    fetchImpl: async () => { throw new Error("no fetch in this test"); },
    ...overrides
  };
  return { wave5: createHubWave5(deps), files };
}

function req(method, path, body, form) {
  const init = { method };
  if (form) init.body = form;
  else if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return new Request("https://hub.test" + path, init);
}
async function call(wave5, env, method, path, body, form) {
  const response = await wave5.handle(req(method, path, body, form), env, new URL("https://hub.test" + path));
  assert.ok(response, "route handled: " + method + " " + path);
  return response;
}
async function callJson(wave5, env, method, path, body, form) {
  const response = await call(wave5, env, method, path, body, form);
  return { status: response.status, data: await response.json(), response };
}

async function makePdf(lines) {
  const doc = await PDFLib.PDFDocument.create();
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  for (const line of lines) {
    const page = doc.addPage([420, 300]);
    page.drawText(line, { x: 40, y: 240, font, size: 16 });
  }
  doc.setTitle("Synthetic test PDF");
  return doc.save();
}
function pdfForm(bytes, name, extra = {}) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "application/pdf" }), name);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return form;
}

// ---- SSRF guard -------------------------------------------------------------

test("SSRF guard blocks private, local, metadata, credentialed and non-http URLs", () => {
  const blocked = [
    "http://127.0.0.1/admin", "http://10.0.0.5/", "http://192.168.1.1/",
    "http://172.16.0.9/", "http://169.254.169.254/latest/meta-data/",
    "http://100.64.1.2/", "http://0.0.0.0/", "http://[::1]/",
    "http://[fe80::1]/", "http://[fd00::1]/", "http://[::ffff:127.0.0.1]/",
    "https://localhost/x", "https://printer.local/", "https://db.internal/",
    "https://user:pass@example.com/", "file:///etc/passwd", "ftp://example.com/",
    "https://free-ai-agent-hub.blueblazer82.workers.dev/api/overview",
    "https://intranet/", "not a url", ""
  ];
  for (const url of blocked) assert.throws(() => assertPublicUrl(url), /./, url);
  // Decimal-IP form is normalized by the URL parser, then blocked.
  assert.throws(() => assertPublicUrl("http://2130706433/"));
  assert.equal(assertPublicUrl("https://example.com/path?q=1").hostname, "example.com");
  assert.equal(assertPublicUrl("http://api.example.co.uk:8080/v1").port, "8080");
});

test("API playground headers strip framing and injection attempts", () => {
  const cleaned = cleanHeaders({
    "Content-Type": "application/json", Host: "evil", "Content-Length": "5",
    "X-Test": "a\r\nInjected: 1", "bad name": "x", Authorization: "Bearer user-typed"
  });
  assert.equal(cleaned["content-type"], "application/json");
  assert.equal(cleaned.host, undefined);
  assert.equal(cleaned["content-length"], undefined);
  assert.equal(cleaned["x-test"], "a  Injected: 1");
  assert.equal(cleaned.authorization, "Bearer user-typed");
});

// ---- PDF ---------------------------------------------------------------------

test("PDF merge, split, info and text extraction on real generated PDFs", async () => {
  const a = await makePdf(["Alpha page one", "Alpha page two"]);
  const b = await makePdf(["Bravo only page"]);
  const info = await pdfInfo(a, "a.pdf");
  assert.equal(info.pages, 2);
  assert.equal(info.title, "Synthetic test PDF");

  const merged = await mergePdfs([{ name: "a.pdf", bytes: a }, { name: "b.pdf", bytes: b }]);
  assert.equal(merged.pages, 3);
  assert.deepEqual(merged.perFile.map(f => f.pages), [2, 1]);
  const mergedText = await extractPdfText(merged.bytes, "merged.pdf");
  assert.equal(mergedText.pageCount, 3);
  assert.match(mergedText.pages[0], /Alpha page one/);
  assert.match(mergedText.pages[1], /Alpha page two/);
  assert.match(mergedText.pages[2], /Bravo only page/);

  const split = await splitPdf(merged.bytes, "2-3", "merged.pdf");
  assert.equal(split.pages, 2);
  const splitText = await extractPdfText(split.bytes, "split.pdf");
  assert.match(splitText.text, /Alpha page two/);
  assert.doesNotMatch(splitText.text, /Alpha page one/);

  await assert.rejects(() => mergePdfs([{ name: "a.pdf", bytes: a }]), /at least two/);
  await assert.rejects(() => pdfInfo(new TextEncoder().encode("not a pdf at all"), "x.pdf"), /not a PDF/);
  await assert.rejects(() => splitPdf(a, "9", "a.pdf"), /between 1 and 2/);
});

test("page spec parsing", () => {
  assert.deepEqual(parsePageSpec("1-3,5", 10), [0, 1, 2, 4]);
  assert.deepEqual(parsePageSpec("3-", 5), [2, 3, 4]);
  assert.deepEqual(parsePageSpec("-2", 5), [0, 1]);
  assert.deepEqual(parsePageSpec("2,2,1", 5), [0, 1]);
  assert.throws(() => parsePageSpec("0", 5));
  assert.throws(() => parsePageSpec("4-2", 5));
  assert.throws(() => parsePageSpec("abc", 5));
  assert.throws(() => parsePageSpec("", 5));
});

test("ToUnicode CMap and content-stream text decoding", () => {
  const cmap = parseToUnicode(
    "1 beginbfchar\n<0001> <0041>\nendbfchar\n" +
    "2 beginbfrange\n<0002> <0004> <0042>\n<0010> <0011> [<0058> <0059>]\nendbfrange");
  assert.equal(cmap.get(1), "A");
  assert.equal(cmap.get(3), "C");
  assert.equal(cmap.get(0x11), "Y");
  const fonts = new Map([["F1", cmap]]);
  const text = textFromContentStream(
    "BT /F1 12 Tf <000100020003> Tj T* (plain \\(text\\)) Tj [(A) -200 (B)] TJ ET", fonts);
  assert.match(text, /ABC/);
  assert.match(text, /plain \(text\)/);
  assert.match(text, /A B/);
});

// ---- code runner ---------------------------------------------------------------

function runInWorker(code, timeoutMs = 3000) {
  return new Promise(resolve => {
    const shim = "const { parentPort } = require('worker_threads');" +
      "globalThis.self = globalThis;" +
      "self.postMessage = value => parentPort.postMessage(value);\n";
    const worker = new Worker(shim + buildRunnerSource(code), { eval: true });
    const timer = setTimeout(async () => {
      await worker.terminate();
      resolve({ timedOut: true });
    }, timeoutMs);
    worker.once("message", async value => {
      clearTimeout(timer);
      await worker.terminate();
      resolve({ timedOut: false, ...value });
    });
    worker.once("error", async error => {
      clearTimeout(timer);
      await worker.terminate();
      resolve({ timedOut: false, ok: false, error: String(error.message) });
    });
  });
}

test("code runner executes, captures output, and has no network", async () => {
  const ok = await runInWorker("console.log('sum', 2 + 3); return [1,2,3].map(x => x * 2);");
  assert.equal(ok.ok, true);
  assert.match(ok.output, /sum 5/);
  assert.equal(ok.result, "[2,4,6]");

  const noNet = await runInWorker(
    "console.log(typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof importScripts);");
  assert.equal(noNet.ok, true);
  assert.match(noNet.output, /undefined undefined undefined undefined/);

  const err = await runInWorker("throw new Error('boom');");
  assert.equal(err.ok, false);
  assert.match(err.error, /boom/);
});

test("code runner output is capped and infinite loops are killed by termination", async () => {
  const flood = await runInWorker("for (let i = 0; i < 100000; i++) console.log('xxxxxxxxxx');");
  assert.equal(flood.ok, true);
  assert.equal(flood.truncated, true);
  assert.ok(flood.output.length <= LIMITS5.codeOutputChars);

  const start = Date.now();
  const loop = await runInWorker("while (true) {}", 1200);
  assert.equal(loop.timedOut, true);
  assert.ok(Date.now() - start < 4000, "termination is prompt");
});

// ---- CSV / charts ----------------------------------------------------------------

test("CSV parsing handles quotes, semicolons and chart stats", () => {
  const parsed = parseCsv('name;score;note\n"Ann; A";10;"hi, there"\nBob;30;plain\nCid;20;');
  assert.deepEqual(parsed.headers, ["name", "score", "note"]);
  assert.equal(parsed.rows[0][0], "Ann; A");
  assert.equal(parsed.rows[0][2], "hi, there");

  const data = chartData("month,sales,costs\nJan,100,40\nFeb,150,50\nMar,120,45");
  assert.equal(data.labelName, "month");
  assert.deepEqual(data.labels, ["Jan", "Feb", "Mar"]);
  assert.equal(data.series.length, 2);
  const sales = data.stats.find(s => s.name === "sales");
  assert.equal(sales.min, 100);
  assert.equal(sales.max, 150);
  assert.equal(sales.sum, 370);
  assert.throws(() => chartData("a,b\nx,y"), /No numeric columns/);
  assert.throws(() => parseCsv("only-header"), /header row/);
});

test("HTML text extraction drops scripts/nav and keeps article text", () => {
  const { title, text } = extractHtmlText(
    "<html><head><title>My Page</title><script>evil()</script></head><body>" +
    "<nav>Menu links</nav><article><h1>Headline</h1><p>First &amp; foremost.</p>" +
    "<p>Second paragraph here with enough length to pass the article threshold " +
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" +
    "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" +
    "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd</p></article></body></html>");
  assert.equal(title, "My Page");
  assert.match(text, /Headline/);
  assert.match(text, /First & foremost/);
  assert.doesNotMatch(text, /evil|Menu links/);
});

// ---- routes ------------------------------------------------------------------------

test("overview reports counts, languages and honest notes", async () => {
  const { wave5 } = makeWave5();
  const { status, data } = await callJson(wave5, mockEnv(), "GET", "/api/wave5/overview");
  assert.equal(status, 200);
  assert.ok(data.languages.includes("Spanish"));
  assert.match(data.notes.codeRunner, /no network/);
  assert.equal(data.limits.codeTimeoutMs, 5000);
});

test("PDF routes: merge returns a real PDF, text returns page text", async () => {
  const { wave5 } = makeWave5();
  const env = mockEnv();
  const a = await makePdf(["Route alpha"]);
  const b = await makePdf(["Route bravo"]);
  const form = new FormData();
  form.append("files", new Blob([a], { type: "application/pdf" }), "a.pdf");
  form.append("files", new Blob([b], { type: "application/pdf" }), "b.pdf");
  const merged = await call(wave5, env, "POST", "/api/pdf/merge", undefined, form);
  assert.equal(merged.status, 200);
  assert.equal(merged.headers.get("x-hub-pages"), "2");
  const mergedBytes = new Uint8Array(await merged.arrayBuffer());
  assert.equal(String.fromCharCode(...mergedBytes.subarray(0, 5)), "%PDF-");

  const { data } = await callJson(wave5, env, "POST", "/api/pdf/text", undefined, pdfForm(mergedBytes, "m.pdf"));
  assert.match(data.text, /Route alpha/);
  assert.match(data.text, /Route bravo/);

  const split = await call(wave5, env, "POST", "/api/pdf/split", undefined,
    pdfForm(mergedBytes, "m.pdf", { pages: "2" }));
  assert.equal(split.headers.get("x-hub-pages"), "1");

  const bad = await callJson(wave5, env, "POST", "/api/pdf/text", undefined,
    pdfForm(new TextEncoder().encode("hello"), "x.pdf"));
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /not a PDF/);
});

test("snippets and saved API requests: CRUD with Undo restore", async () => {
  const { wave5 } = makeWave5();
  const env = mockEnv();
  const created = await callJson(wave5, env, "POST", "/api/code/snippets",
    { name: "adder", code: "console.log(1+1)" });
  assert.equal(created.status, 201);
  const id = created.data.item.id;
  const listed = await callJson(wave5, env, "GET", "/api/code/snippets");
  assert.equal(listed.data.items.length, 1);
  const removed = await callJson(wave5, env, "DELETE", "/api/code/snippets/" + id);
  assert.equal(removed.data.deleted, true);
  assert.equal((await callJson(wave5, env, "GET", "/api/code/snippets")).data.items.length, 0);
  const restored = await callJson(wave5, env, "POST", "/api/code/snippets/" + id + "/restore",
    { item: removed.data.item });
  assert.equal(restored.data.restored, true);
  assert.equal((await callJson(wave5, env, "GET", "/api/code/snippets")).data.items.length, 1);

  const badReq = await callJson(wave5, env, "POST", "/api/apiplay/requests",
    { name: "evil", method: "GET", url: "http://169.254.169.254/" });
  assert.equal(badReq.status, 400);
  const goodReq = await callJson(wave5, env, "POST", "/api/apiplay/requests",
    { name: "status", method: "GET", url: "https://example.com/status", headers: { Accept: "application/json" } });
  assert.equal(goodReq.status, 201);
});

test("API playground send: guarded fetch, redirect re-validation, JSON pretty", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method });
    if (url === "https://api.example.com/old") {
      return new Response(null, { status: 302, headers: { location: "https://api.example.com/new" } });
    }
    if (url === "https://api.example.com/to-private") {
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } });
    }
    return new Response(JSON.stringify({ ok: true, n: 7 }), {
      status: 200, headers: { "content-type": "application/json", "set-cookie": "session=secret" }
    });
  };
  const { wave5 } = makeWave5({ fetchImpl });
  const env = mockEnv();
  const sent = await callJson(wave5, env, "POST", "/api/apiplay/send",
    { method: "GET", url: "https://api.example.com/old" });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.status, 200);
  assert.equal(sent.data.finalUrl, "https://api.example.com/new");
  assert.equal(sent.data.redirects.length, 1);
  assert.match(sent.data.prettyJson, /"n": 7/);
  assert.doesNotMatch(JSON.stringify(sent.data.headers), /secret/);

  const ssrf = await callJson(wave5, env, "POST", "/api/apiplay/send",
    { method: "GET", url: "http://127.0.0.1/admin" });
  assert.equal(ssrf.status, 400);
  assert.match(ssrf.data.error, /Private or reserved/);

  const redirectSsrf = await callJson(wave5, env, "POST", "/api/apiplay/send",
    { method: "GET", url: "https://api.example.com/to-private" });
  assert.equal(redirectSsrf.status, 400);
  assert.match(redirectSsrf.data.error, /Private or reserved/);
});

test("summarize-url extracts, summarizes, saves; thin pages fail honestly", async () => {
  const page = "<html><head><title>Big Story</title></head><body><article>" +
    "<p>" + "Something important happened today in the valley. ".repeat(30) + "</p></article></body></html>";
  const fetchImpl = async url => {
    if (String(url).includes("thin")) return new Response("<html><body><div id=app></div></body></html>",
      { status: 200, headers: { "content-type": "text/html" } });
    return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
  };
  const { wave5, files } = makeWave5({ fetchImpl });
  const env = mockEnv();
  const ok = await callJson(wave5, env, "POST", "/api/tools/summarize-url",
    { url: "https://news.example.com/story", save: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.title, "Big Story");
  assert.match(ok.data.summary, /AI-ANSWER/);
  assert.equal(files.length, 1);
  assert.match(files[0].text, /Source: https:\/\/news\.example\.com\/story/);

  const thin = await callJson(wave5, env, "POST", "/api/tools/summarize-url",
    { url: "https://news.example.com/thin" });
  assert.equal(thin.status, 422);
  assert.match(thin.data.error, /JavaScript/);
});

test("translate validates language and chunks long documents", async () => {
  let calls = 0;
  const { wave5 } = makeWave5({
    callRouted: async () => ({ result: "translated-" + (++calls), provider: "p", model: "m" })
  });
  const env = mockEnv();
  const bad = await callJson(wave5, env, "POST", "/api/tools/translate",
    { text: "hello", target: "Klingon" });
  assert.equal(bad.status, 400);
  const long = "word ".repeat(1500) + "\n\n" + "more ".repeat(1500);
  const ok = await callJson(wave5, env, "POST", "/api/tools/translate",
    { text: long, target: "Spanish" });
  assert.equal(ok.status, 200);
  assert.ok(ok.data.chunks >= 2);
  assert.match(ok.data.translated, /translated-1/);
  assert.ok(LANGUAGES.includes("Spanish"));
});

test("writing studio keeps original + versions, delete has Undo", async () => {
  const { wave5 } = makeWave5({
    callRouted: async () => ({ result: "Polished text here.", provider: "p", model: "m" })
  });
  const env = mockEnv();
  const first = await callJson(wave5, env, "POST", "/api/tools/writing",
    { text: "rough draft text", mode: "polish", tone: "friendly" });
  assert.equal(first.status, 200);
  assert.equal(first.data.doc.versions.length, 2);
  assert.equal(first.data.doc.versions[0].mode, "original");
  assert.equal(first.data.doc.versions[1].text, "Polished text here.");
  const second = await callJson(wave5, env, "POST", "/api/tools/writing",
    { text: "Polished text here.", mode: "shorten", docId: first.data.doc.id });
  assert.equal(second.data.doc.versions.length, 3);
  const docs = await callJson(wave5, env, "GET", "/api/tools/writing/docs");
  assert.equal(docs.data.docs.length, 1);
  const removed = await callJson(wave5, env, "DELETE", "/api/tools/writing/docs/" + first.data.doc.id);
  assert.equal(removed.data.deleted, true);
  const restored = await callJson(wave5, env, "POST",
    "/api/tools/writing/docs/" + first.data.doc.id + "/restore", { item: removed.data.item });
  assert.equal(restored.data.restored, true);
});

test("research gathers multi-source citations and saves the report", async () => {
  const fetchImpl = async url => {
    const u = String(url);
    if (u.includes("wikipedia.org/w/api.php")) {
      return json(["test topic", ["Test Topic"], [""], ["https://en.wikipedia.org/wiki/Test_Topic"]]);
    }
    if (u.includes("rest_v1/page/summary")) {
      return json({ title: "Test Topic", extract: "A test topic is a thing used for testing.",
        content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Test_Topic" } } });
    }
    if (u.includes("duckduckgo")) {
      return json({ Heading: "Test Topic", AbstractText: "DDG says test topics matter.",
        AbstractURL: "https://en.wikipedia.org/wiki/Test_Topic", RelatedTopics: [] });
    }
    if (u.includes("algolia")) {
      return json({ hits: [{ title: "Show HN: Test Topic", url: "https://example.com/test-topic",
        points: 42, num_comments: 9, objectID: "123" }] });
    }
    if (u === "https://example.com/test-topic") {
      return new Response("<html><body><article><p>" + "Body text about the test topic. ".repeat(40) +
        "</p></article></body></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error("unexpected fetch " + u);
  };
  const { wave5, files } = makeWave5({
    fetchImpl,
    callRouted: async (env, opts) => {
      assert.match(opts.messages.at(-1).content, /\[1\]/);
      return { result: "Overview [1]. Detail [2].", provider: "p", model: "m" };
    }
  });
  const env = mockEnv();
  const ok = await callJson(wave5, env, "POST", "/api/tools/research", { topic: "test topic" });
  assert.equal(ok.status, 200);
  assert.ok(ok.data.report.sources.length >= 2);
  assert.equal(ok.data.report.sources[0].n, 1);
  assert.equal(files.length, 1);
  assert.match(files[0].text, /## Sources/);
  const listed = await callJson(wave5, env, "GET", "/api/tools/research/reports");
  assert.equal(listed.data.reports.length, 1);
});

test("charts route returns series, stats and insights; AI failure stays honest", async () => {
  const { wave5 } = makeWave5();
  const env = mockEnv();
  const ok = await callJson(wave5, env, "POST", "/api/tools/charts",
    { csv: "day,steps\nMon,5000\nTue,8000\nWed,6500" });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.series[0].name, "steps");
  assert.match(ok.data.insights, /AI-ANSWER/);

  const failing = makeWave5({ callRouted: async () => { throw new Error("provider down"); } });
  const degraded = await callJson(failing.wave5, mockEnv(), "POST", "/api/tools/charts",
    { csv: "day,steps\nMon,5000\nTue,8000" });
  assert.equal(degraded.status, 200);
  assert.equal(degraded.data.insights, null);
  assert.match(degraded.data.insightsError, /provider down/);
  assert.equal(degraded.data.stats[0].max, 8000);
});

test("screenshot explainer uses the saved-key vision lane and rejects non-images", async () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const fetchImpl = async (url, options) => {
    assert.match(String(url), /generativelanguage/);
    const body = JSON.parse(options.body);
    assert.match(body.contents[0].parts[0].text, /Explain this screenshot/);
    return json({ candidates: [{ content: { parts: [{ text: "This is a settings screen with an error banner." }] } }] });
  };
  const { wave5 } = makeWave5({
    fetchImpl,
    getProviderKeys: async (env, id) => id === "gemini" ? [{ value: "test-key" }] : [],
    getDefaultModel: () => "gemini-test"
  });
  const env = mockEnv();
  const form = new FormData();
  form.append("file", new Blob([png], { type: "image/png" }), "shot.png");
  form.append("question", "What went wrong?");
  const ok = await callJson(wave5, env, "POST", "/api/tools/screenshot", undefined, form);
  assert.equal(ok.status, 200);
  assert.match(ok.data.explanation, /settings screen/);
  assert.match(ok.data.model, /gemini/);

  const badForm = new FormData();
  badForm.append("file", new Blob([new TextEncoder().encode("nope")]), "x.txt");
  const bad = await callJson(wave5, env, "POST", "/api/tools/screenshot", undefined, badForm);
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /not a recognized image/);
});

test("error helper explains and keeps history", async () => {
  const { wave5 } = makeWave5();
  const env = mockEnv();
  const ok = await callJson(wave5, env, "POST", "/api/tools/error",
    { error: "TypeError: cannot read properties of undefined (reading 'map')", context: "loading the list" });
  assert.equal(ok.status, 200);
  assert.match(ok.data.answer, /AI-ANSWER/);
  const history = await callJson(wave5, env, "GET", "/api/tools/errors");
  assert.equal(history.data.errors.length, 1);
  const empty = await callJson(wave5, env, "POST", "/api/tools/error", { error: "  " });
  assert.equal(empty.status, 400);
});

test("wave5 source has no password fields, no emoji, no secret logging", async () => {
  const source = await readFile(new URL("./hub-wave5.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /type\s*=\s*["']password["']/);
  assert.doesNotMatch(source, /console\.log/);
  assert.doesNotMatch(source, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test("worker wires wave5: routes after auth, Tools view, v1.15.0, zero password fields", async () => {
  const worker = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  assert.ok(worker.includes('import { createHubWave5 } from "./hub-wave5.mjs"'));
  assert.ok(worker.includes("const wave5Response=await hubWave5.handle(request,env,url)"));
  assert.ok(worker.includes('version:"1.15.0"'));
  assert.ok(worker.includes('id="view-tools"'));
  assert.ok(worker.includes('data-view="tools"'));
  for (const id of ["pdfCard", "codeCard", "apiCard", "summarizeCard", "translateCard",
    "writingCard", "researchCard", "chartsCard", "shotCard", "errorCard"]) {
    assert.ok(worker.includes('id="' + id + '"'), id);
  }
  assert.doesNotMatch(worker, /type="password"/);
  const authIndex = worker.indexOf("authorizeToken(supplied,env)");
  const wave5Index = worker.indexOf("hubWave5.handle(request,env,url)");
  assert.ok(authIndex > 0 && wave5Index > authIndex, "wave5 routes sit behind hub auth");
});

test("embedded wave5 UI escapes survive the html template literal", async () => {
  const worker = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  // In the worker source (inside a template literal) a served "\n" must be
  // written "\\n", otherwise the page script gets a raw newline in a string.
  assert.ok(worker.includes('join("\\\\n")'), "escaped newline join present");
  assert.ok(worker.includes('text+="\\\\n[output capped'), "escaped newline output present");
});

test("CSP allows the blob code-runner worker and blob image previews", async () => {
  const worker = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  assert.ok(worker.includes("worker-src 'self' blob:"));
  assert.ok(worker.includes("img-src 'self' data: blob:"));
});
