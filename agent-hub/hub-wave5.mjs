// Agent Hub Wave 5 (v1.15.0): tools — PDF merge/split/text, sandboxed
// code runner (client-side Web Worker; snippets saved here), API
// playground, summarize-URL, translate, writing studio with versions,
// multi-source research reports with citations, CSV data charts,
// screenshot explainer (vision lane), error helper.
//
// Wiring (main worker, AFTER hub auth, same slot as wave1-4):
//   const wave5 = createHubWave5({ json, recordActivity, uploadBytes,
//     getProviderKeys, getDefaultModel, callRouted });
//   const res = await wave5.handle(request, env, url);
//
// KV keys owned here (single-key indexes; KV list() lags writes):
//   w5:snippets [ {id,name,code,createdAt,updatedAt} ]
//   w5:apireqs  [ {id,name,method,url,headers,body,createdAt} ]
//   w5:writing  [ {id,title,versions:[{id,at,mode,tone,text}],...} ]
//   w5:reports  [ {id,topic,report,sources,file,createdAt} ]
//   w5:errors   [ {id,error,answer,createdAt} ] (newest last, cap 20)
//
// Security notes:
// - Every user-supplied URL fetch goes through assertPublicUrl: http(s)
//   only, no embedded credentials, no localhost / .local / .internal,
//   no private/reserved/CGNAT/link-local literal IPs (v4 + v6), and
//   redirects are followed manually with each hop re-validated.
//   Hostnames that resolve to private addresses via DNS cannot be
//   checked from inside a Worker; the platform fetch is the backstop
//   and that bound is stated in the UI.
// - The code runner never runs on the server and never sees hub
//   secrets: it is a Blob Web Worker in Blaze's browser with fetch /
//   XHR / WebSocket / importScripts removed, a hard terminate timeout
//   and an output cap (buildRunnerSource below is the exact source).
// - PDF merge/split uses vendored pdf-lib 1.17.1 (pdf-lib.mjs, MIT,
//   no CDN at runtime). Text extraction is our own content-stream
//   parser with ToUnicode CMap support; scanned/image PDFs honestly
//   return no text instead of a fake OCR claim.

import { PDFLib } from "./pdf-lib.mjs";

export const HUB_HOST = "free-ai-agent-hub.blueblazer82.workers.dev";
export const LIMITS5 = {
  pdfFileBytes: 25 * 1024 * 1024,
  pdfMergeFiles: 10,
  pdfMergeBytes: 50 * 1024 * 1024,
  pdfPages: 500,
  pdfTextChars: 200000,
  codeChars: 20000,
  codeTimeoutMs: 5000,
  codeOutputChars: 32768,
  apiBodyChars: 262144,
  apiResponseBytes: 512 * 1024,
  fetchBytes: 1536 * 1024,
  summarizeChars: 12000,
  translateChars: 20000,
  writingChars: 12000,
  csvChars: 1024 * 1024,
  csvRows: 5000,
  imageBytes: 10 * 1024 * 1024,
  errorChars: 8000
};
const KEYS = {
  snippets: "w5:snippets", apireqs: "w5:apireqs", writing: "w5:writing",
  reports: "w5:reports", errors: "w5:errors"
};
export const LANGUAGES = [
  "Spanish", "French", "German", "Portuguese", "Italian", "Dutch",
  "Russian", "Ukrainian", "Polish", "Turkish", "Arabic", "Hebrew",
  "Hindi", "Bengali", "Urdu", "Chinese (Simplified)", "Chinese (Traditional)",
  "Japanese", "Korean", "Vietnamese", "Thai", "Indonesian", "Tagalog",
  "Swahili", "English"
];
export const WRITING_MODES = ["draft", "rewrite", "polish", "shorten", "expand", "fix-grammar"];
export const WRITING_TONES = ["keep my voice", "friendly", "professional", "formal", "casual", "confident", "funny", "simple and clear"];

// ---- pure helpers (exported for tests) ------------------------------------

export function httpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}
export function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
function cleanText(value, max) {
  return String(value ?? "").slice(0, max);
}

// SSRF guard. Returns a URL object or throws httpError.
export function assertPublicUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim()); }
  catch { throw httpError("Provide a valid URL, starting with https://"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw httpError("Only http and https URLs are allowed.");
  }
  if (url.username || url.password) throw httpError("URLs with embedded credentials are not allowed.");
  let host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) throw httpError("That URL has no host.");
  if (host === HUB_HOST) throw httpError("The hub will not fetch itself.");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host.endsWith(".intranet") || host.endsWith(".home") ||
      host === "metadata.google.internal") {
    throw httpError("That host is not allowed (local or internal name).");
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    const blocked =
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||          // CGNAT
      (a === 169 && b === 254) ||                    // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 88 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) ||                      // TEST-NET-3
      a >= 224;                                      // multicast / reserved / broadcast
    if (blocked) throw httpError("Private or reserved IP hosts are not allowed.");
    return url;
  }
  if (host.includes(":")) {
    // IPv6 literal: block loopback, unspecified, link-local, unique-local,
    // and v4-mapped forms; allow other public v6 literals.
    const h = host.toLowerCase();
    if (h === "::1" || h === "::" || h.startsWith("fe8") || h.startsWith("fe9") ||
        h.startsWith("fea") || h.startsWith("feb") || h.startsWith("fc") ||
        h.startsWith("fd") || h.startsWith("::ffff:")) {
      throw httpError("Private or reserved IP hosts are not allowed.");
    }
    return url;
  }
  if (!host.includes(".")) throw httpError("Provide a full public hostname (with a dot).");
  if (!/^[a-z0-9.-]+$/.test(host)) throw httpError("That hostname is not allowed.");
  return url;
}

// Headers a user may set in the API playground. Hop-by-hop and framing
// headers are stripped so the request cannot be smuggled or reframed.
const BLOCKED_HEADERS = new Set([
  "host", "content-length", "connection", "transfer-encoding", "te",
  "trailer", "upgrade", "keep-alive", "proxy-authorization", "proxy-connection"
]);
export function cleanHeaders(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const [rawName, rawValue] of Object.entries(input).slice(0, 30)) {
    const name = String(rawName || "").trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name) || BLOCKED_HEADERS.has(name)) continue;
    const value = String(rawValue ?? "").replace(/[\r\n]/g, " ").slice(0, 4096);
    out[name] = value;
  }
  return out;
}

