// Honest status + activity feed for the Agent Hub dashboard.
// Every value here comes from real stored state; unknown stays unknown.

export function plainError(label, error) {
  const raw = String(error?.message || error || "Unknown error");
  const status = Number(error?.status || 0);
  const lower = raw.toLowerCase();
  let headline;
  let fix = null;
  if (/api key not valid|invalid api key|invalid_api_key|api_key_invalid/.test(lower)) {
    headline = "Key invalid";
    fix = "Paste a fresh key from the provider console, then test again.";
  } else if (/not configured|key is not configured/.test(lower)) {
    headline = "No key saved";
    fix = "Paste an API key below to connect this provider.";
  } else if (status === 401 || status === 403 || /unauthorized|forbidden|authentication/.test(lower)) {
    headline = "Key rejected";
    fix = "The provider refused this key. Create a new key and paste it below.";
  } else if (/free limit reached/.test(lower)) {
    headline = "Free limit reached";
    fix = "This lane's free daily allowance is used up. It resets at 00:00 UTC; the router falls back to other providers meanwhile.";
  } else if (status === 402 || /payment/.test(lower)) {
    headline = "Payment required";
    fix = "This provider now wants a payment method. The hub stays free-only, so use another provider.";
  } else if (status === 429 || /rate limit|quota|too many/.test(lower)) {
    headline = "Rate limited";
    fix = "Free-tier limit reached for now. Wait a bit, or use another provider.";
  } else if (status >= 500 || /temporarily unavailable|high demand|overloaded/.test(lower)) {
    headline = "Provider busy";
    fix = "The provider is having trouble right now. Try again in a few minutes.";
  } else if (/timeout|timed out|abort/.test(lower)) {
    headline = "Timed out";
    fix = "The provider did not answer in time — its free tier may be queued or down. Wait a minute and test again; your key may still be fine.";
  } else if (/empty or unsupported/.test(lower)) {
    headline = "Empty reply";
    fix = "The provider answered with nothing usable. Try again or pick another model.";
  } else {
    headline = "Test failed";
    fix = "Check the key, model, and account settings, then test again.";
  }
  return { headline, detail: raw.slice(0, 300), fix, label: label || null };
}

export async function recordProviderTest(env, providerId, result) {
  const entry = {
    ok: result.ok === true,
    at: new Date().toISOString(),
    latencyMs: typeof result.latencyMs === "number" ? result.latencyMs : null,
    model: result.model || null,
    error: result.ok ? null : plainError(result.label, result.error)
  };
  await env.VAULT.put("provider:last_test:" + providerId, JSON.stringify(entry));
  return entry;
}

export async function providerStatusList(env, providers) {
  const list = [];
  for (const p of providers) {
    const [saved, lastRaw] = await Promise.all([
      p.requiresKey ? env.VAULT.get("provider:" + p.id) : Promise.resolve("binding"),
      env.VAULT.get("provider:last_test:" + p.id)
    ]);
    let lastTest = null;
    if (lastRaw) { try { lastTest = JSON.parse(lastRaw); } catch { lastTest = null; } }
    const configured = Boolean(saved);
    let state;
    if (!configured) state = "not-connected";
    else if (!lastTest) state = "untested";
    else if (lastTest.ok) state = (lastTest.latencyMs !== null && lastTest.latencyMs > 10000) ? "slow" : "working";
    else state = "failing";
    list.push({ ...p, model: p.defaultModel, configured, state, lastTest });
  }
  return list;
}

export async function recordActivity(env, event) {
  const at = new Date().toISOString();
  const entry = {
    id: crypto.randomUUID(),
    at,
    kind: String(event.kind || "event"),
    title: String(event.title || "").slice(0, 160),
    detail: String(event.detail || "").slice(0, 400),
    ok: event.ok !== false
  };
  const key = "activity:" + String(Date.now()).padStart(15, "0") + ":" + entry.id;
  await env.VAULT.put(key, JSON.stringify(entry), { expirationTtl: 2592000 });
  return entry;
}

export async function listActivity(env, jobs, limit = 40) {
  const events = [];
  const listed = await env.VAULT.list({ prefix: "activity:", limit: 100 });
  const keys = listed.keys.map(k => k.name).sort().reverse().slice(0, limit);
  for (const name of keys) {
    const raw = await env.VAULT.get(name);
    if (!raw) continue;
    try { events.push(JSON.parse(raw)); } catch { /* skip corrupt */ }
  }
  // Fold in scheduled-job history so past runs show up too.
  const jobNames = new Map((jobs || []).map(j => [j.id, j.name]));
  const history = await env.VAULT.list({ prefix: "cron:history:", limit: 100 });
  const historyKeys = history.keys.map(k => k.name).sort().reverse().slice(0, limit);
  for (const name of historyKeys) {
    const raw = await env.VAULT.get(name);
    if (!raw) continue;
    try {
      const r = JSON.parse(raw);
      events.push({
        id: r.id,
        at: r.finishedAt || r.startedAt,
        kind: "job-run",
        title: (jobNames.get(r.jobId) || "Scheduled job") + (r.ok ? " finished" : " failed"),
        detail: r.ok ? ("via " + (r.provider || "provider")) : String(r.error || "").slice(0, 300),
        ok: r.ok === true
      });
    } catch { /* skip corrupt */ }
  }
  events.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return events.slice(0, limit);
}
