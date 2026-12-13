import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createHubWave1, classifyTask, rankProviders, runFallbackChain, memoryBlock
} from "./hub-wave1.mjs";
import { DEFAULT_AGENTS } from "./hub-extras.mjs";
import { plainError } from "./status.mjs";

const PROVIDERS = [
  { id: "workers-ai", label: "Cloudflare Workers AI", requiresKey: false, defaultModel: "w-model" },
  { id: "gemini", label: "Google Gemini API", requiresKey: true, defaultModel: "g-model" },
  { id: "groq", label: "Groq", requiresKey: true, defaultModel: "q-model" },
  { id: "cohere", label: "Cohere", requiresKey: true, defaultModel: "c-model" }
];

function mockEnv() {
  const values = new Map();
  return {
    values,
    VAULT: {
      async get(k) { return values.get(k) ?? null; },
      async put(k, v) { values.set(k, String(v)); },
      async delete(k) { values.delete(k); },
      async list({ prefix, limit = 1000 }) {
        const keys = [...values.keys()].filter(k => k.startsWith(prefix)).slice(0, limit);
        return { keys: keys.map(name => ({ name })), list_complete: true };
      }
    }
  };
}

function makeWave1(overrides = {}) {
  const calls = { providerCalls: [], activity: [] };
  const deps = {
    json: (value, status = 200) => new Response(JSON.stringify(value), {
      status, headers: { "content-type": "application/json" }
    }),
    PROVIDERS,
    getProvider: id => PROVIDERS.find(p => p.id === id) ?? null,
    getDefaultModel: id => PROVIDERS.find(p => p.id === id)?.defaultModel ?? null,
    callProvider: async (env, id, messages, opts) => {
      calls.providerCalls.push({ id, messages, opts });
      return "reply from " + id;
    },
    recordActivity: async (env, event) => { calls.activity.push(event); },
    plainError,
    DEFAULT_AGENTS,
    ...overrides
  };
  return { wave1: createHubWave1(deps), calls, deps };
}

