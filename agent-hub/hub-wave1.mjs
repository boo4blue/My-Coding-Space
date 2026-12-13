// Agent Hub Wave 1 (v1.11.0): chat, agent teams, long-term memory,
// model compare, smart auto-router, fallback chain with attempt log.
//
// Wiring (main worker, AFTER hub auth, same slot as hub-extras):
//   const wave1 = createHubWave1({ json, PROVIDERS, getProvider,
//     getDefaultModel, callProvider, recordActivity, plainError,
//     DEFAULT_AGENTS });
//   const res = await wave1.handle(request, env, url);
//   if (res) return res;               // null => not a wave1 route
//   // memory injection elsewhere: await wave1.memoryPrompt(env)
//   // routed call elsewhere:      await wave1.callRouted(env, {...})
//
// KV keys owned here: chat:conv:<id>, memory:fact:<id>, memory:trash,
// teams:run:<id>, compare:run:<id>, compare:tally, router:log:<ts>:<id>.
// Read-only here: provider:<id> (presence only), provider:last_test:<id>,
// provider:health:<id>, agents:config. No secret value is ever returned;
// provider errors are redacted before storage or display.

const CHAT_PREFIX = "chat:conv:";
const MEMORY_PREFIX = "memory:fact:";
const MEMORY_TRASH_KEY = "memory:trash";
const MEMORY_KEY = "memory:facts"; // single-key source of truth (KV list() lags writes)
const CHAT_INDEX_KEY = "chat:index";
const TEAMS_INDEX_KEY = "teams:index";
const COMPARE_INDEX_KEY = "compare:index";
const TEAMS_PREFIX = "teams:run:";
const COMPARE_PREFIX = "compare:run:";
const COMPARE_TALLY_KEY = "compare:tally";
const ROUTER_LOG_PREFIX = "router:log:";
const MAX_FACTS = 100;
const MAX_FACT_CHARS = 500;
const MAX_COMPARE_PROVIDERS = 4;
const UUID_RE = /^[a-f0-9-]{36}$/i;

// Task-type affinity bonus per provider (free-tier strengths, 0-18).
export const TASK_AFFINITY = Object.freeze({
  code: { groq: 16, cerebras: 14, nvidia: 12, gemini: 12, mistral: 10, openrouter: 8, "workers-ai": 4, pollinations: 4, cohere: 2 },
  reasoning: { gemini: 16, groq: 12, mistral: 10, nvidia: 10, openrouter: 8, cohere: 6, pollinations: 4, "workers-ai": 2, cerebras: 2 },
  writing: { cohere: 16, gemini: 12, mistral: 10, openrouter: 8, groq: 6, "workers-ai": 6, pollinations: 6, nvidia: 4, cerebras: 2 },
  research: { gemini: 16, cohere: 10, groq: 8, openrouter: 8, mistral: 8, nvidia: 6, "workers-ai": 4, pollinations: 4, cerebras: 2 },
  chat: { groq: 14, cerebras: 12, cohere: 12, "workers-ai": 10, gemini: 10, mistral: 8, pollinations: 8, openrouter: 6, nvidia: 0 },
  general: { gemini: 10, groq: 10, cohere: 8, mistral: 8, "workers-ai": 8, cerebras: 6, openrouter: 6, pollinations: 6, nvidia: 4 }
});

export function classifyTask(text) {
  const t = String(text || "").toLowerCase();
  if (/\b(code|coding|function|bug|debug|python|javascript|typescript|java|rust|sql|regex|script|program|compile|stack trace|api endpoint|refactor)\b/.test(t)) return "code";
  if (/\b(calculate|math|equation|prove|logic|probability|statistics|how many|why does|explain why|analyze|analyse|compare|trade-?off|plan|strategy|decide)\b/.test(t)) return "reasoning";
  if (/\b(write|draft|essay|story|poem|email|letter|rewrite|headline|caption|blog|speech)\b/.test(t)) return "writing";
  if (/\b(research|find out|look up|sources?|evidence|facts? about|history of|what happened|news)\b/.test(t)) return "research";
  if (t.length <= 240 && /\b(hi|hello|hey|thanks|thank you|how are you|chat|talk)\b/.test(t)) return "chat";
  return "general";
}

