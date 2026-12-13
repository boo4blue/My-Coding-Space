// Agent Hub Wave 2 (v1.12.0): cost meter, new providers support,
// key rotation, latency chart data, provider leaderboard.
//
// Wiring (main worker, AFTER hub auth, same slot as hub-wave1):
//   const wave2 = createHubWave2({ json, PROVIDERS, getProvider,
//     recordActivity, encryptValue, decryptValue, plainError });
//   const res = await wave2.handle(request, env, url);   // null => not ours
//   // every real provider call: await wave2.recordUsage(env, {...})
//   // key rotation in callProvider: wave2.getKeysForCall / markKeyResult
//
// KV keys owned here: usage:log (single-key array, KV list() lags writes),
// provider:keys:<id> (encrypted key list). provider:<id> is kept as a
// mirror of the first key so older configured-checks keep working.
// Read-only here: provider:health:<id>, compare:tally, router:log:*.
// No secret value is ever returned, logged, or stored unencrypted; the
// only key hint shown is the last 4 characters captured at save time.

const USAGE_KEY = "usage:log";
const USAGE_CAP = 800;
const KEYS_PREFIX = "provider:keys:";
const MAX_KEYS_PER_PROVIDER = 5;
const HEALTH_PREFIX = "provider:health:";
const COMPARE_TALLY_KEY = "compare:tally";
const ROUTER_LOG_PREFIX = "router:log:";

// ---- pure helpers (exported for tests) ------------------------------------

export function maskHint(key) {
  const value = String(key || "");
  return value.length >= 4 ? "…" + value.slice(-4) : "…";
}

// Rotate to the next saved key only when the failure is about THIS key or
// its quota. A 5xx/timeout would hit every key the same way.
export function isRotatable(status) {
  return status === 401 || status === 403 || status === 429;
}