// Minimal HTML -> readable text (no DOM in Workers). Strips script /
// style / nav / header / footer / aside, keeps headings + paragraphs.
export function extractHtmlText(html) {
  const source = String(html || "").slice(0, LIMITS5.fetchBytes);
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).trim().slice(0, 300) : "";
  let body = source
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const main = body.match(/<main[^>]*>([\s\S]*?)<\/main>/i) ||
               body.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  if (main && main[1].length > 400) body = main[1];
  else {
    body = body
      .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
      .replace(/<header[\s\S]*?<\/header>/gi, " ")
      .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
      .replace(/<aside[\s\S]*?<\/aside>/gi, " ");
  }
  const text = decodeEntities(body
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .split("\n").map(line => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, i, arr) => line && line !== arr[i - 1])
    .join("\n")
    .trim();
  return { title, text };
}
export function decodeEntities(text) {
  return String(text || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => safeCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => safeCodePoint(Number(n)))
    .replace(/&amp;/gi, "&");
}
function safeCodePoint(n) {
  try { return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
  catch { return ""; }
}

// "1-3, 5, 8-" -> sorted unique 0-based indexes, validated vs pageCount.
export function parsePageSpec(spec, pageCount) {
  const text = String(spec || "").trim();
  if (!text) throw httpError("Tell me which pages, like 1-3,5 — or leave it blank in the UI for all pages.");
  const picked = new Set();
  for (const part of text.split(",")) {
    const m = part.trim().match(/^(\d+)?\s*(?:-\s*(\d+)?)?$/);
    if (!m || (!m[1] && !m[2])) throw httpError("Page list not understood: \"" + part.trim() + "\". Use forms like 1-3,5,8-");
    let start = m[1] ? Number(m[1]) : 1;
    let end = part.includes("-") ? (m[2] ? Number(m[2]) : pageCount) : start;
    if (start < 1 || end < start || end > pageCount) {
      throw httpError("Pages must be between 1 and " + pageCount + " (got \"" + part.trim() + "\").");
    }
    for (let p = start; p <= end; p++) picked.add(p - 1);
  }
  if (!picked.size) throw httpError("No pages selected.");
  return [...picked].sort((a, b) => a - b);
}

// CSV parser: quoted fields, embedded commas/newlines, CRLF, delimiter
// sniffing (comma / semicolon / tab). Returns headers + row arrays.
export function parseCsv(text) {
  const source = String(text || "").replace(/^\uFEFF/, "");
  if (!source.trim()) throw httpError("Paste CSV data or choose a CSV file first.");
  const firstLine = source.split(/\r?\n/)[0] || "";
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (const ch of firstLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch in counts) counts[ch]++;
  }
  const delim = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delim) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some(cell => cell.trim() !== "")) rows.push(row);
      row = [];
      if (rows.length > LIMITS5.csvRows + 1) break;
    } else field += ch;
  }
  row.push(field);
  if (row.some(cell => cell.trim() !== "")) rows.push(row);
  if (rows.length < 2) throw httpError("CSV needs a header row plus at least one data row.");
  const width = Math.min(20, Math.max(...rows.map(r => r.length)));
  const headers = rows[0].slice(0, width).map((h, i) => h.trim() || ("column " + (i + 1)));
  const data = rows.slice(1, LIMITS5.csvRows + 1).map(r =>
    Array.from({ length: width }, (_, i) => (r[i] ?? "").trim()));
  return { headers, rows: data, delimiter: delim === "\t" ? "tab" : delim, truncated: rows.length > LIMITS5.csvRows + 1 };
}

function toNumber(value) {
  if (value === "" || value == null) return null;
  const cleaned = String(value).replace(/[$,%\s]/g, "");
  if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}
export function chartData(csv) {
  const { headers, rows, delimiter, truncated } = parseCsv(csv);
  const numericCols = [];
  headers.forEach((header, col) => {
    let numeric = 0, seen = 0;
    for (const r of rows) {
      if (r[col] === "") continue;
      seen++;
      if (toNumber(r[col]) !== null) numeric++;
    }
    if (seen > 0 && numeric / seen >= 0.8) numericCols.push(col);
  });
  if (!numericCols.length) {
    throw httpError("No numeric columns found — charts need at least one column of numbers. Headers seen: " + headers.join(", "));
  }
  const labelCol = headers.findIndex((_, i) => !numericCols.includes(i));
  const labels = rows.map((r, i) => labelCol >= 0 && r[labelCol] ? r[labelCol].slice(0, 40) : String(i + 1));
  const series = numericCols.slice(0, 4).map(col => ({
    name: headers[col],
    values: rows.map(r => toNumber(r[col]))
  }));
  const stats = numericCols.map(col => {
    const values = rows.map(r => toNumber(r[col])).filter(v => v !== null).sort((a, b) => a - b);
    const sum = values.reduce((a, b) => a + b, 0);
    return {
      name: headers[col], count: values.length,
      min: values[0], max: values[values.length - 1],
      mean: values.length ? sum / values.length : null,
      median: values.length ? values[Math.floor(values.length / 2)] : null,
      sum
    };
  });
  const pointCap = 200;
  return {
    headers, rowCount: rows.length, delimiter, truncatedRows: truncated,
    labelName: labelCol >= 0 ? headers[labelCol] : "row",
    labels: labels.slice(0, pointCap),
    series: series.map(s => ({ name: s.name, values: s.values.slice(0, pointCap) })),
    pointsTruncated: rows.length > pointCap,
    stats,
    previewRows: rows.slice(0, 8)
  };
}

// ---- sandboxed code runner source (runs in the browser, never here) ------
// The exact source the UI puts in a Blob Worker. Exported so tests run
// the same bytes: no fetch/XHR/WebSocket/importScripts, console output
// capped, completion + errors reported once. The hard time limit is
// enforced by the page terminating the worker (a runaway loop cannot
// stop termination), which the live proof exercises.
export function buildRunnerSource(code, outputCap = LIMITS5.codeOutputChars) {
  const cap = Math.max(1024, Math.min(262144, Number(outputCap) || LIMITS5.codeOutputChars));
  return [
    "\"use strict\";",
    "const __post = self.postMessage.bind(self);",
    "let __out = \"\", __truncated = false;",
    "const __cap = " + cap + ";",
    "function __fmt(v) {",
    "  if (typeof v === \"string\") return v;",
    "  if (v instanceof Error) return v.name + \": \" + v.message;",
    "  try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; }",
    "  catch (e) { try { return String(v); } catch (e2) { return \"[unprintable]\"; } }",
    "}",
    "function __write(line) {",
    "  if (__truncated) return;",
    "  if (__out.length + line.length > __cap) {",
    "    __out += line.slice(0, Math.max(0, __cap - __out.length));",
    "    __truncated = true;",
    "    return;",
    "  }",
    "  __out += line;",
    "}",
    "const __console = {",
    "  log: (...a) => __write(a.map(__fmt).join(\" \") + \"\\n\"),",
    "  info: (...a) => __write(a.map(__fmt).join(\" \") + \"\\n\"),",
    "  warn: (...a) => __write(\"warn: \" + a.map(__fmt).join(\" \") + \"\\n\"),",
    "  error: (...a) => __write(\"error: \" + a.map(__fmt).join(\" \") + \"\\n\"),",
    "  debug: (...a) => __write(a.map(__fmt).join(\" \") + \"\\n\")",
    "};",
    // Remove every network / escape hatch before user code runs.
    "for (const name of [\"fetch\",\"XMLHttpRequest\",\"WebSocket\",\"EventSource\",",
    "    \"importScripts\",\"Worker\",\"SharedWorker\",\"caches\",\"indexedDB\"]) {",
    "  try { Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false }); }",
    "  catch (e) { try { self[name] = undefined; } catch (e2) {} }",
    "}",
    "try { if (self.navigator) Object.defineProperty(self.navigator, \"sendBeacon\", { value: undefined }); } catch (e) {}",
    "try { self.postMessage = undefined; } catch (e) {}",
    "const console = __console;",
    "(async () => {",
    String(code || ""),
    "})().then(",
    "  value => __post({ ok: true, output: __out, truncated: __truncated,",
    "    result: value === undefined ? null : __fmt(value).slice(0, 4096) }),",
    "  error => __post({ ok: false, output: __out, truncated: __truncated,",
    "    error: (error && error.name ? error.name + \": \" : \"\") +",
    "      String(error && error.message ? error.message : error).slice(0, 2000) })",
    ");"
  ].join("\n");
}

// ---- PDF (vendored pdf-lib + own text extractor) ---------------------------

