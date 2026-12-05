import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY_BYTES = 48_000;
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 12;
const hits = new Map();
let requestsSinceCleanup = 0;

const json = (res, status, value) => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY"
  });
  res.end(JSON.stringify(value));
};

function tokenDigest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function requireAuth(req, res) {
  const expected = process.env.APP_ACCESS_TOKEN || "";
  if (expected.length < 32) {
    json(res, 503, { error: "API access is not configured. Set APP_ACCESS_TOKEN to a random secret of at least 32 characters in the hosting dashboard." });
    return false;
  }

  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) {
    json(res, 401, { error: "A valid Bearer token is required." });
    return false;
  }

  const suppliedDigest = tokenDigest(match[1].trim());
  const expectedDigest = tokenDigest(expected);
  if (!timingSafeEqual(suppliedDigest, expectedDigest)) {
    json(res, 401, { error: "A valid Bearer token is required." });
    return false;
  }
  return true;
}

function rateLimit(req, res) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const old = hits.get(ip) || [];
  const recent = old.filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
    json(res, 429, { error: "Request limit reached. Try again in one minute." });
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);

  requestsSinceCleanup += 1;
  if (requestsSinceCleanup >= 100 || hits.size > 2_000) {
    for (const [key, timestamps] of hits) {
      const active = timestamps.filter(t => now - t < WINDOW_MS);
      if (active.length) hits.set(key, active);
      else hits.delete(key);
    }
    requestsSinceCleanup = 0;
  }
  return true;
}

function providerStatus() {
  return [
    { id: "gemini", label: "Google Gemini", configured: Boolean(process.env.GEMINI_API_KEY), model: process.env.GEMINI_MODEL || "gemini-2.5-flash", privacy: "Free-tier prompts may be used by Google to improve products. Check current account terms." },
    { id: "groq", label: "Groq", configured: Boolean(process.env.GROQ_API_KEY), model: process.env.GROQ_MODEL || "openai/gpt-oss-120b", privacy: "Review Groq's current data controls and account settings." },
    { id: "openrouter", label: "OpenRouter", configured: Boolean(process.env.OPENROUTER_API_KEY), model: process.env.OPENROUTER_MODEL || "openrouter/free", privacy: "Data handling depends on the routed upstream provider and model." },
    { id: "cloudflare", label: "Cloudflare Workers AI", configured: Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN), model: process.env.CLOUDFLARE_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", privacy: "Check the selected model and account's current data terms." }
  ];
}

async function providerFetch(url, options) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
}

async function callOpenAICompatible(baseUrl, apiKey, model, messages, extraHeaders = {}) {
  const response = await providerFetch(baseUrl + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...extraHeaders },
    body: JSON.stringify({ model, messages, temperature: 0.2 })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Provider returned HTTP ${response.status}`);
  return data?.choices?.[0]?.message?.content || "";
}

async function callProvider(id, messages) {
  if (id === "gemini") {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error("Gemini API key is not configured.");
    const prompt = messages.map(m => `${m.role.toUpperCase()}: ${m.content}`).join("\n\n");
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const r = await providerFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d?.error?.message || `Gemini returned HTTP ${r.status}`);
    return d?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
  }

  if (id === "groq") {
    if (!process.env.GROQ_API_KEY) throw new Error("Groq API key is not configured.");
    return callOpenAICompatible("https://api.groq.com/openai/v1", process.env.GROQ_API_KEY, process.env.GROQ_MODEL || "openai/gpt-oss-120b", messages);
  }

  if (id === "openrouter") {
    if (!process.env.OPENROUTER_API_KEY) throw new Error("OpenRouter API key is not configured.");
    return callOpenAICompatible("https://openrouter.ai/api/v1", process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_MODEL || "openrouter/free", messages, {
      "HTTP-Referer": process.env.PUBLIC_APP_URL || "https://railway.app",
      "X-Title": "Private Free AI Agent Hub"
    });
  }

  if (id === "cloudflare") {
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    const key = process.env.CLOUDFLARE_API_TOKEN;
    if (!account || !key) throw new Error("Cloudflare account ID and API token are not configured.");
    const model = process.env.CLOUDFLARE_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model.split("/").map(encodeURIComponent).join("/")}`;
    const r = await providerFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: messages.map(m => `${m.role}: ${m.content}`).join("\n\n") }] })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.success === false) throw new Error(d?.errors?.[0]?.message || `Cloudflare returned HTTP ${r.status}`);
    return d?.result?.response || JSON.stringify(d.result || d);
  }

  throw new Error("Unknown provider.");
}

