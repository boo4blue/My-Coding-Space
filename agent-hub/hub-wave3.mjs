// Agent Hub Wave 3 (v1.13.0): job templates, job chains, webhooks,
// repo watch, RSS watch, Notion sync, calendar (ICS), email digest,
// web push (VAPID), quiet hours.
//
// Wiring (main worker):
//   const wave3 = createHubWave3({ json, recordActivity, encryptValue,
//     decryptValue, getProvider, createScheduledJob, listJobs, runJob,
//     callModel, notifyTelegram, integrationStatus, github, notion,
//     listActivity, usageSummary });
//   // BEFORE hub auth (secret-verified inside):
//   if (path.startsWith("/hooks/")) return wave3.handlePublic(req, env, url, ctx);
//   // AFTER hub auth, same slot as wave1/wave2:
//   const res = await wave3.handle(request, env, url);
//   // every notification: await wave3.notify(env, text)  (quiet-hours gate)
//   // job finished: await wave3.onJobFinished(env, job, record, trigger)
//   // every cron minute: await wave3.tick(env, scheduledTimeMs)
//
// KV keys owned here (single-key values; KV list() lags writes):
//   w3:templates w3:chains w3:chainruns w3:webhooks w3:repo-watches
//   w3:rss-feeds w3:notion-sync w3:calendar w3:digest w3:push
//   w3:quiet w3:notify-queue
// Secrets (webhook secrets, ICS URL, Resend key, VAPID private key) are
// stored encrypted via deps.encryptValue and never returned after the
// one-time creation response (webhook secret only) or logged.

import { parseCron, cronMatches, cronMaxDailyRuns } from "./cron-utils.mjs";

const KEYS = {
  templates: "w3:templates",
  chains: "w3:chains",
  chainRuns: "w3:chainruns",
  webhooks: "w3:webhooks",
  repoWatches: "w3:repo-watches",
  rssFeeds: "w3:rss-feeds",
  notionSync: "w3:notion-sync",
  calendar: "w3:calendar",
  digest: "w3:digest",
  push: "w3:push",
  quiet: "w3:quiet",
  queue: "w3:notify-queue"
};

export const HUB_ORIGIN = "https://free-ai-agent-hub.blueblazer82.workers.dev";
export const DEFAULT_TZ = "America/Chicago";

// ---- pure helpers (exported for tests) ------------------------------------

export function parseJson(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export function httpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function fromB64url(value) {
  const s = String(value || "").replaceAll("-", "+").replaceAll("_", "/");
  const padded = s + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}

export function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ""));
  const y = new TextEncoder().encode(String(b ?? ""));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

// "22:00" -> 1320. Returns null on garbage.
export function parseHm(value) {
  const m = String(value || "").trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function formatHm(minutes) {
  const m = ((minutes % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
}

// Minutes since local midnight + local date key for an instant in tz.
export function localParts(date, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(date);
  const get = type => Number(parts.find(p => p.type === type)?.value || 0);
  const y = get("year"), mo = get("month"), d = get("day");
  return {
    minutes: (get("hour") % 24) * 60 + get("minute"),
    dateKey: y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0"),
    year: y, month: mo, day: d, hour: get("hour") % 24, minute: get("minute")
  };
}

export function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return typeof tz === "string" && tz.length > 0 && tz.length <= 64;
  } catch { return false; }
}

// Quiet window may wrap midnight (22:00 -> 07:00). start == end = never.
export function inQuietWindow(minutes, startMin, endMin) {
  if (startMin === null || endMin === null || startMin === endMin) return false;
  if (startMin < endMin) return minutes >= startMin && minutes < endMin;
  return minutes >= startMin || minutes < endMin;
}

export const DEFAULT_QUIET = Object.freeze({
  enabled: true, start: "22:00", end: "07:00", tz: DEFAULT_TZ
});

export function isQuietAt(date, settings) {
  if (!settings || settings.enabled !== true) return false;
  const tz = validTimeZone(settings.tz) ? settings.tz : DEFAULT_TZ;
  const { minutes } = localParts(date, tz);
  return inQuietWindow(minutes, parseHm(settings.start), parseHm(settings.end));
}

// SSRF guard for user-supplied fetch URLs (RSS / ICS): https only, no
// credentials, no localhost / private / link-local literal hosts.
export function assertPublicHttpsUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim().replace(/^webcal:\/\//i, "https://")); }
  catch { throw httpError("Provide a valid https URL."); }
  if (url.protocol !== "https:") throw httpError("Only https URLs are allowed.");
  if (url.username || url.password) throw httpError("URLs with embedded credentials are not allowed.");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host === "::1" || host.startsWith("[")) {
    throw httpError("That host is not allowed.");
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224) {
      throw httpError("Private or reserved IP hosts are not allowed.");
    }
  }
  if (!host.includes(".")) throw httpError("Provide a full public hostname.");
  return url.toString();
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tagText(block, names) {
  for (const name of names) {
    const m = block.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
    if (m) return decodeEntities(m[1]);
  }
  return "";
}

// Minimal RSS 2.0 + Atom parser. Returns {title, items:[{title,link,at,summary}]}.
export function parseFeed(xml) {
  const text = String(xml || "").slice(0, 1024 * 1024);
  if (!/<(rss|feed|rdf)[\s>]/i.test(text)) throw httpError("That URL did not return an RSS or Atom feed.", 422);
  const channelTitle = tagText(text.split(/<item[\s>]/i)[0].split(/<entry[\s>]/i)[0], ["title"]);
  const blocks = text.match(/<item[\s>][\s\S]*?<\/item>/gi) ||
                 text.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  const items = blocks.slice(0, 30).map(block => {
    let link = tagText(block, ["link"]);
    if (!link) {
      const href = block.match(/<link[^>]*href="([^"]+)"/i);
      link = href ? decodeEntities(href[1]) : "";
    }
    const guid = tagText(block, ["guid", "id"]);
    return {
      title: tagText(block, ["title"]) || "(untitled)",
      link: link || guid,
      id: guid || link,
      at: tagText(block, ["pubDate", "published", "updated", "dc:date"]) || null,
      summary: tagText(block, ["description", "summary", "content"]).slice(0, 500)
    };
  }).filter(item => item.id);
  return { title: channelTitle || "Feed", items };
}

// ---- ICS calendar ----------------------------------------------------------

// Convert a wall-clock time in tz to a UTC instant (Intl offset method).
export function zonedTimeToUtc(year, month, day, hour, minute, second, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const parts = localParts(new Date(guess), tz);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, second);
  return new Date(guess - (asUtc - guess));
}

function parseIcsDate(value, tzid) {
  const v = String(value || "").trim();
  let m = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return { date: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])), allDay: true };
  m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (z) return { date: new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)), allDay: false };
  if (tzid && validTimeZone(tzid)) {
    return { date: zonedTimeToUtc(+y, +mo, +d, +h, +mi, +s, tzid), allDay: false };
  }
  // Floating time: treat as America/Chicago wall time (hub default tz).
  return { date: zonedTimeToUtc(+y, +mo, +d, +h, +mi, +s, DEFAULT_TZ), allDay: false };
}

const DAY_CODES = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function expandRrule(start, rrule, windowStart, windowEnd, exdates) {
  const out = [];
  const rule = {};
  for (const part of String(rrule).split(";")) {
    const [k, v] = part.split("=");
    if (k && v) rule[k.trim().toUpperCase()] = v.trim();
  }
  const freq = rule.FREQ;
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return out;
  const interval = Math.max(1, Number(rule.INTERVAL) || 1);
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  const until = rule.UNTIL ? parseIcsDate(rule.UNTIL, null)?.date : null;
  const byday = rule.BYDAY ? rule.BYDAY.split(",").map(d => DAY_CODES[d.trim().slice(-2)]).filter(d => d !== undefined) : null;
  let produced = 0;
  const push = candidate => {
    if (produced >= count) return false;
    if (until && candidate > until) return false;
    produced++;
    if (candidate >= windowStart && candidate <= windowEnd &&
        !exdates.has(candidate.toISOString().slice(0, 10))) out.push(new Date(candidate));
    return true;
  };
  if (freq === "WEEKLY" && byday && byday.length) {
    // Walk week by week from the week containing DTSTART.
    const base = new Date(start);
    const weekStart = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - base.getUTCDay(),
      base.getUTCHours(), base.getUTCMinutes(), base.getUTCSeconds()));
    for (let w = 0; w < 520; w++) {
      const thisWeek = new Date(weekStart.getTime() + w * interval * 7 * 86400000);
      if (thisWeek > windowEnd && produced >= count) break;
      if (thisWeek.getTime() - 7 * 86400000 > windowEnd.getTime()) break;
      for (const dow of [...byday].sort((a, b) => a - b)) {
        const candidate = new Date(thisWeek.getTime() + dow * 86400000);
        if (candidate < start) continue;
        if (!push(candidate)) return out;
      }
      if (produced >= count) break;
    }
    return out;
  }
  const stepMs = freq === "DAILY" ? interval * 86400000 : freq === "WEEKLY" ? interval * 7 * 86400000 : null;
  let cursor = new Date(start);
  for (let i = 0; i < 2000; i++) {
    if (cursor > windowEnd && produced >= count) break;
    if (!push(cursor)) break;
    if (cursor > windowEnd && !until && count === Infinity) break;
    if (stepMs) cursor = new Date(cursor.getTime() + stepMs);
    else if (freq === "MONTHLY") cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + interval, cursor.getUTCDate(), cursor.getUTCHours(), cursor.getUTCMinutes(), cursor.getUTCSeconds()));
    else cursor = new Date(Date.UTC(cursor.getUTCFullYear() + interval, cursor.getUTCMonth(), cursor.getUTCDate(), cursor.getUTCHours(), cursor.getUTCMinutes(), cursor.getUTCSeconds()));
    // Fast-forward long-running daily/weekly series into the window.
    if (stepMs && cursor < windowStart && count === Infinity && !until) {
      const skip = Math.floor((windowStart - cursor) / stepMs);
      if (skip > 1) cursor = new Date(cursor.getTime() + skip * stepMs);
    }
  }
  return out;
}

