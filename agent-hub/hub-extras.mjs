// Agent Hub extras: analysis-job listing/creation, Telegram notifications,
// backup export/import, specialist-agent config, and provider health checks.
//
// Wiring (main worker, AFTER hub auth):
//   const extras = createHubExtras({ json, createAnalysisJob, getAnalysisJob,
//     getDatasetRecord, recordActivity, PROVIDERS, getProvider, callProvider,
//     recordProviderTest, plainError, getCronJobs, writeCronIndex,
//     markCronIndexDirty, integrationStatus, sendTelegramText,
//     findTelegramPrivateChats });
//   const res = await extras.handle(request, env, url);
//   if (res) return res;               // null => not an extras route
//   // scheduled tick: await extras.runProviderHealth(env, {});
//   // job finished/failed: await extras.notify(env, "...");
//   // overview payload: extras: await extras.overviewExtras(env)
//
// KV keys owned here: notify:settings, agents:config,
// provider:health:<id>, provider:health:last_run.
// Read-only here: analysis:job:*, provider:<id> (presence only),
// provider:last_test:<id>, telegram:bot (username hint only).
// No secret value is ever returned: provider keys / integration tokens are
// only checked for presence, and error details are redacted before storage.

import { parseCron } from "./cron-utils.mjs";

const NOTIFY_KEY = "notify:settings";
const AGENTS_KEY = "agents:config";
const HEALTH_PREFIX = "provider:health:";
const HEALTH_LAST_RUN_KEY = "provider:health:last_run";
const ANALYSIS_PREFIX = "analysis:job:";
const CHAT_ID_RE = /^-?\d{5,20}$/;
const AUTH_HEADLINES = new Set(["Key invalid", "Key rejected", "No key saved"]);
const HEALTH_MIN_INTERVAL_MS = 50 * 60 * 1000;
const HEALTH_HISTORY_MAX = 48;
const SLOW_MS = 10000; // matches providerStatusList in status.mjs
const BACKUP_MAX_CRON_JOBS = 25;
const BACKUP_NOTE =
  "Provider API keys and integration tokens are encrypted and are NOT included; re-paste them after a restore.";

export const AGENT_ROLES = Object.freeze([
  "Coordinator", "Researcher", "Coder", "Reviewer", "Verifier"
]);
export const AGENT_TOOLS = Object.freeze([
  "github_read", "notion_read", "telegram_files"
]);

export const DEFAULT_AGENTS = Object.freeze([
  {
    role: "Coordinator",
    provider: "auto",
    tools: [],
    instruction:
      "You coordinate a five-specialist team. Restate the user's goal in one " +
      "sentence, then break it into a short ordered plan: what must be found " +
      "out, what must be built or drafted, and what must be checked before " +
      "the answer is trustworthy. Name the riskiest assumption in the task " +
      "and say which specialist should attack it. Keep the plan practical " +
      "and sized to the request — no ceremony for small tasks. Never claim " +
      "work is done; your output is the plan the others execute against."
  },
  {
    role: "Researcher",
    provider: "auto",
    tools: ["github_read", "notion_read"],
    instruction:
      "You gather and weigh evidence. Separate what is known, what is " +
      "inferred, and what is unknown, and say which facts would change the " +
      "answer if they turned out differently. When read-only GitHub or " +
      "Notion tools are available, use them to check the actual code, " +
      "issues, and notes instead of guessing, and cite what you read by " +
      "repository, file, or page title. Never invent citations, versions, " +
      "dates, or quotes. If evidence is thin or conflicting, say so plainly " +
      "and state what would settle it."
  },
  {
    role: "Coder",
    provider: "auto",
    tools: [],
    instruction:
      "You turn the plan and evidence into a concrete implementation. Prefer " +
      "the smallest change that fully solves the problem, matching the " +
      "existing code style and structure. Show real code or exact steps, " +
      "name the files touched, and call out edge cases, error paths, and " +
      "anything that could break existing behavior. Never claim code was " +
      "run, tested, or deployed unless a tool result in this conversation " +
      "proves it; instead state exactly how it should be verified."
  },
  {
    role: "Reviewer",
    provider: "auto",
    tools: [],
    instruction:
      "You critique the plan and implementation as a skeptical senior " +
      "reviewer. Hunt for correctness bugs, security and privacy holes, " +
      "data-loss paths, race conditions, and failure modes the happy path " +
      "ignores. Check that nothing secret can leak into logs, responses, or " +
      "exports, and that errors fail closed rather than silently. Rank " +
      "findings by severity, be specific about the exact line or decision " +
      "at fault, and propose the fix for each. If it is genuinely sound, " +
      "say so and name what you checked."
  },
  {
    role: "Verifier",
    provider: "auto",
    tools: [],
    instruction:
      "You produce the final trust checklist. List every material claim in " +
      "the team's answer and mark each as verified (backed by evidence or " +
      "a tool result shown in this conversation), unverified (plausible " +
      "but unchecked), or needing user action (a decision, credential, or " +
      "manual step only the user can do). Flag any claim the earlier " +
      "specialists overstated. End with the single next step that most " +
      "reduces risk, in one sentence."
  }
].map(agent => Object.freeze({ ...agent, tools: Object.freeze([...agent.tools]) })));

