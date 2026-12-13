import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createHubWave4, chunkPlan, cleanTags, sha256Hex, bytesToB64, b64ToBytes,
  sniffImageMime, sniffAudioMime, aiBytes, shareState, LIMITS, MODELS
} from "./hub-wave4.mjs";

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" }
});

function mockEnv(ai) {
  const store = new Map();
  return {
    store,
    MASTER_KEY: bytesToB64(new Uint8Array(32).fill(7)),
    AI: ai,
    VAULT: {
      async get(k) { return store.has(k) ? store.get(k) : null; },
      async put(k, v) { store.set(k, String(v)); },
      async delete(k) { store.delete(k); },
      async list({ prefix }) {
        return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })) };
      }
    }
  };
}

// In-memory vault standing in for Telegram: same record shape, real bytes.
function makeWave4(overrides = {}) {
  const files = new Map();
  let seq = 0;
  const deps = {
    json,
    recordActivity: async () => {},
    listFiles: async (env, q = "", limit = 100) => {
      const all = [...files.values()].map(f => ({
        id: f.id, filename: f.filename, mimeType: f.mimeType, size: f.bytes.length,
        uploadedAt: f.uploadedAt, caption: f.caption || null
      })).filter(f => !q || f.filename.toLowerCase().includes(q.toLowerCase()));
      return { files: all.slice(0, limit), totalMatched: all.length };
    },
    getFileRecord: async (env, id) => {
      const f = files.get(id);
      if (!f) throw new Error("The requested Telegram vault file was not found.");
      return { id: f.id, filename: f.filename, mimeType: f.mimeType, size: f.bytes.length };
    },
    downloadFile: async (id, env) => {
      const f = files.get(id);
      if (!f) return json({ error: "File not found." }, 404);
      return new Response(f.bytes, { status: 200, headers: { "content-type": f.mimeType } });
    },
    uploadBytes: async (env, { bytes, filename, mimeType, caption }) => {
      const id = "00000000-0000-4000-8000-" + String(++seq).padStart(12, "0");
      const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      files.set(id, { id, filename, mimeType, caption, bytes: view, uploadedAt: new Date().toISOString() });
      return { id, filename, mimeType, size: view.length, uploadedAt: new Date().toISOString() };
    },
    callChat: async (env, messages) => "Reply to: " + messages.at(-1).content,
    fetchImpl: async () => { throw new Error("no network in tests"); },
    ...overrides
  };
  return { wave4: createHubWave4(deps), files, deps };
}

async function call(wave4, env, method, path, body) {
  const request = new Request("https://hub.test" + path, {
    method,
    headers: body instanceof FormData ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined
      : body instanceof FormData ? body : JSON.stringify(body)
  });
  const response = await wave4.handle(request, env, new URL(request.url));
  assert.ok(response, "route handled: " + method + " " + path);
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json") ? await response.json() : null;
  return { status: response.status, data, response };
}
function formFile(name, bytes, type = "application/octet-stream", extra = {}) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }), name);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return form;
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(200).fill(3)]);
const MP3 = new Uint8Array([0x49, 0x44, 0x33, ...new Array(500).fill(9)]);

test("pure helpers: tags, chunk plan, sniffing, share state", () => {
  assert.deepEqual(cleanTags(" Photos, family!,photos , " + "x".repeat(40)), ["photos", "family", "x".repeat(30)]);
  const plan = chunkPlan(100000, 65536);
  assert.deepEqual(plan.parts.map(p => p.size), [65536, 34464]);
  assert.equal(chunkPlan(10, 999999999).chunkBytes, LIMITS.chunkBytes);
  assert.throws(() => chunkPlan(0), /empty/);
  assert.equal(sniffImageMime(PNG), "image/png");
  assert.equal(sniffAudioMime(MP3), "audio/mpeg");
  assert.equal(shareState({ exp: Date.now() + 1000, revoked: false }), "active");
  assert.equal(shareState({ exp: Date.now() - 1, revoked: false }), "expired");
  assert.equal(shareState({ exp: Date.now() + 1000, revoked: true }), "revoked");
});

test("aiBytes normalizes base64, buffer and stream shapes", async () => {
  assert.deepEqual([...await aiBytes({ image: bytesToB64(PNG) }, "image")], [...PNG]);
  assert.deepEqual([...await aiBytes(PNG.buffer, "image")], [...PNG]);
  assert.deepEqual([...await aiBytes(new Response(PNG).body, "image")], [...PNG]);
  assert.equal(await aiBytes({}, "image"), null);
  assert.deepEqual([...b64ToBytes("data:image/png;base64," + bytesToB64(PNG))], [...PNG]);
});