async function readBody(req) {
  let body = "";
  let bytes = 0;
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    body += chunk.toString("utf8");
  }
  try {
    return JSON.parse(body || "{}");
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/api/health") {
    return json(res, 200, { ok: true, service: "Free AI Agent Hub", version: "0.2.0" });
  }

  if (url.pathname === "/api/providers" || url.pathname === "/api/agents/run") {
    if (!requireAuth(req, res)) return;
    if (!rateLimit(req, res)) return;

    if (req.method === "GET" && url.pathname === "/api/providers") {
      return json(res, 200, {
        providers: providerStatus(),
        agents: ["Coordinator", "Researcher", "Coder", "Reviewer", "Verifier"]
      });
    }

    if (req.method === "POST" && url.pathname === "/api/agents/run") {
      if (!String(req.headers["content-type"] || "").toLowerCase().includes("application/json")) {
        return json(res, 415, { error: "Content-Type must be application/json." });
      }
      try {
        const body = await readBody(req);
        const task = String(body.task || "").trim();
        const provider = String(body.provider || "gemini");
        if (!task || task.length > 12_000) return json(res, 400, { error: "Provide a task between 1 and 12,000 characters." });
        if (!["gemini", "groq", "openrouter", "cloudflare"].includes(provider)) return json(res, 400, { error: "Unsupported provider." });

        const system = "You are a specialist agent in a coordinated AI workflow. Be factual, concise, state assumptions, distinguish evidence from inference, and never claim to have used tools or verified facts unless actually done.";
        const roles = [
          { role: "Coordinator", instruction: "Break the user's task into a practical plan and identify what needs evidence." },
          { role: "Researcher", instruction: "Analyze the task. Identify facts to verify, uncertainties, and reliable source types. Do not invent citations." },
          { role: "Coder", instruction: "Propose concrete implementation steps or code where relevant. Do not claim code was executed." },
          { role: "Reviewer", instruction: "Critique the plan and implementation for correctness, security, privacy, and failure cases." },
          { role: "Verifier", instruction: "Produce a final checklist of claims that are verified, unverified, and still require user action." }
        ];

        const outputs = [];
        for (const agent of roles) {
          const answer = await callProvider(provider, [
            { role: "system", content: system + " Your role: " + agent.instruction },
            { role: "user", content: task + (outputs.length ? "\n\nPrior agent notes:\n" + outputs.map(x => x.agent + ": " + x.output).join("\n\n") : "") }
          ]);
          outputs.push({ agent: agent.role, output: answer });
        }

        return json(res, 200, {
          provider,
          model: providerStatus().find(p => p.id === provider)?.model,
          outputs,
          note: "Five sequential specialist passes were run on one selected provider; this is role-based orchestration, not five independent models."
        });
      } catch (error) {
        const status = error?.statusCode || (error?.name === "TimeoutError" ? 504 : 502);
        return json(res, status, { error: error?.message || "Provider request failed." });
      }
    }
  }

  return json(res, 404, { error: "Not found" });
});

server.requestTimeout = 330_000;
server.headersTimeout = 340_000;
server.keepAliveTimeout = 5_000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Private AI Agent Hub listening on port ${PORT}`);
});