// Parse ICS text; return events overlapping [from, to], sorted, capped.
export function parseIcs(text, from = new Date(), days = 14) {
  const unfolded = String(text || "").slice(0, 2 * 1024 * 1024).replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
  const windowStart = new Date(from.getTime() - 86400000);
  const windowEnd = new Date(from.getTime() + days * 86400000);
  const events = [];
  const blocks = unfolded.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];
  for (const block of blocks.slice(0, 500)) {
    const field = name => {
      const m = block.match(new RegExp("^" + name + "((?:;[^:\\r\\n]+)*):(.*)$", "mi"));
      return m ? { params: m[1] || "", value: m[2].trim() } : null;
    };
    const startField = field("DTSTART");
    if (!startField) continue;
    const tzid = (startField.params.match(/TZID=([^;:]+)/i) || [])[1]?.replaceAll('"', "");
    const start = parseIcsDate(startField.value, tzid);
    if (!start) continue;
    const endField = field("DTEND");
    const end = endField ? parseIcsDate(endField.value, tzid) : null;
    const durationMs = end ? Math.max(0, end.date - start.date) : (start.allDay ? 86400000 : 3600000);
    const title = (field("SUMMARY")?.value || "(untitled event)")
      .replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").trim();
    const location = (field("LOCATION")?.value || "").replace(/\\,/g, ",").trim();
    const exdates = new Set();
    const exField = field("EXDATE");
    if (exField) {
      for (const v of exField.value.split(",")) {
        const parsed = parseIcsDate(v.trim(), tzid);
        if (parsed) exdates.add(parsed.date.toISOString().slice(0, 10));
      }
    }
    const rrule = field("RRULE")?.value;
    const starts = rrule
      ? expandRrule(start.date, rrule, windowStart, windowEnd, exdates)
      : (start.date >= windowStart && start.date <= windowEnd ? [start.date] : []);
    for (const s of starts) {
      const e = new Date(s.getTime() + durationMs);
      if (e < from && !start.allDay) continue;
      events.push({
        title, location: location || null, allDay: start.allDay,
        start: s.toISOString(), end: e.toISOString(), recurring: Boolean(rrule)
      });
    }
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return events.slice(0, 60);
}

// ---- Notion blocks ---------------------------------------------------------

export function textToNotionBlocks(title, text) {
  const blocks = [];
  const rich = content => [{ type: "text", text: { content: String(content).slice(0, 1900) } }];
  if (title) blocks.push({ object: "block", type: "heading_2", heading_2: { rich_text: rich(title) } });
  const stamp = new Date().toISOString();
  blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: rich("Added by Agent Hub · " + stamp) } });
  let rest = String(text || "");
  while (rest.length && blocks.length < 90) {
    let chunk = rest.slice(0, 1900);
    if (rest.length > 1900) {
      const cut = chunk.lastIndexOf("\n");
      if (cut > 800) chunk = chunk.slice(0, cut);
    }
    blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: rich(chunk) } });
    rest = rest.slice(chunk.length).replace(/^\n+/, "");
  }
  return blocks;
}

// ---- job templates ---------------------------------------------------------

export const BUILTIN_TEMPLATES = Object.freeze([
  {
    id: "morning-brief", name: "Morning brief",
    description: "Daily 8am Chicago (13:00 UTC) brief: priorities, one idea, one thing to watch.",
    cron: "0 13 * * *", provider: "auto", useIntegrations: false,
    prompt: "Write my morning brief. Use saved memory facts about my projects and preferences. Give: 3 priorities for today with a one-line why each, 1 quick win I can finish in 15 minutes, 1 risk or blocker to watch, and 1 idea worth trying. Be specific and short. Never invent calendar events, messages, or news you cannot see."
  },
  {
    id: "repo-digest", name: "Repo PR & issue digest",
    description: "Weekday digest of open pull requests and issues using read-only GitHub lookups.",
    cron: "0 14 * * 1-5", provider: "auto", useIntegrations: true,
    prompt: "Using the read-only GitHub tools, list my repositories, then check the most recently updated ones for open pull requests and open issues. Summarize what needs attention first, oldest first, with repo names and PR/issue numbers. Only report what the tools actually returned; if a lookup fails, say so plainly."
  },
  {
    id: "notion-review", name: "Notion weekly review",
    description: "Monday review of recently edited Notion pages via read-only lookups.",
    cron: "0 15 * * 1", provider: "auto", useIntegrations: true,
    prompt: "Using the read-only Notion tools, search my pages and read the most recently edited ones you can access. Summarize what changed, what looks unfinished, and suggest 3 concrete next actions. Only report content the tools actually returned; name any page you could not read."
  },
  {
    id: "idea-spark", name: "Idea spark",
    description: "Wednesday idea generator tuned to saved memory.",
    cron: "0 16 * * 3", provider: "auto", useIntegrations: false,
    prompt: "Based on saved memory facts about my projects, generate 5 fresh buildable ideas I have not tried yet. For each: name, one-sentence pitch, smallest first version I could ship in a day, and why it fits what I already make. Rank them and pick a winner with a reason."
  },
  {
    id: "weekly-plan", name: "Weekly plan",
    description: "Sunday planning session outline for the week ahead.",
    cron: "0 14 * * 0", provider: "auto", useIntegrations: false,
    prompt: "Draft my plan for the coming week using saved memory facts. Structure: one main goal, day-by-day focus (Mon-Sun, one line each), 3 must-finish items, 2 nice-to-haves, and one thing to deliberately drop. Keep it realistic for one person building with AI help."
  },
  {
    id: "code-review", name: "Code review pass",
    description: "Twice-weekly review checklist run against recent repo activity.",
    cron: "0 17 * * 2,4", provider: "auto", useIntegrations: true,
    prompt: "Using the read-only GitHub tools, look at my most recently updated repository: recent structure and any open pull requests. Produce a focused code-review pass: likely bug risks, missing tests, security smells, and the 3 highest-value fixes in order. Ground every claim in files or PRs the tools actually returned; say plainly what you could not inspect."
  },
  {
    id: "learn-daily", name: "Learn one thing daily",
    description: "One practical concept a day, explained with an example I can use.",
    cron: "30 12 * * *", provider: "auto", useIntegrations: false,
    prompt: "Teach me one practical concept today that helps someone building apps and AI tools. Pick something concrete (a pattern, a debugging technique, an API trick). Explain it in plain words, show a tiny example, give one exercise I can do in 10 minutes, and note the common mistake to avoid. Vary the topic day to day."
  },
  {
    id: "writing-prompt", name: "Writing prompt",
    description: "Daily short writing prompt with a twist.",
    cron: "0 0 * * *", provider: "auto", useIntegrations: false,
    prompt: "Give me one short writing prompt for today (story, scene, or character sketch) with an unusual twist, a 15-minute timer goal, and three starter lines to choose from. Keep it fun and specific, not generic."
  }
]);

// ---- web push crypto (RFC 8291 + RFC 8188 aes128gcm, VAPID RFC 8292) -----

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}

// Encrypt a push payload for a subscription {keys:{p256dh, auth}}.
// Returns the aes128gcm body bytes. Exported for the decrypt round-trip test.
export async function encryptPushPayload(subscription, plaintext) {
  const uaPublic = fromB64url(subscription.keys.p256dh);
  const authSecret = fromB64url(subscription.keys.auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) {
    throw httpError("Subscription keys are invalid.");
  }
  const ephemeral = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic,
    { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaKey }, ephemeral.privateKey, 256));
  const keyInfo = concatBytes(
    new TextEncoder().encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm,
    new TextEncoder().encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm,
    new TextEncoder().encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const padded = concatBytes(new TextEncoder().encode(plaintext), new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce }, aesKey, padded));
  const header = concatBytes(salt, new Uint8Array([0, 0, 16, 0, 65]), asPublic);
  return concatBytes(header, cipher);
}

export async function vapidJwt(endpoint, privateJwk, subject = HUB_ORIGIN) {
  const aud = new URL(endpoint).origin;
  const header = b64url(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64url(new TextEncoder().encode(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject
  })));
  const signingInput = header + "." + payload;
  const key = await crypto.subtle.importKey("jwk", privateJwk,
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signingInput)));
  return signingInput + "." + b64url(signature);
}

export const SERVICE_WORKER_JS = [
  "self.addEventListener('push', function (event) {",
  "  var data = {};",
  "  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : '' }; }",
  "  var title = data.title || 'AI Agent Hub';",
  "  event.waitUntil(self.registration.showNotification(title, {",
  "    body: data.body || '', tag: data.tag || 'agent-hub',",
  "    data: { url: data.url || '/' }",
  "  }));",
  "});",
  "self.addEventListener('notificationclick', function (event) {",
  "  event.notification.close();",
  "  var url = (event.notification.data && event.notification.data.url) || '/';",
  "  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {",
  "    for (var i = 0; i < list.length; i++) { if ('focus' in list[i]) return list[i].focus(); }",
  "    return clients.openWindow(url);",
  "  }));",
  "});",
  ""
].join("\n");

// ---- main factory -----------------------------------------------------------