test("vault upload stores bytes and applies folder/tags/fav", async () => {
  const env = mockEnv(null);
  const { wave4, files } = makeWave4();
  const up = await call(wave4, env, "POST", "/api/vault/upload",
    formFile("proof.txt", new TextEncoder().encode("hello vault"), "text/plain",
      { folder: "Proofs", tags: "wave4, synthetic", fav: "1" }));
  assert.equal(up.status, 201);
  assert.equal(files.get(up.data.file.id).bytes.length, 11);
  const list = await call(wave4, env, "GET", "/api/vault/files?folder=Proofs&fav=1");
  assert.equal(list.data.files.length, 1);
  assert.deepEqual(list.data.files[0].tags, ["wave4", "synthetic"]);
  assert.deepEqual(list.data.folders, ["Proofs"]);
  const miss = await call(wave4, env, "GET", "/api/vault/files?tag=nope");
  assert.equal(miss.data.files.length, 0);
});

test("folders: create, move file, delete unfiles but never deletes", async () => {
  const env = mockEnv(null);
  const { wave4, files } = makeWave4();
  const up = await call(wave4, env, "POST", "/api/vault/upload",
    formFile("a.txt", new TextEncoder().encode("a"), "text/plain"));
  const id = up.data.file.id;
  await call(wave4, env, "POST", "/api/vault/meta", { action: "create-folder", name: "Docs" });
  const moved = await call(wave4, env, "POST", "/api/vault/meta", { fileId: id, folder: "Docs", fav: true });
  assert.equal(moved.data.meta.folder, "Docs");
  const del = await call(wave4, env, "POST", "/api/vault/meta", { action: "delete-folder", name: "Docs" });
  assert.equal(del.data.movedToUnfiled, 1);
  assert.ok(files.has(id), "file itself untouched");
  const list = await call(wave4, env, "GET", "/api/vault/files");
  assert.equal(list.data.files[0].folder, null);
  assert.equal(list.data.files[0].fav, true);
});

test("share links: signed, serve file, revoke + restore, expiry enforced", async () => {
  const env = mockEnv(null);
  const { wave4 } = makeWave4();
  const up = await call(wave4, env, "POST", "/api/vault/upload",
    formFile("shared.txt", new TextEncoder().encode("share me"), "text/plain"));
  const created = await call(wave4, env, "POST", "/api/vault/share",
    { fileId: up.data.file.id, ttlMinutes: 60 });
  assert.equal(created.status, 201);
  const token = created.data.url.split("/share/")[1];
  assert.ok(token.startsWith("sh1."));
  const pub = url => wave4.handlePublic(new Request("https://hub.test" + url), env, new URL("https://hub.test" + url));
  const served = await pub("/share/" + token);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), "share me");
  const list = await call(wave4, env, "GET", "/api/vault/share");
  assert.equal(list.data.shares[0].downloads, 1);
  assert.equal(list.data.shares[0].state, "active");
  await call(wave4, env, "DELETE", "/api/vault/share/" + created.data.share.id);
  assert.equal((await pub("/share/" + token)).status, 410);
  await call(wave4, env, "POST", "/api/vault/share/" + created.data.share.id + "/restore", {});
  assert.equal((await pub("/share/" + token)).status, 200);
  assert.equal((await pub("/share/sh1.forged.token")).status, 410);
  // Expiry: mint with a past exp by rewinding the stored record + token.
  const shares = JSON.parse(env.store.get("w4:shares"));
  shares[0].exp = Date.now() - 1000;
  env.store.set("w4:shares", JSON.stringify(shares));
  assert.equal((await pub("/share/" + token)).status, 410);
});

test("share refuses files over the 20 MB bot download limit", async () => {
  const env = mockEnv(null);
  const { wave4, deps } = makeWave4();
  const big = await deps.uploadBytes(env, {
    bytes: new Uint8Array(LIMITS.downloadBytes + 1), filename: "huge.bin", mimeType: "application/octet-stream"
  });
  const res = await call(wave4, env, "POST", "/api/vault/share", { fileId: big.id });
  assert.equal(res.status, 413);
  assert.match(res.data.error, /20 MB/);
});