async function loadPdf(bytes, label) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.length < 5 || String.fromCharCode(...view.subarray(0, 5)) !== "%PDF-") {
    throw httpError(label + " is not a PDF file (missing %PDF header).");
  }
  try {
    return await PDFLib.PDFDocument.load(view, { ignoreEncryption: false, updateMetadata: false });
  } catch (error) {
    const detail = String(error?.message || error || "");
    if (/encrypt/i.test(detail)) {
      throw httpError(label + " is password-encrypted. Encrypted PDFs cannot be merged, split, or read here — unlock it first, then retry.", 422);
    }
    throw httpError(label + " could not be read as a PDF (" + detail.slice(0, 160) + ").", 422);
  }
}
export async function pdfInfo(bytes, label = "File") {
  const doc = await loadPdf(bytes, label);
  return {
    pages: doc.getPageCount(),
    title: doc.getTitle() || null,
    author: doc.getAuthor() || null,
    size: bytes.length
  };
}
export async function mergePdfs(list) {
  if (!Array.isArray(list) || list.length < 2) throw httpError("Pick at least two PDFs to merge.");
  if (list.length > LIMITS5.pdfMergeFiles) throw httpError("Merge at most " + LIMITS5.pdfMergeFiles + " PDFs at once.");
  const out = await PDFLib.PDFDocument.create();
  let totalPages = 0;
  const perFile = [];
  for (const item of list) {
    const doc = await loadPdf(item.bytes, item.name || "File");
    const count = doc.getPageCount();
    totalPages += count;
    if (totalPages > LIMITS5.pdfPages) throw httpError("Merged PDF would exceed " + LIMITS5.pdfPages + " pages.");
    const copied = await out.copyPages(doc, doc.getPageIndices());
    for (const page of copied) out.addPage(page);
    perFile.push({ name: item.name || "file.pdf", pages: count });
  }
  out.setTitle("Merged by Agent Hub");
  const bytes = await out.save();
  return { bytes, pages: totalPages, perFile };
}
export async function splitPdf(bytes, spec, label = "File") {
  const doc = await loadPdf(bytes, label);
  const indexes = parsePageSpec(spec, doc.getPageCount());
  const out = await PDFLib.PDFDocument.create();
  const copied = await out.copyPages(doc, indexes);
  for (const page of copied) out.addPage(page);
  const result = await out.save();
  return { bytes: result, pages: indexes.length, sourcePages: doc.getPageCount(), picked: indexes.map(i => i + 1) };
}

// ToUnicode CMap: bfchar + bfrange (array and range forms).
export function parseToUnicode(cmapText) {
  const map = new Map();
  const text = String(cmapText || "");
  const hexToString = hex => {
    let out = "";
    for (let i = 0; i + 3 < hex.length + 1 && i < hex.length; i += 4) {
      const code = parseInt(hex.slice(i, i + 4), 16);
      if (Number.isFinite(code)) out += String.fromCharCode(code);
    }
    return out;
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      map.set(parseInt(m[1], 16), hexToString(m[2]));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const line of block[1].split("\n")) {
      const range = line.match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/);
      if (range) {
        const start = parseInt(range[1], 16), end = parseInt(range[2], 16);
        let base = parseInt(range[3], 16);
        for (let code = start; code <= end && code - start < 4096; code++, base++) {
          map.set(code, String.fromCharCode(base));
        }
        continue;
      }
      const array = line.match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]*)\]/);
      if (array) {
        let code = parseInt(array[1], 16);
        for (const item of array[3].matchAll(/<([0-9a-fA-F]+)>/g)) {
          map.set(code++, hexToString(item[1]));
        }
      }
    }
  }
  return map;
}

const WIN_ANSI_EXTRA = {
  0x80: "\u20AC", 0x82: "\u201A", 0x83: "\u0192", 0x84: "\u201E", 0x85: "\u2026",
  0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02C6", 0x89: "\u2030", 0x8A: "\u0160",
  0x8B: "\u2039", 0x8C: "\u0152", 0x8E: "\u017D", 0x91: "\u2018", 0x92: "\u2019",
  0x93: "\u201C", 0x94: "\u201D", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02DC", 0x99: "\u2122", 0x9A: "\u0161", 0x9B: "\u203A", 0x9C: "\u0153",
  0x9E: "\u017E", 0x9F: "\u0178"
};
function decodePdfBytes(bytes, toUnicode) {
  if (!bytes.length) return "";
  if (toUnicode && toUnicode.size) {
    // Prefer 2-byte codes when they actually hit the map.
    if (bytes.length % 2 === 0) {
      let hits = 0, total = bytes.length / 2, out = "";
      for (let i = 0; i < bytes.length; i += 2) {
        const mapped = toUnicode.get((bytes[i] << 8) | bytes[i + 1]);
        if (mapped !== undefined) { hits++; out += mapped; }
      }
      if (hits >= Math.max(1, total * 0.6)) return out;
    }
    let hits = 0, out = "";
    for (const b of bytes) {
      const mapped = toUnicode.get(b);
      if (mapped !== undefined) { hits++; out += mapped; } else out += String.fromCharCode(b);
    }
    if (hits > 0) return out;
  }
  // UTF-16BE pattern (00 xx 00 xx ...) without a CMap.
  if (bytes.length >= 4 && bytes.length % 2 === 0 &&
      bytes.filter((_, i) => i % 2 === 0).every(b => b === 0)) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out;
  }
  return [...bytes].map(b => WIN_ANSI_EXTRA[b] || String.fromCharCode(b)).join("");
}