export function createHubWave3(deps) {
  if (!deps || typeof deps.json !== "function") throw new Error("createHubWave3 requires deps.json.");
  const json = deps.json;
  const fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));

  function activity(env, event) {
    if (typeof deps.recordActivity === "function") {
      return deps.recordActivity(env, event).catch(() => {});
    }
    return Promise.resolve();
  }

  async function readKey(env, key, fallback) {
    const parsed = parseJson(await env.VAULT.get(key));
    return parsed === null || parsed === undefined ? fallback : parsed;
  }
  async function writeKey(env, key, value) {
    await env.VAULT.put(key, JSON.stringify(value));
  }
  const readList = async (env, key) => {
    const value = await readKey(env, key, []);
    return Array.isArray(value) ? value.filter(v => v && typeof v === "object") : [];
  };

  // Webhooks also live under a per-hook key: the public trigger path
  // reads by id, and KV list/single-key reads can lag a just-created
  // hook in the shared list key.
  const hookKey = id => "w3:webhook:" + id;
  async function syncHookKey(env, hook) {
    if (hook) await writeKey(env, hookKey(hook.id), hook);
  }

  async function readBody(request, maxBytes = 32768) {
    const len = Number(request.headers.get("content-length") || 0);
    if (len > maxBytes) throw httpError("Request too large.", 413);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw httpError("Send a JSON body.");
    }
    return body;
  }

  function cleanText(value, max) {
    return String(value ?? "").trim().slice(0, max);
  }

  // KV list()/index reads lag writes: a job created seconds ago may be
  // missing from listJobs. Fall back to a direct by-key fetch.
  async function findJob(env, id, jobsById) {
    if (jobsById && jobsById.has(id)) return jobsById.get(id);
    if (typeof deps.getJob === "function") return deps.getJob(env, id);
    return null;
  }

  // ---- quiet hours + notification gate -------------------------------------

  async function readQuiet(env) {
    const saved = await readKey(env, KEYS.quiet, null);
    if (!saved || typeof saved !== "object") return { ...DEFAULT_QUIET };
    return {
      enabled: saved.enabled === true,
      start: parseHm(saved.start) !== null ? saved.start : DEFAULT_QUIET.start,
      end: parseHm(saved.end) !== null ? saved.end : DEFAULT_QUIET.end,
      tz: validTimeZone(saved.tz) ? saved.tz : DEFAULT_TZ
    };
  }

  async function quietView(env) {
    const settings = await readQuiet(env);
    const queue = await readList(env, KEYS.queue);
    return {
      ...settings,
      quietNow: isQuietAt(new Date(), settings),
      queued: queue.length,
      queuedPreview: queue.slice(-5).map(q => ({ at: q.at, text: String(q.text).slice(0, 120) })),
      note: "Notifications to you (Telegram + web push) are held during quiet hours and delivered as one morning bundle. Nothing is sent to anyone else."
    };
  }

  // Deliver right now, bypassing the quiet gate. Telegram + web push.
  async function deliverNow(env, text) {
    let telegram = false;
    try { telegram = await deps.notifyTelegram(env, text); } catch { telegram = false; }
    let push = { sent: 0, failed: 0, subscriptions: 0 };
    try { push = await sendPush(env, { title: "AI Agent Hub", body: String(text).slice(0, 180) }); }
    catch { /* push is best-effort */ }
    return { telegram: telegram === true, push };
  }

  // The one notification path for the whole hub. Never throws.
  async function notify(env, text) {
    try {
      const message = String(text ?? "").slice(0, 1000);
      if (!message.trim()) return { delivered: false, queued: false };
      const settings = await readQuiet(env);
      if (isQuietAt(new Date(), settings)) {
        const queue = await readList(env, KEYS.queue);
        queue.push({ at: new Date().toISOString(), text: message });
        await writeKey(env, KEYS.queue, queue.slice(-50));
        return { delivered: false, queued: true };
      }
      const result = await deliverNow(env, message);
      return { delivered: result.telegram || result.push.sent > 0, queued: false, ...result };
    } catch {
      return { delivered: false, queued: false };
    }
  }

  async function flushQueue(env, force = false) {
    const queue = await readList(env, KEYS.queue);
    if (!queue.length) return { flushed: 0 };
    const settings = await readQuiet(env);
    if (!force && isQuietAt(new Date(), settings)) return { flushed: 0, held: queue.length };
    const lines = queue.map(q => "- " + q.text);
    const bundle = "Morning bundle — " + queue.length + " notification" +
      (queue.length === 1 ? "" : "s") + " held during quiet hours:\n" + lines.join("\n");
    const result = await deliverNow(env, bundle.slice(0, 3500));
    if (result.telegram || result.push.sent > 0) {
      await writeKey(env, KEYS.queue, []);
      await activity(env, {
        kind: "notify", title: "Quiet-hours bundle delivered",
        detail: queue.length + " held notification(s) sent.", ok: true
      });
      return { flushed: queue.length, ...result };
    }
    // No channel reached you (e.g. Telegram not set up): keep the queue,
    // it is visible in the hub UI instead of vanishing.
    return { flushed: 0, held: queue.length, undeliverable: true, ...result };
  }

  // ---- web push --------------------------------------------------------------

  async function readPushState(env) {
    const state = await readKey(env, KEYS.push, null);
    if (state && state.vapid && Array.isArray(state.subs)) return state;
    return null;
  }

  async function ensureVapid(env) {
    const existing = await readPushState(env);
    if (existing) return existing;
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const sealed = await deps.encryptValue(env, JSON.stringify(privateJwk));
    const state = {
      vapid: { publicKey: b64url(publicRaw), sealedPrivate: sealed, createdAt: new Date().toISOString() },
      subs: []
    };
    await writeKey(env, KEYS.push, state);
    return state;
  }

  async function pushView(env) {
    const state = await readPushState(env);
    return {
      supported: true,
      vapidPublicKey: state ? state.vapid.publicKey : null,
      subscriptions: state ? state.subs.length : 0,
      devices: state ? state.subs.map(s => ({ id: s.id, label: s.label, addedAt: s.addedAt })) : [],
      note: "Web push goes only to devices you subscribe here. On iPhone it needs the hub added to the Home Screen first (Safari limit); Telegram notifications remain the reliable fallback."
    };
  }

  async function sendPush(env, payload) {
    const state = await readPushState(env);
    if (!state || !state.subs.length) {
      return { sent: 0, failed: 0, subscriptions: 0, note: "No push subscriptions yet." };
    }
    const privateJwk = JSON.parse(await deps.decryptValue(env, state.vapid.sealedPrivate));
    const bodyText = JSON.stringify({
      title: payload.title || "AI Agent Hub",
      body: String(payload.body || "").slice(0, 300),
      url: payload.url || "/", tag: payload.tag || "agent-hub"
    });
    let sent = 0, failed = 0;
    const keep = [];
    for (const sub of state.subs) {
      try {
        const jwt = await vapidJwt(sub.endpoint, privateJwk);
        const encrypted = await encryptPushPayload(sub, bodyText);
        const response = await fetchImpl(sub.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "content-encoding": "aes128gcm",
            ttl: "86400", urgency: "normal",
            authorization: "vapid t=" + jwt + ", k=" + state.vapid.publicKey
          },
          body: encrypted
        });
        if (response.status === 404 || response.status === 410) {
          failed++; // subscription gone: prune it
          continue;
        }
        if (!response.ok) { failed++; keep.push(sub); continue; }
        sent++; keep.push(sub);
      } catch {
        failed++; keep.push(sub);
      }
    }
    if (keep.length !== state.subs.length) {
      state.subs = keep;
      await writeKey(env, KEYS.push, state);
    }
    return { sent, failed, subscriptions: state.subs.length };
  }

  // ---- job templates -----------------------------------------------------------

  async function templatesView(env) {
    const custom = await readList(env, KEYS.templates);
    return {
      builtins: BUILTIN_TEMPLATES.map(t => ({ ...t, builtin: true })),
      custom: custom.map(t => ({ ...t, builtin: false })),
      note: "One tap creates a real scheduled job (counts toward the 25-job cap and 40 runs/day safety budget). Schedules are UTC; 13:00 UTC is 8am Chicago in summer, 7am in winter."
    };
  }

  async function createFromTemplate(env, templateId) {
    const custom = await readList(env, KEYS.templates);
    const template = BUILTIN_TEMPLATES.find(t => t.id === templateId) ||
                     custom.find(t => t.id === templateId);
    if (!template) throw httpError("Template not found.", 404);
    const jobs = await deps.listJobs(env);
    if (jobs.some(j => j.name === template.name)) {
      throw httpError("A job named \"" + template.name + "\" already exists. Delete or rename it first, or edit its schedule in Jobs.", 409);
    }
    const job = await deps.createScheduledJob(env, {
      name: template.name, prompt: template.prompt, cron: template.cron,
      provider: template.provider || "auto",
      useIntegrations: template.useIntegrations === true
    });
    await activity(env, {
      kind: "job", title: "Template job created: " + template.name,
      detail: template.cron + " UTC", ok: true
    });
    return { job, template: template.id };
  }

  // ---- job chains ---------------------------------------------------------------

  function publicChain(chain, jobsById) {
    return {
      ...chain,
      triggerJobName: chain.triggerJobId ? (jobsById.get(chain.triggerJobId)?.name || "(deleted job)") : null,
      stepNames: (chain.steps || []).map(id => jobsById.get(id)?.name || "(deleted job)")
    };
  }

  async function chainsView(env) {
    const [chains, jobs, runs] = await Promise.all([
      readList(env, KEYS.chains), deps.listJobs(env), readList(env, KEYS.chainRuns)
    ]);
    const byId = new Map(jobs.map(j => [j.id, j]));
    return {
      chains: chains.map(c => publicChain(c, byId)),
      runs: runs.slice(-10).reverse(),
      jobs: jobs.map(j => ({ id: j.id, name: j.name, enabled: j.enabled })),
      note: "A chain runs its step jobs in order; each step receives the previous step's output as input. Start it manually, on a schedule, or automatically when a trigger job finishes."
    };
  }

  async function validateChainInput(env, body) {
    const name = cleanText(body.name, 80);
    if (!name) throw httpError("Give the chain a name.");
    const steps = Array.isArray(body.steps) ? body.steps.map(String) : [];
    if (steps.length < 1 || steps.length > 5) throw httpError("Pick 1 to 5 step jobs.");
    if (new Set(steps).size !== steps.length) throw httpError("Each step job can appear once per chain.");
    const jobs = await deps.listJobs(env);
    const byId = new Map(jobs.map(j => [j.id, j]));
    for (const id of steps) {
      if (!await findJob(env, id, byId)) throw httpError("A step job no longer exists.", 404);
    }
    const triggerJobId = body.triggerJobId ? String(body.triggerJobId) : null;
    if (triggerJobId) {
      if (!await findJob(env, triggerJobId, byId)) throw httpError("Trigger job no longer exists.", 404);
      if (steps.includes(triggerJobId)) throw httpError("The trigger job cannot also be a step (it would loop).");
    }
    let cron = cleanText(body.cron, 100) || null;
    if (cron) {
      try { parseCron(cron); } catch (e) { throw httpError(e.message); }
      if (cronMaxDailyRuns(cron) > 2) {
        throw httpError("Scheduled chains are capped at 2 runs/day to protect free-tier limits. Use a slower schedule, a trigger job, or run manually.");
      }
    }
    return { name, steps, triggerJobId, cron, enabled: body.enabled !== false };
  }

  async function runChain(env, chain, trigger, firstInput = null) {
    const jobs = await deps.listJobs(env);
    const byId = new Map(jobs.map(j => [j.id, j]));
    const run = {
      id: crypto.randomUUID(), chainId: chain.id, chainName: chain.name,
      trigger, startedAt: new Date().toISOString(), ok: true, steps: []
    };
    let input = firstInput;
    for (const stepId of chain.steps) {
      const job = await findJob(env, stepId, byId);
      if (!job) {
        run.ok = false;
        run.steps.push({ jobId: stepId, jobName: "(deleted job)", ok: false, error: "Job was deleted." });
        break;
      }
      const result = await deps.runJob(env, stepId, "chain", input);
      const output = result?.record?.output || "";
      run.steps.push({
        jobId: stepId, jobName: job.name, ok: result.ok === true,
        outputPreview: String(output).slice(0, 500),
        error: result.ok ? null : (result?.record?.error || "Step failed.")
      });
      if (!result.ok) { run.ok = false; break; }
      input = String(output).slice(0, 6000);
    }
    run.finishedAt = new Date().toISOString();
    run.finalOutput = run.ok ? String(input || "").slice(0, 4000) : null;
    const runs = await readList(env, KEYS.chainRuns);
    runs.push(run);
    await writeKey(env, KEYS.chainRuns, runs.slice(-20));
    const chains = await readList(env, KEYS.chains);
    const stored = chains.find(c => c.id === chain.id);
    if (stored) {
      stored.lastRunAt = run.finishedAt;
      stored.lastStatus = run.ok ? "success" : "failed";
      await writeKey(env, KEYS.chains, chains);
    }
    await activity(env, {
      kind: "job", title: "Chain " + (run.ok ? "finished" : "failed") + ": " + chain.name,
      detail: run.steps.length + " step(s) via " + trigger, ok: run.ok
    });
    await notify(env, "Chain " + (run.ok ? "finished" : "failed") + ": " + chain.name);
    return run;
  }

  // ---- webhooks -------------------------------------------------------------------

  function publicWebhook(hook, jobsById) {
    return {
      id: hook.id, name: hook.name, jobId: hook.jobId,
      jobName: hook.jobId ? (jobsById.get(hook.jobId)?.name || "(deleted job)") : null,
      enabled: hook.enabled !== false,
      url: HUB_ORIGIN + "/hooks/" + hook.id,
      createdAt: hook.createdAt, lastHitAt: hook.lastHitAt || null,
      hits: hook.hits || 0, lastEvent: hook.lastEvent || null
    };
  }

  async function webhooksView(env) {
    const [hooks, jobs] = await Promise.all([readList(env, KEYS.webhooks), deps.listJobs(env)]);
    const byId = new Map(jobs.map(j => [j.id, j]));
    return {
      webhooks: hooks.map(h => publicWebhook(h, byId)),
      jobs: jobs.map(j => ({ id: j.id, name: j.name })),
      note: "POST to a webhook URL with header X-Hub-Secret: <secret>, or set the same secret in GitHub (Settings > Webhooks) and GitHub's HMAC signature is verified instead. The secret is shown once at creation and stored encrypted. Rate limit: 1 hit per 20 seconds, 30 per day per webhook."
    };
  }

  async function createWebhook(env, body) {
    const name = cleanText(body.name, 80);
    if (!name) throw httpError("Give the webhook a name.");
    const jobId = body.jobId ? String(body.jobId) : null;
    if (jobId) {
      const jobs = await deps.listJobs(env);
      if (!await findJob(env, jobId, new Map(jobs.map(j => [j.id, j])))) {
        throw httpError("Linked job not found.", 404);
      }
    }
    const hooks = await readList(env, KEYS.webhooks);
    if (hooks.length >= 10) throw httpError("Webhook cap reached (10). Delete one first.", 409);
    const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const hook = {
      id: crypto.randomUUID(), name, jobId, enabled: true,
      sealedSecret: await deps.encryptValue(env, secret),
      createdAt: new Date().toISOString(), lastHitAt: null, hits: 0,
      hitDay: null, hitsToday: 0, lastEvent: null
    };
    hooks.push(hook);
    await writeKey(env, KEYS.webhooks, hooks);
    await syncHookKey(env, hook);
    await activity(env, {
      kind: "integration", title: "Webhook created: " + name,
      detail: jobId ? "Runs a linked job on trigger." : "Records activity and notifies you.", ok: true
    });
    const jobs = await deps.listJobs(env);
    // Secret returned exactly once, to the authenticated owner, here.
    return { webhook: publicWebhook(hook, new Map(jobs.map(j => [j.id, j]))), secret };
  }

  async function verifyGithubSignature(secret, rawBody, header) {
    const match = String(header || "").match(/^sha256=([0-9a-f]{64})$/i);
    if (!match) return false;
    const key = await crypto.subtle.importKey("raw",
      new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, rawBody));
    const hex = [...mac].map(b => b.toString(16).padStart(2, "0")).join("");
    return timingSafeEqual(hex, match[1].toLowerCase());
  }

  // Public route: POST /hooks/:id — no hub session; the webhook secret is
  // the credential. Returns a Response always.
  async function handlePublic(request, env, url, ctx) {
    const match = url.pathname.match(/^\/hooks\/([a-f0-9-]{36})$/i);
    if (!match) return json({ error: "Not found." }, 404);
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const hooks = await readList(env, KEYS.webhooks);
    const hook = (await readKey(env, hookKey(match[1]), null)) ||
      hooks.find(h => h.id === match[1]);
    if (!hook || hook.enabled === false) return json({ error: "Webhook not found or disabled." }, 404);
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > 65536) return json({ error: "Payload too large (64 KB max)." }, 413);
    const rawBody = new Uint8Array(await request.arrayBuffer());
    if (rawBody.length > 65536) return json({ error: "Payload too large (64 KB max)." }, 413);
    let secret;
    try { secret = await deps.decryptValue(env, hook.sealedSecret); }
    catch { return json({ error: "Webhook secret unavailable." }, 500); }
    const signature = request.headers.get("x-hub-signature-256");
    const headerSecret = request.headers.get("x-hub-secret") ||
      (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    let verified = false;
    if (signature) verified = await verifyGithubSignature(secret, rawBody, signature);
    else if (headerSecret) verified = timingSafeEqual(headerSecret, secret);
    if (!verified) return json({ error: "Invalid webhook secret or signature." }, 401);

    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    if (hook.lastHitAt && now - Date.parse(hook.lastHitAt) < 20000) {
      return json({ error: "Rate limited: one hit per 20 seconds per webhook." }, 429);
    }
    if (hook.hitDay !== today) { hook.hitDay = today; hook.hitsToday = 0; }
    if ((hook.hitsToday || 0) >= 30) {
      return json({ error: "Rate limited: 30 hits per day per webhook." }, 429);
    }
    const event = cleanText(request.headers.get("x-github-event") || "webhook", 40);
    hook.lastHitAt = new Date(now).toISOString();
    hook.hits = (hook.hits || 0) + 1;
    hook.hitsToday = (hook.hitsToday || 0) + 1;
    hook.lastEvent = event;
    const listed = hooks.find(h => h.id === hook.id);
    if (listed) Object.assign(listed, hook);
    await syncHookKey(env, hook);
    await writeKey(env, KEYS.webhooks, hooks);

    if (event === "ping") return json({ ok: true, pong: true });

    let payloadText = new TextDecoder().decode(rawBody).slice(0, 4000);
    try {
      const parsed = JSON.parse(payloadText);
      const summary = {
        event,
        action: parsed.action || null,
        repository: parsed.repository?.full_name || null,
        ref: parsed.ref || null,
        sender: parsed.sender?.login || null,
        commits: Array.isArray(parsed.commits)
          ? parsed.commits.slice(0, 5).map(c => String(c.message || "").split("\n")[0].slice(0, 120))
          : undefined,
        pull_request: parsed.pull_request
          ? { number: parsed.pull_request.number, title: String(parsed.pull_request.title || "").slice(0, 160) }
          : undefined,
        issue: parsed.issue
          ? { number: parsed.issue.number, title: String(parsed.issue.title || "").slice(0, 160) }
          : undefined
      };
      payloadText = JSON.stringify(summary, null, 1);
    } catch { /* non-JSON payload: pass raw text (truncated) */ }

    const run = async () => {
      await activity(env, {
        kind: "integration", title: "Webhook triggered: " + hook.name,
        detail: event + (hook.jobId ? " · running linked job" : ""), ok: true
      });
      if (hook.jobId) {
        await deps.runJob(env, hook.jobId, "webhook",
          "Webhook \"" + hook.name + "\" fired (" + event + "). Payload summary:\n" + payloadText);
      } else {
        await notify(env, "Webhook triggered: " + hook.name + " (" + event + ")");
      }
    };
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(run().catch(() => {}));
      return json({ ok: true, queued: true }, 202);
    }
    await run();
    return json({ ok: true, queued: false });
  }

  // ---- shared summarizer -------------------------------------------------------

  async function summarize(env, title, lines) {
    const executed = await deps.callModel(env, "auto", [
      { role: "system", content: "You summarize real activity for the hub owner. Use only the items given. Never invent commits, posts, events, or details. Short bullets, most important first." },
      { role: "user", content: title + "\n\n" + lines.join("\n") }
    ]);
    return { summary: String(executed.result).slice(0, 3000), provider: executed.provider };
  }

  // ---- repo watch -----------------------------------------------------------------

  async function repoWatchesView(env) {
    const [watches, status] = await Promise.all([
      readList(env, KEYS.repoWatches), deps.integrationStatus(env)
    ]);
    return {
      watches: watches.map(w => ({ ...w, seen: undefined })),
      githubConnected: status.github.configured === true,
      note: status.github.configured
        ? "Checks use your connected GitHub token (read-only). First check sets a baseline; later checks alert only on new commits, PRs, and issues."
        : "GitHub is not connected yet. Paste a read-only GitHub token in Vault & connections above, then add a watch."
    };
  }

  async function checkRepoWatch(env, watch, manual = false) {
    const [commits, prs, issues] = await Promise.all([
      deps.github.listCommits(env, { owner: watch.owner, repo: watch.repo, limit: 10 }),
      deps.github.listPullRequests(env, { owner: watch.owner, repo: watch.repo, state: "open", limit: 20 }),
      deps.github.listIssues(env, { owner: watch.owner, repo: watch.repo, state: "open", limit: 20 })
    ]);
    const seen = watch.seen || { commits: [], prs: [], issues: [] };
    const baseline = !watch.lastCheckedAt;
    const newCommits = baseline ? [] : commits.commits.filter(c => !seen.commits.includes(c.sha));
    const newPrs = baseline ? [] : prs.pullRequests.filter(p => !seen.prs.includes(p.number));
    const newIssues = baseline ? [] : issues.issues.filter(i => !seen.issues.includes(i.number));
    watch.seen = {
      commits: commits.commits.map(c => c.sha),
      prs: prs.pullRequests.map(p => p.number),
      issues: issues.issues.map(i => i.number)
    };
    watch.lastCheckedAt = new Date().toISOString();
    watch.lastError = null;
    watch.counts = {
      openPrs: prs.pullRequests.length,
      openIssues: issues.issues.length,
      latestCommit: commits.commits[0]
        ? { sha: commits.commits[0].sha.slice(0, 7), message: commits.commits[0].message, author: commits.commits[0].author, at: commits.commits[0].at }
        : null
    };
    const fresh = newCommits.length + newPrs.length + newIssues.length;
    if (baseline) {
      watch.lastSummary = "Baseline set: " + watch.counts.openPrs + " open PR(s), " +
        watch.counts.openIssues + " open issue(s)" +
        (watch.counts.latestCommit ? ", latest commit " + watch.counts.latestCommit.sha + " \"" + watch.counts.latestCommit.message + "\"" : "") +
        ". New activity from here will be summarized and sent to you.";
      watch.lastSummaryAt = watch.lastCheckedAt;
    } else if (fresh > 0) {
      const lines = [
        ...newCommits.map(c => "Commit " + c.sha.slice(0, 7) + " by " + (c.author || "unknown") + ": " + c.message),
        ...newPrs.map(p => "New PR #" + p.number + " by " + (p.author || "unknown") + ": " + p.title),
        ...newIssues.map(i => "New issue #" + i.number + " by " + (i.author || "unknown") + ": " + i.title)
      ];
      try {
        const { summary, provider } = await summarize(env,
          "Summarize this new activity in " + watch.owner + "/" + watch.repo + ":", lines);
        watch.lastSummary = summary;
        watch.lastSummaryProvider = provider;
      } catch {
        watch.lastSummary = lines.join("\n");
        watch.lastSummaryProvider = null;
      }
      watch.lastSummaryAt = watch.lastCheckedAt;
      await activity(env, {
        kind: "integration",
        title: "Repo activity: " + watch.owner + "/" + watch.repo,
        detail: fresh + " new item(s) summarized.", ok: true
      });
      await notify(env, "Repo activity in " + watch.owner + "/" + watch.repo + ":\n" +
        String(watch.lastSummary).slice(0, 700));
    } else if (manual) {
      watch.lastSummary = "No new commits, PRs, or issues since the last check. " +
        watch.counts.openPrs + " open PR(s), " + watch.counts.openIssues + " open issue(s).";
      watch.lastSummaryAt = watch.lastCheckedAt;
    }
    return { baseline, fresh, watch };
  }

  async function persistRepoWatch(env, watch) {
    const watches = await readList(env, KEYS.repoWatches);
    const index = watches.findIndex(w => w.id === watch.id);
    if (index >= 0) watches[index] = watch; else watches.push(watch);
    await writeKey(env, KEYS.repoWatches, watches);
  }

  // ---- RSS watch ---------------------------------------------------------------------

  async function rssView(env) {
    const feeds = await readList(env, KEYS.rssFeeds);
    return {
      feeds: feeds.map(f => ({ ...f, seenIds: undefined })),
      note: "Feeds are fetched on schedule; only new items are summarized and sent to you. First check sets a baseline so you are not flooded with old posts."
    };
  }

  async function fetchFeed(feed) {
    const response = await fetchImpl(feed.url, {
      headers: { "user-agent": "Free-AI-Agent-Hub RSS watch", accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw httpError("Feed fetch failed (HTTP " + response.status + ").", 502);
    const xml = await response.text();
    return parseFeed(xml);
  }

  async function checkRssFeed(env, feed, manual = false) {
    const parsed = await fetchFeed(feed);
    feed.title = parsed.title;
    const baseline = !feed.lastCheckedAt;
    const seen = new Set(feed.seenIds || []);
    const freshItems = baseline ? [] : parsed.items.filter(item => !seen.has(item.id));
    feed.seenIds = [...new Set([...parsed.items.map(i => i.id), ...(feed.seenIds || [])])].slice(0, 200);
    feed.lastCheckedAt = new Date().toISOString();
    feed.lastError = null;
    feed.latest = parsed.items.slice(0, 5).map(i => ({ title: i.title, link: i.link, at: i.at }));
    if (baseline) {
      feed.lastSummary = "Baseline set from \"" + parsed.title + "\" (" + parsed.items.length +
        " item(s) in feed). New posts from here will be summarized and sent to you.";
      feed.lastSummaryAt = feed.lastCheckedAt;
    } else if (freshItems.length) {
      const lines = freshItems.slice(0, 10).map(i =>
        "- " + i.title + (i.summary ? " — " + i.summary.slice(0, 200) : "") + " (" + i.link + ")");
      try {
        const { summary, provider } = await summarize(env,
          "Summarize these new posts from \"" + parsed.title + "\" in a few bullets:", lines);
        feed.lastSummary = summary;
        feed.lastSummaryProvider = provider;
      } catch {
        feed.lastSummary = lines.join("\n");
        feed.lastSummaryProvider = null;
      }
      feed.lastSummaryAt = feed.lastCheckedAt;
      await activity(env, {
        kind: "integration", title: "New posts: " + parsed.title,
        detail: freshItems.length + " new item(s) summarized.", ok: true
      });
      await notify(env, "New posts from " + parsed.title + ":\n" + String(feed.lastSummary).slice(0, 700));
    } else if (manual) {
      feed.lastSummary = "No new posts since the last check (" + parsed.items.length + " item(s) in feed).";
      feed.lastSummaryAt = feed.lastCheckedAt;
    }
    return { baseline, fresh: freshItems.length, feed };
  }

  async function persistRssFeed(env, feed) {
    const feeds = await readList(env, KEYS.rssFeeds);
    const index = feeds.findIndex(f => f.id === feed.id);
    if (index >= 0) feeds[index] = feed; else feeds.push(feed);
    await writeKey(env, KEYS.rssFeeds, feeds);
  }

  // ---- Notion sync ---------------------------------------------------------------------

  async function readNotionSync(env) {
    const saved = await readKey(env, KEYS.notionSync, null);
    return {
      pageId: saved?.pageId || null,
      pageTitle: saved?.pageTitle || null,
      enabled: saved?.enabled === true,
      autoJobs: saved?.autoJobs === true,
      lastSyncAt: saved?.lastSyncAt || null,
      lastError: saved?.lastError || null
    };
  }

  async function notionSyncView(env) {
    const [settings, status] = await Promise.all([
      readNotionSync(env), deps.integrationStatus(env)
    ]);
    return {
      ...settings,
      notionConnected: status.notion.configured === true,
      note: status.notion.configured
        ? "Pick a page shared with your Notion integration. Job results and digests append as new blocks; nothing existing is edited or deleted. Writing needs the integration's Insert content capability — if a write fails, the exact error is shown."
        : "Notion is not connected yet. Paste an integration secret in Vault & connections above (with Insert content capability for writes), share a page with it, then pick the page here."
    };
  }

  async function notionSyncWrite(env, title, text, dryRun = false) {
    const settings = await readNotionSync(env);
    if (!settings.pageId) throw httpError("Pick a Notion page first.", 409);
    const blocks = textToNotionBlocks(title, text);
    if (dryRun) {
      return { dryRun: true, pageId: settings.pageId, pageTitle: settings.pageTitle, blocks: blocks.length,
        preview: blocks.map(b => b[b.type].rich_text.map(r => r.text.content).join("")).join("\n").slice(0, 2000) };
    }
    try {
      const result = await deps.notion.appendBlocks(env, settings.pageId, blocks);
      settings.lastSyncAt = new Date().toISOString();
      settings.lastError = null;
      await writeKey(env, KEYS.notionSync, settings);
      await activity(env, {
        kind: "integration", title: "Notion sync wrote to " + (settings.pageTitle || "page"),
        detail: blocks.length + " block(s) appended.", ok: true
      });
      return { dryRun: false, pageId: settings.pageId, blocks: blocks.length, result };
    } catch (error) {
      settings.lastError = String(error?.message || error).slice(0, 300);
      await writeKey(env, KEYS.notionSync, settings);
      throw error;
    }
  }

  // ---- calendar (ICS) ---------------------------------------------------------------------

  async function readCalendar(env) {
    const saved = await readKey(env, KEYS.calendar, null);
    return {
      sealedUrl: saved?.sealedUrl || null,
      label: saved?.label || null,
      connectedAt: saved?.connectedAt || null,
      lastError: saved?.lastError || null
    };
  }

  async function fetchCalendarEvents(env, days = 14) {
    const settings = await readCalendar(env);
    if (!settings.sealedUrl) {
      return { connected: false, events: [], needsConnect: true,
        note: "No calendar connected. Paste a private ICS/iCal URL (Google Calendar: Settings > your calendar > Secret address in iCal format; Outlook: Publish a calendar > ICS link). The URL is stored encrypted and only read." };
    }
    const url = await deps.decryptValue(env, settings.sealedUrl);
    const response = await fetchImpl(url, {
      headers: { "user-agent": "Free-AI-Agent-Hub calendar", accept: "text/calendar" },
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw httpError("Calendar fetch failed (HTTP " + response.status + "). The ICS link may have been reset.", 502);
    const text = await response.text();
    if (!text.includes("BEGIN:VCALENDAR")) throw httpError("That URL did not return an ICS calendar.", 422);
    return {
      connected: true, label: settings.label, needsConnect: false,
      events: parseIcs(text, new Date(), days),
      fetchedAt: new Date().toISOString()
    };
  }

  // ---- email digest ---------------------------------------------------------------------------

  async function readDigest(env) {
    const saved = await readKey(env, KEYS.digest, null);
    return {
      enabled: saved?.enabled === true,
      time: parseHm(saved?.time) !== null ? saved.time : "07:00",
      tz: validTimeZone(saved?.tz) ? saved.tz : DEFAULT_TZ,
      channels: {
        telegram: saved?.channels?.telegram !== false,
        email: saved?.channels?.email === true
      },
      emailTo: saved?.emailTo || null,
      emailFrom: saved?.emailFrom || null,
      sealedEmailKey: saved?.sealedEmailKey || null,
      lastSentDate: saved?.lastSentDate || null,
      lastSentAt: saved?.lastSentAt || null,
      lastError: saved?.lastError || null
    };
  }

  function digestView(settings) {
    const emailReady = Boolean(settings.sealedEmailKey && settings.emailTo);
    return {
      enabled: settings.enabled, time: settings.time, tz: settings.tz,
      channels: settings.channels,
      emailTo: settings.emailTo, emailFrom: settings.emailFrom,
      emailConnected: emailReady,
      lastSentDate: settings.lastSentDate, lastSentAt: settings.lastSentAt,
      lastError: settings.lastError,
      note: emailReady
        ? "Email sends through your Resend key. With Resend's shared onboarding sender, mail only reaches the Resend account owner's address until you verify a domain."
        : "Email is not connected: paste a free Resend API key and your address to enable it. Until then the digest can go to Telegram, and the preview below always works. Nothing is faked as sent."
    };
  }

  async function buildDigest(env) {
    const [jobs, activityFeed, usage, repoWatches, rssFeeds] = await Promise.all([
      deps.listJobs(env),
      deps.listActivity(env, await deps.listJobs(env), 15).catch(() => []),
      deps.usageSummary ? deps.usageSummary(env).catch(() => null) : Promise.resolve(null),
      readList(env, KEYS.repoWatches),
      readList(env, KEYS.rssFeeds)
    ]);
    let calendar = null;
    try { calendar = await fetchCalendarEvents(env, 2); }
    catch (error) { calendar = { connected: true, error: String(error?.message || error), events: [] }; }
    const tz = DEFAULT_TZ;
    const todayKey = localParts(new Date(), tz).dateKey;
    const sections = [];
    const enabledJobs = jobs.filter(j => j.enabled);
    sections.push({
      title: "Scheduled jobs",
      lines: jobs.length
        ? jobs.map(j => "- " + j.name + " (" + j.cron + " UTC)" +
            (j.enabled ? "" : " [paused]") +
            (j.lastRunAt ? " · last run " + j.lastRunAt.slice(0, 16).replace("T", " ") + " " + (j.lastStatus || "") : " · never run"))
        : ["- No scheduled jobs yet. One-tap templates are in the Jobs tab."]
    });
    if (calendar && calendar.connected && !calendar.error) {
      const fmt = iso => new Intl.DateTimeFormat("en-US", {
        timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit"
      }).format(new Date(iso));
      sections.push({
        title: "Calendar (next 2 days, Chicago time)",
        lines: calendar.events.length
          ? calendar.events.slice(0, 10).map(e => "- " + (e.allDay ? "All day" : fmt(e.start)) + " · " + e.title + (e.location ? " @ " + e.location : ""))
          : ["- Nothing on the calendar in the next 2 days."]
      });
    } else if (calendar && calendar.connected && calendar.error) {
      sections.push({ title: "Calendar", lines: ["- Could not read calendar: " + calendar.error] });
    } else {
      sections.push({ title: "Calendar", lines: ["- Not connected. Paste an ICS URL in Vault & connections to include your schedule."] });
    }
    const watchLines = [];
    for (const w of repoWatches) {
      watchLines.push("- Repo " + w.owner + "/" + w.repo + ": " +
        (w.lastSummary ? String(w.lastSummary).split("\n")[0].slice(0, 160) : "not checked yet"));
    }
    for (const f of rssFeeds) {
      watchLines.push("- Feed " + (f.title || f.url) + ": " +
        (f.lastSummary ? String(f.lastSummary).split("\n")[0].slice(0, 160) : "not checked yet"));
    }
    if (watchLines.length) sections.push({ title: "Watches", lines: watchLines });
    if (usage && Array.isArray(usage.rows)) {
      const active = usage.rows.filter(r => r.today.requests > 0);
      sections.push({
        title: "AI usage today (UTC)",
        lines: active.length
          ? active.map(r => "- " + r.label + ": " + r.today.requests + " request(s), " +
              r.today.ok + " ok, " + r.today.failed + " failed")
          : ["- No provider calls recorded today yet."]
      });
    }
    sections.push({
      title: "Recent activity",
      lines: activityFeed.length
        ? activityFeed.slice(0, 10).map(a => "- " + String(a.at || "").slice(0, 16).replace("T", " ") + " · " + a.title)
        : ["- No activity recorded yet."]
    });
    const title = "Agent Hub digest · " + todayKey;
    const text = title + "\n\n" + sections.map(s => s.title + "\n" + s.lines.join("\n")).join("\n\n");
    const esc = s => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const html = "<h2>" + esc(title) + "</h2>" + sections.map(s =>
      "<h3>" + esc(s.title) + "</h3><ul>" +
      s.lines.map(l => "<li>" + esc(l.replace(/^- /, "")) + "</li>").join("") + "</ul>").join("");
    return { title, text, html, sections, generatedAt: new Date().toISOString(),
      enabledJobs: enabledJobs.length, totalJobs: jobs.length };
  }

  async function sendDigest(env, trigger = "manual") {
    const settings = await readDigest(env);
    const digest = await buildDigest(env);
    const results = { telegram: false, email: false, emailError: null, needsConnect: [] };
    if (settings.channels.telegram) {
      const delivered = await deliverNow(env, digest.text.slice(0, 3500));
      results.telegram = delivered.telegram || delivered.push.sent > 0;
      if (!results.telegram) results.needsConnect.push("telegram-or-push");
    }
    if (settings.channels.email) {
      if (!settings.sealedEmailKey || !settings.emailTo) {
        results.needsConnect.push("email");
      } else {
        try {
          const apiKey = await deps.decryptValue(env, settings.sealedEmailKey);
          const response = await fetchImpl("https://api.resend.com/emails", {
            method: "POST",
            headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
            body: JSON.stringify({
              from: settings.emailFrom || "Agent Hub <onboarding@resend.dev>",
              to: [settings.emailTo],
              subject: digest.title,
              text: digest.text,
              html: digest.html
            })
          });
          if (!response.ok) {
            const detail = await response.text().catch(() => "");
            throw new Error("Resend HTTP " + response.status + (detail ? ": " + detail.slice(0, 160) : ""));
          }
          results.email = true;
        } catch (error) {
          results.emailError = String(error?.message || error).slice(0, 240);
        }
      }
    }
    const sent = results.telegram || results.email;
    settings.lastError = results.emailError ||
      (sent ? null : "No delivery channel reached you (" + (results.needsConnect.join(", ") || "none enabled") + ").");
    if (sent) {
      settings.lastSentAt = new Date().toISOString();
      settings.lastSentDate = localParts(new Date(), settings.tz).dateKey;
    }
    await writeKey(env, KEYS.digest, settings);
    await activity(env, {
      kind: "notify",
      title: sent ? "Digest sent (" + trigger + ")" : "Digest not delivered (" + trigger + ")",
      detail: settings.lastError || ("Telegram: " + results.telegram + " · Email: " + results.email),
      ok: sent
    });
    return { sent, results, digest: { title: digest.title, generatedAt: digest.generatedAt } };
  }

  // ---- job-finished hooks (chains + Notion auto-sync) --------------------------------

  async function onJobFinished(env, job, record, trigger) {
    try {
      if (trigger !== "chain" && record && record.ok) {
        const chains = await readList(env, KEYS.chains);
        for (const chain of chains) {
          if (chain.enabled !== false && chain.triggerJobId === job.id) {
            await runChain(env, chain, "trigger:" + job.name,
              String(record.output || "").slice(0, 6000));
          }
        }
      }
      const sync = await readNotionSync(env);
      if (sync.enabled && sync.autoJobs && sync.pageId && record && record.ok) {
        await notionSyncWrite(env, job.name + " · " + String(record.finishedAt || "").slice(0, 10),
          String(record.output || ""));
      }
    } catch (error) {
      await activity(env, {
        kind: "job", title: "Post-job hook failed for " + job.name,
        detail: String(error?.message || error).slice(0, 240), ok: false
      });
    }
  }

  // ---- cron tick (every minute) ---------------------------------------------------------

  async function tick(env, nowMs = Date.now()) {
    const now = new Date(nowMs);
    // 1) Quiet-hours morning bundle.
    try { await flushQueue(env, false); } catch { /* next minute retries */ }
    // 2) Scheduled chains (cron, UTC; deduped by minute slot).
    try {
      const chains = await readList(env, KEYS.chains);
      let dirty = false;
      for (const chain of chains) {
        if (chain.enabled === false || !chain.cron) continue;
        let due = false;
        try { due = cronMatches(chain.cron, now); } catch { due = false; }
        const slot = now.toISOString().slice(0, 16);
        if (due && chain.lastSlot !== slot) {
          chain.lastSlot = slot;
          dirty = true;
          await writeKey(env, KEYS.chains, chains);
          await runChain(env, chain, "schedule");
        }
      }
      if (dirty) { /* already persisted per chain */ }
    } catch { /* chain errors are recorded in chain runs */ }
    // 3) Repo watches due.
    try {
      const watches = await readList(env, KEYS.repoWatches);
      for (const watch of watches) {
        if (watch.enabled === false) continue;
        const intervalMs = Math.max(30, Number(watch.intervalMin) || 360) * 60000;
        if (watch.lastCheckedAt && nowMs - Date.parse(watch.lastCheckedAt) < intervalMs) continue;
        try {
          await checkRepoWatch(env, watch, false);
        } catch (error) {
          watch.lastError = String(error?.message || error).slice(0, 240);
          watch.lastCheckedAt = now.toISOString();
        }
        await persistRepoWatch(env, watch);
      }
    } catch { /* next minute retries */ }
    // 4) RSS feeds due.
    try {
      const feeds = await readList(env, KEYS.rssFeeds);
      for (const feed of feeds) {
        if (feed.enabled === false) continue;
        const intervalMs = Math.max(30, Number(feed.intervalMin) || 360) * 60000;
        if (feed.lastCheckedAt && nowMs - Date.parse(feed.lastCheckedAt) < intervalMs) continue;
        try {
          await checkRssFeed(env, feed, false);
        } catch (error) {
          feed.lastError = String(error?.message || error).slice(0, 240);
          feed.lastCheckedAt = now.toISOString();
        }
        await persistRssFeed(env, feed);
      }
    } catch { /* next minute retries */ }
    // 5) Daily digest at the configured local time (3-hour catch-up window).
    try {
      const settings = await readDigest(env);
      if (settings.enabled) {
        const local = localParts(now, settings.tz);
        const target = parseHm(settings.time);
        if (target !== null && settings.lastSentDate !== local.dateKey &&
            local.minutes >= target && local.minutes <= target + 180) {
          await sendDigest(env, "schedule");
        }
      }
    } catch { /* digest errors recorded in settings */ }
  }

  // ---- authenticated routes ---------------------------------------------------------------

  async function overview(env) {
    const [templates, chains, webhooks, repo, rss, notion, calendarSettings,
           digestSettings, push, quiet] = await Promise.all([
      templatesView(env), chainsView(env), webhooksView(env),
      repoWatchesView(env), rssView(env), notionSyncView(env),
      readCalendar(env), readDigest(env), pushView(env), quietView(env)
    ]);
    return {
      templates, chains, webhooks, repo, rss, notion,
      calendar: {
        connected: Boolean(calendarSettings.sealedUrl),
        label: calendarSettings.label,
        connectedAt: calendarSettings.connectedAt,
        lastError: calendarSettings.lastError,
        note: calendarSettings.sealedUrl
          ? "Calendar connected via private ICS URL (stored encrypted, read-only). Agents can read upcoming events for briefs and answers."
          : "No calendar connected. Paste a private ICS/iCal URL to let agents see your schedule. Nothing is shown until a real calendar is connected."
      },
      digest: digestView(digestSettings),
      push, quiet
    };
  }

  async function handle(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    try {
      if (path === "/api/wave3/overview" && method === "GET") {
        return json(await overview(env));
      }
      // templates
      if (path === "/api/templates" && method === "GET") return json(await templatesView(env));
      const templateCreate = path.match(/^\/api\/templates\/([a-z0-9-]+)\/create$/i);
      if (templateCreate && method === "POST") {
        return json(await createFromTemplate(env, templateCreate[1]), 201);
      }
      if (path === "/api/templates" && method === "POST") {
        const body = await readBody(request);
        const name = cleanText(body.name, 80);
        const prompt = cleanText(body.prompt, 12000);
        const cron = cleanText(body.cron, 100);
        if (!name || !prompt) throw httpError("Give the template a name and prompt.");
        try { parseCron(cron); } catch (e) { throw httpError(e.message); }
        const provider = cleanText(body.provider, 40) || "auto";
        if (provider !== "auto" && !deps.getProvider(provider)) throw httpError("Unsupported provider.");
        const custom = await readList(env, KEYS.templates);
        if (custom.length >= 20) throw httpError("Custom template cap reached (20).", 409);
        const template = {
          id: "custom-" + crypto.randomUUID().slice(0, 8), name, prompt, cron, provider,
          useIntegrations: body.useIntegrations === true,
          description: cleanText(body.description, 200) || "Custom template",
          createdAt: new Date().toISOString()
        };
        custom.push(template);
        await writeKey(env, KEYS.templates, custom);
        return json({ template }, 201);
      }
      const templateDelete = path.match(/^\/api\/templates\/([a-z0-9-]+)$/i);
      if (templateDelete && method === "DELETE") {
        const custom = await readList(env, KEYS.templates);
        const next = custom.filter(t => t.id !== templateDelete[1]);
        if (next.length === custom.length) throw httpError("Custom template not found (built-ins cannot be deleted).", 404);
        await writeKey(env, KEYS.templates, next);
        return json({ deleted: true, id: templateDelete[1] });
      }
      // chains
      if (path === "/api/chains" && method === "GET") return json(await chainsView(env));
      if (path === "/api/chains" && method === "POST") {
        const body = await readBody(request);
        const input = await validateChainInput(env, body);
        const chains = await readList(env, KEYS.chains);
        if (chains.length >= 10) throw httpError("Chain cap reached (10). Delete one first.", 409);
        const chain = { id: crypto.randomUUID(), ...input, createdAt: new Date().toISOString(),
          lastRunAt: null, lastStatus: null, lastSlot: null };
        chains.push(chain);
        await writeKey(env, KEYS.chains, chains);
        await activity(env, { kind: "job", title: "Chain created: " + chain.name,
          detail: chain.steps.length + " step(s)", ok: true });
        return json({ chain }, 201);
      }
      const chainRun = path.match(/^\/api\/chains\/([a-f0-9-]{36})\/run$/i);
      if (chainRun && method === "POST") {
        const chains = await readList(env, KEYS.chains);
        const chain = chains.find(c => c.id === chainRun[1]);
        if (!chain) throw httpError("Chain not found.", 404);
        const run = await runChain(env, chain, "manual");
        return json({ run }, run.ok ? 200 : 502);
      }
      const chainItem = path.match(/^\/api\/chains\/([a-f0-9-]{36})$/i);
      if (chainItem && method === "PATCH") {
        const body = await readBody(request);
        const chains = await readList(env, KEYS.chains);
        const chain = chains.find(c => c.id === chainItem[1]);
        if (!chain) throw httpError("Chain not found.", 404);
        if (typeof body.enabled === "boolean") chain.enabled = body.enabled;
        await writeKey(env, KEYS.chains, chains);
        return json({ chain });
      }
      if (chainItem && method === "DELETE") {
        const chains = await readList(env, KEYS.chains);
        const next = chains.filter(c => c.id !== chainItem[1]);
        if (next.length === chains.length) throw httpError("Chain not found.", 404);
        await writeKey(env, KEYS.chains, next);
        return json({ deleted: true, id: chainItem[1] });
      }
      // webhooks (management; triggers live on /hooks/:id)
      if (path === "/api/webhooks" && method === "GET") return json(await webhooksView(env));
      if (path === "/api/webhooks" && method === "POST") {
        const body = await readBody(request);
        return json(await createWebhook(env, body), 201);
      }
      const hookRotate = path.match(/^\/api\/webhooks\/([a-f0-9-]{36})\/rotate$/i);
      if (hookRotate && method === "POST") {
        const hooks = await readList(env, KEYS.webhooks);
        const hook = hooks.find(h => h.id === hookRotate[1]);
        if (!hook) throw httpError("Webhook not found.", 404);
        const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
        hook.sealedSecret = await deps.encryptValue(env, secret);
        await writeKey(env, KEYS.webhooks, hooks);
        await syncHookKey(env, hook);
        return json({ rotated: true, id: hook.id, secret });
      }
      const hookItem = path.match(/^\/api\/webhooks\/([a-f0-9-]{36})$/i);
      if (hookItem && method === "PATCH") {
        const body = await readBody(request);
        const hooks = await readList(env, KEYS.webhooks);
        const hook = hooks.find(h => h.id === hookItem[1]);
        if (!hook) throw httpError("Webhook not found.", 404);
        if (typeof body.enabled === "boolean") hook.enabled = body.enabled;
        await writeKey(env, KEYS.webhooks, hooks);
        await syncHookKey(env, hook);
        return json({ webhook: { id: hook.id, enabled: hook.enabled } });
      }
      if (hookItem && method === "DELETE") {
        const hooks = await readList(env, KEYS.webhooks);
        const next = hooks.filter(h => h.id !== hookItem[1]);
        if (next.length === hooks.length) throw httpError("Webhook not found.", 404);
        await writeKey(env, KEYS.webhooks, next);
        await env.VAULT.delete(hookKey(hookItem[1]));
        return json({ deleted: true, id: hookItem[1] });
      }
      // repo watch
      if (path === "/api/repo-watch" && method === "GET") return json(await repoWatchesView(env));
      if (path === "/api/repo-watch/repos" && method === "GET") {
        return json(await deps.github.listRepositories(env, { limit: 30 }));
      }
      if (path === "/api/repo-watch" && method === "POST") {
        const body = await readBody(request);
        const owner = cleanText(body.owner, 100);
        const repo = cleanText(body.repo, 100);
        if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
          throw httpError("Provide owner and repo, e.g. boo4blue / My-Coding-Space.");
        }
        const watches = await readList(env, KEYS.repoWatches);
        if (watches.length >= 10) throw httpError("Repo watch cap reached (10).", 409);
        if (watches.some(w => w.owner === owner && w.repo === repo)) {
          throw httpError("That repo is already watched.", 409);
        }
        const watch = {
          id: crypto.randomUUID(), owner, repo, enabled: true,
          intervalMin: Math.max(30, Math.min(1440, Number(body.intervalMin) || 360)),
          createdAt: new Date().toISOString(), lastCheckedAt: null,
          lastSummary: null, lastSummaryAt: null, lastError: null, counts: null, seen: null
        };
        // First check runs now so the baseline + current state are real.
        try { await checkRepoWatch(env, watch, true); }
        catch (error) { watch.lastError = String(error?.message || error).slice(0, 240); }
        await persistRepoWatch(env, watch);
        await activity(env, { kind: "integration",
          title: "Repo watch added: " + owner + "/" + repo, detail: "", ok: true });
        return json({ watch: { ...watch, seen: undefined } }, 201);
      }
      const repoCheck = path.match(/^\/api\/repo-watch\/([a-f0-9-]{36})\/check$/i);
      if (repoCheck && method === "POST") {
        const watches = await readList(env, KEYS.repoWatches);
        const watch = watches.find(w => w.id === repoCheck[1]);
        if (!watch) throw httpError("Repo watch not found.", 404);
        const result = await checkRepoWatch(env, watch, true);
        await persistRepoWatch(env, watch);
        return json({ baseline: result.baseline, fresh: result.fresh,
          watch: { ...watch, seen: undefined } });
      }
      const repoItem = path.match(/^\/api\/repo-watch\/([a-f0-9-]{36})$/i);
      if (repoItem && method === "DELETE") {
        const watches = await readList(env, KEYS.repoWatches);
        const next = watches.filter(w => w.id !== repoItem[1]);
        if (next.length === watches.length) throw httpError("Repo watch not found.", 404);
        await writeKey(env, KEYS.repoWatches, next);
        return json({ deleted: true, id: repoItem[1] });
      }
      // RSS watch
      if (path === "/api/rss-watch" && method === "GET") return json(await rssView(env));
      if (path === "/api/rss-watch" && method === "POST") {
        const body = await readBody(request);
        const feedUrl = assertPublicHttpsUrl(body.url);
        const feeds = await readList(env, KEYS.rssFeeds);
        if (feeds.length >= 10) throw httpError("Feed cap reached (10).", 409);
        if (feeds.some(f => f.url === feedUrl)) throw httpError("That feed is already watched.", 409);
        const feed = {
          id: crypto.randomUUID(), url: feedUrl, title: null, enabled: true,
          intervalMin: Math.max(30, Math.min(1440, Number(body.intervalMin) || 360)),
          createdAt: new Date().toISOString(), lastCheckedAt: null,
          lastSummary: null, lastSummaryAt: null, lastError: null, latest: [], seenIds: []
        };
        try { await checkRssFeed(env, feed, true); }
        catch (error) {
          feed.lastError = String(error?.message || error).slice(0, 240);
          if (!feed.title) throw httpError(feed.lastError, 422);
        }
        await persistRssFeed(env, feed);
        await activity(env, { kind: "integration",
          title: "RSS watch added: " + (feed.title || feedUrl), detail: "", ok: true });
        return json({ feed: { ...feed, seenIds: undefined } }, 201);
      }
      const rssCheck = path.match(/^\/api\/rss-watch\/([a-f0-9-]{36})\/check$/i);
      if (rssCheck && method === "POST") {
        const feeds = await readList(env, KEYS.rssFeeds);
        const feed = feeds.find(f => f.id === rssCheck[1]);
        if (!feed) throw httpError("Feed not found.", 404);
        const result = await checkRssFeed(env, feed, true);
        await persistRssFeed(env, feed);
        return json({ baseline: result.baseline, fresh: result.fresh,
          feed: { ...feed, seenIds: undefined } });
      }
      const rssItem = path.match(/^\/api\/rss-watch\/([a-f0-9-]{36})$/i);
      if (rssItem && method === "DELETE") {
        const feeds = await readList(env, KEYS.rssFeeds);
        const next = feeds.filter(f => f.id !== rssItem[1]);
        if (next.length === feeds.length) throw httpError("Feed not found.", 404);
        await writeKey(env, KEYS.rssFeeds, next);
        return json({ deleted: true, id: rssItem[1] });
      }
      // Notion sync
      if (path === "/api/notion-sync" && method === "GET") return json(await notionSyncView(env));
      if (path === "/api/notion-sync/pages" && method === "GET") {
        return json(await deps.notion.searchPages(env,
          { query: cleanText(url.searchParams.get("q"), 200), limit: 20 }));
      }
      if (path === "/api/notion-sync" && method === "POST") {
        const body = await readBody(request);
        const settings = await readNotionSync(env);
        if (body.pageId !== undefined) {
          const compact = String(body.pageId || "").replaceAll("-", "");
          if (body.pageId && !/^[0-9a-f]{32}$/i.test(compact)) throw httpError("Provide a valid Notion page ID.");
          settings.pageId = body.pageId || null;
          settings.pageTitle = cleanText(body.pageTitle, 160) || null;
        }
        if (typeof body.enabled === "boolean") settings.enabled = body.enabled;
        if (typeof body.autoJobs === "boolean") settings.autoJobs = body.autoJobs;
        await writeKey(env, KEYS.notionSync, settings);
        return json(await notionSyncView(env));
      }
      if (path === "/api/notion-sync/create-page" && method === "POST") {
        const body = await readBody(request);
        const parentId = String(body.parentPageId || "");
        if (!/^[0-9a-f-]{32,36}$/i.test(parentId)) throw httpError("Pick a parent page first.");
        const title = cleanText(body.title, 120) || "Agent Hub sync";
        const page = await deps.notion.createChildPage(env, parentId, title,
          textToNotionBlocks(title, "Job results and digests from Agent Hub land here."));
        const settings = await readNotionSync(env);
        settings.pageId = page.id;
        settings.pageTitle = title;
        settings.enabled = true;
        await writeKey(env, KEYS.notionSync, settings);
        await activity(env, { kind: "integration",
          title: "Notion sync page created: " + title, detail: page.url || "", ok: true });
        return json({ page, settings: await notionSyncView(env) }, 201);
      }
      if (path === "/api/notion-sync/run" && method === "POST") {
        const body = await readBody(request, 65536);
        const dryRun = body.dryRun === true;
        let title = cleanText(body.title, 160) || "Agent Hub sync";
        let text = cleanText(body.text, 20000);
        if (body.source === "digest") {
          const digest = await buildDigest(env);
          title = digest.title;
          text = digest.text;
        } else if (!text) {
          throw httpError("Provide text, or source: \"digest\".");
        }
        return json(await notionSyncWrite(env, title, text, dryRun));
      }
      // calendar
      if (path === "/api/calendar" && method === "GET") {
        const settings = await readCalendar(env);
        return json({
          connected: Boolean(settings.sealedUrl), label: settings.label,
          connectedAt: settings.connectedAt, lastError: settings.lastError,
          needsConnect: !settings.sealedUrl,
          note: settings.sealedUrl
            ? "Connected via private ICS URL (encrypted at rest, read-only)."
            : "No calendar connected. Paste a private ICS/iCal URL: Google Calendar Settings > your calendar > Secret address in iCal format, or Outlook Publish calendar > ICS. The URL stays encrypted and is only read."
        });
      }
      if (path === "/api/calendar" && method === "POST") {
        const body = await readBody(request);
        const icsUrl = assertPublicHttpsUrl(body.icsUrl);
        const settings = {
          sealedUrl: await deps.encryptValue(env, icsUrl),
          label: cleanText(body.label, 80) || "My calendar",
          connectedAt: new Date().toISOString(), lastError: null
        };
        await writeKey(env, KEYS.calendar, settings);
        // Prove it reads before claiming connected.
        try {
          const result = await fetchCalendarEvents(env, 14);
          await activity(env, { kind: "integration", title: "Calendar connected",
            detail: result.events.length + " upcoming event(s) read.", ok: true });
          return json({ connected: true, label: settings.label, events: result.events.length });
        } catch (error) {
          await writeKey(env, KEYS.calendar,
            { sealedUrl: null, label: null, connectedAt: null, lastError: String(error?.message || error).slice(0, 240) });
          throw error;
        }
      }
      if (path === "/api/calendar" && method === "DELETE") {
        await writeKey(env, KEYS.calendar,
          { sealedUrl: null, label: null, connectedAt: null, lastError: null });
        return json({ disconnected: true });
      }
      if (path === "/api/calendar/events" && method === "GET") {
        const days = Math.max(1, Math.min(31, Number(url.searchParams.get("days")) || 14));
        return json(await fetchCalendarEvents(env, days));
      }
      if (path === "/api/calendar/ask" && method === "POST") {
        const body = await readBody(request);
        const question = cleanText(body.question, 1000);
        if (!question) throw httpError("Ask a question about your schedule.");
        const calendar = await fetchCalendarEvents(env, 14);
        if (!calendar.connected) {
          throw httpError("No calendar connected yet. Paste an ICS URL first — agents never invent events.", 409);
        }
        const lines = calendar.events.map(e =>
          "- " + e.start + " to " + e.end + (e.allDay ? " (all day)" : "") + ": " + e.title +
          (e.location ? " @ " + e.location : ""));
        const executed = await deps.callModel(env, "auto", [
          { role: "system", content: "You answer questions about the owner's schedule using ONLY the calendar events listed (times are UTC; owner timezone America/Chicago). If the events do not answer the question, say so. Never invent events." },
          { role: "user", content: "Upcoming events (next 14 days):\n" +
            (lines.join("\n") || "(none)") + "\n\nQuestion: " + question }
        ]);
        return json({ answer: executed.result, provider: executed.provider,
          eventsConsidered: calendar.events.length });
      }
      // digest
      if (path === "/api/digest" && method === "GET") {
        return json(digestView(await readDigest(env)));
      }
      if (path === "/api/digest" && method === "POST") {
        const body = await readBody(request);
        const settings = await readDigest(env);
        if (typeof body.enabled === "boolean") settings.enabled = body.enabled;
        if (body.time !== undefined) {
          if (parseHm(body.time) === null) throw httpError("Time must look like 07:00.");
          settings.time = body.time;
        }
        if (body.tz !== undefined) {
          if (!validTimeZone(body.tz)) throw httpError("Unknown timezone.");
          settings.tz = body.tz;
        }
        if (body.channels && typeof body.channels === "object") {
          if (typeof body.channels.telegram === "boolean") settings.channels.telegram = body.channels.telegram;
          if (typeof body.channels.email === "boolean") settings.channels.email = body.channels.email;
        }
        if (body.emailTo !== undefined) {
          const email = cleanText(body.emailTo, 160);
          if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError("Provide a valid email address.");
          settings.emailTo = email || null;
        }
        if (body.emailFrom !== undefined) settings.emailFrom = cleanText(body.emailFrom, 160) || null;
        if (body.emailApiKey) {
          const key = String(body.emailApiKey).trim();
          if (key.length < 10 || key.length > 500) throw httpError("Provide a valid Resend API key.");
          settings.sealedEmailKey = await deps.encryptValue(env, key);
        }
        if (body.clearEmailKey === true) settings.sealedEmailKey = null;
        await writeKey(env, KEYS.digest, settings);
        return json(digestView(settings));
      }
      if (path === "/api/digest/preview" && method === "GET") {
        const digest = await buildDigest(env);
        return json({ ...digest, settings: digestView(await readDigest(env)) });
      }
      if (path === "/api/digest/send" && method === "POST") {
        return json(await sendDigest(env, "manual"));
      }
      // push
      if (path === "/api/push/status" && method === "GET") {
        await ensureVapid(env);
        return json(await pushView(env));
      }
      if (path === "/api/push/subscribe" && method === "POST") {
        const body = await readBody(request, 16384);
        const sub = body.subscription;
        if (!sub || typeof sub.endpoint !== "string" || !sub.keys ||
            typeof sub.keys.p256dh !== "string" || typeof sub.keys.auth !== "string") {
          throw httpError("Provide a push subscription from this browser.");
        }
        assertPublicHttpsUrl(sub.endpoint);
        const state = await ensureVapid(env);
        const existing = state.subs.find(s => s.endpoint === sub.endpoint);
        if (!existing) {
          if (state.subs.length >= 5) throw httpError("Push device cap reached (5). Remove one first.", 409);
          state.subs.push({
            id: crypto.randomUUID(), endpoint: sub.endpoint,
            keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
            label: cleanText(body.label, 60) || "This device",
            addedAt: new Date().toISOString()
          });
          await writeKey(env, KEYS.push, state);
        }
        await activity(env, { kind: "notify", title: "Push notifications subscribed",
          detail: cleanText(body.label, 60) || "A device", ok: true });
        return json(await pushView(env), 201);
      }
      if (path === "/api/push/subscribe" && method === "DELETE") {
        const endpoint = url.searchParams.get("endpoint") || "";
        const state = await readPushState(env);
        if (state) {
          state.subs = state.subs.filter(s => s.endpoint !== endpoint && s.id !== endpoint);
          await writeKey(env, KEYS.push, state);
        }
        return json(await pushView(env));
      }
      if (path === "/api/push/test" && method === "POST") {
        const result = await sendPush(env, {
          title: "AI Agent Hub", body: "Test push — notifications reach this device."
        });
        return json({
          ...result,
          note: result.subscriptions === 0
            ? "No device subscribed yet. Tap Enable push on the device you want notified."
            : result.sent > 0 ? "Push accepted by the push service."
            : "Push service rejected the send; the subscription may be stale. Re-enable push on the device."
        });
      }
      // quiet hours
      if (path === "/api/quiet" && method === "GET") return json(await quietView(env));
      if (path === "/api/quiet" && method === "POST") {
        const body = await readBody(request);
        const settings = await readQuiet(env);
        if (typeof body.enabled === "boolean") settings.enabled = body.enabled;
        if (body.start !== undefined) {
          if (parseHm(body.start) === null) throw httpError("Start must look like 22:00.");
          settings.start = body.start;
        }
        if (body.end !== undefined) {
          if (parseHm(body.end) === null) throw httpError("End must look like 07:00.");
          settings.end = body.end;
        }
        if (body.tz !== undefined) {
          if (!validTimeZone(body.tz)) throw httpError("Unknown timezone.");
          settings.tz = body.tz;
        }
        await writeKey(env, KEYS.quiet, settings);
        return json(await quietView(env));
      }
      if (path === "/api/quiet/test" && method === "POST") {
        const result = await notify(env, "Quiet-hours test notification from Agent Hub.");
        return json({ ...result, quiet: await quietView(env),
          note: result.queued
            ? "Held by quiet hours. It will arrive in the morning bundle, or tap Deliver queued now."
            : result.delivered ? "Delivered now (not quiet hours)."
            : "Not quiet hours, but no channel reached you — set up Telegram or push first." });
      }
      if (path === "/api/quiet/flush" && method === "POST") {
        return json({ ...(await flushQueue(env, true)), quiet: await quietView(env) });
      }
    } catch (error) {
      return json({ error: String(error?.message || "Request failed.").slice(0, 500) },
        Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 400);
    }
    return null;
  }

  return {
    handle, handlePublic, notify, deliverNow, flushQueue,
    onJobFinished, tick, overview,
    buildDigest, sendDigest, fetchCalendarEvents,
    checkRepoWatch, checkRssFeed, runChain, sendPush, ensureVapid
  };
}
