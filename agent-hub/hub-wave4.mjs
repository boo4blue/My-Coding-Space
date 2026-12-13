// Agent Hub Wave 4 (v1.14.0): vault upload (progress UI), folders /
// tags / favorites, expiring revocable share links, big-file chunking
// with manifests + SHA-256, image generation, image edit (client-side
// canvas ops + save; no fake AI bg-removal/upscale), text-to-speech,
// transcription (Whisper), OCR (vision model), voice chat pipeline.
//
// Wiring (main worker):
//   const wave4 = createHubWave4({ json, recordActivity, listFiles,
//     getFileRecord, downloadFile, uploadBytes, callChat });
//   // BEFORE hub auth (signed token verified inside):
//   if (path.startsWith("/share/")) return wave4.handlePublic(req, env, url);
//   // AFTER hub auth, same slot as wave1/2/3:
//   const res = await wave4.handle(request, env, url);
//
// KV keys owned here (single-key indexes; KV list() lags writes):
//   w4:meta    { folders: [name], files: { fileId: {folder,tags,fav} } }
//   w4:shares  [ {id,fileId,filename,size,exp,createdAt,revoked,downloads} ]
//   w4:bigfiles[ {id,filename,size,sha256,chunkBytes,chunks:[{fileId,
//                 size,sha256}],createdAt} ]
// Share tokens are HMAC-signed (auth.mjs signValue, prefix "sh1.") so
// expiry is enforced in any colo with no KV read-your-write dependency;
// the KV record carries revocation (best-effort, up to ~60s to spread,
// same honest bound as session logout) and the download counter.
// Only the token hash is never stored at all: the signed payload holds
// share id + file id + expiry, nothing secret beyond the signature.
//
// Honest limits (shown in UI too):
// - Telegram bot: upload 50 MB/file, download 20 MB/file. Big files are
//   split into <=19 MB chunks so every chunk stays downloadable.
// - One big-file request is capped at 100 MB (Worker memory). Chunks
//   are stored in Telegram; deleting a manifest does not delete chunks.
// - Media runs on Workers AI free neurons (10k/day shared with chat).
//   Image edit is real canvas work (resize, uniform-background removal,
//   brightness/contrast/sharpen) — AI background removal and AI
//   super-resolution are NOT in the free lane and are labeled as such.

import { signValue, verifyValue } from "./auth.mjs";

export const HUB_ORIGIN = "https://free-ai-agent-hub.blueblazer82.workers.dev";
export const MODELS = {
  image: "@cf/black-forest-labs/flux-1-schnell",
  tts: "@cf/myshell-ai/melotts",
  ttsFallback: "@cf/deepgram/aura-1",
  transcribe: "@cf/openai/whisper-large-v3-turbo",
  transcribeFallback: "@cf/openai/whisper",
  ocr: "@cf/moondream/moondream3.1-9B-A2B",
  ocrLicense: "@cf/meta/llama-3.2-11b-vision-instruct"
};
export const LIMITS = {
  uploadBytes: 50 * 1024 * 1024,
  downloadBytes: 20 * 1024 * 1024,
  chunkBytes: 19 * 1024 * 1024,
  bigFileBytes: 100 * 1024 * 1024,
  audioBytes: 20 * 1024 * 1024,
  imageBytes: 10 * 1024 * 1024,
  ttsChars: 1000,
  promptChars: 1000
};
const KEYS = { meta: "w4:meta", shares: "w4:shares", bigfiles: "w4:bigfiles" };

// ---- pure helpers (exported for tests) ------------------------------------