// candidates: [{id,label,configured,state,latencyMs,failuresInRow}]
// state: working|slow|failing|dead-key|untested|not-connected
export function rankProviders(candidates, taskType = "general") {
  const affinity = TASK_AFFINITY[taskType] || TASK_AFFINITY.general;
  const ranked = (candidates || []).map(c => {
    const why = [];
    if (!c.configured) {
      return { ...c, score: -999, eligible: false, why: ["needs an API key"] };
    }
    let score = 100;
    if (c.state === "working") { score += 10; why.push("healthy on last check"); }
    else if (c.state === "slow") { score -= 10; why.push("healthy but slow last check"); }
    else if (c.state === "failing") { score -= 60; why.push("failing its health checks"); }
    else if (c.state === "dead-key") { score -= 80; why.push("key looks dead"); }
    else { score -= 5; why.push("not health-checked yet"); }
    const fails = Math.min(5, Math.max(0, Number(c.failuresInRow) || 0));
    if (fails) { score -= fails * 8; why.push(fails + " failure" + (fails > 1 ? "s" : "") + " in a row"); }
    if (typeof c.latencyMs === "number" && c.latencyMs >= 0) {
      if (c.latencyMs < 800) { score += 8; why.push("fast last reply (" + c.latencyMs + " ms)"); }
      else {
        score -= Math.min(30, Math.round(c.latencyMs / 500));
        why.push("last reply " + (c.latencyMs >= 1000 ? (c.latencyMs / 1000).toFixed(1) + "s" : c.latencyMs + " ms"));
      }
    }
    const bonus = affinity[c.id] || 0;
    if (bonus >= 12) { score += bonus; why.push("strong at " + taskType + " tasks"); }
    else if (bonus > 0) score += bonus;
    return { ...c, score, eligible: true, why };
  });
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

export function routerReason(ranked, taskType) {
  const top = ranked.find(r => r.eligible);
  if (!top) return "No configured provider is available.";
  const label = top.label || top.id;
  return "Picked " + label + " for this " + taskType + " task: " +
    (top.why.length ? top.why.join(", ") : "best overall score") + ".";
}

function isRetryable(error) {
  if (error?.nonRetryable === true) return false;
  const status = Number(error?.status || 0);
  if (status === 413) return false; // prompt too large: every provider fails the same way
  return true; // 429/5xx/auth/network/timeout/empty: the next provider may work
}

export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [redacted]")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}/g, "[redacted]");
}

// Runs operation(providerId) down the chain. Returns
// {provider, result, attempts:[{provider,ok,latencyMs,error?}]}.
// On total failure throws the last error with .attempts attached.
export async function runFallbackChain(order, operation) {
  const attempts = [];
  let lastError = null;
  for (const provider of order) {
    const start = Date.now();
    try {
      const result = await operation(provider);
      attempts.push({ provider, ok: true, latencyMs: Date.now() - start });
      return { provider, result, attempts };
    } catch (error) {
      lastError = error;
      attempts.push({
        provider, ok: false, latencyMs: Date.now() - start,
        error: redactSecrets(error?.message || "Provider failed.").slice(0, 300)
      });
      if (!isRetryable(error)) break;
    }
  }
  const finalError = lastError || new Error("No configured providers are available.");
  finalError.attempts = attempts;
  throw finalError;
}