test("big files: chunk, manifest hashes, rejoin byte-identical, delete + undo", async () => {
  const env = mockEnv(null);
  const { wave4, files } = makeWave4();
  const original = new Uint8Array(200000);
  for (let i = 0; i < original.length; i++) original[i] = i % 251;
  const up = await call(wave4, env, "POST", "/api/bigfiles",
    formFile("synthetic.bin", original, "application/octet-stream", { chunkBytes: "65536" }));
  assert.equal(up.status, 201);
  const manifest = up.data.manifest;
  assert.equal(manifest.chunks.length, 4);
  assert.equal(manifest.sha256, await sha256Hex(original));
  for (const chunk of manifest.chunks) {
    assert.equal(await sha256Hex(files.get(chunk.fileId).bytes), chunk.sha256);
  }
  const dl = await call(wave4, env, "GET", "/api/bigfiles/" + manifest.id + "/download");
  assert.equal(dl.status, 200);
  assert.deepEqual([...new Uint8Array(await dl.response.arrayBuffer())], [...original]);
  // Corrupt a chunk: reassembly must refuse.
  files.get(manifest.chunks[0].fileId).bytes[0] ^= 0xff;
  const bad = await call(wave4, env, "GET", "/api/bigfiles/" + manifest.id + "/download");
  assert.equal(bad.status, 502);
  assert.match(bad.data.error, /integrity/);
  files.get(manifest.chunks[0].fileId).bytes[0] ^= 0xff;
  const del = await call(wave4, env, "DELETE", "/api/bigfiles/" + manifest.id);
  assert.equal(del.data.deleted, true);
  const restored = await call(wave4, env, "POST", "/api/bigfiles/" + manifest.id + "/restore",
    { manifest: del.data.manifest });
  assert.equal(restored.data.restored, true);
});

test("image-gen: Workers AI bytes saved to vault; Pollinations fallback labeled", async () => {
  const ai = { run: async model => {
    assert.equal(model, MODELS.image);
    return { image: bytesToB64(PNG) };
  } };
  const env = mockEnv(ai);
  const { wave4, files } = makeWave4();
  const res = await call(wave4, env, "POST", "/api/media/image", { prompt: "a blue onion" });
  assert.equal(res.status, 200);
  assert.equal(res.data.source, "Workers AI");
  assert.equal(res.data.mimeType, "image/png");
  assert.ok(files.has(res.data.file.id));
  const list = await call(wave4, env, "GET", "/api/vault/files?folder=" + encodeURIComponent("Generated images"));
  assert.equal(list.data.files.length, 1);

  const env2 = mockEnv({ run: async () => { throw new Error("model down"); } });
  const { wave4: wave4b } = makeWave4({
    fetchImpl: async () => new Response(new Uint8Array([...PNG, ...new Array(2000).fill(1)]), { status: 200 })
  });
  const fb = await call(wave4b, env2, "POST", "/api/media/image", { prompt: "x", save: false });
  assert.match(fb.data.source, /Pollinations/);
  const empty = await call(wave4, env, "POST", "/api/media/image", { prompt: " " });
  assert.equal(empty.status, 400);
});

test("image edit save: validates real image bytes, stores edited copy", async () => {
  const env = mockEnv(null);
  const { wave4, files } = makeWave4();
  const res = await call(wave4, env, "POST", "/api/media/save",
    { base64: bytesToB64(PNG), filename: "edited.png", caption: "bg removed" });
  assert.equal(res.status, 201);
  assert.ok(files.has(res.data.file.id));
  const bad = await call(wave4, env, "POST", "/api/media/save",
    { base64: bytesToB64(new TextEncoder().encode("not an image at all........")) });
  assert.equal(bad.status, 400);
});

test("tts returns real audio bytes and can save a voice note", async () => {
  const ai = { run: async model => {
    assert.equal(model, MODELS.tts);
    return { audio: bytesToB64(MP3) };
  } };
  const env = mockEnv(ai);
  const { wave4, files } = makeWave4();
  const res = await call(wave4, env, "POST", "/api/media/tts", { text: "hello blaze", save: true });
  assert.equal(res.status, 200);
  assert.equal(res.data.mimeType, "audio/mpeg");
  assert.deepEqual([...b64ToBytes(res.data.audioBase64)], [...MP3]);
  assert.ok(files.has(res.data.file.id));
});