export function httpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}
export function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
export function cleanName(value, max = 60) {
  const name = String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
  return name || null;
}
export function cleanTags(value) {
  const list = Array.isArray(value) ? value : String(value || "").split(",");
  const out = [];
  for (const raw of list) {
    const tag = String(raw || "").trim().toLowerCase().replace(/[^a-z0-9 _-]/g, "").slice(0, 30).trim();
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 12) break;
  }
  return out;
}
export function chunkPlan(size, chunkBytes) {
  const total = Number(size);
  const chunk = Math.max(1024, Math.min(LIMITS.chunkBytes, Number(chunkBytes) || LIMITS.chunkBytes));
  if (!Number.isFinite(total) || total < 1) throw httpError("File is empty.");
  const parts = [];
  for (let offset = 0; offset < total; offset += chunk) {
    parts.push({ index: parts.length, offset, size: Math.min(chunk, total - offset) });
  }
  return { chunkBytes: chunk, parts };
}
export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}
export function bytesToB64(bytes) {
  let bin = "";
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 0x8000) {
    bin += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
export function b64ToBytes(value) {
  const clean = String(value || "").replace(/^data:[^;]+;base64,/, "");
  return Uint8Array.from(atob(clean), c => c.charCodeAt(0));
}
export function sniffImageMime(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return "image/webp";
  return "application/octet-stream";
}
export function sniffAudioMime(bytes, fallback = "audio/mpeg") {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return "audio/mpeg"; // ID3
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return "audio/mpeg"; // mp3 frame
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return "audio/wav"; // RIFF/WAVE
  if (b[0] === 0x4f && b[1] === 0x67) return "audio/ogg";
  return fallback;
}
// Normalize whatever a Workers AI media model returns into bytes.
// Shapes seen: {image: b64} {audio: b64} ArrayBuffer Uint8Array stream.
export async function aiBytes(result, field) {
  if (!result) return null;
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (result instanceof Uint8Array) return result;
  if (typeof result === "object" && typeof result.getReader === "function") {
    return new Uint8Array(await new Response(result).arrayBuffer());
  }
  const value = result[field] || result.result?.[field];
  if (typeof value === "string" && value.length > 32) {
    try { return b64ToBytes(value); } catch { return null; }
  }
  if (Array.isArray(value) && value.length) return Uint8Array.from(value);
  return null;
}
export function shareState(share, now = Date.now()) {
  if (!share) return "missing";
  if (share.revoked) return "revoked";
  if (Number(share.exp) <= now) return "expired";
  return "active";
}

// ---- factory ----------------------------------------------------------------

export function createHubWave4(deps) {
  const { json, recordActivity, listFiles, getFileRecord, downloadFile, uploadBytes, callChat } = deps;
  const getProviderKeys = deps.getProviderKeys || (async () => []);
  const getDefaultModel = deps.getDefaultModel || (() => null);
  const fetchImpl = deps.fetchImpl || fetch;

  async function readMeta(env) {
    const meta = parseJson(await env.VAULT.get(KEYS.meta), null);
    return {
      folders: Array.isArray(meta?.folders) ? meta.folders : [],
      files: meta?.files && typeof meta.files === "object" ? meta.files : {}
    };
  }
  async function writeMeta(env, meta) { await env.VAULT.put(KEYS.meta, JSON.stringify(meta)); }
  async function readShares(env) {
    const shares = parseJson(await env.VAULT.get(KEYS.shares), []);
    return Array.isArray(shares) ? shares : [];
  }
  async function writeShares(env, shares) { await env.VAULT.put(KEYS.shares, JSON.stringify(shares.slice(-200))); }
  async function readBig(env) {
    const big = parseJson(await env.VAULT.get(KEYS.bigfiles), []);
    return Array.isArray(big) ? big : [];
  }
  async function writeBig(env, big) { await env.VAULT.put(KEYS.bigfiles, JSON.stringify(big.slice(-100))); }
  // KV is eventually consistent: a manifest/share written seconds ago in
  // another colo can be invisible here. Retry briefly before 404ing.
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function findWithRetry(read, predicate) {
    for (const delay of [0, 1000, 2000, 3000]) {
      if (delay) await sleep(delay);
      const list = await read();
      const found = list.find(predicate);
      if (found) return { list, found };
    }
    return { list: await read(), found: null };
  }

  function requireAi(env) {
    if (!env.AI || typeof env.AI.run !== "function") {
      throw httpError("Workers AI is not bound on this hub, so media models cannot run. Nothing was faked.", 503);
    }
  }
  async function aiRun(env, model, input) {
    requireAi(env);
    try {
      return await env.AI.run(model, input);
    } catch (error) {
      const detail = String(error?.message || error || "").slice(0, 200);
      if (/3036|neuron|quota|rate/i.test(detail)) {
        throw httpError("Workers AI free daily neurons are used up (shared with chat). Try again after 00:00 UTC. (" + detail + ")", 429);
      }
      throw httpError("Workers AI model " + model + " failed: " + detail, 502);
    }
  }
  async function saveToVault(env, bytes, filename, mimeType, caption, metaPatch) {
    const record = await uploadBytes(env, { bytes, filename, mimeType, caption });
    if (metaPatch) {
      const meta = await readMeta(env);
      meta.files[record.id] = { folder: metaPatch.folder || null, tags: cleanTags(metaPatch.tags), fav: Boolean(metaPatch.fav) };
      if (metaPatch.folder && !meta.folders.includes(metaPatch.folder)) meta.folders.push(metaPatch.folder);
      await writeMeta(env, meta);
    }
    return record;
  }
  async function readBody(request, maxBytes = 65536) {
    const length = Number(request.headers.get("content-length") || 0);
    if (length > maxBytes) throw httpError("Request too large.", 413);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw httpError("Send a JSON body.");
    return body;
  }
  async function formFile(request, maxBytes, label) {
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file.arrayBuffer !== "function") throw httpError("Choose a " + label + " file first.");
    if (file.size < 1) throw httpError("The selected file is empty.");
    if (file.size > maxBytes) {
      throw httpError(label + " is " + (file.size / 1048576).toFixed(1) + " MB; the limit here is " +
        Math.round(maxBytes / 1048576) + " MB.", 413);
    }
    return { form, file, bytes: new Uint8Array(await file.arrayBuffer()) };
  }

  // ---- vault: upload / organize / share -------------------------------------

  async function vaultUpload(request, env) {
    const { form, file, bytes } = await formFile(request, LIMITS.uploadBytes, "File");
    const folder = cleanName(form.get("folder"));
    const record = await saveToVault(env, bytes, file.name || "upload.bin",
      file.type || "application/octet-stream",
      String(form.get("caption") || "").slice(0, 1024),
      { folder, tags: form.get("tags") || "", fav: form.get("fav") === "1" });
    await recordActivity(env, { kind: "vault", title: "Vault upload: " + record.filename, detail: record.size + " bytes", ok: true }).catch(() => {});
    return json({ uploaded: true, file: record, folder, limits: LIMITS }, 201);
  }

  async function vaultFiles(request, env, url) {
    const [listed, meta] = await Promise.all([
      listFiles(env, url.searchParams.get("q") || "", 100), readMeta(env)
    ]);
    const folder = url.searchParams.get("folder") || "";
    const tag = (url.searchParams.get("tag") || "").toLowerCase();
    const favOnly = url.searchParams.get("fav") === "1";
    const files = listed.files.map(f => {
      const m = meta.files[f.id] || {};
      return { ...f, folder: m.folder || null, tags: m.tags || [], fav: Boolean(m.fav) };
    }).filter(f =>
      (!folder || f.folder === folder) &&
      (!tag || f.tags.includes(tag)) &&
      (!favOnly || f.fav));
    const tags = [...new Set(Object.values(meta.files).flatMap(m => m.tags || []))].sort();
    return json({ files, folders: meta.folders, tags, totalMatched: listed.totalMatched, limits: LIMITS });
  }

  async function vaultMeta(request, env) {
    const body = await readBody(request);
    const meta = await readMeta(env);
    if (body.action === "create-folder") {
      const name = cleanName(body.name);
      if (!name) throw httpError("Name the folder first.");
      if (!meta.folders.includes(name)) meta.folders.push(name);
      meta.folders.sort();
      await writeMeta(env, meta);
      return json({ folders: meta.folders });
    }
    if (body.action === "delete-folder") {
      const name = cleanName(body.name);
      meta.folders = meta.folders.filter(f => f !== name);
      let moved = 0;
      for (const m of Object.values(meta.files)) if (m.folder === name) { m.folder = null; moved++; }
      await writeMeta(env, meta);
      return json({ folders: meta.folders, movedToUnfiled: moved, note: "Files were unfiled, never deleted." });
    }
    const fileId = String(body.fileId || "");
    if (!/^[a-f0-9-]{36}$/i.test(fileId)) throw httpError("A valid vault file ID is required.");
    const current = meta.files[fileId] || { folder: null, tags: [], fav: false };
    if ("folder" in body) current.folder = cleanName(body.folder);
    if ("tags" in body) current.tags = cleanTags(body.tags);
    if ("fav" in body) current.fav = Boolean(body.fav);
    meta.files[fileId] = current;
    if (current.folder && !meta.folders.includes(current.folder)) meta.folders.push(current.folder);
    meta.folders.sort();
    await writeMeta(env, meta);
    return json({ fileId, meta: current, folders: meta.folders });
  }

  async function shareCreate(request, env) {
    const body = await readBody(request);
    const fileId = String(body.fileId || "");
    const record = await getFileRecord(env, fileId).catch(e => { throw httpError(e.message, 404); });
    if (record.size > LIMITS.downloadBytes) {
      throw httpError("This file is over Telegram's 20 MB bot download limit, so a share link could not serve it. Split it with Big files instead.", 413);
    }
    const ttlMinutes = Math.max(0.02, Math.min(60 * 24 * 30, Number(body.ttlMinutes) || 60 * 24));
    const exp = Date.now() + ttlMinutes * 60000;
    const share = {
      id: crypto.randomUUID(), fileId, filename: record.filename, size: record.size,
      exp, createdAt: new Date().toISOString(), revoked: false, downloads: 0
    };
    const token = await signValue(env, "sh1.", { sid: share.id, fid: fileId, exp });
    if (!token) throw httpError("Share signing is not configured on this hub (no master key).", 503);
    const shares = await readShares(env);
    shares.push(share);
    await writeShares(env, shares);
    await recordActivity(env, { kind: "vault", title: "Share link created: " + record.filename, detail: "expires " + new Date(exp).toISOString(), ok: true }).catch(() => {});
    return json({ share: { ...share, state: "active" }, url: HUB_ORIGIN + "/share/" + token, expiresAt: new Date(exp).toISOString() }, 201);
  }

  async function shareList(env) {
    const shares = await readShares(env);
    return json({ shares: shares.map(s => ({ ...s, state: shareState(s) })).reverse() });
  }

  async function shareSetRevoked(env, id, revoked) {
    const shares = await readShares(env);
    const share = shares.find(s => s.id === id);
    if (!share) throw httpError("Share link not found.", 404);
    share.revoked = revoked;
    await writeShares(env, shares);
    return json({ share: { ...share, state: shareState(share) },
      note: revoked ? "Revoked. The change can take up to about a minute to reach every edge location."
                    : "Share link restored (Undo)." });
  }

  // Public, auth-exempt: the signed token IS the credential.
  async function handlePublic(request, env, url) {
    const token = decodeURIComponent(url.pathname.slice("/share/".length));
    const payload = await verifyValue(env, "sh1.", token);
    if (!payload) {
      // verifyValue also rejects expired payloads; say so honestly when
      // the shape is right but the clock ran out.
      return json({ error: "This share link is invalid or has expired." }, 410);
    }
    const { list: shares, found: share } = await findWithRetry(() => readShares(env), s => s.id === payload.sid);
    if (!share || share.fileId !== payload.fid) return json({ error: "This share link no longer exists." }, 404);
    if (share.revoked) return json({ error: "This share link was revoked by the owner." }, 410);
    if (shareState(share) === "expired") return json({ error: "This share link has expired." }, 410);
    share.downloads = Number(share.downloads || 0) + 1;
    await writeShares(env, shares);
    return downloadFile(payload.fid, env);
  }

  // ---- big files --------------------------------------------------------------

  async function bigUpload(request, env) {
    const { form, file, bytes } = await formFile(request, LIMITS.bigFileBytes, "Big file");
    const requested = Number(form.get("chunkBytes") || 0);
    const plan = chunkPlan(bytes.length, requested >= 65536 ? requested : LIMITS.chunkBytes);
    const wholeHash = await sha256Hex(bytes);
    const chunks = [];
    for (const part of plan.parts) {
      const slice = bytes.subarray(part.offset, part.offset + part.size);
      const hash = await sha256Hex(slice);
      const record = await uploadBytes(env, {
        bytes: slice,
        filename: (file.name || "bigfile") + ".part" + String(part.index + 1).padStart(3, "0") + "of" + String(plan.parts.length).padStart(3, "0"),
        mimeType: "application/octet-stream",
        caption: "Big-file chunk " + (part.index + 1) + "/" + plan.parts.length + " sha256:" + hash
      });
      chunks.push({ fileId: record.id, size: part.size, sha256: hash });
    }
    const manifest = {
      id: crypto.randomUUID(), filename: file.name || "bigfile.bin",
      mimeType: file.type || "application/octet-stream", size: bytes.length,
      sha256: wholeHash, chunkBytes: plan.chunkBytes, chunks,
      createdAt: new Date().toISOString()
    };
    const big = await readBig(env);
    big.push(manifest);
    await writeBig(env, big);
    await recordActivity(env, { kind: "vault", title: "Big file stored: " + manifest.filename, detail: chunks.length + " chunks, sha256 " + wholeHash.slice(0, 12), ok: true }).catch(() => {});
    return json({ manifest }, 201);
  }

  async function bigDownload(env, id) {
    const { found: manifest } = await findWithRetry(() => readBig(env), m => m.id === id);
    if (!manifest) throw httpError("Big-file manifest not found.", 404);
    const parts = [];
    for (const chunk of manifest.chunks) {
      const response = await downloadFile(chunk.fileId, env);
      if (!response.ok) throw httpError("A chunk could not be downloaded from Telegram (HTTP " + response.status + "). The file was not reassembled.", 502);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== chunk.size || await sha256Hex(bytes) !== chunk.sha256) {
        throw httpError("Chunk integrity check failed (SHA-256 mismatch). Refusing to serve a corrupted reassembly.", 502);
      }
      parts.push(bytes);
    }
    const whole = new Uint8Array(manifest.size);
    let offset = 0;
    for (const part of parts) { whole.set(part, offset); offset += part.length; }
    if (await sha256Hex(whole) !== manifest.sha256) {
      throw httpError("Whole-file integrity check failed (SHA-256 mismatch).", 502);
    }
    return new Response(whole, {
      status: 200,
      headers: {
        "content-type": manifest.mimeType || "application/octet-stream",
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(manifest.filename),
        "content-length": String(manifest.size),
        "x-hub-sha256": manifest.sha256,
        "cache-control": "no-store", "x-content-type-options": "nosniff"
      }
    });
  }

  // ---- media --------------------------------------------------------------------

  async function imageGen(request, env) {
    const body = await readBody(request);
    const prompt = String(body.prompt || "").trim().slice(0, LIMITS.promptChars);
    if (!prompt) throw httpError("Describe the image first.");
    let bytes = null, source = null, model = MODELS.image;
    try {
      const result = await aiRun(env, MODELS.image, { prompt, steps: 4 });
      bytes = await aiBytes(result, "image");
      if (bytes) source = "Workers AI";
    } catch (error) {
      if (error.status === 429) throw error;
      bytes = null;
    }
    if (!bytes) {
      // Keyless fallback lane, labeled in the response.
      const url = "https://image.pollinations.ai/prompt/" + encodeURIComponent(prompt) +
        "?width=1024&height=1024&nologo=true&seed=" + Math.floor(Math.random() * 1e9);
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(60000) }).catch(() => null);
      if (response?.ok) {
        const buf = new Uint8Array(await response.arrayBuffer());
        if (buf.length > 1024) { bytes = buf; source = "Pollinations (keyless fallback)"; model = "pollinations/flux"; }
      }
    }
    if (!bytes) throw httpError("Image generation failed on both the Workers AI and Pollinations free lanes. Nothing was faked.", 502);
    const mimeType = sniffImageMime(bytes);
    const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
    let file = null, saveError = null;
    if (body.save !== false) {
      try {
        file = await saveToVault(env, bytes, "hub-image-" + Date.now() + "." + ext, mimeType,
          "Generated: " + prompt.slice(0, 200), { folder: "Generated images", tags: "generated,image" });
      } catch (error) { saveError = String(error?.message || error).slice(0, 200); }
    }
    await recordActivity(env, { kind: "media", title: "Image generated", detail: source + " · " + prompt.slice(0, 80), ok: true }).catch(() => {});
    return json({ imageBase64: bytesToB64(bytes), mimeType, size: bytes.length, source, model, file, saveError });
  }

  async function mediaSave(request, env) {
    const body = await readBody(request, 16 * 1024 * 1024);
    let bytes;
    try { bytes = b64ToBytes(body.base64 || ""); } catch { throw httpError("Image data was not valid base64."); }
    if (bytes.length < 1 || bytes.length > LIMITS.imageBytes) throw httpError("Edited image must be between 1 byte and 10 MB.", 413);
    const mimeType = sniffImageMime(bytes);
    if (mimeType === "application/octet-stream") throw httpError("That data is not a recognized image (JPEG/PNG/GIF/WebP).");
    const filename = String(body.filename || "hub-edited-" + Date.now() + ".png").replace(/[^\w. -]/g, "_").slice(0, 120);
    const file = await saveToVault(env, bytes, filename, mimeType,
      String(body.caption || "Edited in hub").slice(0, 300),
      { folder: "Edited images", tags: "edited,image" });
    return json({ file }, 201);
  }

  async function ttsBytes(env, text) {
    let bytes = null, model = MODELS.tts;
    try {
      bytes = await aiBytes(await aiRun(env, MODELS.tts, { prompt: text, lang: "en" }), "audio");
    } catch (error) { if (error.status === 429) throw error; }
    if (!bytes) {
      model = MODELS.ttsFallback;
      bytes = await aiBytes(await aiRun(env, MODELS.ttsFallback, { text }), "audio");
    }
    if (!bytes || bytes.length < 100) throw httpError("Text-to-speech returned no audio. Nothing was faked.", 502);
    return { bytes, model, mimeType: sniffAudioMime(bytes) };
  }

  async function tts(request, env) {
    const body = await readBody(request);
    const text = String(body.text || "").trim().slice(0, LIMITS.ttsChars);
    if (!text) throw httpError("Type something to speak first.");
    const { bytes, model, mimeType } = await ttsBytes(env, text);
    let file = null, saveError = null;
    if (body.save) {
      const ext = mimeType === "audio/wav" ? "wav" : mimeType === "audio/ogg" ? "ogg" : "mp3";
      try {
        file = await saveToVault(env, bytes, "hub-voice-" + Date.now() + "." + ext, mimeType,
          "Spoken: " + text.slice(0, 200), { folder: "Voice notes", tags: "tts,audio" });
      } catch (error) { saveError = String(error?.message || error).slice(0, 200); }
    }
    return json({ audioBase64: bytesToB64(bytes), mimeType, size: bytes.length, model, file, saveError });
  }

  async function transcribeBytes(env, bytes) {
    let text = null, model = MODELS.transcribe, segments = null;
    try {
      const result = await aiRun(env, MODELS.transcribe, { audio: bytesToB64(bytes) });
      text = result?.text || result?.result?.text || null;
      segments = result?.segments || null;
    } catch (error) { if (error.status === 429) throw error; }
    if (!text) {
      model = MODELS.transcribeFallback;
      const result = await aiRun(env, MODELS.transcribeFallback, { audio: [...bytes] });
      text = result?.text || result?.result?.text || null;
      segments = result?.segments || result?.vtt || null;
    }
    if (typeof text !== "string") throw httpError("Transcription returned no text. Nothing was faked.", 502);
    return { text: text.trim(), model, segments };
  }

  async function transcribe(request, env) {
    const { file, bytes } = await formFile(request, LIMITS.audioBytes, "Audio");
    const result = await transcribeBytes(env, bytes);
    return json({ ...result, filename: file.name || null, size: bytes.length });
  }

  async function ocr(request, env) {
    const { file, bytes } = await formFile(request, LIMITS.imageBytes, "Image");
    const mime = sniffImageMime(bytes);
    if (mime === "application/octet-stream") throw httpError("That file is not a recognized image (JPEG/PNG/GIF/WebP).");
    const prompt = "Transcribe ALL text visible in this image exactly as written, preserving line breaks. Output only the transcribed text, no commentary. If there is no text, output exactly: NO TEXT FOUND";
    const pick = result => {
      const seen = [result, result?.result, result?.choices?.[0]?.message, result?.choices?.[0]];
      for (const node of seen) {
        if (!node || typeof node !== "object") continue;
        for (const field of ["answer", "caption", "description", "response", "text", "content"]) {
          if (typeof node[field] === "string" && node[field].trim()) return node[field];
        }
      }
      return null;
    };
    let text = null, model = MODELS.ocr, lastError = null;
    // Moondream 3.1 query task: image as base64 data URI, question,
    // answer out. (LLaVA/uForm lanes are deprecated; Llama vision needs
    // a license acceptance that is Blaze's call, not auto-submitted.)
    let rawKeys = "";
    const dataUri = "data:" + mime + ";base64," + bytesToB64(bytes);
    try {
      const rawResult = await aiRun(env, MODELS.ocr, {
        task: "query", image: [...bytes], question: prompt, reasoning: false, max_tokens: 1024
      });
      rawKeys = rawResult && typeof rawResult === "object" ? Object.keys(rawResult).join(",") : typeof rawResult;
      text = typeof rawResult === "string" && rawResult.trim() ? rawResult : pick(rawResult);
    } catch (error) { if (error.status === 429) throw error; lastError = error; }
    // Saved-key vision lanes (free tiers Blaze already connected).
    if (!text) {
      const geminiKeys = await getProviderKeys(env, "gemini").catch(() => []);
      if (geminiKeys.length) {
        const geminiModel = getDefaultModel("gemini") || "gemini-3.5-flash-lite";
        try {
          const response = await fetchImpl(
            "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(geminiModel) + ":generateContent",
            { method: "POST",
              headers: { "content-type": "application/json", "x-goog-api-key": geminiKeys[0].value },
              body: JSON.stringify({ contents: [{ parts: [
                { text: prompt },
                { inline_data: { mime_type: mime, data: bytesToB64(bytes) } }
              ] }], generationConfig: { temperature: 0, maxOutputTokens: 1024 } }),
              signal: AbortSignal.timeout(60000) });
          const data = await response.json().catch(() => null);
          if (!response.ok) throw new Error("Gemini vision HTTP " + response.status);
          text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || null;
          if (text) model = "gemini/" + geminiModel + " (saved key)";
        } catch (error) { lastError = error; }
      }
    }
    if (!text) {
      const groqKeys = await getProviderKeys(env, "groq").catch(() => []);
      if (groqKeys.length) {
        const groqModel = "meta-llama/llama-4-scout-17b-16e-instruct";
        try {
          const response = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + groqKeys[0].value },
            body: JSON.stringify({ model: groqModel, temperature: 0, max_tokens: 1024,
              messages: [{ role: "user", content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: dataUri } }
              ] }] }),
            signal: AbortSignal.timeout(60000) });
          const data = await response.json().catch(() => null);
          if (!response.ok) throw new Error("Groq vision HTTP " + response.status);
          text = data?.choices?.[0]?.message?.content || null;
          if (text) model = "groq/" + groqModel + " (saved key)";
        } catch (error) { lastError = error; }
      }
    }
    if (!text || !String(text).trim()) {
      throw httpError("OCR could not read this image on the free vision lanes (" +
        String(lastError?.message || ("empty result, fields: " + rawKeys)).slice(0, 160) +
        "). Save a free Gemini or Groq key in Providers for a vision lane, or accept Meta's Llama vision license. Nothing was faked.", 502);
    }
    return json({ text: String(text).trim(), model, filename: file.name || null,
      note: "Vision-model OCR: great on clear text, can misread handwriting or tiny print. Check before trusting." });
  }

  async function voice(request, env) {
    const { bytes } = await formFile(request, LIMITS.audioBytes, "Audio");
    const heard = await transcribeBytes(env, bytes);
    if (!heard.text) throw httpError("No speech was heard in that recording. Try again closer to the mic.", 422);
    const reply = await callChat(env, [
      { role: "system", content: "You are Blaze's hub assistant in a voice conversation. Answer in 1-3 short spoken sentences. No markdown, no lists." },
      { role: "user", content: heard.text }
    ]);
    const spoken = await ttsBytes(env, String(reply).slice(0, LIMITS.ttsChars));
    return json({
      transcript: heard.text, reply: String(reply),
      audioBase64: bytesToB64(spoken.bytes), mimeType: spoken.mimeType,
      models: { transcribe: heard.model, tts: spoken.model }
    });
  }

  async function overview(env) {
    const [meta, shares, big] = await Promise.all([readMeta(env), readShares(env), readBig(env)]);
    return json({
      models: MODELS, limits: LIMITS,
      folders: meta.folders,
      organizedFiles: Object.keys(meta.files).length,
      shares: shares.map(s => ({ ...s, state: shareState(s) })).reverse(),
      bigfiles: big.map(m => ({ id: m.id, filename: m.filename, size: m.size, sha256: m.sha256,
        chunkBytes: m.chunkBytes, chunkCount: m.chunks.length, createdAt: m.createdAt })).reverse(),
      aiBound: Boolean(env.AI),
      notes: {
        imageEdit: "Real canvas edits in your browser: resize/upscale (interpolation, not AI), uniform-background removal, brightness/contrast/sharpen. AI background removal and AI super-resolution are not in the free lane.",
        share: "Share links are signed and expire on time everywhere; revoking can take up to about a minute to reach every edge location.",
        bigFiles: "Chunks are at most 19 MB so each stays under Telegram's 20 MB bot download limit. One upload request is capped at 100 MB (Worker memory)."
      }
    });
  }

  async function handle(request, env, url) {
    const path = url.pathname, method = request.method;
    try {
      if (path === "/api/wave4/overview" && method === "GET") return await overview(env);
      if (path === "/api/vault/upload" && method === "POST") return await vaultUpload(request, env);
      if (path === "/api/vault/files" && method === "GET") return await vaultFiles(request, env, url);
      if (path === "/api/vault/meta" && method === "POST") return await vaultMeta(request, env);
      if (path === "/api/vault/share" && method === "POST") return await shareCreate(request, env);
      if (path === "/api/vault/share" && method === "GET") return await shareList(env);
      const shareMatch = path.match(/^\/api\/vault\/share\/([a-f0-9-]{36})(\/restore)?$/i);
      if (shareMatch && method === "DELETE" && !shareMatch[2]) return await shareSetRevoked(env, shareMatch[1], true);
      if (shareMatch && method === "POST" && shareMatch[2]) return await shareSetRevoked(env, shareMatch[1], false);
      if (path === "/api/bigfiles" && method === "POST") return await bigUpload(request, env);
      if (path === "/api/bigfiles" && method === "GET") {
        const big = await readBig(env);
        return json({ bigfiles: big.map(m => ({ id: m.id, filename: m.filename, size: m.size,
          sha256: m.sha256, chunkBytes: m.chunkBytes, chunkCount: m.chunks.length, createdAt: m.createdAt })).reverse(), limits: LIMITS });
      }
      const bigMatch = path.match(/^\/api\/bigfiles\/([a-f0-9-]{36})(\/download|\/restore)?$/i);
      if (bigMatch && method === "GET" && bigMatch[2] === "/download") return await bigDownload(env, bigMatch[1]);
      if (bigMatch && method === "DELETE" && !bigMatch[2]) {
        const { list: big, found: manifest } = await findWithRetry(() => readBig(env), m => m.id === bigMatch[1]);
        if (!manifest) throw httpError("Big-file manifest not found.", 404);
        await writeBig(env, big.filter(m => m.id !== bigMatch[1]));
        return json({ deleted: true, manifest,
          note: "Manifest removed. The chunks themselves stay in your Telegram channel (the bot cannot delete channel posts it did not just send); Undo restores the manifest." });
      }
      if (bigMatch && method === "POST" && bigMatch[2] === "/restore") {
        const body = await readBody(request, 262144);
        const manifest = body.manifest;
        if (!manifest || manifest.id !== bigMatch[1] || !Array.isArray(manifest.chunks)) throw httpError("Send the manifest to restore.");
        const big = await readBig(env);
        if (!big.some(m => m.id === manifest.id)) { big.push(manifest); await writeBig(env, big); }
        return json({ restored: true, id: manifest.id });
      }
      if (path === "/api/media/image" && method === "POST") return await imageGen(request, env);
      if (path === "/api/media/save" && method === "POST") return await mediaSave(request, env);
      if (path === "/api/media/tts" && method === "POST") return await tts(request, env);
      if (path === "/api/media/transcribe" && method === "POST") return await transcribe(request, env);
      if (path === "/api/media/ocr" && method === "POST") return await ocr(request, env);
      if (path === "/api/media/voice" && method === "POST") return await voice(request, env);
      return null;
    } catch (error) {
      return json({ error: String(error?.message || "Wave 4 request failed.").slice(0, 300) }, error?.status || 400);
    }
  }

  return { handle, handlePublic, overview };
}