async function call(wave1, env, method, path, body) {
  const request = new Request("https://hub.test" + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const res = await wave1.handle(request, env, new URL(request.url));
  assert.ok(res, "route handled: " + path);
  return { status: res.status, data: await res.json() };
}

function connectAll(env) {
  for (const p of PROVIDERS) if (p.requiresKey) env.values.set("provider:" + p.id, "encrypted");
}

// ---- router (pure) ----------------------------------------------------------
test("classifyTask sorts code, writing, research, chat, general", () => {
  assert.equal(classifyTask("debug this python function"), "code");
  assert.equal(classifyTask("write a poem about rain"), "writing");
  assert.equal(classifyTask("research the history of radio"), "research");
  assert.equal(classifyTask("hi there"), "chat");
  assert.equal(classifyTask("summarize this paragraph"), "general");
});

test("rankProviders drops unconfigured, demotes failing, rewards fast+affinity", () => {
  const ranked = rankProviders([
    { id: "workers-ai", label: "W", configured: true, state: "working", latencyMs: 400, failuresInRow: 0 },
    { id: "gemini", label: "G", configured: true, state: "failing", latencyMs: 300, failuresInRow: 3 },
    { id: "groq", label: "Q", configured: true, state: "working", latencyMs: 350, failuresInRow: 0 },
    { id: "cohere", label: "C", configured: false, state: "not-connected", latencyMs: null, failuresInRow: 0 }
  ], "code");
  assert.equal(ranked[0].id, "groq"); // healthy + fast + code affinity
  assert.equal(ranked[ranked.length - 1].id, "cohere");
  assert.equal(ranked[ranked.length - 1].eligible, false);
  const gemini = ranked.find(r => r.id === "gemini");
  assert.ok(gemini.score < ranked.find(r => r.id === "workers-ai").score);
  assert.match(gemini.why.join(" "), /failing/);
});

// ---- fallback chain (pure) ----------------------------------------------------
test("fallback chain retries next provider and logs every attempt", async () => {
  const seen = [];
  const out = await runFallbackChain(["groq", "gemini"], async id => {
    seen.push(id);
    if (id === "groq") { const e = new Error("rate limited"); e.status = 429; throw e; }
    return "ok";
  });
  assert.deepEqual(seen, ["groq", "gemini"]);
  assert.equal(out.provider, "gemini");
  assert.equal(out.attempts.length, 2);
  assert.equal(out.attempts[0].ok, false);
  assert.match(out.attempts[0].error, /rate limited/);
  assert.equal(out.attempts[1].ok, true);
});

test("fallback chain retries auth failure on next provider, stops on 413", async () => {
  let calls = 0;
  const out = await runFallbackChain(["groq", "cohere"], async id => {
    calls++;
    if (id === "groq") { const e = new Error("key rejected"); e.status = 401; throw e; }
    return "ok";
  });
  assert.equal(out.provider, "cohere");
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(
    () => runFallbackChain(["groq", "cohere"], async () => {
      calls++;
      const e = new Error("too large"); e.status = 413; throw e;
    }),
    err => err.attempts.length === 1
  );
  assert.equal(calls, 1);
});

test("fallback chain total failure carries attempts and redacts secrets", async () => {
  await assert.rejects(
    () => runFallbackChain(["groq"], async () => { throw new Error("bad key sk-1234567890abcdef"); }),
    err => {
      assert.equal(err.attempts.length, 1);
      assert.ok(!err.attempts[0].error.includes("sk-1234"));
      return true;
    }
  );
});

// ---- memory -------------------------------------------------------------------
test("memoryBlock formats facts and stays empty with none", () => {
  assert.equal(memoryBlock([]), "");
  const block = memoryBlock([{ text: "Blaze likes short answers" }]);
  assert.match(block, /Long-term memory/);
  assert.match(block, /Blaze likes short answers/);
});

test("memory CRUD, duplicate guard, clear-all and Undo restore", async () => {
  const env = mockEnv();
  const { wave1 } = makeWave1();
  const added = await call(wave1, env, "POST", "/api/memory", { text: "Prefers short answers" });
  assert.equal(added.status, 201);
  const id = added.data.fact.id;
  const dup = await call(wave1, env, "POST", "/api/memory", { text: "prefers short answers" });
  assert.equal(dup.status, 409);
  const edited = await call(wave1, env, "PATCH", "/api/memory/" + id, { text: "Prefers very short answers" });
  assert.equal(edited.data.fact.text, "Prefers very short answers");
  await call(wave1, env, "POST", "/api/memory", { text: "Second fact" });
  const cleared = await call(wave1, env, "POST", "/api/memory/clear", {});
  assert.equal(cleared.data.cleared, 2);
  assert.equal((await call(wave1, env, "GET", "/api/memory")).data.facts.length, 0);
  const restored = await call(wave1, env, "POST", "/api/memory/restore", {});
  assert.equal(restored.data.restored, 2);
  assert.equal(restored.data.facts.length, 2);
  await call(wave1, env, "DELETE", "/api/memory/" + id);
  assert.equal((await call(wave1, env, "GET", "/api/memory")).data.facts.length, 1);
});

// ---- chat -----------------------------------------------------------------------
test("chat round-trip persists conversation and injects memory + agent", async () => {
  const env = mockEnv();
  connectAll(env);
  const { wave1, calls } = makeWave1();
  await call(wave1, env, "POST", "/api/memory", { text: "Favorite color is blue" });
  const first = await call(wave1, env, "POST", "/api/chat", {
    message: "What is my favorite color?", provider: "groq", agent: "Researcher"
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.reply.provider, "groq");
  assert.equal(first.data.conversation.messages.length, 2);
  const system = calls.providerCalls[0].messages[0].content;
  assert.match(system, /Researcher/);
  assert.match(system, /Favorite color is blue/);
  const convId = first.data.conversation.id;
  const second = await call(wave1, env, "POST", "/api/chat", {
    message: "And why?", provider: "auto", agent: "General", conversationId: convId
  });
  assert.equal(second.data.conversation.messages.length, 4);
  // history was sent to the model
  const sent = calls.providerCalls[1].messages.map(m => m.content).join("\n");
  assert.match(sent, /What is my favorite color/);
  const list = await call(wave1, env, "GET", "/api/chat/conversations");
  assert.equal(list.data.conversations.length, 1);
  assert.equal(list.data.conversations[0].messageCount, 4);
  const fetched = await call(wave1, env, "GET", "/api/chat/conversations/" + convId);
  assert.equal(fetched.data.conversation.messages[1].role, "assistant");
  await call(wave1, env, "DELETE", "/api/chat/conversations/" + convId);
  assert.equal((await call(wave1, env, "GET", "/api/chat/conversations")).data.conversations.length, 0);
});

test("chat auto-router shows choice+reason; fallback rescues a failing pick", async () => {
  const env = mockEnv();
  connectAll(env);
  env.values.set("provider:last_test:groq", JSON.stringify({ ok: true, latencyMs: 300, at: new Date().toISOString() }));
  const { wave1 } = makeWave1({
    callProvider: async (env2, id) => {
      if (id === "groq") { const e = new Error("groq is down"); e.status = 503; throw e; }
      return "rescued by " + id;
    }
  });
  const res = await call(wave1, env, "POST", "/api/chat", {
    message: "debug this python function please", provider: "auto", agent: "General"
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.router.mode, "auto");
  assert.match(res.data.router.reason, /Picked/);
  assert.ok(res.data.attempts.length >= 2, "fallback attempts logged");
  assert.equal(res.data.attempts[0].ok, false);
  assert.notEqual(res.data.reply.provider, res.data.attempts[0].provider);
  const log = await call(wave1, env, "GET", "/api/router/log");
  assert.ok(log.data.log.length >= 1);
  assert.equal(log.data.log[0].ok, true);
});

test("chat manual override with fallback off fails honestly with attempts", async () => {
  const env = mockEnv();
  connectAll(env);
  const { wave1 } = makeWave1({
    callProvider: async () => { const e = new Error("down"); e.status = 503; throw e; }
  });
  const res = await call(wave1, env, "POST", "/api/chat", {
    message: "hello", provider: "gemini", agent: "General", fallback: false
  });
  assert.equal(res.status, 502);
  assert.equal(res.data.attempts.length, 1);
  assert.equal(res.data.attempts[0].provider, "gemini");
  assert.match(res.data.router.reason, /Manual override/);
  // nothing persisted on failure
  assert.equal((await call(wave1, env, "GET", "/api/chat/conversations")).data.conversations.length, 0);
});

test("router preview explains pick without calling a model", async () => {
  const env = mockEnv();
  connectAll(env);
  const { wave1, calls } = makeWave1();
  const res = await call(wave1, env, "POST", "/api/router/preview", { task: "write an essay", provider: "auto" });
  assert.equal(res.data.taskType, "writing");
  assert.ok(res.data.chosen);
  assert.match(res.data.reason, /Picked/);
  assert.equal(calls.providerCalls.length, 0);
  const manual = await call(wave1, env, "POST", "/api/router/preview", { task: "hi", provider: "cohere" });
  assert.equal(manual.data.chosen, "cohere");
  assert.equal(manual.data.chain[0], "cohere");
});

// ---- teams ------------------------------------------------------------------------
test("team pipeline runs steps in order, feeds prior output forward, persists", async () => {
  const env = mockEnv();
  connectAll(env);
  const seen = [];
  const { wave1 } = makeWave1({
    callProvider: async (env2, id, messages) => {
      seen.push(messages[1].content);
      return "step output " + seen.length;
    }
  });
  const res = await call(wave1, env, "POST", "/api/teams/run", {
    task: "Build a tiny CSV parser",
    steps: ["Researcher", "Coder", "Reviewer"],
    provider: "groq"
  });
  assert.equal(res.data.run.status, "completed");
  assert.deepEqual(res.data.run.outputs.map(o => o.agent), ["Researcher", "Coder", "Reviewer"]);
  assert.match(seen[1], /step output 1/);
  assert.match(seen[2], /step output 2/);
  const runs = await call(wave1, env, "GET", "/api/teams/runs");
  assert.equal(runs.data.runs.length, 1);
  const bad = await call(wave1, env, "POST", "/api/teams/run", { task: "x", steps: ["Coder"], provider: "auto" });
  assert.equal(bad.status, 400);
});

test("team pipeline failure keeps finished steps and names the failed step", async () => {
  const env = mockEnv();
  connectAll(env);
  let n = 0;
  const { wave1 } = makeWave1({
    callProvider: async () => {
      n++;
      if (n > 1) { const e = new Error("all down"); e.status = 503; throw e; }
      return "first ok";
    }
  });
  const res = await call(wave1, env, "POST", "/api/teams/run", {
    task: "Do a thing", steps: ["Researcher", "Coder"], provider: "groq", fallback: false
  });
  assert.equal(res.data.run.status, "failed");
  assert.equal(res.data.run.outputs.length, 1);
  assert.match(res.data.run.error, /Coder step failed/);
  assert.equal(res.data.run.failedStep.attempts.length, 1);
});

// ---- compare ------------------------------------------------------------------------
test("compare runs providers side by side with latency, honest needs-key, vote tally", async () => {
  const env = mockEnv();
  env.values.set("provider:gemini", "encrypted"); // groq + cohere unconnected
  const { wave1 } = makeWave1();
  const res = await call(wave1, env, "POST", "/api/compare", {
    prompt: "Say hi in five words", providers: ["workers-ai", "gemini", "groq"]
  });
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(res.data.run.results.map(r => [r.provider, r]));
  assert.equal(byId["workers-ai"].ok, true);
  assert.equal(typeof byId["workers-ai"].latencyMs, "number");
  assert.equal(byId.gemini.ok, true);
  assert.equal(byId.groq.ok, false);
  assert.match(byId.groq.error, /No key saved/);
  const runId = res.data.run.id;
  const vote = await call(wave1, env, "POST", "/api/compare/" + runId + "/vote", { provider: "gemini" });
  assert.equal(vote.data.run.winner, "gemini");
  assert.equal(vote.data.tally.gemini, 1);
  const revote = await call(wave1, env, "POST", "/api/compare/" + runId + "/vote", { provider: "workers-ai" });
  assert.equal(revote.data.tally.gemini, 0);
  assert.equal(revote.data.tally["workers-ai"], 1);
  const badVote = await call(wave1, env, "POST", "/api/compare/" + runId + "/vote", { provider: "groq" });
  assert.equal(badVote.status, 400);
  const tooMany = await call(wave1, env, "POST", "/api/compare", {
    prompt: "hi", providers: ["workers-ai", "gemini", "groq", "cohere", "workers-ai"]
  });
  // deduped to 4 = allowed; 5 distinct is impossible with 4 test providers,
  // so also check the <2 guard:
  assert.equal(tooMany.status, 200);
  const tooFew = await call(wave1, env, "POST", "/api/compare", { prompt: "hi", providers: ["gemini"] });
  assert.equal(tooFew.status, 400);
});

test("unknown wave1 route returns null so other handlers still run", async () => {
  const env = mockEnv();
  const { wave1 } = makeWave1();
  const request = new Request("https://hub.test/api/overview");
  assert.equal(await wave1.handle(request, env, new URL(request.url)), null);
});

// ---- main worker wiring ---------------------------------------------------------------
test("v1.14.0 worker wires wave1 routes, chat UI, zero password fields", async () => {
  const src = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  assert.match(src, /version:"1\.14\.0"/);
  assert.match(src, /createHubWave1/);
  assert.match(src, /hubWave1\.handle\(request,env,url\)/);
  assert.match(src, /hubWave1\.memoryPrompt\(env\)/);
  for (const id of ["chatProvider", "chatAgent", "chatInput", "chatSend", "chatMessages",
    "teamTask", "teamRun", "comparePrompt", "compareRun", "memoryText", "memoryAdd",
    "memoryClear", "routerStatus", "routerLog"]) {
    assert.ok(src.includes('id="' + id + '"'), id);
  }
  assert.ok(src.includes('data-view="chat"'));
  assert.equal(src.includes('type="password"'), false);
});

test("memory + chat survive KV list() lag via single-key indexes", async () => {
  const env = mockEnv();
  connectAll(env);
  env.VAULT.list = async () => ({ keys: [], list_complete: true }); // list lags writes
  const { wave1, calls } = makeWave1();
  await call(wave1, env, "POST", "/api/memory", { text: "Codeword is BANANA-42" });
  const facts = await call(wave1, env, "GET", "/api/memory");
  assert.equal(facts.data.facts.length, 1);
  const chat = await call(wave1, env, "POST", "/api/chat", { message: "codeword?", provider: "groq", agent: "General" });
  assert.match(calls.providerCalls[0].messages[0].content, /BANANA-42/);
  const convs = await call(wave1, env, "GET", "/api/chat/conversations");
  assert.equal(convs.data.conversations.length, 1);
  assert.equal(convs.data.conversations[0].id, chat.data.conversation.id);
});

test("UI newline escapes survive the html template literal", async () => {
  const src = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  // In the worker source the escape must be double-backslashed, or the
  // template literal turns it into a real newline inside a JS string
  // and the whole page script dies with a SyntaxError.
  assert.ok(src.includes('text+="\\\\n"+msg.router.reason'));
  assert.ok(!src.includes('text+="\\n"+msg.router.reason'));
});
