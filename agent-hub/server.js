import http from "node:http";

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY = 48_000;
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 12;
const hits = new Map();

const json = (res, status, value) => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  });
  res.end(JSON.stringify(value));
};

function rateLimit(req, res) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const old = hits.get(ip) || [];
  const recent = old.filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
    json(res, 429, { error: "Local request limit reached. Try again in one minute." });
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);
  return true;
}

function providerStatus() {
  return [
    { id: "gemini", label: "Google Gemini", configured: Boolean(process.env.GEMINI_API_KEY), model: process.env.GEMINI_MODEL || "gemini-2.5-flash", privacy: "Free-tier prompts may be used by Google to improve products." },
    { id: "groq", label: "Groq", configured: Boolean(process.env.GROQ_API_KEY), model: process.env.GROQ_MODEL || "openai/gpt-oss-120b", privacy: "Review Groq's current data controls and account settings." },
    { id: "openrouter", label: "OpenRouter", configured: Boolean(process.env.OPENROUTER_API_KEY), model: process.env.OPENROUTER_MODEL || "openrouter/free", privacy: "Data handling depends on the routed upstream provider." },
    { id: "cloudflare", label: "Cloudflare Workers AI", configured: Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN), model: process.env.CLOUDFLARE_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", privacy: "Check the selected model and account's current data terms." }
  ];
}

async function callOpenAICompatible(baseUrl, apiKey, model, messages, extraHeaders = {}) {
  const response = await fetch(baseUrl + "/chat/completions", {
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
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) });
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
    return callOpenAICompatible("https://openrouter.ai/api/v1", process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_MODEL || "openrouter/free", messages, { "HTTP-Referer": "http://localhost", "X-Title": "Private Free AI Agent Hub" });
  }
  if (id === "cloudflare") {
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    const key = process.env.CLOUDFLARE_API_TOKEN;
    if (!account || !key) throw new Error("Cloudflare account ID and API token are not configured.");
    const model = process.env.CLOUDFLARE_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const prompt = messages.map(m => `${m.role}: ${m.content}`).join("\n\n");
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model.split("/").map(encodeURIComponent).join("/")}`;
    const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: prompt }] }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.success === false) throw new Error(d?.errors?.[0]?.message || `Cloudflare returned HTTP ${r.status}`);
    return d?.result?.response || JSON.stringify(d.result || d);
  }
  throw new Error("Unknown provider.");
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new Error("Request is too large.");
  }
  return JSON.parse(body || "{}");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && url.pathname === "/api/health") {
    return json(res, 200, { ok: true, service: "Free AI Agent Hub", version: "0.1.0" });
  }
  if (req.method === "GET" && url.pathname === "/api/providers") {
    return json(res, 200, { providers: providerStatus(), agents: ["Coordinator", "Researcher", "Coder", "Reviewer", "Verifier"] });
  }
  if (req.method !== "POST" || url.pathname !== "/api/agents/run") {
    return json(res, 404, { error: "Not found" });
  }
  if (!rateLimit(req, res)) return;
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
    return json(res, 200, { provider, model: providerStatus().find(p => p.id === provider)?.model, outputs, note: "Five sequential specialist passes were run on one selected provider; this is role-based orchestration, not five independent models." });
  } catch (error) {
    return json(res, 400, { error: error?.message || "Request failed." });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Private AI Agent Hub listening on http://127.0.0.1:${PORT}`);
});