export function memoryBlock(facts) {
  const lines = (facts || [])
    .map(f => String(f?.text || "").trim())
    .filter(Boolean);
  if (!lines.length) return "";
  let block = "\n\nLong-term memory (facts the user saved in the hub; use them when relevant, do not recite them unprompted):\n" +
    lines.map(t => "- " + t).join("\n");
  if (block.length > 3200) block = block.slice(0, 3200) + "\n- (more saved facts trimmed for length)";
  return block;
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

export function createHubWave1(deps) {
  if (!deps || typeof deps.json !== "function") throw new Error("createHubWave1 requires deps.json.");
  const json = deps.json;
  const providers = deps.PROVIDERS || [];
  const defaultAgents = deps.DEFAULT_AGENTS || [];

  async function listValues(env, prefix, limit = 200) {
    const listed = await env.VAULT.list({ prefix, limit });
    const values = [];
    for (const key of listed.keys || []) {
      const parsed = parseJson(await env.VAULT.get(key.name));
      if (parsed && typeof parsed === "object") values.push(parsed);
    }
    return values;
  }

  async function readAgents(env) {
    const stored = new Map();
    const parsed = parseJson(await env.VAULT.get("agents:config"));
    if (Array.isArray(parsed?.agents)) {
      for (const a of parsed.agents) {
        if (a && typeof a.role === "string" && typeof a.instruction === "string") stored.set(a.role, a);
      }
    }
    return defaultAgents.map(fallback => {
      const saved = stored.get(fallback.role);
      return saved
        ? { role: fallback.role, instruction: saved.instruction, provider: saved.provider || "auto", tools: saved.tools || [] }
        : { role: fallback.role, instruction: fallback.instruction, provider: fallback.provider, tools: [...(fallback.tools || [])] };
    });
  }

  // ---- memory -------------------------------------------------------------
  async function listFacts(env) {
    let facts = parseJson(await env.VAULT.get(MEMORY_KEY));
    if (!Array.isArray(facts)) {
      // Legacy per-fact keys (pre-index): read once and migrate.
      facts = await listValues(env, MEMORY_PREFIX, MAX_FACTS + 20);
      facts = facts.filter(f => typeof f.id === "string" && typeof f.text === "string");
      if (facts.length) await writeFacts(env, facts);
    }
    facts = facts.filter(f => f && typeof f.id === "string" && typeof f.text === "string");
    facts.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return facts;
  }

  async function writeFacts(env, facts) {
    await env.VAULT.put(MEMORY_KEY, JSON.stringify(facts.slice(0, MAX_FACTS)));
  }

  async function readIndex(env, key) {
    const parsed = parseJson(await env.VAULT.get(key));
    return Array.isArray(parsed) ? parsed : null;
  }

  async function upsertIndex(env, key, entry, cap) {
    const index = (await readIndex(env, key)) || [];
    const next = [entry, ...index.filter(e => e && e.id !== entry.id)].slice(0, cap);
    await env.VAULT.put(key, JSON.stringify(next));
    return next;
  }

  async function memoryPrompt(env) {
    try { return memoryBlock(await listFacts(env)); } catch { return ""; }
  }

  // ---- router ---------------------------------------------------------------
  async function providerCandidates(env) {
    const candidates = [];
    for (const p of providers) {
      const [saved, lastRaw, healthRaw] = await Promise.all([
        p.requiresKey ? env.VAULT.get("provider:" + p.id) : Promise.resolve("binding"),
        env.VAULT.get("provider:last_test:" + p.id),
        env.VAULT.get("provider:health:" + p.id)
      ]);
      const configured = Boolean(saved);
      const lastTest = parseJson(lastRaw);
      const history = parseJson(healthRaw);
      const entries = Array.isArray(history) ? history.filter(e => e && typeof e === "object") : [];
      let failuresInRow = 0;
      for (let i = entries.length - 1; i >= 0 && !entries[i].ok; i--) failuresInRow++;
      const lastEntry = entries[entries.length - 1] || null;
      let state;
      if (!configured) state = "not-connected";
      else if (lastEntry) {
        const lastTwo = entries.slice(-2);
        const deadKey = lastTwo.length === 2 && lastTwo.every(e => !e.ok &&
          ["Key invalid", "Key rejected", "No key saved"].includes(e.error?.headline));
        state = deadKey ? "dead-key" : !lastEntry.ok ? "failing"
          : (typeof lastEntry.latencyMs === "number" && lastEntry.latencyMs > 10000) ? "slow" : "working";
      } else if (lastTest) {
        state = lastTest.ok
          ? (lastTest.latencyMs !== null && lastTest.latencyMs > 10000 ? "slow" : "working")
          : "failing";
      } else state = "untested";
      const latencyMs = typeof lastEntry?.latencyMs === "number" ? lastEntry.latencyMs
        : typeof lastTest?.latencyMs === "number" ? lastTest.latencyMs : null;
      candidates.push({ id: p.id, label: p.label, model: p.defaultModel, configured, state, latencyMs, failuresInRow });
    }
    return candidates;
  }

  async function logRouter(env, entry) {
    try {
      const key = ROUTER_LOG_PREFIX + String(Date.now()).padStart(15, "0") + ":" + crypto.randomUUID();
      await env.VAULT.put(key, JSON.stringify({ at: new Date().toISOString(), ...entry }), { expirationTtl: 604800 });
    } catch { /* the log must never break the call it describes */ }
  }

  // provider: "auto" (router picks) or a provider id (manual override).
  // fallback: when true, a failed provider retries down the ranked chain.
  async function callRouted(env, opts) {
    const taskType = opts.taskType || classifyTask(opts.taskText || "");
    const candidates = await providerCandidates(env);
    const ranked = rankProviders(candidates, taskType);
    const eligible = ranked.filter(r => r.eligible).map(r => r.id);
    const manual = opts.provider && opts.provider !== "auto" ? opts.provider : null;
    let order;
    let chosen;
    let reason;
    if (manual) {
      chosen = manual;
      order = [manual, ...eligible.filter(id => id !== manual)];
      const label = deps.getProvider(manual)?.label || manual;
      reason = "Manual override: you picked " + label + "." +
        (opts.fallback === false ? " Fallback is off, so only this provider runs."
          : " If it fails, the hub retries the next provider in the chain.");
    } else {
      chosen = eligible[0] || null;
      order = eligible;
      reason = routerReason(ranked, taskType);
    }
    if (!opts.fallback) order = order.slice(0, 1);
    if (!order.length) {
      const error = new Error("No configured providers are available. Connect a provider key in Providers, or use Workers AI.");
      error.attempts = [];
      throw error;
    }
    const router = {
      mode: manual ? "manual" : "auto", taskType, chosen, reason,
      chain: order,
      ranked: ranked.map(r => ({ id: r.id, label: r.label, score: r.score, state: r.state, configured: r.configured, latencyMs: r.latencyMs, why: r.why }))
    };
    const start = Date.now();
    try {
      const executed = await runFallbackChain(order, id =>
        deps.callProvider(env, id, opts.messages, { maxTokens: opts.maxTokens || 900 }));
      const latencyMs = Date.now() - start;
      await logRouter(env, {
        kind: opts.kind || "call", taskType, mode: router.mode, chosen,
        used: executed.provider, reason, attempts: executed.attempts, ok: true
      });
      return {
        provider: executed.provider,
        model: deps.getDefaultModel(executed.provider),
        result: executed.result, latencyMs,
        attempts: executed.attempts, router
      };
    } catch (error) {
      await logRouter(env, {
        kind: opts.kind || "call", taskType, mode: router.mode, chosen,
        used: null, reason, attempts: error.attempts || [], ok: false,
        error: redactSecrets(error?.message || "All providers failed.").slice(0, 300)
      });
      error.router = router;
      throw error;
    }
  }

  async function routerPreview(env, taskText, provider) {
    const taskType = classifyTask(taskText || "");
    const ranked = rankProviders(await providerCandidates(env), taskType);
    const eligible = ranked.filter(r => r.eligible).map(r => r.id);
    const manual = provider && provider !== "auto" ? provider : null;
    return {
      taskType,
      mode: manual ? "manual" : "auto",
      chosen: manual || eligible[0] || null,
      chain: manual ? [manual, ...eligible.filter(id => id !== manual)] : eligible,
      reason: manual
        ? "Manual override: you picked " + (deps.getProvider(manual)?.label || manual) + "."
        : routerReason(ranked, taskType),
      ranked: ranked.map(r => ({ id: r.id, label: r.label, score: r.score, state: r.state, configured: r.configured, latencyMs: r.latencyMs, why: r.why }))
    };
  }

  // ---- shared request helpers ----------------------------------------------
  async function readBody(request) {
    const len = Number(request.headers.get("content-length") || 0);
    if (len > 32768) throw httpError("Request too large.", 413);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw httpError("Send a JSON body.");
    return body;
  }

  function validProviderChoice(value) {
    const provider = String(value || "auto");
    if (provider !== "auto" && !deps.getProvider(provider)) throw httpError("Unsupported provider.");
    return provider;
  }

  function activity(env, event) {
    if (typeof deps.recordActivity === "function") {
      return deps.recordActivity(env, event).catch(() => {});
    }
    return Promise.resolve();
  }

  // ---- chat ------------------------------------------------------------------
  function convSummary(conv) {
    return {
      id: conv.id, title: conv.title, provider: conv.provider, agent: conv.agent,
      createdAt: conv.createdAt, updatedAt: conv.updatedAt,
      messageCount: (conv.messages || []).length
    };
  }

  async function handleChat(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    if (path === "/api/chat/conversations" && method === "GET") {
      let index = await readIndex(env, CHAT_INDEX_KEY);
      if (!index) {
        const convs = await listValues(env, CHAT_PREFIX, 100);
        convs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        index = convs.slice(0, 50).map(convSummary);
        if (index.length) await env.VAULT.put(CHAT_INDEX_KEY, JSON.stringify(index));
      }
      return json({ conversations: index });
    }
    const convMatch = path.match(/^\/api\/chat\/conversations\/([a-f0-9-]{36})$/i);
    if (convMatch && method === "GET") {
      const conv = parseJson(await env.VAULT.get(CHAT_PREFIX + convMatch[1]));
      if (!conv) return json({ error: "Conversation not found." }, 404);
      return json({ conversation: conv });
    }
    if (convMatch && method === "DELETE") {
      await env.VAULT.delete(CHAT_PREFIX + convMatch[1]);
      const index = (await readIndex(env, CHAT_INDEX_KEY)) || [];
      await env.VAULT.put(CHAT_INDEX_KEY, JSON.stringify(index.filter(e => e.id !== convMatch[1])));
      return json({ deleted: true, id: convMatch[1] });
    }
    if (path === "/api/chat" && method === "POST") {
      const body = await readBody(request);
      const message = String(body.message || "").trim();
      if (!message || message.length > 8000) throw httpError("Write a message between 1 and 8,000 characters.");
      const provider = validProviderChoice(body.provider);
      const agents = await readAgents(env);
      const agentName = String(body.agent || "General");
      const agent = agents.find(a => a.role === agentName) || null;
      if (agentName !== "General" && !agent) throw httpError("Unknown agent.");
      let conv = null;
      if (body.conversationId) {
        if (!UUID_RE.test(String(body.conversationId))) throw httpError("Bad conversation id.");
        conv = parseJson(await env.VAULT.get(CHAT_PREFIX + body.conversationId));
        if (!conv) return json({ error: "Conversation not found." }, 404);
      }
      const now = new Date().toISOString();
      if (!conv) {
        conv = {
          id: crypto.randomUUID(),
          title: message.slice(0, 60),
          provider, agent: agentName,
          createdAt: now, updatedAt: now, messages: []
        };
      }
      conv.provider = provider;
      conv.agent = agentName;
      const system = (agent
        ? "You are the " + agent.role + " specialist agent in Blaze's private AI hub. " + agent.instruction
        : "You are a helpful AI assistant inside Blaze's private AI hub. Be direct, factual and concise. Never claim to have used tools, browsed, or verified facts you were not given.")
        + await memoryPrompt(env);
      const history = (conv.messages || []).slice(-16)
        .map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content).slice(0, 4000) }));
      const messages = [{ role: "system", content: system }, ...history, { role: "user", content: message }];
      let executed;
      try {
        executed = await callRouted(env, {
          provider, taskText: message, messages, maxTokens: 800,
          fallback: body.fallback !== false, kind: "chat"
        });
      } catch (error) {
        return json({
          error: redactSecrets(error?.message || "Chat failed.").slice(0, 400),
          attempts: error.attempts || [], router: error.router || null
        }, 502);
      }
      const userMsg = { role: "user", content: message, at: now };
      const reply = {
        role: "assistant", content: String(executed.result).slice(0, 12000),
        at: new Date().toISOString(), provider: executed.provider, model: executed.model,
        latencyMs: executed.latencyMs, attempts: executed.attempts,
        router: { mode: executed.router.mode, chosen: executed.router.chosen, reason: executed.router.reason, taskType: executed.router.taskType }
      };
      conv.messages = [...(conv.messages || []), userMsg, reply].slice(-120);
      conv.updatedAt = reply.at;
      if (!conv.title) conv.title = message.slice(0, 60);
      await env.VAULT.put(CHAT_PREFIX + conv.id, JSON.stringify(conv));
      await upsertIndex(env, CHAT_INDEX_KEY, convSummary(conv), 50);
      const fellBack = executed.attempts.length > 1;
      await activity(env, {
        kind: "chat",
        title: "Chat reply via " + (deps.getProvider(executed.provider)?.label || executed.provider),
        detail: executed.model + " · " + executed.latencyMs + " ms" +
          (fellBack ? " · fallback after " + (executed.attempts.length - 1) + " failed attempt(s)" : ""),
        ok: true
      });
      return json({ conversation: conv, reply, router: executed.router, attempts: executed.attempts });
    }
    return null;
  }

  // ---- agent teams -------------------------------------------------------------
  const ROLE_TASK = { Coordinator: "reasoning", Researcher: "research", Coder: "code", Reviewer: "reasoning", Verifier: "reasoning" };

  function teamSummary(run) {
    return {
      id: run.id, task: run.task, steps: run.steps, provider: run.provider,
      status: run.status, createdAt: run.createdAt, finishedAt: run.finishedAt || null,
      error: run.error || null,
      outputs: (run.outputs || []).map(o => ({ agent: o.agent, provider: o.provider, latencyMs: o.latencyMs, output: String(o.output || "").slice(0, 600) }))
    };
  }

  async function handleTeams(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    if (path === "/api/teams/runs" && method === "GET") {
      let index = await readIndex(env, TEAMS_INDEX_KEY);
      if (!index) {
        const runs = await listValues(env, TEAMS_PREFIX, 100);
        runs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        index = runs.slice(0, 20).map(teamSummary);
        if (index.length) await env.VAULT.put(TEAMS_INDEX_KEY, JSON.stringify(index));
      }
      return json({ runs: index });
    }
    if (path === "/api/teams/run" && method === "POST") {
      const body = await readBody(request);
      const task = String(body.task || "").trim();
      if (!task || task.length > 8000) throw httpError("Describe the task (1–8,000 characters).");
      const provider = validProviderChoice(body.provider);
      const agents = await readAgents(env);
      const steps = Array.isArray(body.steps) ? body.steps.map(String) : [];
      if (steps.length < 2 || steps.length > 5) throw httpError("Pick a pipeline of 2 to 5 agents.");
      if (new Set(steps).size !== steps.length) throw httpError("Each agent can appear once in a pipeline.");
      const stepAgents = steps.map(role => agents.find(a => a.role === role));
      if (stepAgents.some(a => !a)) throw httpError("Unknown agent in pipeline.");
      const memory = await memoryPrompt(env);
      const run = {
        id: crypto.randomUUID(), task: task.slice(0, 2000), steps, provider,
        status: "running", createdAt: new Date().toISOString(), outputs: [], error: null
      };
      for (const agent of stepAgents) {
        const prior = run.outputs.length
          ? "\n\nPrior step outputs:\n" + run.outputs.map(o => o.agent + " (" + o.provider + "): " + String(o.output).slice(0, 4000)).join("\n\n")
          : "";
        const system = "You are the " + agent.role + " step in a specialist pipeline inside Blaze's private AI hub. " +
          agent.instruction + " Build on the prior steps; do not repeat them wholesale. Never claim tools or verification you did not do." + memory;
        const stepProvider = provider !== "auto" ? provider
          : (agent.provider && agent.provider !== "auto" && deps.getProvider(agent.provider) ? agent.provider : "auto");
        try {
          const executed = await callRouted(env, {
            provider: stepProvider, taskText: task, taskType: ROLE_TASK[agent.role] || "general",
            messages: [{ role: "system", content: system }, { role: "user", content: task + prior }],
            maxTokens: 700, fallback: body.fallback !== false, kind: "team:" + agent.role
          });
          run.outputs.push({
            agent: agent.role, provider: executed.provider, model: executed.model,
            latencyMs: executed.latencyMs, attempts: executed.attempts,
            routerReason: executed.router.reason,
            output: String(executed.result).slice(0, 12000)
          });
        } catch (error) {
          run.status = "failed";
          run.error = agent.role + " step failed: " + redactSecrets(error?.message || "provider error").slice(0, 300);
          run.failedStep = { agent: agent.role, attempts: error.attempts || [] };
          break;
        }
      }
      if (run.status === "running") run.status = "completed";
      run.finishedAt = new Date().toISOString();
      await env.VAULT.put(TEAMS_PREFIX + run.id, JSON.stringify(run), { expirationTtl: 2592000 });
      await upsertIndex(env, TEAMS_INDEX_KEY, teamSummary(run), 20);
      await activity(env, {
        kind: "agents",
        title: "Agent pipeline " + run.status + ": " + steps.join(" → "),
        detail: run.error || run.outputs.map(o => o.agent + " via " + o.provider).join(" · "),
        ok: run.status === "completed"
      });
      return json({ run });
    }
    return null;
  }

  // ---- memory endpoints ----------------------------------------------------------
  async function handleMemory(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    if (path === "/api/memory" && method === "GET") {
      return json({ facts: await listFacts(env), max: MAX_FACTS });
    }
    if (path === "/api/memory" && method === "POST") {
      const body = await readBody(request);
      const text = String(body.text || "").trim();
      if (!text || text.length > MAX_FACT_CHARS) throw httpError("Write a fact between 1 and " + MAX_FACT_CHARS + " characters.");
      const facts = await listFacts(env);
      if (facts.length >= MAX_FACTS) throw httpError("Memory is full (" + MAX_FACTS + " facts). Delete one first.", 409);
      if (facts.some(f => f.text.toLowerCase() === text.toLowerCase())) throw httpError("That fact is already saved.", 409);
      const now = new Date().toISOString();
      const fact = { id: crypto.randomUUID(), text, createdAt: now, updatedAt: now, source: String(body.source || "manual").slice(0, 40) };
      await writeFacts(env, [...facts, fact]);
      return json({ fact }, 201);
    }
    if (path === "/api/memory/clear" && method === "POST") {
      const facts = await listFacts(env);
      if (facts.length) {
        await env.VAULT.put(MEMORY_TRASH_KEY, JSON.stringify({ at: new Date().toISOString(), facts }), { expirationTtl: 86400 });
        await writeFacts(env, []);
      }
      await activity(env, { kind: "memory", title: "Long-term memory cleared", detail: facts.length + " fact(s) moved to trash for Undo", ok: true });
      return json({ cleared: facts.length, undoAvailable: facts.length > 0 });
    }
    if (path === "/api/memory/restore" && method === "POST") {
      const trash = parseJson(await env.VAULT.get(MEMORY_TRASH_KEY));
      const trashed = Array.isArray(trash?.facts) ? trash.facts : [];
      const current = await listFacts(env);
      const merged = [...current];
      let restored = 0;
      for (const fact of trashed) {
        if (fact && UUID_RE.test(String(fact.id)) && typeof fact.text === "string" &&
            !merged.some(f => f.id === fact.id)) {
          merged.push(fact);
          restored++;
        }
      }
      if (restored) await writeFacts(env, merged);
      await env.VAULT.delete(MEMORY_TRASH_KEY);
      return json({ restored, facts: await listFacts(env) });
    }
    const factMatch = path.match(/^\/api\/memory\/([a-f0-9-]{36})$/i);
    if (factMatch && method === "PATCH") {
      const body = await readBody(request);
      const text = String(body.text || "").trim();
      if (!text || text.length > MAX_FACT_CHARS) throw httpError("Write a fact between 1 and " + MAX_FACT_CHARS + " characters.");
      const facts = await listFacts(env);
      const fact = facts.find(f => f.id === factMatch[1]);
      if (!fact) return json({ error: "Fact not found." }, 404);
      fact.text = text;
      fact.updatedAt = new Date().toISOString();
      await writeFacts(env, facts);
      return json({ fact });
    }
    if (factMatch && method === "DELETE") {
      const facts = await listFacts(env);
      await writeFacts(env, facts.filter(f => f.id !== factMatch[1]));
      return json({ deleted: true, id: factMatch[1] });
    }
    return null;
  }

  // ---- model compare ---------------------------------------------------------------
  async function handleCompare(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    if (path === "/api/compare/tally" && method === "GET") {
      return json({ tally: parseJson(await env.VAULT.get(COMPARE_TALLY_KEY)) || {} });
    }
    if (path === "/api/compare/runs" && method === "GET") {
      let index = await readIndex(env, COMPARE_INDEX_KEY);
      if (!index) {
        const runs = await listValues(env, COMPARE_PREFIX, 100);
        runs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        index = runs.slice(0, 10);
        if (index.length) await env.VAULT.put(COMPARE_INDEX_KEY, JSON.stringify(index));
      }
      return json({ runs: index, tally: parseJson(await env.VAULT.get(COMPARE_TALLY_KEY)) || {} });
    }
    if (path === "/api/compare" && method === "POST") {
      const body = await readBody(request);
      const prompt = String(body.prompt || "").trim();
      if (!prompt || prompt.length > 4000) throw httpError("Write a prompt between 1 and 4,000 characters.");
      const ids = [...new Set((Array.isArray(body.providers) ? body.providers : []).map(String))];
      if (ids.length < 2 || ids.length > MAX_COMPARE_PROVIDERS) {
        throw httpError("Pick 2 to " + MAX_COMPARE_PROVIDERS + " providers to compare (cap protects free quotas).");
      }
      if (ids.some(id => !deps.getProvider(id))) throw httpError("Unknown provider in compare list.");
      const candidates = await providerCandidates(env);
      const byId = new Map(candidates.map(c => [c.id, c]));
      const memory = await memoryPrompt(env);
      const messages = [
        { role: "system", content: "Answer the user's prompt directly and concisely." + memory },
        { role: "user", content: prompt }
      ];
      const results = await Promise.all(ids.map(async id => {
        const provider = deps.getProvider(id);
        const base = { provider: id, label: provider.label, model: provider.defaultModel };
        if (!byId.get(id)?.configured) {
          return { ...base, ok: false, latencyMs: null, output: null, error: "No key saved — connect it in Providers first." };
        }
        const start = Date.now();
        try {
          const output = await deps.callProvider(env, id, messages, { maxTokens: 500 });
          return { ...base, ok: true, latencyMs: Date.now() - start, output: String(output).slice(0, 8000), error: null };
        } catch (error) {
          const plain = typeof deps.plainError === "function" ? deps.plainError(provider.label, error) : null;
          return {
            ...base, ok: false, latencyMs: Date.now() - start, output: null,
            error: redactSecrets(plain ? plain.headline + ": " + plain.detail : (error?.message || "Provider failed.")).slice(0, 300)
          };
        }
      }));
      const run = {
        id: crypto.randomUUID(), prompt: prompt.slice(0, 2000),
        createdAt: new Date().toISOString(), results, winner: null
      };
      await env.VAULT.put(COMPARE_PREFIX + run.id, JSON.stringify(run), { expirationTtl: 2592000 });
      await upsertIndex(env, COMPARE_INDEX_KEY, run, 10);
      await activity(env, {
        kind: "compare",
        title: "Model compare: " + results.filter(r => r.ok).length + "/" + results.length + " answered",
        detail: results.map(r => r.provider + (r.ok ? " " + r.latencyMs + "ms" : " failed")).join(" · "),
        ok: results.some(r => r.ok)
      });
      return json({ run });
    }
    const voteMatch = path.match(/^\/api\/compare\/([a-f0-9-]{36})\/vote$/i);
    if (voteMatch && method === "POST") {
      const body = await readBody(request);
      const winner = String(body.provider || "");
      const run = parseJson(await env.VAULT.get(COMPARE_PREFIX + voteMatch[1]));
      if (!run) return json({ error: "Compare run not found." }, 404);
      const target = (run.results || []).find(r => r.provider === winner);
      if (!target) throw httpError("That provider was not in this compare run.");
      if (!target.ok) throw httpError("You can only vote for a provider that answered.");
      const tally = parseJson(await env.VAULT.get(COMPARE_TALLY_KEY)) || {};
      if (run.winner && run.winner !== winner) {
        tally[run.winner] = Math.max(0, (tally[run.winner] || 0) - 1);
      }
      if (run.winner !== winner) tally[winner] = (tally[winner] || 0) + 1;
      run.winner = winner;
      await env.VAULT.put(COMPARE_PREFIX + run.id, JSON.stringify(run), { expirationTtl: 2592000 });
      await upsertIndex(env, COMPARE_INDEX_KEY, run, 10);
      await env.VAULT.put(COMPARE_TALLY_KEY, JSON.stringify(tally));
      return json({ run, tally });
    }
    return null;
  }

  // ---- router endpoints ---------------------------------------------------------------
  async function handleRouter(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    if (path === "/api/router/status" && method === "GET") {
      return json(await routerPreview(env, url.searchParams.get("task") || "", "auto"));
    }
    if (path === "/api/router/preview" && method === "POST") {
      const body = await readBody(request);
      const provider = validProviderChoice(body.provider);
      return json(await routerPreview(env, String(body.task || "").slice(0, 4000), provider));
    }
    if (path === "/api/router/log" && method === "GET") {
      const entries = await listValues(env, ROUTER_LOG_PREFIX, 100);
      entries.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      return json({ log: entries.slice(0, 20) });
    }
    return null;
  }

  async function handle(request, env, url) {
    const path = url.pathname;
    try {
      if (path === "/api/chat" || path.startsWith("/api/chat/")) return await handleChat(request, env, url);
      if (path.startsWith("/api/teams/")) return await handleTeams(request, env, url);
      if (path === "/api/memory" || path.startsWith("/api/memory/")) return await handleMemory(request, env, url);
      if (path === "/api/compare" || path.startsWith("/api/compare/")) return await handleCompare(request, env, url);
      if (path.startsWith("/api/router/")) return await handleRouter(request, env, url);
    } catch (error) {
      return json({ error: redactSecrets(error?.message || "Request failed.").slice(0, 400) }, error?.status || 400);
    }
    return null;
  }

  return { handle, callRouted, memoryPrompt, routerPreview };
}