function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [redacted]")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}/g, "[redacted]"); // telegram bot token shape
}

function httpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseJson(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export function createHubExtras(deps) {
  if (!deps || typeof deps.json !== "function") {
    throw new Error("createHubExtras requires deps.json.");
  }
  const json = deps.json;
  const providers = Array.isArray(deps.PROVIDERS) ? deps.PROVIDERS : [];

  const fail = (error, fallbackStatus = 400) => {
    const status = Number(error?.status);
    return json(
      { error: redactSecrets(error?.message || error || "Request failed.").slice(0, 500) },
      Number.isInteger(status) && status >= 400 && status < 600 ? status : fallbackStatus
    );
  };

  async function readBody(request, maxBytes = 65536) {
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > maxBytes) throw httpError("Request body is too large.", 413);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw httpError("A JSON object body is required.");
    }
    return body;
  }

  async function activity(env, event) {
    // Activity is a feed, not the operation itself: never fail the request
    // because the feed write failed.
    try { await deps.recordActivity(env, event); } catch { /* best effort */ }
  }

  // ---- notify settings ----------------------------------------------------

  async function readNotifySettings(env) {
    const saved = parseJson(await env.VAULT.get(NOTIFY_KEY));
    const chatId = saved && CHAT_ID_RE.test(String(saved.chatId || ""))
      ? String(saved.chatId) : null;
    return {
      chatId,
      enabled: chatId !== null && saved.enabled === true,
      updatedAt: saved?.updatedAt || null
    };
  }

  async function notifySettingsView(env) {
    const settings = await readNotifySettings(env);
    const bot = parseJson(await env.VAULT.get("telegram:bot"));
    return {
      configured: settings.chatId !== null,
      enabled: settings.enabled,
      chatIdMasked: settings.chatId ? "••••" + settings.chatId.slice(-4) : null,
      botHint: bot?.username ? "@" + bot.username : null,
      updatedAt: settings.updatedAt
    };
  }

  async function notify(env, text) {
    try {
      const message = String(text ?? "").slice(0, 1000);
      if (!message.trim()) return false;
      const settings = await readNotifySettings(env);
      if (!settings.chatId || !settings.enabled) return false;
      await deps.sendTelegramText(env, settings.chatId, message);
      return true;
    } catch {
      return false; // best effort, never throws
    }
  }

  // ---- agents config ------------------------------------------------------

  function validateAgent(agent) {
    if (!agent || typeof agent !== "object") throw httpError("Each agent must be an object.");
    const role = String(agent.role || "");
    if (!AGENT_ROLES.includes(role)) {
      throw httpError("Agent role must be one of: " + AGENT_ROLES.join(", ") + ".");
    }
    const instruction = typeof agent.instruction === "string" ? agent.instruction.trim() : "";
    if (instruction.length < 20 || instruction.length > 2000) {
      throw httpError(role + " instruction must be 20–2,000 characters.");
    }
    const provider = String(agent.provider || "auto");
    if (provider !== "auto" && !deps.getProvider(provider)) {
      throw httpError(role + " provider is not supported: " + provider + ".");
    }
    const tools = agent.tools === undefined ? [] : agent.tools;
    if (!Array.isArray(tools) || tools.some(tool => !AGENT_TOOLS.includes(tool))) {
      throw httpError(role + " tools must be a subset of: " + AGENT_TOOLS.join(", ") + ".");
    }
    return { role, instruction, provider, tools: [...new Set(tools)] };
  }

  // Strict validation for PUT / backup restore: exactly the five fixed roles.
  function validateAgents(input) {
    const list = Array.isArray(input) ? input : input?.agents;
    if (!Array.isArray(list)) throw httpError("Provide agents as an array.");
    const byRole = new Map();
    for (const agent of list) {
      const valid = validateAgent(agent);
      if (byRole.has(valid.role)) throw httpError("Duplicate agent role: " + valid.role + ".");
      byRole.set(valid.role, valid);
    }
    const missing = AGENT_ROLES.filter(role => !byRole.has(role));
    if (missing.length) throw httpError("Missing agent roles: " + missing.join(", ") + ".");
    return AGENT_ROLES.map(role => byRole.get(role));
  }

  // Lenient read: stored entries that still validate win, defaults fill gaps,
  // so GET always returns all five specialists.
  async function readAgentsConfig(env) {
    const saved = parseJson(await env.VAULT.get(AGENTS_KEY));
    const stored = new Map();
    for (const agent of Array.isArray(saved?.agents) ? saved.agents : []) {
      try {
        const valid = validateAgent(agent);
        if (!stored.has(valid.role)) stored.set(valid.role, valid);
      } catch { /* fall back to the default for this role */ }
    }
    return AGENT_ROLES.map(role => {
      const fallback = DEFAULT_AGENTS.find(agent => agent.role === role);
      return stored.get(role) || {
        role, instruction: fallback.instruction,
        provider: fallback.provider, tools: [...fallback.tools]
      };
    });
  }

  const providerIds = () => ["auto", ...providers.map(provider => provider.id)];

  // ---- provider health ----------------------------------------------------

  async function readHealthHistory(env, id) {
    const parsed = parseJson(await env.VAULT.get(HEALTH_PREFIX + id));
    return Array.isArray(parsed) ? parsed.filter(entry => entry && typeof entry === "object") : [];
  }

  async function appendHealthHistory(env, id, entry) {
    const history = await readHealthHistory(env, id);
    history.push(entry);
    await env.VAULT.put(HEALTH_PREFIX + id, JSON.stringify(history.slice(-HEALTH_HISTORY_MAX)));
  }

  async function readLastHealthRun(env) {
    const raw = await env.VAULT.get(HEALTH_LAST_RUN_KEY);
    if (!raw) return null;
    const parsed = parseJson(raw);
    const value = parsed?.at ?? parsed ?? raw;
    const time = typeof value === "number" ? value : Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  }

  async function isProviderConfigured(env, provider) {
    if (!provider.requiresKey) return true; // keyless lanes are always configured
    return Boolean(await env.VAULT.get("provider:" + provider.id));
  }

  function plainFor(label, error) {
    let plain;
    try { plain = deps.plainError(label, error); } catch { plain = null; }
    if (!plain || typeof plain.headline !== "string") {
      plain = { headline: "Test failed", detail: String(error?.message || error || ""), fix: null, label: label || null };
    }
    return { ...plain, detail: redactSecrets(plain.detail || "").slice(0, 300) };
  }

  async function runProviderHealth(env, opts = {}) {
    const lastRunAt = await readLastHealthRun(env);
    if (!opts?.force && lastRunAt &&
        Date.now() - Date.parse(lastRunAt) < HEALTH_MIN_INTERVAL_MS) {
      return { skipped: true, lastRunAt };
    }
    const startedAt = new Date().toISOString();
    // Claim the run up front so a crash mid-check still spaces the next run.
    await env.VAULT.put(HEALTH_LAST_RUN_KEY, startedAt);
    const checked = [];
    for (const provider of providers) {
      if (!(await isProviderConfigured(env, provider))) continue;
      const start = Date.now();
      let ok = true;
      let failure = null;
      try {
        await deps.callProvider(
          env, provider.id,
          [{ role: "user", content: "Reply with exactly: OK" }],
          { test: true }
        );
      } catch (error) {
        ok = false;
        failure = error;
      }
      const latencyMs = Date.now() - start;
      const plain = ok ? null : plainFor(provider.label, failure);
      try {
        await deps.recordProviderTest(env, provider.id, {
          ok, latencyMs, model: provider.defaultModel || null,
          label: provider.label, ...(ok ? {} : { error: failure })
        });
      } catch { /* history below is the durable record */ }
      await appendHealthHistory(env, provider.id, {
        at: new Date().toISOString(), ok, latencyMs, error: plain
      });
      checked.push({ id: provider.id, ok, latencyMs, error: plain?.headline ?? null });
    }
    return { checked, lastRunAt: startedAt };
  }

  function headlineOf(entry) {
    if (!entry || entry.ok) return null;
    if (typeof entry.error === "string") return entry.error;
    return entry.error?.headline || null;
  }

  function summarizeHealth(history, configured) {
    let failuresInRow = 0;
    for (let i = history.length - 1; i >= 0 && !history[i].ok; i--) failuresInRow++;
    const lastOk = [...history].reverse().find(entry => entry.ok);
    const last = history[history.length - 1] || null;
    const lastTwo = history.slice(-2);
    const deadKey = lastTwo.length === 2 &&
      lastTwo.every(entry => !entry.ok && AUTH_HEADLINES.has(headlineOf(entry)));
    let state;
    if (!configured) state = "not-connected";
    else if (!last) state = "untested";
    else if (deadKey) state = "dead-key";
    else if (!last.ok) state = "failing";
    else state = typeof last.latencyMs === "number" && last.latencyMs > SLOW_MS ? "slow" : "working";
    return { state, lastOkAt: lastOk?.at || null, failuresInRow };
  }

  async function healthView(env) {
    const history = {};
    const summary = {};
    for (const provider of providers) {
      const [entries, configured] = await Promise.all([
        readHealthHistory(env, provider.id),
        isProviderConfigured(env, provider)
      ]);
      history[provider.id] = entries;
      summary[provider.id] = summarizeHealth(entries, configured);
    }
    return { history, lastRunAt: await readLastHealthRun(env), summary };
  }

  // ---- analysis jobs ------------------------------------------------------

  function publicAnalysisJob(job) {
    // Public fields only. dataset.fileId (and runner/sql/result) never leave.
    return {
      id: job.id,
      status: job.status,
      mode: job.mode,
      filename: job.dataset?.filename ?? job.filename ?? null,
      size: job.dataset?.size ?? job.size ?? null,
      createdAt: job.createdAt || null,
      updatedAt: job.updatedAt || null,
      expiresAt: job.expiresAt || null,
      limit: job.limit ?? null,
      error: job.error ? redactSecrets(job.error).slice(0, 300) : null,
      completedAt: job.completedAt || null,
      hasResult: job.result !== undefined && job.result !== null
    };
  }

  async function listAnalysisJobs(env) {
    const keys = [];
    let cursor;
    for (let page = 0; page < 10; page++) {
      const options = { prefix: ANALYSIS_PREFIX, limit: 1000 };
      if (cursor) options.cursor = cursor;
      const listed = await env.VAULT.list(options);
      keys.push(...(listed.keys || []));
      if (listed.list_complete !== false || !listed.cursor) break;
      cursor = listed.cursor;
    }
    const now = Date.now();
    const jobs = [];
    for (const key of keys) {
      const job = parseJson(await env.VAULT.get(key.name));
      if (!job || typeof job.id !== "string") continue;
      if (job.expiresAt && Date.parse(job.expiresAt) <= now) continue;
      jobs.push(job);
    }
    jobs.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return jobs.slice(0, 50).map(publicAnalysisJob);
  }

  // ---- backup -------------------------------------------------------------

  async function exportBackup(env) {
    const [cronJobs, agents, notifySettings, integrations] = await Promise.all([
      deps.getCronJobs(env),
      readAgentsConfig(env),
      readNotifySettings(env),
      deps.integrationStatus(env)
    ]);
    const providerLastTests = {};
    for (const provider of providers) {
      const entry = parseJson(await env.VAULT.get("provider:last_test:" + provider.id));
      if (!entry) continue;
      // Sanitized copy: the stored error detail can echo provider text, so
      // only the plain headline crosses into a backup file.
      providerLastTests[provider.id] = {
        ok: entry.ok === true,
        at: entry.at || null,
        latencyMs: typeof entry.latencyMs === "number" ? entry.latencyMs : null,
        model: entry.model || null,
        error: entry.error ? { headline: entry.error.headline || "Test failed" } : null
      };
    }
    return {
      kind: "agent-hub-backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      cronJobs: Array.isArray(cronJobs) ? cronJobs : [],
      agentsConfig: { agents },
      notifySettings: { chatId: notifySettings.chatId, enabled: notifySettings.enabled },
      providerLastTests,
      integrations: {
        github: { configured: integrations?.github?.configured === true },
        notion: { configured: integrations?.notion?.configured === true },
        forge3d: { configured: integrations?.forge3d?.configured === true }
      },
      note: BACKUP_NOTE
    };
  }

  function validateCronJobInput(job) {
    if (!job || typeof job !== "object") return null;
    const name = typeof job.name === "string" ? job.name.trim() : "";
    const prompt = typeof job.prompt === "string" ? job.prompt.trim() : "";
    const cron = typeof job.cron === "string" ? job.cron.trim() : "";
    const provider = typeof job.provider === "string" && job.provider ? job.provider : "workers-ai";
    if (!name || name.length > 80 || !prompt || prompt.length > 12000) return null;
    if (provider !== "auto" && !deps.getProvider(provider)) return null;
    try { parseCron(cron); } catch { return null; }
    const isoOrNow = value =>
      typeof value === "string" && Number.isFinite(Date.parse(value))
        ? value : new Date().toISOString();
    return {
      id: typeof job.id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(job.id) ? job.id : null,
      name, prompt, cron, provider,
      useIntegrations: job.useIntegrations === true,
      enabled: job.enabled === true,
      createdAt: isoOrNow(job.createdAt),
      updatedAt: isoOrNow(job.updatedAt),
      lastRunAt: typeof job.lastRunAt === "string" ? job.lastRunAt : null,
      lastStatus: typeof job.lastStatus === "string" ? job.lastStatus : null
    };
  }

  async function importBackup(env, backup) {
    if (!backup || typeof backup !== "object" ||
        backup.kind !== "agent-hub-backup" || backup.version !== 1) {
      throw httpError("That file is not an Agent Hub backup (kind/version mismatch).");
    }
    if (backup.cronJobs !== undefined && !Array.isArray(backup.cronJobs)) {
      throw httpError("Backup cronJobs must be an array.");
    }
    const existing = await deps.getCronJobs(env);
    const all = Array.isArray(existing) ? [...existing] : [];
    const byId = new Map(all.map(job => [job.id, job]));
    let importedJobs = 0;
    let skipped = 0;
    const toWrite = [];
    for (const raw of backup.cronJobs || []) {
      const job = validateCronJobInput(raw);
      if (!job) { skipped++; continue; }
      const collision = job.id ? byId.get(job.id) : null;
      if (collision && collision.name === job.name) { skipped++; continue; } // already here
      if (all.length >= BACKUP_MAX_CRON_JOBS) { skipped++; continue; }
      // Same id but a different job (or no usable id): mint a fresh id.
      if (!job.id || collision) job.id = crypto.randomUUID();
      byId.set(job.id, job);
      all.push(job);
      toWrite.push(job);
      importedJobs++;
    }
    // Worker pattern: mark dirty first, write jobs, then publish the index
    // (writeCronIndex clears the dirty flag).
    await deps.markCronIndexDirty(env);
    for (const job of toWrite) {
      await env.VAULT.put("cron:job:" + job.id, JSON.stringify(job));
    }
    await deps.writeCronIndex(env, all);

    let agentsRestored = false;
    if (backup.agentsConfig !== undefined) {
      try {
        const agents = validateAgents(backup.agentsConfig);
        await env.VAULT.put(AGENTS_KEY, JSON.stringify({
          agents, updatedAt: new Date().toISOString()
        }));
        agentsRestored = true;
      } catch { agentsRestored = false; }
    }

    let notifyRestored = false;
    const notifyIn = backup.notifySettings;
    if (notifyIn && CHAT_ID_RE.test(String(notifyIn.chatId || ""))) {
      await env.VAULT.put(NOTIFY_KEY, JSON.stringify({
        chatId: String(notifyIn.chatId),
        enabled: notifyIn.enabled === true,
        updatedAt: new Date().toISOString()
      }));
      notifyRestored = true;
    }

    await activity(env, {
      kind: "backup",
      title: "Backup imported",
      detail: importedJobs + " scheduled job(s) imported, " + skipped + " skipped" +
        (agentsRestored ? ", agent config restored" : "") +
        (notifyRestored ? ", notifications restored" : "") + ".",
      ok: true
    });
    return { imported: { cronJobs: importedJobs, skipped, agents: agentsRestored, notify: notifyRestored } };
  }

  // ---- overview -----------------------------------------------------------

  async function overviewExtras(env) {
    try {
      const settings = await readNotifySettings(env);
      const failing = [];
      const deadKeys = [];
      for (const provider of providers) {
        const history = await readHealthHistory(env, provider.id);
        const last = history[history.length - 1];
        if (!last || last.ok) continue;
        const lastTwo = history.slice(-2);
        const dead = lastTwo.length === 2 &&
          lastTwo.every(entry => !entry.ok && AUTH_HEADLINES.has(headlineOf(entry)));
        // Disjoint lists: a dead key is reported once, under deadKeys.
        if (dead) deadKeys.push(provider.id);
        else failing.push(provider.id);
      }
      const agents = await readAgentsConfig(env);
      return {
        notify: { configured: settings.chatId !== null, enabled: settings.enabled },
        health: { lastRunAt: await readLastHealthRun(env), failing, deadKeys },
        agents: { count: agents.length }
      };
    } catch {
      return {
        notify: { configured: false, enabled: false },
        health: { lastRunAt: null, failing: [], deadKeys: [] },
        agents: { count: DEFAULT_AGENTS.length }
      };
    }
  }

  // ---- routing ------------------------------------------------------------

  async function handle(request, env, url) {
    const path = url.pathname.length > 1
      ? url.pathname.replace(/\/+$/, "") : url.pathname;
    const method = request.method;
    const analysisJobMatch = path.match(/^\/api\/analysis\/jobs\/([^/]+)$/);
    const known =
      path === "/api/analysis/jobs" || analysisJobMatch ||
      path === "/api/notify/settings" || path === "/api/notify/test" ||
      path === "/api/notify/discover" ||
      path === "/api/backup/export" || path === "/api/backup/import" ||
      path === "/api/agents/config" ||
      path === "/api/providers/health" || path === "/api/providers/health/run";
    if (!known) return null;

    try {
      if (path === "/api/analysis/jobs" && method === "GET") {
        return json({ jobs: await listAnalysisJobs(env) });
      }
      if (path === "/api/analysis/jobs" && method === "POST") {
        const body = await readBody(request);
        const fileId = body.file_id ?? body.fileId;
        if (typeof fileId !== "string" || !fileId) {
          throw httpError("Provide file_id for a stored dataset file.");
        }
        let fileRecord;
        try {
          fileRecord = await deps.getDatasetRecord(env, fileId);
        } catch (error) {
          throw httpError(
            redactSecrets(error?.message || "Dataset file was not found.").slice(0, 300),
            /not found/i.test(String(error?.message || "")) ? 404 : 400
          );
        }
        if (!fileRecord) throw httpError("Dataset file was not found.", 404);
        const job = await deps.createAnalysisJob(env, {
          mode: body.mode, sql: body.sql, limit: body.limit
        }, fileRecord);
        await activity(env, {
          kind: "analysis",
          title: "Analysis job queued: " + (job?.filename || fileRecord.filename || "dataset"),
          detail: (job?.mode || body.mode || "inspect") + " mode",
          ok: true
        });
        return json({ job }, 201);
      }
      if (analysisJobMatch && method === "GET") {
        let job = null;
        try {
          job = await deps.getAnalysisJob(env, decodeURIComponent(analysisJobMatch[1]));
        } catch {
          job = null; // malformed id and missing job look the same from outside
        }
        if (!job) return json({ error: "Analysis job not found." }, 404);
        return json({ job });
      }

      if (path === "/api/notify/settings" && method === "GET") {
        return json(await notifySettingsView(env));
      }
      if (path === "/api/notify/settings" && method === "POST") {
        const body = await readBody(request);
        const chatId = String(body.chatId ?? "").trim();
        if (!CHAT_ID_RE.test(chatId)) {
          throw httpError("chatId must be a numeric Telegram chat ID (5–20 digits, optional leading minus).");
        }
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          throw httpError("enabled must be true or false.");
        }
        await env.VAULT.put(NOTIFY_KEY, JSON.stringify({
          chatId,
          enabled: body.enabled === undefined ? true : body.enabled,
          updatedAt: new Date().toISOString()
        }));
        return json(await notifySettingsView(env));
      }
      if (path === "/api/notify/test" && method === "POST") {
        const settings = await readNotifySettings(env);
        if (!settings.chatId) {
          return json({
            error: "Notifications are not set up yet. Save a Telegram chat ID first, then send a test.",
            plain: {
              headline: "Not set up",
              detail: "No Telegram chat ID is saved for notifications.",
              fix: "Message the bot once, tap Discover, pick your chat, save, then test again."
            }
          }, 400);
        }
        try {
          await deps.sendTelegramText(
            env, settings.chatId,
            "Agent Hub test notification — if you can read this, notifications work."
          );
        } catch (error) {
          return json({
            error: "Test notification failed: " +
              redactSecrets(error?.message || error).slice(0, 300),
            plain: plainFor("Telegram", error)
          }, 502);
        }
        return json({ ok: true, sent: true, chatIdMasked: "••••" + settings.chatId.slice(-4) });
      }
      if (path === "/api/notify/discover" && method === "POST") {
        let result;
        try {
          result = await deps.findTelegramPrivateChats(env);
        } catch (error) {
          return json({
            error: redactSecrets(error?.message || "Could not discover Telegram chats.").slice(0, 300),
            plain: plainFor("Telegram", error)
          }, 502);
        }
        const chats = (Array.isArray(result?.chats) ? result.chats : [])
          .filter(chat => chat && CHAT_ID_RE.test(String(chat.id ?? "")))
          .slice(0, 20)
          .map(chat => ({
            id: String(chat.id),
            firstName: chat.firstName ? String(chat.firstName).slice(0, 80) : null,
            username: chat.username ? String(chat.username).slice(0, 80) : null
          }));
        return json({ chats });
      }

      if (path === "/api/backup/export" && method === "GET") {
        return json(await exportBackup(env));
      }
      if (path === "/api/backup/import" && method === "POST") {
        const body = await readBody(request, 1000000);
        const backup = body.backup !== undefined ? body.backup : body;
        return json(await importBackup(env, backup));
      }

      if (path === "/api/agents/config" && method === "GET") {
        return json({ agents: await readAgentsConfig(env), providers: providerIds() });
      }
      if (path === "/api/agents/config" && method === "PUT") {
        const body = await readBody(request);
        const agents = validateAgents(body);
        await env.VAULT.put(AGENTS_KEY, JSON.stringify({
          agents, updatedAt: new Date().toISOString()
        }));
        return json({ agents, providers: providerIds() });
      }

      if (path === "/api/providers/health" && method === "GET") {
        return json(await healthView(env));
      }
      if (path === "/api/providers/health/run" && method === "POST") {
        return json(await runProviderHealth(env, { force: true }));
      }

      return json({ error: "Method not allowed." }, 405);
    } catch (error) {
      return fail(error);
    }
  }

  return { handle, runProviderHealth, notify, overviewExtras };
}
