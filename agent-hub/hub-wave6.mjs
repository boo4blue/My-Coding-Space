// Agent Hub Wave 6 (v1.16.0, final wave): life/admin — price watch,
// weather + morning brief, reminders, notes, bookmarks, regex builder,
// cron builder, diff viewer, JSON tools, QR tools, password generator,
// unit/currency converter, agent avatars, offline queue, activity graph,
// audit log, Freebuff queue priorities/reorder, Freebuff result files,
// Freebuff task templates.
//
// Wiring (main worker, AFTER hub auth, same slot as wave1-5):
//   const wave6 = createHubWave6({ json, recordActivity, notify,
//     callRouted, uploadBytes, guardedFetch, listJobs, listActivity,
//     freebuff: { list, get, create, reorder, setPriority },
//     notion: { searchPages, appendBlocks, createChildPage } });
//   const res = await wave6.handle(request, env, url);
//   scheduled tick: await wave6.tick(env, nowMs);
//   audit: await wave6.audit(env, { method, path, status });
//
// KV keys owned here (single-key indexes; KV list() lags writes):
//   w6:prices w6:weather w6:reminders w6:notes w6:bookmarks
//   w6:avatars w6:audit w6:fbtemplates w6:currency:<base>
//
// Honest bounds, stated in the UI too:
// - Price parsing reads structured data (JSON-LD / meta tags) first and
//   falls back to a currency pattern; JS-rendered or bot-walled shops
//   may return no price, and that is reported, never guessed.
// - Weather is Open-Meteo (keyless). Currency is Frankfurter/ECB daily
//   reference rates (keyless), labeled with its date — not live trading.
// - Password generation is client-side only (crypto.getRandomValues in
//   the browser); the server has no password endpoint at all.
// - QR make/read run client-side with vendored libraries (qr-lib.mjs).
// - Freebuff result files: the hub stores file names + diff + summary;
//   the actual sandbox files live on Blaze's VM. Download gives the
//   diff/summary/transcript text the hub really holds.

import { assertPublicUrl, extractHtmlText } from "./hub-wave5.mjs";
import { parseCron, cronNext } from "./cron-utils.mjs";

export const DEFAULT_LOCATION = Object.freeze({
  name: "Burkburnett, Texas, United States",
  latitude: 34.0959, longitude: -98.5739, timezone: "America/Chicago"
});
export const LIMITS6 = {
  prices: 30, reminders: 100, notes: 200, bookmarks: 200,
  noteChars: 20000, diffChars: 200000, diffLines: 3000,
  auditCap: 500, historyCap: 60
};
const KEYS = {
  prices: "w6:prices", weather: "w6:weather", reminders: "w6:reminders",
  notes: "w6:notes", bookmarks: "w6:bookmarks", avatars: "w6:avatars",
  audit: "w6:audit", fbtemplates: "w6:fbtemplates"
};

export function httpError6(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}
function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
function clean(value, max) { return String(value ?? "").slice(0, max); }

// ---- price parsing ---------------------------------------------------------

const CURRENCY_SYMBOLS = { "$": "USD", "€": "EUR", "£": "GBP", "¥": "JPY" };
function toPrice(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  const text = String(value ?? "").replace(/[^0-9.,]/g, "");
  if (!text) return null;
  // 1,299.99 (US) vs 1.299,99 (EU): last separator wins as decimal point.
  let normalized = text;
  const lastDot = text.lastIndexOf("."), lastComma = text.lastIndexOf(",");
  if (lastComma > lastDot && /,\d{1,2}$/.test(text)) {
    normalized = text.replace(/\./g, "").replace(",", ".");
  } else {
    normalized = text.replace(/,/g, "");
  }
  const n = Number(normalized);
  return Number.isFinite(n) && n > 0 && n < 10000000 ? Math.round(n * 100) / 100 : null;
}