export function nextDailyReset(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

export function nextMonthlyReset(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

// quota: registry field {window:"day"|"month"|null, limit:number|null,
// unit:"requests"|"neurons"|"tokens", known:"published"|"estimated"|"unknown",
// note, resetNote}. used = requests counted in that window by this hub.
export function quotaView(provider, usedInWindow, now = Date.now()) {
  const quota = provider?.quota || { window: null, limit: null, unit: "requests", known: "unknown", note: "No published free-tier limit recorded." };
  const measurable = typeof quota.limit === "number" && quota.unit === "requests";
  const pct = measurable ? Math.min(100, Math.round((usedInWindow / quota.limit) * 100)) : null;
  let warning = null;
  if (pct !== null && pct >= 100) warning = "At or over the recorded limit — expect rate-limit errors until the window resets.";
  else if (pct !== null && pct >= 80) warning = "Close to the recorded limit — slow down or let the router spread calls.";
  else if (pct !== null && pct >= 50) warning = "Half the recorded window budget used.";
  return {
    window: quota.window, limit: quota.limit, unit: quota.unit,
    known: quota.known, note: quota.note || "",
    used: usedInWindow, pct, warning,
    resetAt: quota.window === "day" ? nextDailyReset(now)
      : quota.window === "month" ? nextMonthlyReset(now) : null,
    resetNote: quota.resetNote || null
  };
}

function windowStart(now, window) {
  const d = new Date(now);
  if (window === "day") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (window === "month") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  return 0;
}

function aggregate(entries) {
  const agg = {
    requests: 0, ok: 0, failed: 0, tests: 0,
    tokensIn: 0, tokensOut: 0, tokensTotal: 0, callsWithUsage: 0,
    latencySum: 0, latencyCount: 0, lastAt: null
  };
  for (const e of entries) {
    agg.requests++;
    if (e.ok) agg.ok++; else agg.failed++;
    if (e.kind === "test") agg.tests++;
    if (e.usageReported) {
      agg.callsWithUsage++;
      agg.tokensIn += Number(e.tokensIn) || 0;
      agg.tokensOut += Number(e.tokensOut) || 0;
      agg.tokensTotal += Number(e.tokensTotal) || 0;
    }
    if (typeof e.latencyMs === "number") { agg.latencySum += e.latencyMs; agg.latencyCount++; }
    if (!agg.lastAt || String(e.at) > agg.lastAt) agg.lastAt = e.at;
  }
  agg.avgLatencyMs = agg.latencyCount ? Math.round(agg.latencySum / agg.latencyCount) : null;
  delete agg.latencySum; delete agg.latencyCount;
  return agg;
}

// Cost meter rows. Windows are UTC calendar day/month; counts cover only
// calls this hub made since tracking began (v1.12.0), capped to the last
// USAGE_CAP recorded calls — the UI says so, nothing is extrapolated.
export function summarizeUsage(entries, providers, now = Date.now()) {
  const dayStart = windowStart(now, "day");
  const monthStart = windowStart(now, "month");
  const rows = (providers || []).map(provider => {
    const mine = (entries || []).filter(e => e.provider === provider.id);
    const today = aggregate(mine.filter(e => Date.parse(e.at) >= dayStart));
    const month = aggregate(mine.filter(e => Date.parse(e.at) >= monthStart));
    const quota = quotaView(provider,
      provider.quota?.window === "month" ? month.requests : today.requests, now);
    return {
      id: provider.id, label: provider.label, model: provider.defaultModel,
      requiresKey: provider.requiresKey === true,
      today, month, quota
    };
  });
  const trackingSince = entries && entries.length
    ? entries.reduce((min, e) => (!min || String(e.at) < min ? String(e.at) : min), null)
    : null;
  return { rows, trackingSince, recordedCalls: (entries || []).length, cap: USAGE_CAP };
}

// Latency points per provider: hourly health checks + real calls
// (test calls excluded — the health series already contains them).
export function latencySeries(healthByProvider, entries, providers) {
  return (providers || []).map(provider => {
    const points = [];
    for (const h of healthByProvider?.[provider.id] || []) {
      if (h && typeof h.latencyMs === "number") {
        points.push({ at: h.at, ms: h.latencyMs, ok: h.ok === true, source: "health" });
      }
    }
    for (const e of entries || []) {
      if (e.provider === provider.id && e.kind !== "test" && typeof e.latencyMs === "number") {
        points.push({ at: e.at, ms: e.latencyMs, ok: e.ok === true, source: "call", model: e.model || provider.defaultModel });
      }
    }
    points.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const okMs = points.filter(p => p.ok).map(p => p.ms).sort((a, b) => a - b);
    return {
      id: provider.id, label: provider.label, model: provider.defaultModel,
      points: points.slice(-120),
      p50Ms: okMs.length ? okMs[Math.floor(okMs.length / 2)] : null,
      fastestMs: okMs.length ? okMs[0] : null,
      samples: points.length
    };
  });
}

// Transparent leaderboard: success 0-50, speed 0-30 (p50 based),
// compare votes 0-10, router picks 0-10. Providers with no recorded
// calls and no health checks are listed unranked, never scored on air.
export function leaderboardRows({ entries = [], healthByProvider = {}, tally = {}, routerLog = [], providers = [] } = {}) {
  const picks = {};
  for (const entry of routerLog) {
    if (entry && entry.used) picks[entry.used] = (picks[entry.used] || 0) + 1;
  }
  const rows = providers.map(provider => {
    const mine = entries.filter(e => e.provider === provider.id);
    const health = healthByProvider[provider.id] || [];
    const calls = mine.length;
    const okCalls = mine.filter(e => e.ok).length;
    const successRate = calls ? okCalls / calls : null;
    const okMs = mine.filter(e => e.ok && typeof e.latencyMs === "number")
      .map(e => e.latencyMs).sort((a, b) => a - b);
    const p50Ms = okMs.length ? okMs[Math.floor(okMs.length / 2)] : null;
    const votes = Number(tally[provider.id]) || 0;
    const routerPicks = picks[provider.id] || 0;
    const hasData = calls > 0 || votes > 0 || routerPicks > 0;
    const successScore = successRate === null ? 0 : Math.round(successRate * 50);
    const speedScore = p50Ms === null ? 0 : Math.round(30 * Math.exp(-p50Ms / 8000));
    const voteScore = Math.min(10, votes * 2);
    const pickScore = Math.min(10, routerPicks);
    return {
      id: provider.id, label: provider.label, model: provider.defaultModel,
      ranked: hasData,
      score: hasData ? successScore + speedScore + voteScore + pickScore : null,
      breakdown: { success: successScore, speed: speedScore, votes: voteScore, routerPicks: pickScore },
      calls, okCalls, successRate, p50Ms, votes, routerPicks,
      healthChecks: health.length,
      smallSample: calls < 10,
      sampleNote: !hasData ? (health.length ? "Health checks only (" + health.length + ") — no recorded calls yet, not ranked." : "No recorded calls yet — not ranked.")
        : calls < 10 ? "Small sample (" + calls + " recorded call" + (calls === 1 ? "" : "s") + ") — treat the rank as rough."
        : calls + " recorded calls."
    };
  });
  rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  let rank = 0;
  for (const row of rows) row.rank = row.ranked ? ++rank : null;
  return rows;
}

function parseJson(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function httpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function createHubWave2(deps) {
  if (!deps || typeof deps.json !== "function") throw new Error("createHubWave2 requires deps.json.");
  const json = deps.json;
  const providers = deps.PROVIDERS || [];

  function activity(env, event) {
    if (typeof deps.recordActivity === "function") {
      return deps.recordActivity(env, event).catch(() => {});
    }
    return Promise.resolve();
  }

  // ---- usage log ------------------------------------------------------------
  async function readUsage(env) {
    const parsed = parseJson(await env.VAULT.get(USAGE_KEY));
    return Array.isArray(parsed) ? parsed.filter(e => e && typeof e === "object" && e.provider) : [];
  }

  // Never throws: metering must not break the call it describes.
  async function recordUsage(env, entry) {
    try {
      const entries = await readUsage(env);
      entries.push({
        at: new Date().toISOString(),
        provider: String(entry.provider),
        model: entry.model || deps.getProvider(entry.provider)?.defaultModel || null,
        ok: entry.ok === true,
        latencyMs: typeof entry.latencyMs === "number" ? Math.round(entry.latencyMs) : null,
        kind: entry.kind || "call",
        usageReported: entry.usageReported === true,
        tokensIn: entry.usageReported ? (Number(entry.tokensIn) || 0) : null,
        tokensOut: entry.usageReported ? (Number(entry.tokensOut) || 0) : null,
        tokensTotal: entry.usageReported ? (Number(entry.tokensTotal) || 0) : null,
        errorHeadline: entry.ok ? null : String(entry.errorHeadline || "Failed").slice(0, 80)
      });
      await env.VAULT.put(USAGE_KEY, JSON.stringify(entries.slice(-USAGE_CAP)));
    } catch { /* metering is best-effort */ }
  }

  // ---- key rotation -----------------------------------------------------------
  async function readKeyList(env, providerId) {
    const parsed = parseJson(await env.VAULT.get(KEYS_PREFIX + providerId));
    if (Array.isArray(parsed)) return parsed.filter(k => k && k.id && k.iv && k.data);
    // Legacy single key (pre-rotation): present it as key #1, migrate on write.
    const legacy = parseJson(await env.VAULT.get("provider:" + providerId));
    if (legacy && legacy.iv && legacy.data) {
      return [{
        id: "legacy", label: "Saved key", hint: "…", iv: legacy.iv, data: legacy.data,
        addedAt: null, health: { okCount: 0, failCount: 0, lastOkAt: null, lastFailAt: null, lastError: null }
      }];
    }
    return [];
  }

  async function writeKeyList(env, providerId, list) {
    if (list.length) {
      await env.VAULT.put(KEYS_PREFIX + providerId, JSON.stringify(list));
      // Mirror the first key to the legacy slot: every pre-Wave-2
      // "configured?" check reads provider:<id> presence.
      await env.VAULT.put("provider:" + providerId,
        JSON.stringify({ iv: list[0].iv, data: list[0].data }));
    } else {
      // Tombstone, not delete: KV reads lag writes, and a stale legacy
      // mirror read must not resurrect a just-deleted last key.
      await env.VAULT.put(KEYS_PREFIX + providerId, "[]");
      await env.VAULT.delete("provider:" + providerId);
    }
  }

  function publicKey(entry, index) {
    return {
      id: entry.id, label: entry.label || ("Key " + (index + 1)),
      hint: entry.hint || "…", addedAt: entry.addedAt || null,
      primary: index === 0,
      health: {
        okCount: entry.health?.okCount || 0,
        failCount: entry.health?.failCount || 0,
        lastOkAt: entry.health?.lastOkAt || null,
        lastFailAt: entry.health?.lastFailAt || null,
        lastError: entry.health?.lastError || null
      }
    };
  }

  async function addKey(env, providerId, apiKey, label) {
    const provider = deps.getProvider(providerId);
    if (!provider || !provider.requiresKey) throw httpError("Unsupported provider.");
    const value = String(apiKey || "").trim();
    if (value.length < 8 || value.length > 4096) throw httpError("Provide a valid API key.");
    const list = await readKeyList(env, providerId);
    if (list.length >= MAX_KEYS_PER_PROVIDER) {
      throw httpError("This provider already has " + MAX_KEYS_PER_PROVIDER + " saved keys. Remove one first.", 409);
    }
    const sealed = await deps.encryptValue(env, value);
    const entry = {
      id: crypto.randomUUID(),
      label: String(label || "").trim().slice(0, 40) || ("Key " + (list.length + 1)),
      hint: maskHint(value),
      iv: sealed.iv, data: sealed.data,
      addedAt: new Date().toISOString(),
      health: { okCount: 0, failCount: 0, lastOkAt: null, lastFailAt: null, lastError: null }
    };
    // A migrated legacy key keeps its slot; give it a real id on write.
    const migrated = list.map(k => k.id === "legacy" ? { ...k, id: crypto.randomUUID() } : k);
    const next = [...migrated, entry];
    await writeKeyList(env, providerId, next);
    await env.VAULT.delete("provider:last_test:" + providerId);
    await activity(env, {
      kind: "key",
      title: provider.label + " key added (" + entry.hint + ")",
      detail: next.length + " key(s) saved; rotation tries the next key on rate-limit or auth failure.",
      ok: true
    });
    return { provider: providerId, keys: next.map(publicKey) };
  }

  // Old single-key save (Connect card): replaces the whole list with one key,
  // exactly what that UI promises ("Remove saved key" clears it too).
  async function setPrimaryKey(env, providerId, apiKey) {
    const provider = deps.getProvider(providerId);
    if (!provider || !provider.requiresKey) throw httpError("Unsupported provider.");
    const value = String(apiKey || "").trim();
    if (value.length < 8 || value.length > 4096) throw httpError("Provide a valid API key.");
    const sealed = await deps.encryptValue(env, value);
    const entry = {
      id: crypto.randomUUID(), label: "Saved key", hint: maskHint(value),
      iv: sealed.iv, data: sealed.data, addedAt: new Date().toISOString(),
      health: { okCount: 0, failCount: 0, lastOkAt: null, lastFailAt: null, lastError: null }
    };
    await writeKeyList(env, providerId, [entry]);
    await env.VAULT.delete("provider:last_test:" + providerId);
    await activity(env, {
      kind: "key", title: provider.label + " key saved",
      detail: "Encrypted in the vault. Run Test to verify it.", ok: true
    });
    return { saved: true, provider: providerId };
  }

  async function removeAllKeys(env, providerId) {
    await writeKeyList(env, providerId, []);
    await env.VAULT.delete("provider:last_test:" + providerId);
    await activity(env, {
      kind: "key",
      title: (deps.getProvider(providerId)?.label || providerId) + " key removed",
      detail: "", ok: true
    });
    return { deleted: true, provider: providerId };
  }

  async function removeKey(env, providerId, keyId) {
    const list = await readKeyList(env, providerId);
    const next = list.filter(k => k.id !== keyId);
    if (next.length === list.length) throw httpError("That key was not found.", 404);
    await writeKeyList(env, providerId, next);
    await activity(env, {
      kind: "key",
      title: (deps.getProvider(providerId)?.label || providerId) + " key removed",
      detail: next.length + " key(s) remain.", ok: true
    });
    return { provider: providerId, keys: next.map(publicKey) };
  }

  // Decrypted keys in rotation order. Callers must never log or return these.
  async function getKeysForCall(env, providerId) {
    const list = await readKeyList(env, providerId);
    const out = [];
    for (const entry of list) {
      try {
        out.push({ id: entry.id, value: await deps.decryptValue(env, entry) });
      } catch { /* a corrupt entry is skipped, the next key still works */ }
    }
    return out;
  }

  async function markKeyResult(env, providerId, keyId, ok, errorHeadline) {
    try {
      const list = await readKeyList(env, providerId);
      const entry = list.find(k => k.id === keyId);
      if (!entry) return;
      entry.health = entry.health || { okCount: 0, failCount: 0, lastOkAt: null, lastFailAt: null, lastError: null };
      if (ok) {
        entry.health.okCount = (entry.health.okCount || 0) + 1;
        entry.health.lastOkAt = new Date().toISOString();
        entry.health.lastError = null;
      } else {
        entry.health.failCount = (entry.health.failCount || 0) + 1;
        entry.health.lastFailAt = new Date().toISOString();
        entry.health.lastError = String(errorHeadline || "Failed").slice(0, 80);
      }
      await writeKeyList(env, providerId, list);
    } catch { /* health bookkeeping must not break the call */ }
  }

  async function keysView(env) {
    const out = [];
    for (const provider of providers) {
      if (!provider.requiresKey) continue;
      const list = await readKeyList(env, provider.id);
      out.push({
        id: provider.id, label: provider.label,
        configured: list.length > 0,
        keys: list.map(publicKey),
        max: MAX_KEYS_PER_PROVIDER
      });
    }
    return out;
  }

  // ---- shared reads -------------------------------------------------------------
  async function readHealthByProvider(env) {
    const out = {};
    for (const provider of providers) {
      const parsed = parseJson(await env.VAULT.get(HEALTH_PREFIX + provider.id));
      out[provider.id] = Array.isArray(parsed) ? parsed.filter(e => e && typeof e === "object") : [];
    }
    return out;
  }

  async function readRouterLog(env) {
    try {
      const listed = await env.VAULT.list({ prefix: ROUTER_LOG_PREFIX, limit: 100 });
      const entries = [];
      for (const key of listed.keys || []) {
        const parsed = parseJson(await env.VAULT.get(key.name));
        if (parsed && typeof parsed === "object") entries.push(parsed);
      }
      return entries;
    } catch { return []; }
  }

  async function readBody(request) {
    const len = Number(request.headers.get("content-length") || 0);
    if (len > 8192) throw httpError("Request too large.", 413);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw httpError("Send a JSON body.");
    return body;
  }

  // ---- routes ---------------------------------------------------------------------
  async function handle(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    try {
      if (path === "/api/usage" && method === "GET") {
        return json(summarizeUsage(await readUsage(env), providers));
      }
      if (path === "/api/latency" && method === "GET") {
        const [health, entries] = await Promise.all([readHealthByProvider(env), readUsage(env)]);
        return json({ series: latencySeries(health, entries, providers) });
      }
      if (path === "/api/leaderboard" && method === "GET") {
        const [entries, health, tallyRaw, routerLog] = await Promise.all([
          readUsage(env), readHealthByProvider(env),
          env.VAULT.get(COMPARE_TALLY_KEY), readRouterLog(env)
        ]);
        return json({
          rows: leaderboardRows({
            entries, healthByProvider: health,
            tally: parseJson(tallyRaw) || {}, routerLog, providers
          }),
          scoring: "Score = success rate (0-50) + speed from median reply time (0-30) + compare votes (0-10) + router picks (0-10), from recorded hub calls only."
        });
      }
      if (path === "/api/keys" && method === "GET") {
        return json({ providers: await keysView(env) });
      }
      if (path === "/api/keys" && method === "POST") {
        const body = await readBody(request);
        return json(await addKey(env, String(body.provider || ""), body.apiKey, body.label), 201);
      }
      if (path === "/api/keys" && method === "DELETE") {
        const providerId = url.searchParams.get("provider") || "";
        const keyId = url.searchParams.get("id") || "";
        if (!deps.getProvider(providerId)?.requiresKey || !keyId) {
          throw httpError("Give a provider and a key id.");
        }
        return json(await removeKey(env, providerId, keyId));
      }
    } catch (error) {
      return json({ error: String(error?.message || "Request failed.").slice(0, 400) }, error?.status || 400);
    }
    return null;
  }

  return {
    handle, recordUsage, readUsage,
    addKey, setPrimaryKey, removeAllKeys, removeKey,
    getKeysForCall, markKeyResult, keysView
  };
}