// Tokenize one content stream and pull text-showing operations.
export function textFromContentStream(content, fonts) {
  const source = typeof content === "string" ? content : new TextDecoder("latin1").decode(content);
  let out = "", currentFont = null;
  const stack = [];
  let i = 0;
  const pushText = bytes => { out += decodePdfBytes(bytes, fonts?.get(currentFont)); };
  while (i < source.length) {
    const ch = source[i];
    if (ch === "%") { while (i < source.length && source[i] !== "\n") i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "(") {
      let depth = 1, bytes = [];
      i++;
      while (i < source.length && depth > 0) {
        const c = source[i];
        if (c === "\\") {
          const next = source[i + 1];
          if (next === "n") { bytes.push(10); i += 2; }
          else if (next === "r") { bytes.push(13); i += 2; }
          else if (next === "t") { bytes.push(9); i += 2; }
          else if (next === "(" || next === ")" || next === "\\") { bytes.push(next.charCodeAt(0)); i += 2; }
          else if (/[0-7]/.test(next || "")) {
            let octal = "";
            while (octal.length < 3 && /[0-7]/.test(source[i + 1 + octal.length] || "")) octal += source[i + 1 + octal.length];
            bytes.push(parseInt(octal, 8) & 0xff);
            i += 1 + octal.length;
          } else if (next === "\n") i += 2;
          else if (next === "\r") { i += 2; if (source[i] === "\n") i++; }
          else { if (next) bytes.push(next.charCodeAt(0)); i += 2; }
        } else if (c === "(") { depth++; bytes.push(40); i++; }
        else if (c === ")") { depth--; if (depth > 0) bytes.push(41); i++; }
        else { bytes.push(c.charCodeAt(0) & 0xff); i++; }
      }
      stack.push({ kind: "string", bytes: Uint8Array.from(bytes) });
      continue;
    }
    if (ch === "<" && source[i + 1] !== "<") {
      const end = source.indexOf(">", i);
      if (end === -1) break;
      const hex = source.slice(i + 1, end).replace(/\s/g, "");
      const bytes = [];
      for (let k = 0; k < hex.length; k += 2) bytes.push(parseInt(hex.slice(k, k + 2).padEnd(2, "0"), 16));
      stack.push({ kind: "string", bytes: Uint8Array.from(bytes) });
      i = end + 1;
      continue;
    }
    if (ch === "[") { stack.push({ kind: "open" }); i++; continue; }
    if (ch === "]") {
      const items = [];
      while (stack.length && stack[stack.length - 1].kind !== "open") items.unshift(stack.pop());
      stack.pop();
      stack.push({ kind: "array", items });
      i++;
      continue;
    }
    if (ch === "/") {
      let j = i + 1;
      while (j < source.length && !/[\s<>\[\]{}()/%]/.test(source[j])) j++;
      stack.push({ kind: "name", value: source.slice(i + 1, j) });
      i = j;
      continue;
    }
    let j = i;
    while (j < source.length && !/[\s<>\[\]{}()/%]/.test(source[j])) j++;
    if (j === i) { i++; continue; }
    const token = source.slice(i, j);
    i = j;
    if (/^-?\d+(\.\d+)?$/.test(token)) { stack.push({ kind: "number", value: Number(token) }); continue; }
    // Operator: consume operands.
    const operands = stack.splice(0, stack.length);
    if (token === "Tf") {
      const name = operands.find(o => o.kind === "name");
      if (name) currentFont = name.value;
    } else if (token === "Tj" || token === "'" || token === '"') {
      const str = operands.filter(o => o.kind === "string").at(-1);
      if (token !== "Tj" && out && !out.endsWith("\n")) out += "\n";
      if (str) pushText(str.bytes);
    } else if (token === "TJ") {
      const array = operands.find(o => o.kind === "array");
      if (array) {
        for (const item of array.items) {
          if (item.kind === "string") pushText(item.bytes);
          else if (item.kind === "number" && item.value < -120 && out && !/[\s\n]$/.test(out)) out += " ";
        }
      }
    } else if (token === "Td" || token === "TD") {
      const nums = operands.filter(o => o.kind === "number");
      if (nums.length >= 2 && Math.abs(nums[1].value) > 2 && out && !out.endsWith("\n")) out += "\n";
      else if (nums.length >= 1 && Math.abs(nums[0].value) > 4 && out && !/[\s\n]$/.test(out)) out += " ";
    } else if (token === "T*" || token === "ET") {
      if (out && !out.endsWith("\n")) out += "\n";
    }
    if (out.length > LIMITS5.pdfTextChars) break;
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function extractPdfText(bytes, label = "File") {
  const doc = await loadPdf(bytes, label);
  const { PDFName, PDFArray, decodePDFRawStream } = PDFLib;
  const pageCount = doc.getPageCount();
  if (pageCount > LIMITS5.pdfPages) throw httpError("PDF has " + pageCount + " pages; text extraction caps at " + LIMITS5.pdfPages + ".");
  const pages = [];
  let totalChars = 0;
  for (const page of doc.getPages()) {
    // Font name -> ToUnicode map for this page.
    const fonts = new Map();
    try {
      const resources = page.node.Resources();
      const fontDict = resources?.lookup?.(PDFName.of("Font"));
      if (fontDict?.keys) {
        for (const key of fontDict.keys()) {
          try {
            const font = fontDict.lookup(key);
            const toUnicodeRef = font?.get?.(PDFName.of("ToUnicode"));
            if (toUnicodeRef) {
              const stream = doc.context.lookup(toUnicodeRef);
              const cmap = new TextDecoder("latin1").decode(decodePDFRawStream(stream).decode());
              fonts.set(key.toString().replace(/^\//, ""), parseToUnicode(cmap));
            }
          } catch { /* one bad font must not kill the page */ }
        }
      }
    } catch { /* resources are best-effort */ }
    let pageText = "";
    try {
      const contents = page.node.Contents();
      const refs = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
      const chunks = [];
      for (const ref of refs) {
        try {
          const stream = doc.context.lookup(ref);
          if (stream) chunks.push(decodePDFRawStream(stream).decode());
        } catch { /* skip undecodable stream */ }
      }
      const merged = chunks.reduce((acc, c) => {
        const next = new Uint8Array(acc.length + c.length + 1);
        next.set(acc); next[acc.length] = 10; next.set(c, acc.length + 1);
        return next;
      }, new Uint8Array(0));
      pageText = textFromContentStream(merged, fonts);
    } catch { pageText = ""; }
    totalChars += pageText.length;
    pages.push(pageText);
    if (totalChars > LIMITS5.pdfTextChars) break;
  }
  const text = pages.join("\n\n").slice(0, LIMITS5.pdfTextChars);
  return {
    pages, text, pageCount,
    chars: text.length,
    note: text.trim()
      ? "Extracted from the PDF text layer. Scanned/image pages have no text layer and come back empty — use OCR in Media studio for those."
      : "No text layer found. This looks like a scanned/image PDF — use OCR in Media studio instead. Nothing was invented."
  };
}

// ---- factory ----------------------------------------------------------------

export function createHubWave5(deps) {
  const { json, recordActivity, uploadBytes, callRouted } = deps;
  const getProviderKeys = deps.getProviderKeys || (async () => []);
  const getDefaultModel = deps.getDefaultModel || (() => null);
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function readList(env, key) {
    const list = parseJson(await env.VAULT.get(key), []);
    return Array.isArray(list) ? list : [];
  }
  async function writeList(env, key, list, cap) {
    await env.VAULT.put(key, JSON.stringify(list.slice(-cap)));
  }
  // KV is eventually consistent: retry briefly before 404ing on an item
  // written seconds ago in another colo (wave 4 lesson).
  async function findWithRetry(env, key, predicate) {
    for (const delay of [0, 1000, 2000]) {
      if (delay) await sleep(delay);
      const list = await readList(env, key);
      const found = list.find(predicate);
      if (found) return { list, found };
    }
    return { list: await readList(env, key), found: null };
  }
  async function readBody(request, maxBytes = 65536) {
    const length = Number(request.headers.get("content-length") || 0);
    if (length > maxBytes) throw httpError("Request too large.", 413);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw httpError("Send a JSON body.");
    return body;
  }
  async function formFiles(request, maxEach, maxTotal, label) {
    const form = await request.formData().catch(() => null);
    if (!form) throw httpError("Send the file as a form upload.");
    const files = [...form.getAll("file"), ...form.getAll("files")]
      .filter(f => f && typeof f.arrayBuffer === "function" && f.size > 0);
    if (!files.length) throw httpError("Choose a " + label + " file first.");
    let total = 0;
    const out = [];
    for (const file of files) {
      if (file.size > maxEach) {
        throw httpError((file.name || label) + " is " + (file.size / 1048576).toFixed(1) +
          " MB; the limit here is " + Math.round(maxEach / 1048576) + " MB per file.", 413);
      }
      total += file.size;
      if (total > maxTotal) throw httpError("Those files total over " + Math.round(maxTotal / 1048576) + " MB, the limit for one request.", 413);
      out.push({ name: file.name || "file", type: file.type || "", bytes: new Uint8Array(await file.arrayBuffer()) });
    }
    return { form, files: out };
  }
  function pdfResponse(bytes, filename, extraHeaders = {}) {
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(filename),
        "content-length": String(bytes.length),
        "cache-control": "no-store", "x-content-type-options": "nosniff",
        ...extraHeaders
      }
    });
  }
  async function askAi(env, system, user, maxTokens = 1200, kind = "tools") {
    const executed = await callRouted(env, {
      provider: "auto", taskText: user.slice(0, 500), fallback: true, kind, maxTokens,
      messages: [{ role: "system", content: system }, { role: "user", content: user }]
    });
    return { text: String(executed.result || "").trim(), provider: executed.provider, model: executed.model || null };
  }
  async function saveTextToVault(env, filename, text, caption) {
    const bytes = new TextEncoder().encode(text);
    return uploadBytes(env, { bytes, filename, mimeType: "text/markdown", caption: caption.slice(0, 300) });
  }

  // Guarded fetch: manual redirects, each hop re-validated, byte cap,
  // timeout. Returns {status, headers, bytes, finalUrl, redirects}.
  async function guardedFetch(rawUrl, options = {}) {
    const method = options.method || "GET";
    const timeoutMs = options.timeoutMs || 20000;
    const maxBytes = options.maxBytes || LIMITS5.fetchBytes;
    const maxRedirects = options.maxRedirects ?? 3;
    let url = assertPublicUrl(rawUrl);
    let currentMethod = method;
    let body = options.body ?? null;
    const redirects = [];
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const response = await fetchImpl(url.toString(), {
        method: currentMethod,
        headers: { "user-agent": "AgentHub/1.15 (+private hub tools)", accept: "*/*", ...(options.headers || {}) },
        body: currentMethod === "GET" || currentMethod === "HEAD" ? undefined : body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs)
      }).catch(error => {
        throw httpError("Fetch failed for " + url.hostname + ": " +
          String(error?.message || error).slice(0, 160), 502);
      });
      const location = response.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(response.status) && location) {
        if (hop === maxRedirects) throw httpError("Too many redirects (over " + maxRedirects + ").", 502);
        const next = new URL(location, url);
        redirects.push({ from: url.toString(), to: next.toString(), status: response.status });
        url = assertPublicUrl(next.toString()); // re-validate every hop
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === "POST")) {
          currentMethod = "GET"; body = null;
        }
        continue;
      }
      const bytes = await readCapped(response, maxBytes);
      return {
        status: response.status, statusText: response.statusText || "",
        headers: response.headers, bytes: bytes.data, truncated: bytes.truncated,
        finalUrl: url.toString(), redirects
      };
    }
    throw httpError("Too many redirects.", 502);
  }
  async function readCapped(response, maxBytes) {
    if (!response.body) return { data: new Uint8Array(0), truncated: false };
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0, truncated = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        truncated = true;
        const keep = value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes)));
        if (keep.length) chunks.push(keep);
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
    const data = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
    return { data, truncated };
  }

  // ---- PDF tools --------------------------------------------------------------

  async function pdfInfoRoute(request, env) {
    const { files } = await formFiles(request, LIMITS5.pdfFileBytes, LIMITS5.pdfFileBytes, "PDF");
    return json({ file: files[0].name, ...(await pdfInfo(files[0].bytes, files[0].name)) });
  }
  async function pdfMergeRoute(request, env) {
    const { files } = await formFiles(request, LIMITS5.pdfFileBytes, LIMITS5.pdfMergeBytes, "PDF");
    const merged = await mergePdfs(files);
    await recordActivity(env, { kind: "tools", title: "PDFs merged", detail: files.length + " files, " + merged.pages + " pages", ok: true }).catch(() => {});
    return pdfResponse(merged.bytes, "merged-" + Date.now() + ".pdf", {
      "x-hub-pages": String(merged.pages), "x-hub-files": String(files.length)
    });
  }
  async function pdfSplitRoute(request, env) {
    const { form, files } = await formFiles(request, LIMITS5.pdfFileBytes, LIMITS5.pdfFileBytes, "PDF");
    const spec = String(form.get("pages") || "").trim();
    const split = await splitPdf(files[0].bytes, spec, files[0].name);
    await recordActivity(env, { kind: "tools", title: "PDF pages extracted", detail: split.picked.join(",") + " of " + split.sourcePages, ok: true }).catch(() => {});
    const base = files[0].name.replace(/\.pdf$/i, "") || "document";
    return pdfResponse(split.bytes, base + "-pages-" + split.picked.join("-") + ".pdf", {
      "x-hub-pages": String(split.pages), "x-hub-source-pages": String(split.sourcePages)
    });
  }
  async function pdfTextRoute(request, env) {
    const { files } = await formFiles(request, LIMITS5.pdfFileBytes, LIMITS5.pdfFileBytes, "PDF");
    const result = await extractPdfText(files[0].bytes, files[0].name);
    return json({ file: files[0].name, ...result });
  }

  // ---- generic saved-list CRUD (snippets / api requests) ----------------------

  function listRoutes(key, cap, build, label) {
    return {
      async list(env) { return json({ items: (await readList(env, key)).slice().reverse() }); },
      async create(request, env) {
        const body = await readBody(request, 262144);
        const item = build(body);
        const list = await readList(env, key);
        if (body.id) {
          const existing = list.findIndex(i => i.id === body.id);
          if (existing >= 0) {
            item.id = body.id;
            item.createdAt = list[existing].createdAt;
            list[existing] = item;
            await writeList(env, key, list, cap);
            return json({ item });
          }
        }
        list.push(item);
        await writeList(env, key, list, cap);
        return json({ item }, 201);
      },
      async remove(env, id) {
        const { list, found } = await findWithRetry(env, key, i => i.id === id);
        if (!found) throw httpError(label + " not found.", 404);
        await writeList(env, key, list.filter(i => i.id !== id), cap);
        return json({ deleted: true, item: found, note: "Undo restores it." });
      },
      async restore(request, env, id) {
        const body = await readBody(request, 262144);
        if (!body.item || body.item.id !== id) throw httpError("Send the item to restore.");
        const list = await readList(env, key);
        if (!list.some(i => i.id === id)) { list.push(body.item); await writeList(env, key, list, cap); }
        return json({ restored: true, id });
      }
    };
  }
  const snippets = listRoutes(KEYS.snippets, 100, body => {
    const code = cleanText(body.code, LIMITS5.codeChars);
    if (!code.trim()) throw httpError("Write some code first.");
    return {
      id: crypto.randomUUID(),
      name: cleanText(body.name, 80).trim() || "Untitled snippet",
      code, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
  }, "Snippet");
  const apiRequests = listRoutes(KEYS.apireqs, 100, body => {
    const url = assertPublicUrl(body.url).toString();
    const method = String(body.method || "GET").toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)) throw httpError("Unsupported method.");
    return {
      id: crypto.randomUUID(),
      name: cleanText(body.name, 80).trim() || method + " " + new URL(url).hostname,
      method, url, headers: cleanHeaders(body.headers),
      body: cleanText(body.body, LIMITS5.apiBodyChars),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
  }, "Saved request");

  // ---- API playground -----------------------------------------------------------

  async function apiSend(request, env) {
    const body = await readBody(request, 524288);
    const method = String(body.method || "GET").toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)) throw httpError("Unsupported method.");
    const headers = cleanHeaders(body.headers);
    const payload = method === "GET" || method === "HEAD" ? null : cleanText(body.body, LIMITS5.apiBodyChars);
    const start = Date.now();
    const result = await guardedFetch(body.url, {
      method, headers, body: payload, timeoutMs: 15000, maxBytes: LIMITS5.apiResponseBytes
    });
    const responseHeaders = {};
    result.headers.forEach((value, name) => {
      responseHeaders[name] = name === "set-cookie" ? "(hidden — cookie values are not shown)" : value.slice(0, 500);
    });
    const text = new TextDecoder().decode(result.bytes);
    let pretty = null;
    try { pretty = JSON.stringify(JSON.parse(text), null, 2).slice(0, LIMITS5.apiResponseBytes); } catch { /* not JSON */ }
    await recordActivity(env, { kind: "tools", title: "API playground " + method, detail: new URL(result.finalUrl).hostname + " -> " + result.status, ok: result.status < 400 }).catch(() => {});
    return json({
      status: result.status, statusText: result.statusText, timeMs: Date.now() - start,
      finalUrl: result.finalUrl, redirects: result.redirects,
      headers: responseHeaders, body: text, prettyJson: pretty,
      truncated: result.truncated,
      note: result.truncated ? "Response was larger than 512 KB and was cut off." : null
    });
  }

  // ---- summarize URL --------------------------------------------------------------

  async function summarizeUrl(request, env) {
    const body = await readBody(request);
    const result = await guardedFetch(body.url, { timeoutMs: 20000 });
    if (result.status >= 400) throw httpError("That URL answered HTTP " + result.status + ", so there was nothing to summarize.", 502);
    const contentType = result.headers.get("content-type") || "";
    const raw = new TextDecoder().decode(result.bytes);
    let title = "", text = "";
    if (/html/i.test(contentType) || /^\s*</.test(raw)) {
      ({ title, text } = extractHtmlText(raw));
    } else if (/text|json|xml/i.test(contentType)) {
      text = raw.replace(/\s+\n/g, "\n").trim();
    } else {
      throw httpError("That URL returned " + (contentType || "an unknown type") + " — only web pages and text can be summarized.", 422);
    }
    if (text.length < 200) {
      throw httpError("Only " + text.length + " characters of readable text came back. The page probably needs JavaScript to render, which this fetcher does not run. Nothing was invented.", 422);
    }
    const clipped = text.slice(0, LIMITS5.summarizeChars);
    const ai = await askAi(env,
      "You summarize web pages for Blaze. Use ONLY the page text provided. " +
      "Reply with exactly two sections: 'Summary' (3-5 sentences) and 'Key points' (3-6 short bullets starting with '- '). " +
      "Never invent facts that are not in the text.",
      "Page title: " + (title || "(untitled)") + "\nURL: " + result.finalUrl + "\n\n" + clipped,
      900, "summarize");
    let file = null, saveError = null;
    if (body.save) {
      try {
        file = await saveTextToVault(env, "summary-" + Date.now() + ".md",
          "# " + (title || result.finalUrl) + "\n\nSource: " + result.finalUrl + "\n\n" + ai.text + "\n",
          "Summary of " + result.finalUrl);
      } catch (error) { saveError = String(error?.message || error).slice(0, 200); }
    }
    await recordActivity(env, { kind: "tools", title: "URL summarized", detail: new URL(result.finalUrl).hostname, ok: true }).catch(() => {});
    return json({
      title: title || null, finalUrl: result.finalUrl, redirects: result.redirects,
      extractedChars: text.length, usedChars: clipped.length, truncatedFetch: result.truncated,
      summary: ai.text, provider: ai.provider, model: ai.model, file, saveError
    });
  }

  // ---- translate --------------------------------------------------------------------

  async function translate(request, env) {
    const body = await readBody(request, 262144);
    const text = cleanText(body.text, LIMITS5.translateChars + 1);
    if (!text.trim()) throw httpError("Type or paste text to translate first.");
    if (text.length > LIMITS5.translateChars) {
      throw httpError("Text is " + text.length + " characters; the limit is " + LIMITS5.translateChars + " per run. Split the document and translate in parts.", 413);
    }
    const target = LANGUAGES.includes(body.target) ? body.target : null;
    if (!target) throw httpError("Pick a target language from the list.");
    const source = body.source && body.source !== "auto" && LANGUAGES.includes(body.source) ? body.source : null;
    // Chunk long documents on paragraph boundaries so no single call is huge.
    const chunks = [];
    let current = "";
    for (const para of text.split(/\n{2,}/)) {
      if (current && current.length + para.length > 4000) { chunks.push(current); current = para; }
      else current = current ? current + "\n\n" + para : para;
      while (current.length > 4000) { chunks.push(current.slice(0, 4000)); current = current.slice(4000); }
    }
    if (current) chunks.push(current);
    const parts = [];
    let provider = null, model = null;
    for (const chunk of chunks) {
      const ai = await askAi(env,
        "You are a translator. Translate the user's text into " + target +
        (source ? " (the source language is " + source + ")" : " (detect the source language)") +
        ". Output ONLY the translation, preserving paragraphs, line breaks, numbers and formatting. " +
        "Do not add explanations, quotes, or notes.",
        chunk, 2000, "translate");
      parts.push(ai.text);
      provider = ai.provider; model = ai.model;
    }
    const translated = parts.join("\n\n");
    let file = null, saveError = null;
    if (body.save) {
      try {
        file = await saveTextToVault(env, "translation-" + target.toLowerCase().replace(/[^a-z]+/g, "-") + "-" + Date.now() + ".md",
          translated + "\n", "Translated to " + target);
      } catch (error) { saveError = String(error?.message || error).slice(0, 200); }
    }
    return json({ translated, target, source: source || "auto-detected", chunks: chunks.length, provider, model, file, saveError });
  }

  // ---- writing studio ------------------------------------------------------------------

  async function writingRun(request, env) {
    const body = await readBody(request, 262144);
    const text = cleanText(body.text, LIMITS5.writingChars);
    if (!text.trim()) throw httpError("Write or paste something first.");
    const mode = WRITING_MODES.includes(body.mode) ? body.mode : "polish";
    const tone = WRITING_TONES.includes(body.tone) ? body.tone : "keep my voice";
    const instructions = {
      "draft": "Write a complete first draft from the user's brief/notes. Match the requested tone.",
      "rewrite": "Rewrite the text so it reads better while keeping every fact and the same meaning.",
      "polish": "Polish the text: fix flow, clarity and word choice with light edits. Keep the author's voice and meaning.",
      "shorten": "Make the text noticeably shorter while keeping every important point.",
      "expand": "Expand the text with helpful detail and smoother transitions. Do not invent facts, names, or numbers.",
      "fix-grammar": "Fix grammar, spelling and punctuation only. Change nothing else."
    };
    const ai = await askAi(env,
      "You are Blaze's writing studio. " + instructions[mode] +
      " Tone: " + tone + ". Output ONLY the resulting text — no preamble, no explanations, no markdown fences.",
      text, 2000, "writing");
    if (!ai.text) throw httpError("The writing model returned nothing. Nothing was faked.", 502);
    const docs = await readList(env, KEYS.writing);
    let doc = body.docId ? docs.find(d => d.id === body.docId) : null;
    if (!doc) {
      doc = {
        id: crypto.randomUUID(),
        title: cleanText(body.title, 80).trim() || text.trim().split("\n")[0].slice(0, 60) || "Untitled",
        versions: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      // Version 1 is the original, so Undo/restore always has it.
      doc.versions.push({ id: crypto.randomUUID(), at: new Date().toISOString(), mode: "original", tone: null, text });
      docs.push(doc);
    }
    const version = { id: crypto.randomUUID(), at: new Date().toISOString(), mode, tone, text: ai.text };
    doc.versions.push(version);
    doc.versions = doc.versions.slice(-20);
    doc.updatedAt = new Date().toISOString();
    await writeList(env, KEYS.writing, docs, 50);
    return json({ result: ai.text, mode, tone, provider: ai.provider, model: ai.model, doc });
  }
  async function writingDocs(env) {
    const docs = await readList(env, KEYS.writing);
    return json({ docs: docs.slice().reverse() });
  }

  // ---- research reports -------------------------------------------------------------------

  async function researchSources(topic) {
    const sources = [];
    const seen = new Set();
    const add = source => {
      const key = source.url.split("#")[0];
      if (!source.url || seen.has(key) || !source.snippet) return;
      seen.add(key);
      sources.push({ ...source, snippet: source.snippet.slice(0, 1200) });
    };
    const getJson = async url => {
      try {
        const result = await guardedFetch(url, {
          timeoutMs: 12000, maxBytes: 512 * 1024,
          headers: { accept: "application/json" }
        });
        if (result.status >= 400) return null;
        return JSON.parse(new TextDecoder().decode(result.bytes));
      } catch { return null; }
    };
    const q = encodeURIComponent(topic);
    const [wikiSearch, ddg, hn] = await Promise.all([
      getJson("https://en.wikipedia.org/w/api.php?action=opensearch&search=" + q + "&limit=4&namespace=0&format=json"),
      getJson("https://api.duckduckgo.com/?q=" + q + "&format=json&no_html=1&skip_disambig=1"),
      getJson("https://hn.algolia.com/api/v1/search?query=" + q + "&hitsPerPage=4&tags=story")
    ]);
    if (ddg?.AbstractText) {
      add({ title: ddg.Heading || topic, url: ddg.AbstractURL || "https://duckduckgo.com/?q=" + q,
        snippet: ddg.AbstractText, origin: "DuckDuckGo instant answer" });
    }
    for (const related of (ddg?.RelatedTopics || []).slice(0, 4)) {
      if (related?.Text && related?.FirstURL) {
        add({ title: related.Text.split(" - ")[0].slice(0, 120), url: related.FirstURL,
          snippet: related.Text, origin: "DuckDuckGo related" });
      }
    }
    const wikiTitles = Array.isArray(wikiSearch?.[1]) ? wikiSearch[1].slice(0, 3) : [];
    for (const title of wikiTitles) {
      const summary = await getJson("https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(title.replace(/ /g, "_")));
      if (summary?.extract) {
        add({ title: summary.title || title,
          url: summary.content_urls?.desktop?.page || ("https://en.wikipedia.org/wiki/" + encodeURIComponent(title.replace(/ /g, "_"))),
          snippet: summary.extract, origin: "Wikipedia" });
      }
    }
    for (const hit of (hn?.hits || []).slice(0, 4)) {
      if (hit?.title && hit?.url) {
        add({ title: hit.title, url: hit.url,
          snippet: "Hacker News discussion (" + (hit.points || 0) + " points, " + (hit.num_comments || 0) +
            " comments): https://news.ycombinator.com/item?id=" + hit.objectID,
          origin: "Hacker News" });
      }
    }
    // Fetch up to two source pages for real body text (guarded).
    let fetched = 0;
    for (const source of sources) {
      if (fetched >= 2) break;
      if (source.origin === "Wikipedia") continue;
      try {
        const page = await guardedFetch(source.url, { timeoutMs: 12000, maxBytes: 768 * 1024 });
        if (page.status < 400 && /html|text/i.test(page.headers.get("content-type") || "")) {
          const { text } = extractHtmlText(new TextDecoder().decode(page.bytes));
          if (text.length > 300) { source.snippet = text.slice(0, 2500); source.origin += " (page fetched)"; fetched++; }
        }
      } catch { /* snippet stands */ }
    }
    return sources.slice(0, 8);
  }

  async function researchRun(request, env) {
    const body = await readBody(request);
    const topic = cleanText(body.topic, 300).trim();
    if (topic.length < 3) throw httpError("Give the research a topic first.");
    const sources = await researchSources(topic);
    if (!sources.length) {
      throw httpError("No sources came back for that topic from Wikipedia, DuckDuckGo, or Hacker News. Try different words — no report was invented.", 502);
    }
    const numbered = sources.map((s, i) =>
      "[" + (i + 1) + "] " + s.title + " (" + s.origin + ")\n" + s.url + "\n" + s.snippet).join("\n\n");
    const ai = await askAi(env,
      "You write short research reports for Blaze using ONLY the numbered sources provided. " +
      "Structure: a one-paragraph overview, then 3-5 headed sections, then 'Open questions'. " +
      "Put a citation like [1] after every factual claim, matching the source numbers. " +
      "If sources disagree or are thin, say so plainly. Never invent facts, dates, or numbers.",
      "Topic: " + topic + "\n\nSources:\n" + numbered, 1800, "research");
    if (!ai.text) throw httpError("The research model returned nothing. Nothing was faked.", 502);
    const report = {
      id: crypto.randomUUID(), topic, report: ai.text,
      sources: sources.map((s, i) => ({ n: i + 1, title: s.title, url: s.url, origin: s.origin })),
      provider: ai.provider, model: ai.model, createdAt: new Date().toISOString(), file: null
    };
    let saveError = null;
    if (body.save !== false) {
      try {
        const md = "# Research: " + topic + "\n\n" + ai.text + "\n\n## Sources\n" +
          report.sources.map(s => "[" + s.n + "] " + s.title + " — " + s.url + " (" + s.origin + ")").join("\n") + "\n";
        report.file = await saveTextToVault(env, "research-" + Date.now() + ".md", md, "Research: " + topic);
      } catch (error) { saveError = String(error?.message || error).slice(0, 200); }
    }
    const reports = await readList(env, KEYS.reports);
    reports.push(report);
    await writeList(env, KEYS.reports, reports, 50);
    await recordActivity(env, { kind: "tools", title: "Research report: " + topic.slice(0, 60), detail: sources.length + " sources", ok: true }).catch(() => {});
    return json({ report, saveError,
      note: "Sources: Wikipedia, DuckDuckGo instant answers, Hacker News, plus up to two fetched source pages. This is not a full search-engine crawl — citations show exactly what was used." });
  }

  // ---- data charts ---------------------------------------------------------------------------

  async function chartsRun(request, env) {
    const body = await readBody(request, 1536 * 1024);
    const csv = cleanText(body.csv, LIMITS5.csvChars + 1);
    if (csv.length > LIMITS5.csvChars) throw httpError("CSV is over 1 MB. Trim it and retry.", 413);
    const data = chartData(csv);
    let insights = null, insightsError = null, provider = null, model = null;
    if (body.insights !== false) {
      try {
        const sample = data.labels.slice(0, 30).map((label, i) =>
          label + ": " + data.series.map(s => s.name + "=" + (s.values[i] ?? "—")).join(", ")).join("\n");
        const ai = await askAi(env,
          "You explain data for Blaze in plain language. Use ONLY the numbers provided. " +
          "Give 3-5 short bullet insights (trend, biggest/smallest, anything odd). Never invent numbers.",
          "Columns: " + data.headers.join(", ") + "\nRows: " + data.rowCount +
          "\nStats: " + JSON.stringify(data.stats) + "\nSample:\n" + sample,
          700, "charts");
        insights = ai.text; provider = ai.provider; model = ai.model;
      } catch (error) {
        insightsError = String(error?.message || error).slice(0, 200);
      }
    }
    return json({ ...data, insights, insightsError, provider, model });
  }

  // ---- screenshot explainer (vision lane, same providers as wave 4 OCR) ------------------------

  function sniffImageMime(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
    if (bytes[0] === 0x47 && bytes[1] === 0x49) return "image/gif";
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return "image/webp";
    return null;
  }
  function bytesToB64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  async function screenshotExplain(request, env) {
    const { form, files } = await formFiles(request, LIMITS5.imageBytes, LIMITS5.imageBytes, "screenshot");
    const bytes = files[0].bytes;
    const mime = sniffImageMime(bytes);
    if (!mime) throw httpError("That file is not a recognized image (JPEG/PNG/GIF/WebP).");
    const question = cleanText(form.get("question"), 500).trim();
    const prompt = "Explain this screenshot to Blaze in plain language. Cover: what app/screen this is, " +
      "what it is showing, any error or warning and what it means, and the most useful next tap or step. " +
      "Read important text exactly. Do not invent details you cannot see." +
      (question ? "\nBlaze also asks: " + question : "");
    let text = null, model = null;
    const laneErrors = [];
    const geminiKeys = await getProviderKeys(env, "gemini").catch(() => []);
    if (geminiKeys.length) {
      const geminiModel = getDefaultModel("gemini") || "gemini-3.5-flash-lite";
      try {
        const response = await fetchImpl(
          "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(geminiModel) + ":generateContent",
          { method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": geminiKeys[0].value },
            body: JSON.stringify({ contents: [{ parts: [
              { text: prompt },
              { inline_data: { mime_type: mime, data: bytesToB64(bytes) } }
            ] }], generationConfig: { temperature: 0.2, maxOutputTokens: 1200 } }),
            signal: AbortSignal.timeout(60000) });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error("Gemini vision HTTP " + response.status);
        text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || null;
        if (text) model = "gemini/" + geminiModel + " (saved key)";
      } catch (error) { laneErrors.push("Gemini: " + String(error?.message || error).slice(0, 120)); }
    }
    if (!text) {
      const groqKeys = await getProviderKeys(env, "groq").catch(() => []);
      if (groqKeys.length) {
        const groqModel = "meta-llama/llama-4-scout-17b-16e-instruct";
        try {
          const response = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + groqKeys[0].value },
            body: JSON.stringify({ model: groqModel, temperature: 0.2, max_tokens: 1200,
              messages: [{ role: "user", content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: "data:" + mime + ";base64," + bytesToB64(bytes) } }
              ] }] }),
            signal: AbortSignal.timeout(60000) });
          const data = await response.json().catch(() => null);
          if (!response.ok) throw new Error("Groq vision HTTP " + response.status);
          text = data?.choices?.[0]?.message?.content || null;
          if (text) model = "groq/" + groqModel + " (saved key)";
        } catch (error) { laneErrors.push("Groq: " + String(error?.message || error).slice(0, 120)); }
      }
    }
    if (!text && env.AI && typeof env.AI.run === "function") {
      try {
        const raw = await env.AI.run("@cf/moondream/moondream3.1-9B-A2B", {
          task: "query", image: [...bytes], question: prompt, reasoning: false, max_tokens: 1024
        });
        const pick = node => {
          if (!node || typeof node !== "object") return null;
          for (const field of ["answer", "caption", "description", "response", "text", "content"]) {
            if (typeof node[field] === "string" && node[field].trim()) return node[field];
          }
          return null;
        };
        text = typeof raw === "string" && raw.trim() ? raw : pick(raw) || pick(raw?.result);
        if (text) model = "@cf/moondream/moondream3.1-9B-A2B (Workers AI)";
      } catch (error) { laneErrors.push("Workers AI: " + String(error?.message || error).slice(0, 120)); }
    }
    if (!text || !String(text).trim()) {
      throw httpError("No vision lane could explain this screenshot (" +
        (laneErrors.join("; ") || "empty result").slice(0, 300) +
        "). A saved free Gemini or Groq key in Providers gives the best lane. Nothing was faked.", 502);
    }
    return json({ explanation: String(text).trim(), model, filename: files[0].name,
      note: "Vision-model explanation: it can misread tiny text. Check exact numbers against the screenshot." });
  }

  // ---- error helper -----------------------------------------------------------------------------

  async function errorExplain(request, env) {
    const body = await readBody(request, 65536);
    const errorText = cleanText(body.error, LIMITS5.errorChars).trim();
    if (!errorText) throw httpError("Paste the error message first.");
    const context = cleanText(body.context, 1000).trim();
    const ai = await askAi(env,
      "You explain error messages to Blaze in plain language, no jargon without a translation. " +
      "Reply with exactly three sections: 'What it means' (1-3 sentences), 'Likely cause' (1-2 sentences), " +
      "'Fix steps' (numbered, concrete, safest first). If the error is ambiguous, say what extra info would pin it down. " +
      "Never invent file names, settings, or menu paths you are not sure exist — mark guesses as guesses.",
      "Error:\n" + errorText + (context ? "\n\nWhat Blaze was doing: " + context : ""),
      900, "error-helper");
    if (!ai.text) throw httpError("The model returned nothing. Nothing was faked.", 502);
    const entry = { id: crypto.randomUUID(), error: errorText.slice(0, 1000), answer: ai.text,
      provider: ai.provider, createdAt: new Date().toISOString() };
    const history = await readList(env, KEYS.errors);
    history.push(entry);
    await writeList(env, KEYS.errors, history, 20);
    return json({ answer: ai.text, provider: ai.provider, model: ai.model, entry });
  }

  async function overview(env) {
    const [snippetsList, apiList, docs, reports, errors] = await Promise.all([
      readList(env, KEYS.snippets), readList(env, KEYS.apireqs),
      readList(env, KEYS.writing), readList(env, KEYS.reports), readList(env, KEYS.errors)
    ]);
    return json({
      limits: LIMITS5, languages: LANGUAGES,
      writingModes: WRITING_MODES, writingTones: WRITING_TONES,
      runnerTemplate: buildRunnerSource("/*__USER_CODE__*/"),
      counts: { snippets: snippetsList.length, apiRequests: apiList.length,
        writingDocs: docs.length, reports: reports.length, errors: errors.length },
      notes: {
        codeRunner: "Runs in a sandboxed worker in your browser: no network, no hub secrets, hard timeout kill, output cap. It cannot touch your files or accounts.",
        ssrf: "URL tools block private/local addresses and re-check every redirect. A public name that secretly resolves to a private address cannot be detected from inside the hub; the platform fetch is the backstop.",
        pdf: "Merge/split use vendored pdf-lib (no CDN). Encrypted PDFs are refused honestly. Text extraction reads the text layer; scanned pages need OCR."
      }
    });
  }

  const idPattern = "([a-f0-9-]{36})";
  async function handle(request, env, url) {
    const path = url.pathname, method = request.method;
    try {
      if (path === "/api/wave5/overview" && method === "GET") return await overview(env);
      if (path === "/api/pdf/info" && method === "POST") return await pdfInfoRoute(request, env);
      if (path === "/api/pdf/merge" && method === "POST") return await pdfMergeRoute(request, env);
      if (path === "/api/pdf/split" && method === "POST") return await pdfSplitRoute(request, env);
      if (path === "/api/pdf/text" && method === "POST") return await pdfTextRoute(request, env);
      if (path === "/api/code/snippets" && method === "GET") return await snippets.list(env);
      if (path === "/api/code/snippets" && method === "POST") return await snippets.create(request, env);
      let m = path.match(new RegExp("^/api/code/snippets/" + idPattern + "(/restore)?$", "i"));
      if (m && method === "DELETE" && !m[2]) return await snippets.remove(env, m[1]);
      if (m && method === "POST" && m[2]) return await snippets.restore(request, env, m[1]);
      if (path === "/api/apiplay/requests" && method === "GET") return await apiRequests.list(env);
      if (path === "/api/apiplay/requests" && method === "POST") return await apiRequests.create(request, env);
      m = path.match(new RegExp("^/api/apiplay/requests/" + idPattern + "(/restore)?$", "i"));
      if (m && method === "DELETE" && !m[2]) return await apiRequests.remove(env, m[1]);
      if (m && method === "POST" && m[2]) return await apiRequests.restore(request, env, m[1]);
      if (path === "/api/apiplay/send" && method === "POST") return await apiSend(request, env);
      if (path === "/api/tools/summarize-url" && method === "POST") return await summarizeUrl(request, env);
      if (path === "/api/tools/translate" && method === "POST") return await translate(request, env);
      if (path === "/api/tools/writing" && method === "POST") return await writingRun(request, env);
      if (path === "/api/tools/writing/docs" && method === "GET") return await writingDocs(env);
      m = path.match(new RegExp("^/api/tools/writing/docs/" + idPattern + "(/restore)?$", "i"));
      if (m && method === "DELETE" && !m[2]) {
        const { list, found } = await findWithRetry(env, KEYS.writing, d => d.id === m[1]);
        if (!found) throw httpError("Document not found.", 404);
        await writeList(env, KEYS.writing, list.filter(d => d.id !== m[1]), 50);
        return json({ deleted: true, item: found, note: "Undo restores the document with all versions." });
      }
      if (m && method === "POST" && m[2]) {
        const body = await readBody(request, 1048576);
        if (!body.item || body.item.id !== m[1]) throw httpError("Send the document to restore.");
        const list = await readList(env, KEYS.writing);
        if (!list.some(d => d.id === m[1])) { list.push(body.item); await writeList(env, KEYS.writing, list, 50); }
        return json({ restored: true, id: m[1] });
      }
      if (path === "/api/tools/research" && method === "POST") return await researchRun(request, env);
      if (path === "/api/tools/research/reports" && method === "GET") {
        return json({ reports: (await readList(env, KEYS.reports)).slice().reverse() });
      }
      m = path.match(new RegExp("^/api/tools/research/reports/" + idPattern + "(/restore)?$", "i"));
      if (m && method === "DELETE" && !m[2]) {
        const { list, found } = await findWithRetry(env, KEYS.reports, r => r.id === m[1]);
        if (!found) throw httpError("Report not found.", 404);
        await writeList(env, KEYS.reports, list.filter(r => r.id !== m[1]), 50);
        return json({ deleted: true, item: found, note: "Undo restores the report. Any vault copy stays in the vault." });
      }
      if (m && method === "POST" && m[2]) {
        const body = await readBody(request, 1048576);
        if (!body.item || body.item.id !== m[1]) throw httpError("Send the report to restore.");
        const list = await readList(env, KEYS.reports);
        if (!list.some(r => r.id === m[1])) { list.push(body.item); await writeList(env, KEYS.reports, list, 50); }
        return json({ restored: true, id: m[1] });
      }
      if (path === "/api/tools/charts" && method === "POST") return await chartsRun(request, env);
      if (path === "/api/tools/screenshot" && method === "POST") return await screenshotExplain(request, env);
      if (path === "/api/tools/error" && method === "POST") return await errorExplain(request, env);
      if (path === "/api/tools/errors" && method === "GET") {
        return json({ errors: (await readList(env, KEYS.errors)).slice().reverse() });
      }
      return null;
    } catch (error) {
      return json({ error: String(error?.message || "Wave 5 request failed.").slice(0, 400) }, error?.status || 400);
    }
  }

  return { handle, overview, guardedFetch };
}