// Returns { price, currency, source } or null. Structured data first.
export function parsePrice(html) {
  const source = String(html || "").slice(0, 1500000);
  // 1) JSON-LD offers
  for (const match of source.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(match[1].trim());
      const nodes = Array.isArray(data) ? data : [data, ...(Array.isArray(data?.["@graph"]) ? data["@graph"] : [])];
      for (const node of nodes) {
        const offers = node?.offers;
        const list = Array.isArray(offers) ? offers : offers ? [offers] : [];
        for (const offer of list) {
          const price = toPrice(offer?.price ?? offer?.lowPrice ?? offer?.priceSpecification?.price);
          if (price) return { price, currency: clean(offer?.priceCurrency || "USD", 8).toUpperCase(), source: "JSON-LD structured data" };
        }
      }
    } catch { /* malformed JSON-LD: keep looking */ }
  }
  // 2) Meta tags (Open Graph product / schema.org microdata)
  const metaPatterns = [
    /<meta[^>]+(?:property|name)=["'](?:og:price:amount|product:price:amount|twitter:data1)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:price:amount|product:price:amount)["']/i,
    /itemprop=["']price["'][^>]+content=["']([^"']+)["']/i,
    /content=["']([^"']+)["'][^>]+itemprop=["']price["']/i
  ];
  for (const pattern of metaPatterns) {
    const m = source.match(pattern);
    const price = m ? toPrice(m[1]) : null;
    if (price) {
      const cur = source.match(/<meta[^>]+(?:property|name)=["'](?:og:price:currency|product:price:currency)["'][^>]+content=["']([A-Za-z]{3})["']/i) ||
        source.match(/itemprop=["']priceCurrency["'][^>]+content=["']([A-Za-z]{3})["']/i);
      return { price, currency: (cur ? cur[1] : "USD").toUpperCase(), source: "page meta tags" };
    }
  }
  // 3) Visible currency amounts; prefer one near the word price/now/sale.
  const text = extractHtmlText(source).text;
  const amounts = [];
  for (const m of text.matchAll(/([$€£¥])\s?(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})?|\d+(?:[.,]\d{2})?)/g)) {
    const price = toPrice(m[2]);
    if (!price) continue;
    const before = text.slice(Math.max(0, m.index - 40), m.index).toLowerCase();
    const lastNeg = Math.max(before.lastIndexOf("was"), before.lastIndexOf("list"),
      before.lastIndexOf("msrp"), before.lastIndexOf("save"), before.lastIndexOf("shipping"));
    const lastPos = Math.max(before.lastIndexOf("price"), before.lastIndexOf("now"),
      before.lastIndexOf("sale"), before.lastIndexOf("only"), before.lastIndexOf("total"));
    const score = lastNeg > lastPos ? -2 : lastPos >= 0 ? 2 : 0;
    amounts.push({ price, currency: CURRENCY_SYMBOLS[m[1]] || "USD", score, index: m.index });
  }
  if (!amounts.length) return null;
  amounts.sort((a, b) => b.score - a.score || a.index - b.index);
  return { price: amounts[0].price, currency: amounts[0].currency, source: "visible price text (best guess — verify on the page)" };
}

// ---- weather ---------------------------------------------------------------

export function weatherCodeLabel(code) {
  const c = Number(code);
  if (c === 0) return "Clear sky";
  if (c === 1) return "Mostly clear";
  if (c === 2) return "Partly cloudy";
  if (c === 3) return "Overcast";
  if (c === 45 || c === 48) return "Fog";
  if (c >= 51 && c <= 57) return "Drizzle";
  if (c >= 61 && c <= 67) return "Rain";
  if (c >= 71 && c <= 77) return "Snow";
  if (c >= 80 && c <= 82) return "Rain showers";
  if (c === 85 || c === 86) return "Snow showers";
  if (c >= 95) return "Thunderstorm";
  return "Unknown conditions";
}

export function buildMorningBrief(input) {
  const lines = [];
  const w = input.weather;
  if (w) {
    lines.push("Weather for " + input.location.name + ": " + w.label + ", " +
      Math.round(w.temperatureF) + "F now (feels " + Math.round(w.feelsLikeF) + "F), " +
      "high " + Math.round(w.highF) + "F / low " + Math.round(w.lowF) + "F, " +
      "rain chance " + Math.round(w.precipChance) + "%, wind " + Math.round(w.windMph) + " mph.");
  }
  const due = input.remindersDue || [];
  lines.push(due.length
    ? "Reminders due: " + due.map(r => r.text).join("; ") + "."
    : "No reminders due today.");
  const jobs = input.jobsToday || [];
  lines.push(jobs.length
    ? "Scheduled jobs coming up: " + jobs.map(j => j.name).join(", ") + "."
    : "No scheduled jobs in the next 24 hours.");
  const drops = input.priceDrops || [];
  if (drops.length) {
    lines.push("Price drops: " + drops.map(p => p.label + " now " + p.currency + " " + p.lastPrice).join("; ") + ".");
  }
  if (typeof input.activityCount === "number") {
    lines.push("Hub activity in the last day: " +
      (input.activityCount >= 100 ? "100+ (sample cap)" : input.activityCount) + " event(s).");
  }
  return lines.join("\n");
}

// ---- reminders -------------------------------------------------------------

export function reminderDueAt(reminder) {
  const due = Date.parse(reminder?.dueAt || "");
  const snooze = reminder?.snoozedUntil ? Date.parse(reminder.snoozedUntil) : NaN;
  const at = Number.isFinite(snooze) && snooze > due ? snooze : due;
  return Number.isFinite(at) ? at : null;
}
export function isReminderDue(reminder, nowMs) {
  if (!reminder || reminder.status !== "pending") return false;
  const at = reminderDueAt(reminder);
  return at !== null && at <= nowMs;
}
export function nextRepeatDue(reminder, nowMs) {
  const step = reminder?.repeat === "daily" ? 86400000
    : reminder?.repeat === "weekly" ? 7 * 86400000 : 0;
  if (!step) return null;
  let at = Date.parse(reminder.dueAt || "");
  if (!Number.isFinite(at)) at = nowMs;
  while (at <= nowMs) at += step;
  return new Date(at).toISOString();
}

// ---- cron builder ----------------------------------------------------------

const DOW_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export function describeCron(expression) {
  const parts = String(expression || "").trim().split(/\s+/);
  try { parseCron(expression); } catch (error) { return "Not a valid cron: " + error.message; }
  const [minute, hour, dom, month, dow] = parts;
  const time = /^\d+$/.test(hour) && /^\d+$/.test(minute)
    ? "at " + String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0") + " UTC"
    : "minute " + minute + ", hour " + hour + " (UTC)";
  let when = "every day";
  if (dow !== "*" && dom === "*") {
    const days = dow.split(",").map(d => {
      if (/^\d$/.test(d)) return DOW_NAMES[Number(d)];
      if (/^\d-\d$/.test(d)) return DOW_NAMES[Number(d[0])] + " to " + DOW_NAMES[Number(d[2])];
      return d;
    });
    when = "on " + days.join(", ");
  } else if (dom !== "*" && dow === "*") {
    when = "on day " + dom + " of the month";
  } else if (dom !== "*" && dow !== "*") {
    when = "on day " + dom + " of the month or matching weekdays (cron OR rule)";
  }
  const monthNote = month === "*" ? "" : ", month " + month;
  return "Runs " + when + monthNote + " " + time + ".";
}
export function cronPreview(expression, count = 5, from = new Date()) {
  parseCron(expression); // throws with a plain message
  const runs = [];
  let cursor = new Date(from);
  for (let i = 0; i < Math.min(20, Math.max(1, count)); i++) {
    const next = cronNext(expression, cursor);
    if (!next) break;
    runs.push(next.toISOString());
    cursor = next;
  }
  return { cron: expression, description: describeCron(expression), nextRuns: runs, timezone: "UTC" };
}

// ---- pure client-shared helpers (embedded into the page verbatim) ----------
// These functions are self-contained on purpose: the worker embeds their
// source into the page with Function.prototype.toString, so the browser
// runs exactly the code the tests cover. No closure references allowed.

export function diffLines(aText, bText) {
  const a = String(aText == null ? "" : aText).split("\n");
  const b = String(bText == null ? "" : bText).split("\n");
  const MAX = 3000;
  if (a.length > MAX || b.length > MAX) {
    throw new Error("Diff is capped at " + MAX + " lines per side (got " + a.length + " and " + b.length + ").");
  }
  // LCS dynamic program on trimmed common prefix/suffix.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ type: "same", text: a[i], aLine: i + 1, bLine: i + 1 });
  if (midA.length * midB.length > 4000000) {
    for (let i = 0; i < midA.length; i++) ops.push({ type: "del", text: midA[i], aLine: start + i + 1, bLine: null });
    for (let j = 0; j < midB.length; j++) ops.push({ type: "add", text: midB[j], aLine: null, bLine: start + j + 1 });
  } else {
    const dp = Array.from({ length: midA.length + 1 }, () => new Uint32Array(midB.length + 1));
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) { ops.push({ type: "same", text: midA[i], aLine: start + i + 1, bLine: start + j + 1 }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: "del", text: midA[i], aLine: start + i + 1, bLine: null }); i++; }
      else { ops.push({ type: "add", text: midB[j], aLine: null, bLine: start + j + 1 }); j++; }
    }
    while (i < midA.length) { ops.push({ type: "del", text: midA[i], aLine: start + i + 1, bLine: null }); i++; }
    while (j < midB.length) { ops.push({ type: "add", text: midB[j], aLine: null, bLine: start + j + 1 }); j++; }
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) {
    ops.push({ type: "same", text: a[i], aLine: i + 1, bLine: j + 1 });
  }
  const stats = { added: 0, removed: 0, same: 0 };
  for (const op of ops) stats[op.type === "add" ? "added" : op.type === "del" ? "removed" : "same"]++;
  return { ops, stats };
}

export function jsonPathLite(root, path) {
  const text = String(path || "$").trim() || "$";
  if (!text.startsWith("$")) throw new Error("JSONPath-lite starts with $ (for example $.items[0].name).");
  let current = [root];
  let i = 1;
  while (i < text.length) {
    if (text[i] === ".") {
      if (text[i + 1] === ".") throw new Error("Recursive descent (..) is not in JSONPath-lite; use explicit keys or [*].");
      const m = text.slice(i + 1).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (text[i + 1] === "*") {
        current = current.flatMap(v => v && typeof v === "object" ? Object.values(v) : []);
        i += 2; continue;
      }
      if (!m) throw new Error("Expected a key after . at position " + i + ".");
      const key = m[0];
      current = current.map(v => v && typeof v === "object" ? v[key] : undefined).filter(v => v !== undefined);
      i += 1 + key.length;
    } else if (text[i] === "[") {
      const close = text.indexOf("]", i);
      if (close < 0) throw new Error("Missing closing ] in path.");
      const inner = text.slice(i + 1, close).trim();
      if (inner === "*") {
        current = current.flatMap(v => Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);
      } else if (/^-?\d+$/.test(inner)) {
        const idx = Number(inner);
        current = current.map(v => Array.isArray(v) ? v[idx < 0 ? v.length + idx : idx] : undefined)
          .filter(v => v !== undefined);
      } else if (/^'[^']*'$/.test(inner) || /^"[^"]*"$/.test(inner)) {
        const key = inner.slice(1, -1);
        current = current.map(v => v && typeof v === "object" ? v[key] : undefined).filter(v => v !== undefined);
      } else {
        throw new Error("Inside [] use a number, *, or a quoted key — filters like [?()] are not in JSONPath-lite.");
      }
      i = close + 1;
    } else {
      throw new Error("Unexpected character '" + text[i] + "' at position " + i + ".");
    }
    if (!current.length) break;
  }
  return current;
}

export function runRegexTests(pattern, flags, tests) {
  const cleanFlags = String(flags || "").replace(/[^dgimsuvy]/g, "");
  let regex;
  try { regex = new RegExp(String(pattern || ""), cleanFlags.includes("g") ? cleanFlags : cleanFlags + "g"); }
  catch (error) { return { ok: false, error: "Regex does not compile: " + error.message, results: [] }; }
  const results = (Array.isArray(tests) ? tests : []).slice(0, 50).map(test => {
    const input = String(test?.input ?? "").slice(0, 2000);
    regex.lastIndex = 0;
    const matches = [];
    let m, guard = 0;
    while ((m = regex.exec(input)) !== null && guard++ < 100) {
      matches.push({ match: m[0], index: m.index, groups: m.slice(1) });
      if (m[0] === "") regex.lastIndex++;
    }
    const shouldMatch = test?.shouldMatch !== false;
    return { input, shouldMatch, matched: matches.length > 0, pass: (matches.length > 0) === shouldMatch, matches: matches.slice(0, 20) };
  });
  return { ok: true, error: null, results, passed: results.filter(r => r.pass).length, total: results.length };
}

export function convertUnit(value, from, to) {
  const UNITS = {
    length: { m: 1, km: 1000, cm: 0.01, mm: 0.001, mi: 1609.344, yd: 0.9144, ft: 0.3048, in: 0.0254 },
    mass: { kg: 1, g: 0.001, mg: 0.000001, lb: 0.45359237, oz: 0.028349523125, t: 1000 },
    volume: { l: 1, ml: 0.001, gal: 3.785411784, qt: 0.946352946, cup: 0.2365882365, floz: 0.0295735295625 },
    speed: { "m/s": 1, "km/h": 0.2777777778, mph: 0.44704, kn: 0.5144444444 },
    data: { B: 1, KB: 1000, MB: 1000000, GB: 1000000000, TB: 1000000000000, KiB: 1024, MiB: 1048576, GiB: 1073741824 },
    time: { s: 1, min: 60, h: 3600, day: 86400, week: 604800 },
    area: { "m2": 1, "km2": 1000000, "ft2": 0.09290304, acre: 4046.8564224, ha: 10000 }
  };
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error("Enter a number to convert.");
  if (from === "C" || from === "F" || from === "K" || to === "C" || to === "F" || to === "K") {
    const toC = v => from === "C" ? v : from === "F" ? (v - 32) * 5 / 9 : v - 273.15;
    const c = toC(n);
    if (to === "C") return c;
    if (to === "F") return c * 9 / 5 + 32;
    if (to === "K") return c + 273.15;
    throw new Error("Temperature converts only between C, F and K.");
  }
  for (const group of Object.values(UNITS)) {
    if (from in group && to in group) return n * group[from] / group[to];
  }
  throw new Error("Those units do not convert (" + from + " to " + to + "). Pick two from the same group.");
}

export function generatePassword(options) {
  const opts = options || {};
  const length = Math.min(128, Math.max(8, Number(opts.length) || 20));
  const sets = [];
  if (opts.lower !== false) sets.push("abcdefghjkmnpqrstuvwxyz");
  if (opts.upper !== false) sets.push("ABCDEFGHJKMNPQRSTUVWXYZ");
  if (opts.digits !== false) sets.push("23456789");
  if (opts.symbols) sets.push("!@#$%^&*()-_=+[]{};:,.<>?");
  if (!sets.length) throw new Error("Pick at least one character set.");
  const pool = sets.join("");
  // Rejection sampling over crypto.getRandomValues: no modulo bias, and
  // this runs only in the browser — the value never leaves the device.
  function pick(max) {
    const limit = Math.floor(4294967296 / max) * max;
    const buf = new Uint32Array(1);
    let value;
    do { crypto.getRandomValues(buf); value = buf[0]; } while (value >= limit);
    return value % max;
  }
  const chars = sets.map(set => set[pick(set.length)]);
  while (chars.length < length) chars.push(pool[pick(pool.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    const tmp = chars[i]; chars[i] = chars[j]; chars[j] = tmp;
  }
  const entropyBits = Math.round(length * Math.log2(pool.length));
  return { password: chars.join("").slice(0, length), entropyBits, poolSize: pool.length };
}

export function enqueueOffline(queue, item) {
  const list = Array.isArray(queue) ? queue.slice() : [];
  if (!item || !item.clientId || !item.type) throw new Error("Offline item needs clientId and type.");
  if (list.some(entry => entry.clientId === item.clientId)) return list;
  list.push({ clientId: item.clientId, type: item.type, payload: item.payload || {}, queuedAt: item.queuedAt || null, tries: 0 });
  return list.slice(-50);
}

// ---- avatars ---------------------------------------------------------------

export const AVATAR_ROLES = ["Coordinator", "Researcher", "Coder", "Reviewer", "Verifier"];
export const DEFAULT_AVATARS = Object.freeze({
  Coordinator: { name: "Compass", personality: "Calm planner. Turns goals into ordered steps and names the riskiest assumption first.", hue: 222, style: "rings" },
  Researcher: { name: "Lens", personality: "Evidence hunter. Separates known, inferred and unknown; never invents a citation.", hue: 168, style: "orbit" },
  Coder: { name: "Anvil", personality: "Builder. Smallest change that fully works, matched to the existing style.", hue: 262, style: "blocks" },
  Reviewer: { name: "Sentinel", personality: "Skeptical reviewer. Hunts correctness, security and data-loss holes.", hue: 18, style: "shield" },
  Verifier: { name: "Ledger", personality: "Trust checker. Marks every claim verified, unverified, or needing your action.", hue: 96, style: "check" }
});

// Drawn SVG avatar (no emoji, no external image). Deterministic per role.
export function avatarSvg(role, avatar) {
  const a = { ...(DEFAULT_AVATARS[role] || DEFAULT_AVATARS.Coordinator), ...(avatar || {}) };
  const hue = Math.min(360, Math.max(0, Number(a.hue) || 222));
  const c1 = "hsl(" + hue + " 80% 62%)", c2 = "hsl(" + ((hue + 50) % 360) + " 80% 45%)";
  const dark = "hsl(" + hue + " 45% 16%)";
  const marks = {
    rings: '<circle cx="50" cy="50" r="26" fill="none" stroke="' + c1 + '" stroke-width="5"/><circle cx="50" cy="50" r="13" fill="none" stroke="' + c2 + '" stroke-width="5"/><circle cx="50" cy="50" r="4" fill="' + c1 + '"/>',
    orbit: '<circle cx="50" cy="50" r="12" fill="' + c1 + '"/><ellipse cx="50" cy="50" rx="30" ry="13" fill="none" stroke="' + c2 + '" stroke-width="4" transform="rotate(-24 50 50)"/><circle cx="76" cy="36" r="5" fill="' + c2 + '"/>',
    blocks: '<rect x="30" y="30" width="18" height="18" rx="4" fill="' + c1 + '"/><rect x="52" y="30" width="18" height="18" rx="4" fill="' + c2 + '"/><rect x="30" y="52" width="18" height="18" rx="4" fill="' + c2 + '"/><rect x="52" y="52" width="18" height="18" rx="9" fill="' + c1 + '"/>',
    shield: '<path d="M50 24l22 8v16c0 15-9 24-22 30C37 72 28 63 28 48V32z" fill="none" stroke="' + c1 + '" stroke-width="5" stroke-linejoin="round"/><path d="M41 50l6 6 12-13" fill="none" stroke="' + c2 + '" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>',
    check: '<circle cx="50" cy="50" r="27" fill="none" stroke="' + c1 + '" stroke-width="5"/><path d="M37 51l9 9 18-20" fill="none" stroke="' + c2 + '" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>'
  };
  const mark = marks[a.style] || marks.rings;
  const initial = clean(a.name || role, 1).toUpperCase().replace(/[<>&"]/g, "");
  return '<svg viewBox="0 0 100 100" role="img" aria-label="' + clean(a.name, 40).replace(/[<>&"]/g, "") +
    ' avatar"><rect width="100" height="100" rx="24" fill="' + dark + '"/>' + mark +
    '<text x="50" y="93" text-anchor="middle" font-size="11" font-weight="700" fill="' + c1 +
    '" font-family="system-ui,sans-serif">' + initial + "</text></svg>";
}

// ---- activity graph + audit ------------------------------------------------

export function aggregateActivity(events, days = 14, nowMs = Date.now()) {
  const span = Math.min(60, Math.max(1, days));
  const buckets = [];
  const byKind = {};
  let okTotal = 0, failTotal = 0;
  for (let i = span - 1; i >= 0; i--) {
    const day = new Date(nowMs - i * 86400000).toISOString().slice(0, 10);
    buckets.push({ day, ok: 0, fail: 0 });
  }
  const index = new Map(buckets.map(b => [b.day, b]));
  for (const event of Array.isArray(events) ? events : []) {
    const day = String(event?.at || "").slice(0, 10);
    const bucket = index.get(day);
    if (!bucket) continue;
    if (event.ok === false) { bucket.fail++; failTotal++; } else { bucket.ok++; okTotal++; }
    const kind = clean(event.kind || "event", 40);
    byKind[kind] = (byKind[kind] || 0) + 1;
  }
  return { days: buckets, byKind, okTotal, failTotal, total: okTotal + failTotal };
}

export function sanitizeAuditEntry(input) {
  const path = clean(input?.path || "", 200).split("?")[0];
  return {
    id: input?.id || null,
    at: input?.at || new Date().toISOString(),
    method: clean(input?.method || "GET", 10).toUpperCase(),
    path,
    status: Number(input?.status) || 0,
    ok: Number(input?.status) > 0 && Number(input?.status) < 400,
    source: input?.source === "backfill-activity" ? "backfill-activity" : "live",
    detail: clean(input?.detail || "", 200)
  };
}
export function filterAudit(entries, query) {
  const q = String(query || "").trim().toLowerCase();
  const list = Array.isArray(entries) ? entries : [];
  if (!q) return list;
  return list.filter(e => (e.method + " " + e.path + " " + e.status + " " + e.detail).toLowerCase().includes(q));
}

// ---- Freebuff templates ------------------------------------------------------

export const FREEBUFF_TEMPLATES = Object.freeze([
  { id: "bug-fix", name: "Fix a bug", title: "Bug fix", prompt: "Find and fix the bug described below. Reproduce it first with a failing test or a minimal script, fix the root cause (not the symptom), then show the reproduction passing. Keep the change as small as possible and explain what was wrong.\n\nBug: " },
  { id: "add-tests", name: "Add tests", title: "Add tests", prompt: "Add automated tests for the code described below. Cover the happy path, edge cases, and failure modes. Use the project's existing test style if there is one; otherwise use the standard library test runner. Run the tests and report the result.\n\nCode to test: " },
  { id: "refactor", name: "Refactor safely", title: "Refactor", prompt: "Refactor the code described below for clarity without changing behavior. Keep the public interface identical, run any existing tests before and after, and summarize each change and why it is safer or clearer.\n\nCode: " },
  { id: "explain", name: "Explain code", title: "Explain code", prompt: "Explain how the code described below works: what it does, how data flows through it, its assumptions, and where it could break. Write for a competent developer who has not seen it before. Do not change any files.\n\nCode: " },
  { id: "new-feature", name: "Build a feature", title: "New feature", prompt: "Build the feature described below as a small, complete, runnable piece of code with a short usage example and at least one test or demo run proving it works. Prefer the standard library; no paid services.\n\nFeature: " },
  { id: "review", name: "Code review", title: "Code review", prompt: "Review the code described below like a skeptical senior engineer: correctness bugs, security holes, data-loss paths, race conditions, and unclear naming. Rank findings by severity with file/line references. Do not change files unless a fix is trivial and clearly correct.\n\nCode: " },
  { id: "docs", name: "Write docs", title: "Documentation", prompt: "Write clear documentation for the code described below: what it is, how to run it, the main functions/commands with examples, and known limits. Match facts to the actual code — do not invent options.\n\nCode: " }
]);

// ---- factory ---------------------------------------------------------------

export function createHubWave6(deps) {
  const { json, recordActivity, notify, callRouted, uploadBytes, guardedFetch } = deps;
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const idPattern = "([a-f0-9-]{36})";

  async function readKey(env, key, fallback) {
    const value = parseJson(await env.VAULT.get(key), null);
    return value === null || value === undefined ? fallback : value;
  }
  async function readList(env, key) {
    const list = await readKey(env, key, []);
    return Array.isArray(list) ? list.filter(v => v && typeof v === "object") : [];
  }
  async function writeList(env, key, list, cap) {
    await env.VAULT.put(key, JSON.stringify(list.slice(-cap)));
  }
  async function findWithRetry(env, key, predicate) {
    for (const delay of [0, 1500, 3000, 6000]) {
      if (delay) await sleep(delay);
      const list = await readList(env, key);
      const found = list.find(predicate);
      if (found) return { list, found };
    }
    return { list: await readList(env, key), found: null };
  }
  async function readBody(request, maxBytes = 65536) {
    const length = Number(request.headers.get("content-length") || 0);
    if (length > maxBytes) throw httpError6("Request too large.", 413);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError6("Send a JSON body.");
    return body;
  }
  function activity(env, event) {
    return recordActivity(env, event).catch(() => {});
  }
  async function askAi(env, system, user, maxTokens = 900) {
    const executed = await callRouted(env, {
      provider: "auto", taskText: user.slice(0, 500), fallback: true, kind: "life", maxTokens,
      messages: [{ role: "system", content: system }, { role: "user", content: user }]
    });
    return { text: String(executed.result || "").trim(), provider: executed.provider, model: executed.model || null };
  }

  // Models sometimes wrap JSON in prose or fences; extract the object.
  function extractJsonObject(text) {
    const raw = String(text || "").replace(/```(?:json)?/g, "").trim();
    const direct = parseJson(raw, null);
    if (direct && typeof direct === "object") return direct;
    const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      const sliced = parseJson(raw.slice(start, end + 1), null);
      if (sliced && typeof sliced === "object") return sliced;
    }
    return null;
  }

  // Generic CRUD over a single-key list with delete+undo-restore.
  function crud(key, cap, label) {
    return {
      async list(env) { return json({ items: (await readList(env, key)).slice().reverse() }); },
      async remove(env, id) {
        const { list, found } = await findWithRetry(env, key, item => item.id === id);
        if (!found) throw httpError6(label + " not found.", 404);
        await writeList(env, key, list.filter(item => item.id !== id), cap);
        return json({ deleted: true, item: found, note: "Undo restores it exactly as it was." });
      },
      async restore(request, env, id) {
        const body = await readBody(request, 1048576);
        if (!body.item || body.item.id !== id) throw httpError6("Send the item to restore.");
        const list = await readList(env, key);
        if (!list.some(item => item.id === id)) { list.push(body.item); await writeList(env, key, list, cap); }
        return json({ restored: true, id });
      }
    };
  }

  // ---- price watch ----
  async function checkPrice(env, watch) {
    const result = await guardedFetch(watch.url, { maxBytes: 1536 * 1024, timeoutMs: 20000 });
    const html = new TextDecoder().decode(result.bytes);
    const parsed = parsePrice(html);
    const now = new Date().toISOString();
    watch.lastCheckedAt = now;
    if (!parsed) {
      watch.lastError = "No price found on that page. It may render prices with JavaScript or block bots — the hub will not guess.";
      return { watch, parsed: null, dropped: false };
    }
    const previous = typeof watch.lastPrice === "number" ? watch.lastPrice : null;
    watch.lastPrice = parsed.price;
    watch.currency = parsed.currency;
    watch.priceSource = parsed.source;
    watch.lastError = null;
    watch.history = [...(Array.isArray(watch.history) ? watch.history : []),
      { at: now, price: parsed.price }].slice(-LIMITS6.historyCap);
    const belowTarget = typeof watch.targetPrice === "number" && parsed.price <= watch.targetPrice;
    const dropped = previous !== null && parsed.price < previous;
    return { watch, parsed, previous, dropped, belowTarget };
  }
  async function persistPrice(env, watch) {
    const list = await readList(env, KEYS.prices);
    const idx = list.findIndex(p => p.id === watch.id);
    if (idx >= 0) list[idx] = watch; else list.push(watch);
    await writeList(env, KEYS.prices, list, LIMITS6.prices);
  }
  async function priceCreate(request, env) {
    const body = await readBody(request);
    const url = assertPublicUrl(body.url);
    const list = await readList(env, KEYS.prices);
    if (list.length >= LIMITS6.prices) throw httpError6("Price watch cap reached (" + LIMITS6.prices + "). Delete one first.", 409);
    const watch = {
      id: crypto.randomUUID(),
      url: url.toString(),
      label: clean(body.label, 80).trim() || url.hostname,
      targetPrice: Number.isFinite(Number(body.targetPrice)) && Number(body.targetPrice) > 0
        ? Math.round(Number(body.targetPrice) * 100) / 100 : null,
      intervalHours: Math.min(72, Math.max(1, Number(body.intervalHours) || 6)),
      currency: null, lastPrice: null, priceSource: null, lastError: null,
      lastCheckedAt: null, history: [], createdAt: new Date().toISOString()
    };
    let checkNote = null;
    try {
      const { parsed } = await checkPrice(env, watch);
      checkNote = parsed
        ? "First check: " + watch.currency + " " + watch.lastPrice + " (" + watch.priceSource + ")."
        : watch.lastError;
    } catch (error) {
      watch.lastError = clean(error?.message || "Fetch failed.", 240);
      watch.lastCheckedAt = new Date().toISOString();
      checkNote = "Saved, but the first check failed: " + watch.lastError;
    }
    list.push(watch);
    await writeList(env, KEYS.prices, list, LIMITS6.prices);
    await activity(env, { kind: "life", title: "Price watch added: " + watch.label, detail: checkNote || "", ok: !watch.lastError });
    return json({ item: watch, note: checkNote }, 201);
  }
  async function priceCheckRoute(env, id) {
    const { found } = await findWithRetry(env, KEYS.prices, p => p.id === id);
    if (!found) throw httpError6("Price watch not found.", 404);
    try {
      const outcome = await checkPrice(env, found);
      await persistPrice(env, found);
      if (outcome.dropped || outcome.belowTarget) {
        await notify(env, "Price drop: " + found.label + " is now " + found.currency + " " + found.lastPrice +
          (outcome.previous ? " (was " + outcome.previous + ")" : "") + " — " + found.url);
      }
      return json({ item: found, dropped: outcome.dropped, belowTarget: Boolean(outcome.belowTarget),
        note: outcome.parsed ? "Checked via " + found.priceSource + "." : found.lastError });
    } catch (error) {
      found.lastError = clean(error?.message || "Fetch failed.", 240);
      found.lastCheckedAt = new Date().toISOString();
      await persistPrice(env, found);
      return json({ item: found, dropped: false, note: "Check failed: " + found.lastError });
    }
  }

  // ---- weather + brief ----
  async function readWeatherSettings(env) {
    const saved = await readKey(env, KEYS.weather, null);
    if (!saved || typeof saved !== "object") {
      return { location: { ...DEFAULT_LOCATION }, brief: { enabled: false, time: "07:00", lastSentDate: null } };
    }
    return {
      location: saved.location && Number.isFinite(saved.location.latitude)
        ? saved.location : { ...DEFAULT_LOCATION },
      brief: { enabled: saved.brief?.enabled === true,
        time: /^\d{2}:\d{2}$/.test(saved.brief?.time || "") ? saved.brief.time : "07:00",
        lastSentDate: saved.brief?.lastSentDate || null }
    };
  }
  async function fetchWeather(location) {
    const params = new URLSearchParams({
      latitude: String(location.latitude), longitude: String(location.longitude),
      current: "temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m",
      hourly: "temperature_2m,precipitation_probability,weather_code",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset",
      temperature_unit: "fahrenheit", wind_speed_unit: "mph",
      timezone: location.timezone || "auto", forecast_days: "3"
    });
    const response = await fetchImpl("https://api.open-meteo.com/v1/forecast?" + params.toString(),
      { signal: AbortSignal.timeout(15000) }).catch(error => {
        throw httpError6("Weather service unreachable: " + clean(error?.message, 120), 502);
      });
    if (!response.ok) throw httpError6("Open-Meteo returned HTTP " + response.status + ".", 502);
    const data = await response.json();
    const hourly = [];
    const nowIso = data.current?.time || "";
    for (let i = 0; i < (data.hourly?.time || []).length && hourly.length < 8; i++) {
      if (data.hourly.time[i] < nowIso) continue;
      hourly.push({ time: data.hourly.time[i], temperatureF: data.hourly.temperature_2m[i],
        precipChance: data.hourly.precipitation_probability?.[i] ?? null,
        label: weatherCodeLabel(data.hourly.weather_code?.[i]) });
    }
    return {
      source: "Open-Meteo (keyless, live forecast)",
      timezone: data.timezone,
      current: {
        temperatureF: data.current.temperature_2m, feelsLikeF: data.current.apparent_temperature,
        humidity: data.current.relative_humidity_2m, windMph: data.current.wind_speed_10m,
        label: weatherCodeLabel(data.current.weather_code), at: data.current.time
      },
      today: {
        highF: data.daily.temperature_2m_max[0], lowF: data.daily.temperature_2m_min[0],
        precipChance: data.daily.precipitation_probability_max?.[0] ?? 0,
        label: weatherCodeLabel(data.daily.weather_code[0]),
        sunrise: data.daily.sunrise?.[0] || null, sunset: data.daily.sunset?.[0] || null
      },
      days: (data.daily.time || []).map((date, i) => ({
        date, highF: data.daily.temperature_2m_max[i], lowF: data.daily.temperature_2m_min[i],
        precipChance: data.daily.precipitation_probability_max?.[i] ?? null,
        label: weatherCodeLabel(data.daily.weather_code[i])
      })),
      hourly
    };
  }
  async function weatherView(env) {
    const settings = await readWeatherSettings(env);
    const weather = await fetchWeather(settings.location);
    return { location: settings.location, brief: settings.brief, weather };
  }
  async function morningBrief(env) {
    const settings = await readWeatherSettings(env);
    const weather = await fetchWeather(settings.location);
    const now = Date.now();
    const reminders = await readList(env, KEYS.reminders);
    const dueToday = reminders.filter(r => r.status === "pending" &&
      reminderDueAt(r) !== null && reminderDueAt(r) <= now + 86400000);
    let jobsToday = [];
    try {
      const jobs = await deps.listJobs(env);
      jobsToday = jobs.filter(j => j.enabled).map(j => {
        let next = null;
        try { next = cronNext(j.cron, new Date(now)); } catch { next = null; }
        return next && next.getTime() <= now + 86400000
          ? { name: j.name, nextRunAt: next.toISOString() } : null;
      }).filter(Boolean);
    } catch { jobsToday = []; }
    const prices = await readList(env, KEYS.prices);
    const drops = prices.filter(p => typeof p.targetPrice === "number" &&
      typeof p.lastPrice === "number" && p.lastPrice <= p.targetPrice);
    let activityCount = null;
    try {
      const events = await deps.listActivity(env, [], 100);
      activityCount = events.filter(e => Date.parse(e.at) >= now - 86400000).length;
    } catch { activityCount = null; }
    const text = buildMorningBrief({
      location: settings.location,
      weather: { ...weather.current, highF: weather.today.highF, lowF: weather.today.lowF,
        precipChance: weather.today.precipChance },
      remindersDue: dueToday, jobsToday, priceDrops: drops, activityCount
    });
    return { brief: text, location: settings.location, weather,
      remindersDue: dueToday.length, jobsToday: jobsToday.length, priceDrops: drops.length };
  }

  // ---- reminders ----
  async function reminderCreate(request, env) {
    const body = await readBody(request);
    const text = clean(body.text, 300).trim();
    const dueAt = Date.parse(body.dueAt || "");
    if (!text) throw httpError6("Write what to remind you about.");
    if (!Number.isFinite(dueAt)) throw httpError6("Pick a date and time for the reminder.");
    const list = await readList(env, KEYS.reminders);
    if (list.length >= LIMITS6.reminders) throw httpError6("Reminder cap reached (" + LIMITS6.reminders + ").", 409);
    const item = {
      id: crypto.randomUUID(), text, dueAt: new Date(dueAt).toISOString(),
      repeat: ["daily", "weekly"].includes(body.repeat) ? body.repeat : "none",
      status: "pending", snoozedUntil: null, firedAt: null, lastNotify: null,
      createdAt: new Date().toISOString()
    };
    list.push(item);
    await writeList(env, KEYS.reminders, list, LIMITS6.reminders);
    await activity(env, { kind: "life", title: "Reminder set: " + text.slice(0, 80), detail: "Due " + item.dueAt, ok: true });
    return json({ item, note: "Fires through the hub notification gate (quiet hours respected)." }, 201);
  }
  async function reminderAction(request, env, id, action) {
    const { list, found } = await findWithRetry(env, KEYS.reminders, r => r.id === id);
    if (!found) throw httpError6("Reminder not found.", 404);
    if (action === "snooze") {
      const body = await readBody(request).catch(() => ({}));
      const minutes = Math.min(7 * 1440, Math.max(1, Number(body.minutes) || 60));
      found.snoozedUntil = new Date(Date.now() + minutes * 60000).toISOString();
      found.status = "pending";
    } else if (action === "done") {
      found.status = "done"; found.firedAt = found.firedAt || new Date().toISOString();
    } else if (action === "fire") {
      // Manual fire = same path the tick uses; proves delivery logic now.
      return json(await fireReminder(env, list, found, "manual"));
    }
    await writeList(env, KEYS.reminders, list, LIMITS6.reminders);
    return json({ item: found });
  }
  async function fireReminder(env, list, reminder, trigger) {
    const result = await notify(env, "Reminder: " + reminder.text);
    reminder.lastNotify = { at: new Date().toISOString(), trigger, ...result };
    const next = nextRepeatDue(reminder, Date.now());
    if (next) {
      reminder.dueAt = next; reminder.snoozedUntil = null; reminder.status = "pending";
    } else {
      reminder.status = "fired"; reminder.firedAt = new Date().toISOString();
    }
    await writeList(env, KEYS.reminders, list, LIMITS6.reminders);
    await activity(env, { kind: "life", title: "Reminder fired: " + reminder.text.slice(0, 80),
      detail: result.queued ? "Held by quiet hours for the morning bundle."
        : result.delivered ? "Delivered via notification gate."
        : "Gate reached no channel (set up Telegram or push); reminder is marked fired here.",
      ok: true });
    return { item: reminder, notify: result,
      note: result.queued ? "Held by quiet hours — arrives in the morning bundle."
        : result.delivered ? "Delivered."
        : "No delivery channel reached you yet (Telegram/push not set up). The fire logic ran and is recorded." };
  }

  // ---- notes ----
  async function noteCreate(request, env) {
    const body = await readBody(request, 262144);
    const text = clean(body.text, LIMITS6.noteChars).trim();
    if (!text) throw httpError6("Write the note first.");
    const list = await readList(env, KEYS.notes);
    if (list.length >= LIMITS6.notes) throw httpError6("Notes cap reached (" + LIMITS6.notes + ").", 409);
    const now = new Date().toISOString();
    const item = {
      id: crypto.randomUUID(),
      title: clean(body.title, 120).trim() || text.split("\n")[0].slice(0, 80),
      text, tags: Array.isArray(body.tags) ? body.tags.slice(0, 10).map(t => clean(t, 40)) : [],
      pinned: body.pinned === true, notion: null, createdAt: now, updatedAt: now
    };
    list.push(item);
    await writeList(env, KEYS.notes, list, LIMITS6.notes);
    return json({ item, note: "Saved on the hub. Notion sync is optional per note." }, 201);
  }
  async function noteUpdate(request, env, id) {
    const body = await readBody(request, 262144);
    const { list, found } = await findWithRetry(env, KEYS.notes, n => n.id === id);
    if (!found) throw httpError6("Note not found.", 404);
    if (body.title !== undefined) found.title = clean(body.title, 120).trim() || found.title;
    if (body.text !== undefined) {
      const text = clean(body.text, LIMITS6.noteChars).trim();
      if (!text) throw httpError6("Note text cannot be empty.");
      found.text = text;
    }
    if (body.pinned !== undefined) found.pinned = body.pinned === true;
    if (Array.isArray(body.tags)) found.tags = body.tags.slice(0, 10).map(t => clean(t, 40));
    found.updatedAt = new Date().toISOString();
    await writeList(env, KEYS.notes, list, LIMITS6.notes);
    return json({ item: found });
  }
  async function noteNotion(request, env, id) {
    const body = await readBody(request).catch(() => ({}));
    const { list, found } = await findWithRetry(env, KEYS.notes, n => n.id === id);
    if (!found) throw httpError6("Note not found.", 404);
    let pages;
    try {
      const search = await deps.notion.searchPages(env, { query: "", limit: 10 });
      pages = search.pages || [];
    } catch (error) {
      throw httpError6("Notion is not reachable (" + clean(error?.message, 160) +
        "). The note stays local on the hub, labeled as such.", 502);
    }
    if (!pages.length) {
      return json({ item: found, synced: false,
        note: "Notion is connected but no page is shared with the hub integration yet, so this note stays local. Share a page with the integration in Notion, then tap Sync again." });
    }
    const pageId = body.pageId && pages.some(p => p.id === body.pageId) ? body.pageId : pages[0].id;
    const blocks = found.text.split("\n").filter(Boolean).slice(0, 50).map(line => ({
      object: "block", type: "paragraph",
      paragraph: { rich_text: [{ type: "text", text: { content: line.slice(0, 1900) } }] }
    }));
    const created = await deps.notion.createChildPage(env, pageId, found.title, blocks);
    found.notion = { pageId: created.id || null, url: created.url || null, syncedAt: new Date().toISOString() };
    await writeList(env, KEYS.notes, list, LIMITS6.notes);
    await activity(env, { kind: "life", title: "Note synced to Notion: " + found.title.slice(0, 80), detail: "", ok: true });
    return json({ item: found, synced: true, note: "Created as a Notion page under the shared page." });
  }

  // ---- bookmarks ----
  async function bookmarkCreate(request, env) {
    const body = await readBody(request);
    const url = assertPublicUrl(body.url);
    const list = await readList(env, KEYS.bookmarks);
    if (list.length >= LIMITS6.bookmarks) throw httpError6("Bookmarks cap reached (" + LIMITS6.bookmarks + ").", 409);
    const item = {
      id: crypto.randomUUID(), url: url.toString(), title: clean(body.title, 200).trim(),
      summary: "", tags: Array.isArray(body.tags) ? body.tags.slice(0, 10).map(t => clean(t, 40)) : [],
      summarySource: null, createdAt: new Date().toISOString()
    };
    if (body.summarize !== false) {
      try {
        const result = await guardedFetch(item.url, { maxBytes: 1024 * 1024, timeoutMs: 20000 });
        const extracted = extractHtmlText(new TextDecoder().decode(result.bytes));
        if (!item.title) item.title = extracted.title || url.hostname;
        const text = extracted.text.slice(0, 9000);
        if (text.length < 80) throw new Error("page had almost no readable text");
        const ai = await askAi(env,
          "Summarize the page in 2-3 plain sentences, then give 3-5 short lowercase topic tags. " +
          'Reply with JSON only: {"summary":"...","tags":["..."]}',
          "Title: " + item.title + "\nURL: " + item.url + "\n\n" + text, 500);
        const parsed = extractJsonObject(ai.text);
        const summaryText = typeof parsed?.summary === "string" ? parsed.summary
          : typeof parsed?.summary?.text === "string" ? parsed.summary.text : "";
        if (summaryText.trim()) {
          item.summary = clean(summaryText, 1200);
          if (!item.tags.length && Array.isArray(parsed.tags)) {
            item.tags = parsed.tags.slice(0, 8)
              .map(t => clean(typeof t === "string" ? t : t?.name || "", 40).toLowerCase())
              .filter(Boolean);
          }
          item.summarySource = "AI summary via " + ai.provider;
        } else if (!parsed && ai.text && !ai.text.trim().startsWith("{")) {
          item.summary = clean(ai.text, 1200);
          item.summarySource = "AI summary via " + ai.provider;
        } else {
          item.summary = clean(extracted.text.replace(/\s+/g, " "), 600);
          item.summarySource = "Page excerpt (AI summary was unusable; link saved honestly).";
        }
      } catch (error) {
        item.summarySource = "No summary: " + clean(error?.message, 200) + " Link saved as-is.";
        if (!item.title) item.title = url.hostname;
      }
    }
    if (!item.title) item.title = url.hostname;
    list.push(item);
    await writeList(env, KEYS.bookmarks, list, LIMITS6.bookmarks);
    await activity(env, { kind: "life", title: "Bookmark saved: " + item.title.slice(0, 80),
      detail: item.summarySource || "", ok: true });
    return json({ item }, 201);
  }

  // ---- regex builder ----
  async function regexBuild(request, env) {
    const body = await readBody(request);
    const describe = clean(body.describe, 1000).trim();
    if (!describe) throw httpError6("Describe what the regex should match.");
    const ai = await askAi(env,
      "You write JavaScript regular expressions. Reply with JSON only, no code fences: " +
      '{"pattern":"...","flags":"g","explanation":"plain words","tests":[{"input":"...","shouldMatch":true}]}. ' +
      "Pattern is the raw regex source without slashes. Include 4-6 tests, at least one that should NOT match. " +
      "Avoid catastrophic backtracking (no nested quantifiers on overlapping classes).",
      "Describe: " + describe, 900);
    let parsed = extractJsonObject(ai.text);
    if (!parsed?.pattern) {
      const retry = await askAi(env,
        "Reply with ONLY a JSON object, no prose, no code fences: " +
        '{"pattern":"...","flags":"g","explanation":"...","tests":[{"input":"...","shouldMatch":true}]}',
        "Write a JavaScript regex for: " + describe, 900);
      parsed = extractJsonObject(retry.text);
      if (parsed?.pattern) ai.provider = retry.provider;
    }
    if (!parsed?.pattern || typeof parsed.pattern !== "string") {
      throw httpError6("The model did not return a usable regex. Try describing it differently.", 502);
    }
    const pattern = clean(parsed.pattern, 500);
    const flags = clean(parsed.flags || "g", 8).replace(/[^dgimsuvy]/g, "");
    const tests = Array.isArray(parsed.tests) ? parsed.tests.slice(0, 10) : [];
    const run = runRegexTests(pattern, flags, tests);
    if (!run.ok) throw httpError6(run.error + " Ask again with a simpler description.", 502);
    return json({ pattern, flags, explanation: clean(parsed.explanation, 1000),
      tests, run, provider: ai.provider,
      note: "Tests run in your browser too — edit the pattern or inputs and re-run instantly." });
  }

  // ---- currency ----
  async function currencyRates(env, base) {
    const cleanBase = /^[A-Z]{3}$/.test(base || "") ? base : "USD";
    const cacheKey = "w6:currency:" + cleanBase;
    const cached = parseJson(await env.VAULT.get(cacheKey), null);
    if (cached && Date.now() - Date.parse(cached.fetchedAt || 0) < 6 * 3600000) {
      return { ...cached, cached: true };
    }
    const response = await fetchImpl(
      "https://api.frankfurter.app/latest?from=" + cleanBase,
      { signal: AbortSignal.timeout(15000) }).catch(error => {
        throw httpError6("Currency service unreachable: " + clean(error?.message, 120), 502);
      });
    if (!response.ok) throw httpError6("Frankfurter returned HTTP " + response.status + ".", 502);
    const data = await response.json();
    const result = {
      base: data.base || cleanBase, date: data.date, rates: data.rates || {},
      source: "Frankfurter / European Central Bank daily reference rates (keyless). Daily fix, not a live trading price.",
      fetchedAt: new Date().toISOString(), cached: false
    };
    await env.VAULT.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 });
    return result;
  }

  // ---- avatars ----
  async function avatarsView(env) {
    const saved = await readKey(env, KEYS.avatars, {});
    return AVATAR_ROLES.map(role => {
      const avatar = { ...DEFAULT_AVATARS[role], ...(saved[role] || {}) };
      return { role, ...avatar, svg: avatarSvg(role, avatar), customized: Boolean(saved[role]) };
    });
  }
  async function avatarUpdate(request, env, role) {
    if (!AVATAR_ROLES.includes(role)) throw httpError6("Unknown specialist role.", 404);
    const body = await readBody(request);
    const saved = await readKey(env, KEYS.avatars, {});
    if (body.reset === true) {
      delete saved[role];
    } else {
      const current = { ...DEFAULT_AVATARS[role], ...(saved[role] || {}) };
      saved[role] = {
        name: clean(body.name ?? current.name, 40).trim() || current.name,
        personality: clean(body.personality ?? current.personality, 400).trim() || current.personality,
        hue: Math.min(360, Math.max(0, Number(body.hue ?? current.hue) || 0)),
        style: ["rings", "orbit", "blocks", "shield", "check"].includes(body.style) ? body.style : current.style
      };
    }
    await env.VAULT.put(KEYS.avatars, JSON.stringify(saved));
    const avatars = await avatarsView(env);
    return json({ avatars, item: avatars.find(a => a.role === role) });
  }

  // ---- activity graph + audit ----
  async function activityEvents(env, limit = 300) {
    const events = [];
    const listed = await env.VAULT.list({ prefix: "activity:", limit: 1000 });
    const keys = listed.keys.map(k => k.name).sort().reverse().slice(0, limit);
    for (const name of keys) {
      const raw = await env.VAULT.get(name);
      if (!raw) continue;
      try { events.push(JSON.parse(raw)); } catch { /* skip corrupt */ }
    }
    const history = await env.VAULT.list({ prefix: "cron:history:", limit: 1000 });
    const historyKeys = history.keys.map(k => k.name).sort().reverse().slice(0, limit);
    for (const name of historyKeys) {
      const raw = await env.VAULT.get(name);
      if (!raw) continue;
      try {
        const r = JSON.parse(raw);
        events.push({ id: r.id, at: r.finishedAt || r.startedAt, kind: "job-run",
          title: r.ok ? "Scheduled job finished" : "Scheduled job failed",
          detail: r.ok ? "via " + (r.provider || "provider") : clean(r.error, 200), ok: r.ok === true });
      } catch { /* skip corrupt */ }
    }
    events.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return events;
  }
  // Per-entry keys (like activity): a single read-modify-write list
  // loses entries when mutations land concurrently in different colos.
  async function audit(env, input) {
    try {
      const entry = sanitizeAuditEntry({ ...input, id: crypto.randomUUID() });
      if (!entry.path.startsWith("/api/") && entry.path !== "/mcp") return null;
      const key = "w6:audit:" + String(Date.now()).padStart(15, "0") + ":" + entry.id;
      await env.VAULT.put(key, JSON.stringify(entry), { expirationTtl: 7776000 });
      return entry;
    } catch { return null; }
  }
  async function auditView(env, query) {
    const listed = await env.VAULT.list({ prefix: "w6:audit:", limit: 1000 });
    const keys = listed.keys.map(k => k.name).sort().reverse().slice(0, LIMITS6.auditCap);
    const list = [];
    for (const name of keys) {
      const raw = await env.VAULT.get(name);
      if (!raw) continue;
      try { list.push(sanitizeAuditEntry(JSON.parse(raw))); } catch { /* skip corrupt */ }
    }
    let backfilled = 0;
    if (!list.length) {
      const events = await activityEvents(env, 100);
      for (const event of events) {
        list.push(sanitizeAuditEntry({
          id: event.id, at: event.at, method: "EVENT",
          path: "/api/activity/" + clean(event.kind || "event", 40),
          status: event.ok === false ? 500 : 200,
          source: "backfill-activity", detail: clean(event.title, 160)
        }));
      }
      backfilled = list.length;
    }
    const filtered = filterAudit(list, query);
    return { entries: filtered.slice(0, 200), total: list.length, backfilled,
      note: "Every mutating hub API call is recorded from v1.16.0 on (kept 90 days, latest 500 shown). Entries marked backfill-activity were reconstructed from the activity feed — labeled, not invented." };
  }

  // ---- Freebuff queue/files/templates ----
  async function freebuffQueueView(env) {
    const jobs = await deps.freebuff.list(env, 30);
    const queued = jobs.filter(j => j.status === "queued")
      .sort((a, b) => (a.queuePosition ?? 99) - (b.queuePosition ?? 99));
    return { queued, jobs,
      note: "The runner claims highest priority first, then your manual order, then oldest. Reorder and priority apply to queued tasks only." };
  }
  async function freebuffFilesView(env) {
    const jobs = await deps.freebuff.list(env, 30);
    const done = jobs.filter(j => j.status === "completed" || j.status === "failed").map(job => ({
      id: job.id, title: job.title, status: job.status, sandbox: job.sandbox,
      finishedAt: job.finishedAt, error: job.error || null,
      files: job.result?.files || [],
      hasDiff: Boolean(job.result?.diff), hasSummary: Boolean(job.result?.summary),
      hasTranscript: Boolean(job.result?.transcriptExcerpt),
      summary: clean(job.result?.summary, 2000)
    }));
    return { jobs: done,
      note: "The hub stores file names, the diff and the summary. The actual sandbox files live on your computer; download gives the diff/summary/transcript text the hub really holds." };
  }
  function freebuffBundle(job) {
    const lines = ["# Freebuff result: " + job.title, "",
      "Status: " + job.status, "Sandbox: " + job.sandbox,
      "Finished: " + (job.finishedAt || "unknown"), ""];
    if (job.error) lines.push("## Error", "", job.error, "");
    if (job.result?.summary) lines.push("## Summary", "", job.result.summary, "");
    if (job.result?.files?.length) lines.push("## Files changed", "", ...job.result.files.map(f => "- " + f), "");
    if (job.result?.diff) lines.push("## Diff", "", "```diff", job.result.diff, "```", "");
    if (job.result?.transcriptExcerpt) lines.push("## Transcript excerpt", "", job.result.transcriptExcerpt, "");
    return lines.join("\n");
  }
  async function templatesView(env) {
    const custom = await readList(env, KEYS.fbtemplates);
    return { templates: [...FREEBUFF_TEMPLATES.map(t => ({ ...t, builtin: true })),
      ...custom.map(t => ({ ...t, builtin: false }))] };
  }

  async function overview(env) {
    const [prices, reminders, notes, bookmarks, weatherSettings, avatars, templates] =
      await Promise.all([
        readList(env, KEYS.prices), readList(env, KEYS.reminders),
        readList(env, KEYS.notes), readList(env, KEYS.bookmarks),
        readWeatherSettings(env), avatarsView(env), templatesView(env)
      ]);
    return {
      counts: { prices: prices.length, reminders: reminders.filter(r => r.status === "pending").length,
        notes: notes.length, bookmarks: bookmarks.length },
      prices: prices.slice().reverse(),
      reminders: reminders.slice().reverse(),
      notes: notes.slice().sort((a, b) => (b.pinned - a.pinned) ||
        String(b.updatedAt).localeCompare(String(a.updatedAt))),
      bookmarks: bookmarks.slice().reverse(),
      weather: { location: weatherSettings.location, brief: weatherSettings.brief },
      avatars, templates: templates.templates,
      limits: LIMITS6,
      notes_sync: "Notes live on the hub. Notion sync works per note once a Notion page is shared with the hub integration."
    };
  }

  // ---- cron tick: reminders, price checks, morning brief ----
  async function tick(env, nowMs = Date.now()) {
    try {
      const reminders = await readList(env, KEYS.reminders);
      for (const reminder of reminders) {
        if (isReminderDue(reminder, nowMs)) {
          await fireReminder(env, reminders, reminder, "schedule");
        }
      }
    } catch { /* next minute retries */ }
    try {
      const prices = await readList(env, KEYS.prices);
      let checked = 0;
      for (const watch of prices) {
        if (checked >= 3) break;
        const intervalMs = Math.max(1, watch.intervalHours || 6) * 3600000;
        if (watch.lastCheckedAt && nowMs - Date.parse(watch.lastCheckedAt) < intervalMs) continue;
        checked++;
        try {
          const outcome = await checkPrice(env, watch);
          if (outcome.dropped || outcome.belowTarget) {
            await notify(env, "Price drop: " + watch.label + " is now " + watch.currency + " " +
              watch.lastPrice + (outcome.previous ? " (was " + outcome.previous + ")" : "") + " — " + watch.url);
            await activity(env, { kind: "life", title: "Price drop: " + watch.label,
              detail: watch.currency + " " + watch.lastPrice, ok: true });
          }
        } catch (error) {
          watch.lastError = clean(error?.message || "Fetch failed.", 240);
          watch.lastCheckedAt = new Date(nowMs).toISOString();
        }
      }
      if (checked) await writeList(env, KEYS.prices, prices, LIMITS6.prices);
    } catch { /* next minute retries */ }
    try {
      const settings = await readWeatherSettings(env);
      if (settings.brief.enabled) {
        const tz = settings.location.timezone || "America/Chicago";
        const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric",
          month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
          .formatToParts(new Date(nowMs));
        const get = type => parts.find(p => p.type === type)?.value || "";
        const dateKey = get("year") + "-" + get("month") + "-" + get("day");
        const minutes = Number(get("hour")) * 60 + Number(get("minute"));
        const [bh, bm] = settings.brief.time.split(":").map(Number);
        const target = bh * 60 + bm;
        if (settings.brief.lastSentDate !== dateKey && minutes >= target && minutes <= target + 180) {
          const { brief } = await morningBrief(env);
          await notify(env, "Morning brief\n" + brief);
          settings.brief.lastSentDate = dateKey;
          await env.VAULT.put(KEYS.weather, JSON.stringify(settings));
          await activity(env, { kind: "life", title: "Morning brief sent", detail: settings.location.name, ok: true });
        }
      }
    } catch { /* next minute retries */ }
  }

  async function handle(request, env, url) {
    const path = url.pathname, method = request.method;
    try {
      if (path === "/api/wave6/overview" && method === "GET") return json(await overview(env));

      // price watch
      const prices = crud(KEYS.prices, LIMITS6.prices, "Price watch");
      if (path === "/api/life/prices" && method === "GET") return await prices.list(env);
      if (path === "/api/life/prices" && method === "POST") return await priceCreate(request, env);
      let m = path.match(new RegExp("^/api/life/prices/" + idPattern + "(/check|/restore)?$", "i"));
      if (m && method === "POST" && m[2] === "/check") return await priceCheckRoute(env, m[1]);
      if (m && method === "DELETE" && !m[2]) return await prices.remove(env, m[1]);
      if (m && method === "POST" && m[2] === "/restore") return await prices.restore(request, env, m[1]);

      // weather + brief
      if (path === "/api/life/weather" && method === "GET") return json(await weatherView(env));
      if (path === "/api/life/weather/search" && method === "GET") {
        const q = clean(url.searchParams.get("q"), 80).trim();
        if (q.length < 2) throw httpError6("Type at least 2 letters of a place name.");
        const response = await fetchImpl("https://geocoding-api.open-meteo.com/v1/search?name=" +
          encodeURIComponent(q) + "&count=6&language=en&format=json",
          { signal: AbortSignal.timeout(15000) }).catch(error => {
            throw httpError6("Place search unreachable: " + clean(error?.message, 120), 502);
          });
        if (!response.ok) throw httpError6("Open-Meteo geocoding returned HTTP " + response.status + ".", 502);
        const data = await response.json();
        return json({ places: (data.results || []).map(p => ({
          name: [p.name, p.admin1, p.country].filter(Boolean).join(", "),
          latitude: p.latitude, longitude: p.longitude, timezone: p.timezone || "auto"
        })), source: "Open-Meteo geocoding (keyless)" });
      }
      if (path === "/api/life/weather/settings" && method === "POST") {
        const body = await readBody(request);
        const settings = await readWeatherSettings(env);
        if (body.location) {
          const lat = Number(body.location.latitude), lon = Number(body.location.longitude);
          if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
              !Number.isFinite(lon) || lon < -180 || lon > 180) {
            throw httpError6("Pick a place from search so coordinates are real.");
          }
          settings.location = { name: clean(body.location.name, 120) || "Custom location",
            latitude: lat, longitude: lon,
            timezone: clean(body.location.timezone, 60) || "America/Chicago" };
        }
        if (body.brief) {
          settings.brief.enabled = body.brief.enabled === true;
          if (/^\d{2}:\d{2}$/.test(body.brief.time || "")) settings.brief.time = body.brief.time;
        }
        await env.VAULT.put(KEYS.weather, JSON.stringify(settings));
        return json({ location: settings.location, brief: settings.brief,
          note: "Morning brief sends through the notification gate (quiet hours respected)." });
      }
      if (path === "/api/life/brief" && method === "GET") return json(await morningBrief(env));
      if (path === "/api/life/brief/send" && method === "POST") {
        const { brief } = await morningBrief(env);
        const result = await notify(env, "Morning brief\n" + brief);
        return json({ brief, notify: result,
          note: result.queued ? "Held by quiet hours for the morning bundle."
            : result.delivered ? "Sent."
            : "No delivery channel reached you yet (Telegram/push not set up). The brief above is real either way." });
      }

      // reminders
      const reminders = crud(KEYS.reminders, LIMITS6.reminders, "Reminder");
      if (path === "/api/life/reminders" && method === "GET") return await reminders.list(env);
      if (path === "/api/life/reminders" && method === "POST") return await reminderCreate(request, env);
      m = path.match(new RegExp("^/api/life/reminders/" + idPattern + "(/snooze|/done|/fire|/restore)?$", "i"));
      if (m && method === "POST" && m[2] && m[2] !== "/restore") {
        return await reminderAction(request, env, m[1], m[2].slice(1));
      }
      if (m && method === "DELETE" && !m[2]) return await reminders.remove(env, m[1]);
      if (m && method === "POST" && m[2] === "/restore") return await reminders.restore(request, env, m[1]);

      // notes
      const notes = crud(KEYS.notes, LIMITS6.notes, "Note");
      if (path === "/api/life/notes" && method === "GET") {
        const q = clean(url.searchParams.get("q"), 120).trim().toLowerCase();
        const items = (await readList(env, KEYS.notes))
          .filter(n => !q || (n.title + " " + n.text + " " + (n.tags || []).join(" ")).toLowerCase().includes(q))
          .sort((a, b) => (b.pinned - a.pinned) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
        return json({ items });
      }
      if (path === "/api/life/notes" && method === "POST") return await noteCreate(request, env);
      m = path.match(new RegExp("^/api/life/notes/" + idPattern + "(/notion|/restore)?$", "i"));
      if (m && method === "PATCH" && !m[2]) return await noteUpdate(request, env, m[1]);
      if (m && method === "POST" && m[2] === "/notion") return await noteNotion(request, env, m[1]);
      if (m && method === "DELETE" && !m[2]) return await notes.remove(env, m[1]);
      if (m && method === "POST" && m[2] === "/restore") return await notes.restore(request, env, m[1]);

      // bookmarks
      const bookmarks = crud(KEYS.bookmarks, LIMITS6.bookmarks, "Bookmark");
      if (path === "/api/life/bookmarks" && method === "GET") {
        const q = clean(url.searchParams.get("q"), 120).trim().toLowerCase();
        const items = (await readList(env, KEYS.bookmarks)).slice().reverse()
          .filter(b => !q || (b.title + " " + b.url + " " + b.summary + " " +
            (b.tags || []).join(" ")).toLowerCase().includes(q));
        return json({ items });
      }
      if (path === "/api/life/bookmarks" && method === "POST") return await bookmarkCreate(request, env);
      m = path.match(new RegExp("^/api/life/bookmarks/" + idPattern + "(/restore)?$", "i"));
      if (m && method === "DELETE" && !m[2]) return await bookmarks.remove(env, m[1]);
      if (m && method === "POST" && m[2] === "/restore") return await bookmarks.restore(request, env, m[1]);

      // regex + cron + diff (server mirrors of the client tools)
      if (path === "/api/life/regex" && method === "POST") return await regexBuild(request, env);
      if (path === "/api/life/regex/test" && method === "POST") {
        const body = await readBody(request);
        return json(runRegexTests(clean(body.pattern, 500), clean(body.flags, 8),
          Array.isArray(body.tests) ? body.tests : []));
      }
      if (path === "/api/life/cron-preview" && method === "POST") {
        const body = await readBody(request);
        try { return json(cronPreview(clean(body.cron, 80).trim(), Number(body.count) || 5)); }
        catch (error) { throw httpError6(error.message); }
      }
      if (path === "/api/life/diff" && method === "POST") {
        const body = await readBody(request, 1048576);
        const a = clean(body.a, LIMITS6.diffChars), b = clean(body.b, LIMITS6.diffChars);
        try { return json(diffLines(a, b)); }
        catch (error) { throw httpError6(error.message); }
      }
      if (path === "/api/life/currency" && method === "GET") {
        return json(await currencyRates(env, clean(url.searchParams.get("base"), 3).toUpperCase()));
      }

      // avatars
      if (path === "/api/life/avatars" && method === "GET") return json({ avatars: await avatarsView(env) });
      m = path.match(/^\/api\/life\/avatars\/([A-Za-z]+)$/);
      if (m && method === "POST") return await avatarUpdate(request, env, m[1]);

      // activity graph + audit
      if (path === "/api/life/activity-graph" && method === "GET") {
        const days = Math.min(60, Math.max(1, Number(url.searchParams.get("days")) || 14));
        const events = await activityEvents(env, 300);
        return json({ ...aggregateActivity(events, days),
          sampledEvents: events.length,
          note: "Drawn from real hub activity + scheduled-job history (latest 300 events, kept 30 days)." });
      }
      if (path === "/api/life/audit" && method === "GET") {
        return json(await auditView(env, url.searchParams.get("q") || ""));
      }
      if (path === "/api/life/audit/export" && method === "GET") {
        const view = await auditView(env, url.searchParams.get("q") || "");
        const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
        if (format === "csv") {
          const rows = [["at", "method", "path", "status", "source", "detail"],
            ...view.entries.map(e => [e.at, e.method, e.path, e.status, e.source, e.detail])];
          const csv = rows.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(",")).join("\n");
          return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8",
            "content-disposition": "attachment; filename=\"agent-hub-audit.csv\"",
            "cache-control": "no-store" } });
        }
        return new Response(JSON.stringify(view.entries, null, 2), {
          headers: { "content-type": "application/json; charset=utf-8",
            "content-disposition": "attachment; filename=\"agent-hub-audit.json\"",
            "cache-control": "no-store" } });
      }

      // Freebuff queue order + priorities
      if (path === "/api/life/freebuff/queue" && method === "GET") {
        return json(await freebuffQueueView(env));
      }
      if (path === "/api/life/freebuff/reorder" && method === "POST") {
        const body = await readBody(request);
        if (!Array.isArray(body.orderedIds)) throw httpError6("Send orderedIds (queued task ids in claim order).");
        const jobs = await deps.freebuff.reorder(env, body.orderedIds.slice(0, 50));
        await activity(env, { kind: "freebuff", title: "Freebuff queue reordered",
          detail: jobs.length + " queued task(s)", ok: true });
        return json({ queued: jobs, note: "Runner claims in this order within the same priority." });
      }
      m = path.match(new RegExp("^/api/life/freebuff/jobs/" + idPattern + "/priority$", "i"));
      if (m && method === "POST") {
        const body = await readBody(request);
        const job = await deps.freebuff.setPriority(env, m[1], body.priority);
        return json({ job, note: "Higher priority is claimed first." });
      }

      // Freebuff result files
      if (path === "/api/life/freebuff/files" && method === "GET") {
        return json(await freebuffFilesView(env));
      }
      m = path.match(new RegExp("^/api/life/freebuff/files/" + idPattern + "(/download|/to-vault)$", "i"));
      if (m && method === "GET" && m[2] === "/download") {
        const job = await deps.freebuff.get(env, m[1]);
        if (!job) throw httpError6("Freebuff task not found.", 404);
        const kind = url.searchParams.get("kind") || "bundle";
        const text = kind === "diff" ? (job.result?.diff || "")
          : kind === "summary" ? (job.result?.summary || "")
          : kind === "transcript" ? (job.result?.transcriptExcerpt || "")
          : freebuffBundle(job);
        if (!text) throw httpError6("That task has no " + kind + " text stored on the hub.", 404);
        const ext = kind === "diff" ? "patch" : "md";
        return new Response(text, { headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": "attachment; filename=\"freebuff-" + job.id.slice(0, 8) + "-" + kind + "." + ext + "\"",
          "cache-control": "no-store", "x-content-type-options": "nosniff" } });
      }
      if (m && method === "POST" && m[2] === "/to-vault") {
        const job = await deps.freebuff.get(env, m[1]);
        if (!job) throw httpError6("Freebuff task not found.", 404);
        const bytes = new TextEncoder().encode(freebuffBundle(job));
        const file = await uploadBytes(env, { bytes,
          filename: "freebuff-" + job.id.slice(0, 8) + "-result.md",
          mimeType: "text/markdown",
          caption: ("Freebuff result: " + job.title).slice(0, 300) });
        await activity(env, { kind: "freebuff", title: "Freebuff result sent to vault: " + job.title,
          detail: file.filename || "", ok: true });
        return json({ file, note: "Result bundle saved to your vault." });
      }

      // Freebuff templates
      if (path === "/api/life/freebuff/templates" && method === "GET") {
        return json(await templatesView(env));
      }
      if (path === "/api/life/freebuff/templates" && method === "POST") {
        const body = await readBody(request);
        const name = clean(body.name, 60).trim();
        const prompt = clean(body.prompt, 3500).trim();
        if (!name || !prompt) throw httpError6("Give the template a name and a prompt.");
        const custom = await readList(env, KEYS.fbtemplates);
        if (custom.length >= 30) throw httpError6("Custom template cap reached (30).", 409);
        const item = { id: crypto.randomUUID(), name,
          title: clean(body.title, 80).trim() || name, prompt, createdAt: new Date().toISOString() };
        custom.push(item);
        await writeList(env, KEYS.fbtemplates, custom, 30);
        return json({ item }, 201);
      }
      m = path.match(/^\/api\/life\/freebuff\/templates\/([a-z0-9-]{3,40})\/queue$/i);
      if (m && method === "POST") {
        const body = await readBody(request);
        const { templates } = await templatesView(env);
        const template = templates.find(t => t.id === m[1]);
        if (!template) throw httpError6("Template not found.", 404);
        const extra = clean(body.details, 2000).trim();
        const prompt = (template.prompt + (extra || "(describe the code/task here)")).slice(0, 4000);
        const job = await deps.freebuff.create(env, {
          title: clean(body.title, 80).trim() || template.title,
          prompt, model: body.model || "auto",
          priority: body.priority
        });
        await activity(env, { kind: "freebuff",
          title: "Freebuff template queued: " + template.name,
          detail: job.title + " · sandbox " + job.sandbox, ok: true });
        return json({ job, template: template.name,
          note: "Queued from the " + template.name + " template. Generic tasks only — Freebuff sees the prompt." }, 201);
      }
      m = path.match(new RegExp("^/api/life/freebuff/templates/" + idPattern + "(/restore)?$", "i"));
      if (m && method === "DELETE" && !m[2]) {
        return await crud(KEYS.fbtemplates, 30, "Template").remove(env, m[1]);
      }
      if (m && method === "POST" && m[2] === "/restore") {
        return await crud(KEYS.fbtemplates, 30, "Template").restore(request, env, m[1]);
      }

      return null;
    } catch (error) {
      return json({ error: clean(error?.message || "Wave 6 request failed.", 400) }, error?.status || 400);
    }
  }

  return { handle, overview, tick, audit, morningBrief, weatherView };
}