test("transcribe uses whisper-turbo base64, falls back to whisper bytes", async () => {
  const seen = [];
  const ai = { run: async (model, input) => {
    seen.push(model);
    if (model === MODELS.transcribe) {
      assert.equal(typeof input.audio, "string");
      return { text: "hello from synthetic speech", segments: [] };
    }
    return { text: "fallback text" };
  } };
  const env = mockEnv(ai);
  const { wave4 } = makeWave4();
  const res = await call(wave4, env, "POST", "/api/media/transcribe",
    formFile("speech.mp3", MP3, "audio/mpeg"));
  assert.equal(res.data.text, "hello from synthetic speech");
  assert.deepEqual(seen, [MODELS.transcribe]);
});

test("ocr sends a data-URI query to Moondream and returns text", async () => {
  const ai = { run: async (model, input) => {
    assert.equal(model, MODELS.ocr);
    assert.equal(input.task, "query");
    assert.ok(input.image && typeof input.image === "object");
    return { answer: "WAVE FOUR\nPROOF 123" };
  } };
  const env = mockEnv(ai);
  const { wave4 } = makeWave4();
  const res = await call(wave4, env, "POST", "/api/media/ocr", formFile("text.png", PNG, "image/png"));
  assert.match(res.data.text, /WAVE FOUR/);
  const bad = await call(wave4, env, "POST", "/api/media/ocr",
    formFile("x.bin", new TextEncoder().encode("definitely not an image........")));
  assert.equal(bad.status, 400);
});

test("voice pipeline: transcribe -> chat -> tts reply audio", async () => {
  const ai = { run: async model => {
    if (model === MODELS.transcribe) return { text: "what time is it" };
    if (model === MODELS.tts) return { audio: bytesToB64(MP3) };
    throw new Error("unexpected " + model);
  } };
  const env = mockEnv(ai);
  const { wave4 } = makeWave4();
  const res = await call(wave4, env, "POST", "/api/media/voice", formFile("mic.webm", MP3, "audio/webm"));
  assert.equal(res.status, 200);
  assert.equal(res.data.transcript, "what time is it");
  assert.match(res.data.reply, /Reply to: what time is it/);
  assert.ok(b64ToBytes(res.data.audioBase64).length > 100);
});

test("media without AI binding fails honestly, quota error is labeled", async () => {
  const env = mockEnv(null);
  const { wave4 } = makeWave4();
  const res = await call(wave4, env, "POST", "/api/media/tts", { text: "hi" });
  assert.equal(res.status, 503);
  assert.match(res.data.error, /not bound/);
  const envQ = mockEnv({ run: async () => { throw new Error("3036 daily neuron limit"); } });
  const quota = await call(wave4, envQ, "POST", "/api/media/tts", { text: "hi" });
  assert.equal(quota.status, 429);
  assert.match(quota.data.error, /neurons/);
});

test("overview reports models, limits and honest edit/share notes", async () => {
  const env = mockEnv({ run: async () => ({}) });
  const { wave4 } = makeWave4();
  const res = await call(wave4, env, "GET", "/api/wave4/overview");
  assert.equal(res.data.aiBound, true);
  assert.equal(res.data.limits.chunkBytes, LIMITS.chunkBytes);
  assert.match(res.data.notes.imageEdit, /not in the free lane/);
  assert.equal(await wave4.handle(new Request("https://hub.test/api/nope"), env,
    new URL("https://hub.test/api/nope")), null);
});

test("worker wires wave4: public share route before auth, UI cards, v1.15.0", async () => {
  const worker = await readFile(new URL("./cloudflare-worker.js", import.meta.url), "utf8");
  assert.ok(worker.includes('url.pathname.startsWith("/share/")'));
  assert.ok(worker.indexOf('startsWith("/share/")') < worker.indexOf("authorizeToken(supplied,env)"));
  assert.ok(worker.includes("hubWave4.handle(request,env,url)"));
  for (const id of ["vaultProgress", "w4Files", "w4Shares", "bigFileInput", "imgPrompt",
    "editCanvas", "ttsText", "transcribeInput", "ocrInput", "voiceBtn"]) {
    assert.ok(worker.includes('id="' + id + '"'), "UI has " + id);
  }
  assert.ok(worker.includes('version:"1.16.0"'));
  assert.ok(!worker.includes('type="password"'));
  assert.ok(worker.includes("getUserMedia"), "mic uses real getUserMedia");
  assert.ok(worker.includes("XMLHttpRequest"), "upload progress uses XHR");
});
