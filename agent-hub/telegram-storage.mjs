const json = (value, status = 200, extra = {}) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra }
});

const MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_DOWNLOAD = 20 * 1024 * 1024;
const TOKEN_KEY = "telegram:bot_token";
// One vault, one channel. The established Onion Core storage channel
// (2026-10-30, @onioncore_ai_bot admin) is the canonical vault; the
// "Blaze Cloud Vault" title from the Dec 6 hub build is accepted too so
// either name verifies against the same single index.
export const VAULT_CHANNEL_TITLES = ["Onion Core Storage", "Blaze Cloud Vault"];

const toB64 = bytes => btoa(String.fromCharCode(...bytes));
const fromB64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));

async function encryptSecret(env, value) {
  if (!env.MASTER_KEY) throw new Error("Encrypted storage is not configured.");
  const key = await crypto.subtle.importKey("raw", fromB64(env.MASTER_KEY), { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  return JSON.stringify({ iv: toB64(iv), data: toB64(new Uint8Array(data)) });
}

async function decryptSecret(env, saved) {
  if (!saved) return null;
  if (!env.MASTER_KEY) throw new Error("Encrypted storage is not configured.");
  const item = JSON.parse(saved);
  const key = await crypto.subtle.importKey("raw", fromB64(env.MASTER_KEY), { name: "AES-GCM" }, false, ["decrypt"]);
  const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(item.iv) }, key, fromB64(item.data));
  return new TextDecoder().decode(data);
}

async function readTelegramToken(env) {
  return decryptSecret(env, await env.VAULT.get(TOKEN_KEY));
}

async function telegramCall(token, method, body = {}) {
  let response;
  try {
    response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(method === "getUpdates" ? 22000 : 20000)
    });
  } catch {
    throw new Error("Could not reach Telegram. Check the connection and try again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true) {
    const description = String(data?.description || "");
    if (method === "getMe") throw new Error("Telegram rejected the bot token. Check the token in BotFather.");
    if (method === "getUpdates" && /webhook/i.test(description)) {
      throw new Error("This bot already has a webhook configured. The setup will not replace or remove it.");
    }
    if (method === "getChatMember") throw new Error("Telegram could not verify the bot's channel permissions. Confirm it is a channel administrator with Post Messages enabled.");
    throw new Error("Telegram " + method + " failed. " + (description.slice(0, 180) || "Try again."));
  }
  return data.result;
}

async function botDetails(env) {
  const raw = await env.VAULT.get("telegram:bot");
  return raw ? JSON.parse(raw) : null;
}

async function channelDetails(env) {
  const raw = await env.VAULT.get("telegram:channel");
  return raw ? JSON.parse(raw) : null;
}

export async function telegramStatus(env) {
  const [saved, bot, channel, count] = await Promise.all([
    env.VAULT.get(TOKEN_KEY),
    botDetails(env),
    channelDetails(env),
    env.VAULT.get("telegram:file_count")
  ]);
  return {
    configured: Boolean(saved),
    botUsername: bot?.username || null,
    botFirstName: bot?.firstName || null,
    channelConnected: Boolean(channel),
    channelTitle: channel?.title || null,
    channelVerifiedAt: channel?.verifiedAt || null,
    fileCount: Number(count || 0),
    limits: { uploadBytes: MAX_UPLOAD, downloadBytes: MAX_DOWNLOAD },
    storageNote: "Telegram Bot API upload and download limits apply. This is a private file store, not a guaranteed backup service."
  };
}

export async function configureTelegram(env, suppliedToken) {
  const token = String(suppliedToken || "").trim();
  if (!/^[0-9]{5,}:[A-Za-z0-9_-]{20,}$/.test(token) || token.length > 200) {
    throw new Error("Enter a valid Telegram bot token from BotFather.");
  }
  const existingBot = await botDetails(env);
  const verified = await telegramCall(token, "getMe");
  if (!verified?.is_bot || !Number.isInteger(verified.id)) {
    throw new Error("The Telegram account is not a valid bot.");
  }
  if (existingBot && existingBot.id !== verified.id) {
    throw new Error("A different Telegram bot is already connected. Disconnect it before replacing it.");
  }
  const encrypted = await encryptSecret(env, token);
  await env.VAULT.put(TOKEN_KEY, encrypted);
  await env.VAULT.put("telegram:bot", JSON.stringify({
    id: verified.id,
    username: verified.username || null,
    firstName: verified.first_name || null,
    configuredAt: new Date().toISOString()
  }));
  return { configured: true, botUsername: verified.username || null, botFirstName: verified.first_name || null };
}

export async function discoverTelegramChannel(env) {
  const token = await readTelegramToken(env);
  if (!token) throw new Error("Connect the Telegram bot first.");
  const bot = await botDetails(env);
  if (!bot) throw new Error("Connect the Telegram bot first.");

  const webhook = await telegramCall(token, "getWebhookInfo");
  if (webhook?.url) {
    throw new Error("This bot already has a webhook configured. The setup will not replace or remove it.");
  }

  // Long-poll briefly so discovery can receive a pending or just-arriving channel post.
  // Do not call deleteWebhook: an existing webhook may belong to another integration.
  const updates = await telegramCall(token, "getUpdates", {
    limit: 100,
    timeout: 15,
    allowed_updates: ["channel_post", "edited_channel_post"]
  });
  const candidates = [];
  for (const update of Array.isArray(updates) ? updates : []) {
    for (const key of ["channel_post", "edited_channel_post"]) {
      const post = update?.[key];
      if (post?.chat?.type === "channel" && VAULT_CHANNEL_TITLES.includes(post.chat.title)) {
        candidates.push({ post, updateId: Number(update.update_id || 0) });
      }
    }
  }
  candidates.sort((a, b) => b.updateId - a.updateId || Number(b.post.message_id || 0) - Number(a.post.message_id || 0));
  const match = candidates[0];
  if (!match) {
    const channelPosts = (Array.isArray(updates) ? updates : []).flatMap(update =>
      [update?.channel_post, update?.edited_channel_post].filter(post => post?.chat?.type === "channel")
    );
    const otherTitles = [...new Set(channelPosts.map(post => String(post.chat.title || "untitled channel")))];
    const detail = channelPosts.length
      ? "Telegram returned channel posts, but none matched the expected channel title."
      : "Telegram returned no channel posts in the bot's pending update queue.";
    const seen = otherTitles.length ? " Channel titles received: " + otherTitles.slice(0, 5).join(", ") + "." : "";
    throw new Error("Could not discover the vault channel (" + VAULT_CHANNEL_TITLES.join(" / ") + "). " + detail + seen + " The bot token and existing webhook settings were left unchanged.");
  }

  const chat = match.post.chat;
  const member = await telegramCall(token, "getChatMember", { chat_id: chat.id, user_id: bot.id });
  const isAdmin = member?.status === "administrator" || member?.status === "creator";
  if (!isAdmin || (member?.status !== "creator" && member?.can_post_messages !== true)) {
    throw new Error("The bot is not verified as a channel administrator with Post Messages permission.");
  }

  const channel = {
    id: String(chat.id),
    title: chat.title,
    verifiedAt: new Date().toISOString(),
    botId: bot.id,
    botUsername: bot.username || null
  };
  await env.VAULT.put("telegram:channel", JSON.stringify(channel));
  return { connected: true, channelTitle: channel.title, botUsername: channel.botUsername, permission: "administrator with Post Messages" };
}


export function normalizeTelegramChatId(input) {
  const value = String(input || "").trim();
  if (!value || value.length > 300) throw new Error("Enter the private channel ID or a message link from that channel.");
  let url = null;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : "https://" + value);
  } catch {}
  if (url && (url.hostname === "t.me" || url.hostname === "www.t.me")) {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "c" && /^\d{6,20}$/.test(parts[1] || "")) return "-100" + parts[1];
    if (parts[0] && /^[A-Za-z0-9_]{5,32}$/.test(parts[0])) return "@" + parts[0];
  }
  if (/^-100\d{6,20}$/.test(value)) return value;
  if (/^@[A-Za-z0-9_]{5,32}$/.test(value)) return value;
  throw new Error("That does not look like a Telegram channel ID or message link. Use a -100… ID or a t.me/c/… message link.");
}

export async function verifyTelegramChannel(env, input) {
  const token = await readTelegramToken(env);
  if (!token) throw new Error("Connect the Telegram bot first.");
  const bot = await botDetails(env);
  if (!bot) throw new Error("Connect the Telegram bot first.");
  const chatId = normalizeTelegramChatId(input);
  const chat = await telegramCall(token, "getChat", { chat_id: chatId });
  if (chat?.type !== "channel") throw new Error("That Telegram chat is not a channel.");
  if (!VAULT_CHANNEL_TITLES.includes(chat.title)) {
    throw new Error("The channel title returned by Telegram does not match a known vault name (" + VAULT_CHANNEL_TITLES.join(" / ") + ").");
  }
  const member = await telegramCall(token, "getChatMember", { chat_id: chat.id, user_id: bot.id });
  const isAdmin = member?.status === "administrator" || member?.status === "creator";
  if (!isAdmin || (member?.status !== "creator" && member?.can_post_messages !== true)) {
    throw new Error("The bot is not verified as a channel administrator with Post Messages permission.");
  }
  const channel = {
    id: String(chat.id),
    title: chat.title,
    verifiedAt: new Date().toISOString(),
    botId: bot.id,
    botUsername: bot.username || null
  };
  await env.VAULT.put("telegram:channel", JSON.stringify(channel));
  return { connected: true, channelTitle: channel.title, botUsername: channel.botUsername, permission: "administrator with Post Messages" };
}

function safeFilename(value) {
  const name = String(value || "download.bin").replaceAll(String.fromCharCode(13), "").replaceAll(String.fromCharCode(10), "").replaceAll("/", "_").replaceAll(String.fromCharCode(92), "_").trim();
  return name.slice(0, 180) || "download.bin";
}

export async function listTelegramFiles(env, query = "", limit = 100) {
  const channel = await channelDetails(env);
  if (!channel) throw new Error("Connect and verify the Telegram storage channel first.");
  const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 100));
  const listed = await env.VAULT.list({ prefix: "telegram:file:", limit: 1000 });
  const q = String(query || "").trim().toLowerCase();
  const files = [];
  for (const key of listed.keys) {
    const raw = await env.VAULT.get(key.name);
    if (!raw) continue;
    const item = JSON.parse(raw);
    if (!q || (item.filename + " " + (item.caption || "")).toLowerCase().includes(q)) {
      files.push({
        id: item.id,
        filename: item.filename,
        mimeType: item.mimeType,
        size: item.size,
        uploadedAt: item.uploadedAt,
        caption: item.caption || null
      });
    }
  }
  files.sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  return { files: files.slice(0, boundedLimit), totalMatched: files.length, truncated: Boolean(listed.list_complete === false) };
}

async function uploadTelegramFile(request, env) {
  const token = await readTelegramToken(env);
  const channel = await channelDetails(env);
  if (!token || !channel) return json({ error: "Connect and verify the Telegram storage channel first." }, 409);
  const form = await request.formData();
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function" || typeof file.size !== "number") {
    return json({ error: "Choose a file to upload." }, 400);
  }
  if (file.size < 1) return json({ error: "The selected file is empty." }, 400);
  if (file.size > MAX_UPLOAD) return json({ error: "Telegram Bot API uploads are limited to 50 MB per file." }, 413);

  const outgoing = new FormData();
  outgoing.append("chat_id", channel.id);
  outgoing.append("document", file, safeFilename(file.name));
  const caption = String(form.get("caption") || "").slice(0, 1024);
  if (caption) outgoing.append("caption", caption);
  outgoing.append("disable_notification", "true");
  const response = await fetch("https://api.telegram.org/bot" + token + "/sendDocument", {
    method: "POST",
    body: outgoing,
    signal: AbortSignal.timeout(60000)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok !== true || !result.result?.document?.file_id) {
    const detail = String(result?.description || "").slice(0, 180);
    return json({ error: "Telegram could not store this file. " + (detail || "Try again with a smaller file.") }, 502);
  }

  const document = result.result.document;
  const id = crypto.randomUUID();
  const record = {
    id,
    filename: safeFilename(document.file_name || file.name),
    mimeType: document.mime_type || file.type || "application/octet-stream",
    size: Number(document.file_size || file.size),
    telegramFileId: document.file_id,
    telegramFileUniqueId: document.file_unique_id || null,
    messageId: result.result.message_id,
    uploadedAt: new Date().toISOString(),
    caption: String(form.get("caption") || "").slice(0, 1024)
  };
  await env.VAULT.put("telegram:file:" + id, JSON.stringify(record));
  const count = Number(await env.VAULT.get("telegram:file_count") || 0) + 1;
  await env.VAULT.put("telegram:file_count", String(count));
  return json({
    uploaded: true,
    file: { id, filename: record.filename, mimeType: record.mimeType, size: record.size, uploadedAt: record.uploadedAt }
  }, 201);
}

// Wave 4: upload raw bytes (generated media, big-file chunks) through
// the same bot/channel/index path as the form upload above.
export async function uploadTelegramBytes(env, { bytes, filename, mimeType, caption }) {
  const token = await readTelegramToken(env);
  const channel = await channelDetails(env);
  if (!token || !channel) throw new Error("Connect and verify the Telegram storage channel first.");
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.length < 1) throw new Error("The file is empty.");
  if (view.length > MAX_UPLOAD) throw new Error("Telegram Bot API uploads are limited to 50 MB per file.");
  const outgoing = new FormData();
  outgoing.append("chat_id", channel.id);
  outgoing.append("document", new Blob([view], { type: mimeType || "application/octet-stream" }), safeFilename(filename));
  if (caption) outgoing.append("caption", String(caption).slice(0, 1024));
  outgoing.append("disable_notification", "true");
  const response = await fetch("https://api.telegram.org/bot" + token + "/sendDocument", {
    method: "POST", body: outgoing, signal: AbortSignal.timeout(90000)
  });
  const result = await response.json().catch(() => null);
  // Telegram reclassifies some uploads: an MP3 sent as a document comes
  // back as `audio`, a photo as `photo[]`. Accept whichever file object
  // it returns instead of demanding `document`.
  const document = result?.result?.document || result?.result?.audio ||
    result?.result?.voice || result?.result?.video ||
    (Array.isArray(result?.result?.photo) ? result.result.photo.at(-1) : null);
  if (!response.ok || !result || result.ok !== true || !document?.file_id) {
    const detail = String(result?.description || "").slice(0, 180);
    throw new Error("Telegram could not store this file. " + (detail || "Try again with a smaller file."));
  }
  const id = crypto.randomUUID();
  const record = {
    id,
    filename: safeFilename(document.file_name || filename),
    mimeType: document.mime_type || mimeType || "application/octet-stream",
    size: Number(document.file_size || view.length),
    telegramFileId: document.file_id,
    telegramFileUniqueId: document.file_unique_id || null,
    messageId: result.result.message_id,
    uploadedAt: new Date().toISOString(),
    caption: String(caption || "").slice(0, 1024)
  };
  await env.VAULT.put("telegram:file:" + id, JSON.stringify(record));
  const count = Number(await env.VAULT.get("telegram:file_count") || 0) + 1;
  await env.VAULT.put("telegram:file_count", String(count));
  return { id, filename: record.filename, mimeType: record.mimeType, size: record.size, uploadedAt: record.uploadedAt };
}

export async function getTelegramFileRecord(env, id) {
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error("A valid Telegram vault file ID is required.");
  const channel = await channelDetails(env);
  if (!channel) throw new Error("Connect and verify the Telegram storage channel first.");
  const raw = await env.VAULT.get("telegram:file:" + id);
  if (!raw) throw new Error("The requested Telegram vault file was not found.");
  const item = JSON.parse(raw);
  return {
    id: item.id,
    filename: item.filename,
    mimeType: item.mimeType || "application/octet-stream",
    size: Number(item.size)
  };
}

export async function downloadTelegramFile(id, env) {
  const token = await readTelegramToken(env);
  if (!token) return json({ error: "Telegram bot is not connected." }, 409);
  const raw = await env.VAULT.get("telegram:file:" + id);
  if (!raw) return json({ error: "File not found." }, 404);
  const item = JSON.parse(raw);
  if (Number(item.size) > MAX_DOWNLOAD) {
    return json({ error: "Telegram Bot API downloads are limited to 20 MB. The file is stored, but this bot API cannot download it." }, 413);
  }
  const file = await telegramCall(token, "getFile", { file_id: item.telegramFileId });
  if (!file?.file_path) return json({ error: "Telegram did not return a download path." }, 502);
  const response = await fetch("https://api.telegram.org/file/bot" + token + "/" + file.file_path, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) return json({ error: "Telegram file download failed." }, 502);
  const filename = safeFilename(item.filename);
  return new Response(response.body, {
    status: 200,
    headers: {
      "content-type": item.mimeType || "application/octet-stream",
      "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(filename),
      "content-length": String(item.size),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

export async function readTelegramTextFile(env, id) {
  const raw = await env.VAULT.get("telegram:file:" + id);
  if (!raw) throw new Error("File not found.");
  const item = JSON.parse(raw);
  const filename = String(item.filename || "").toLowerCase();
  const blockedTerms = ["private", "secret", "credential", "password", "token", "api_key", "access_key", "id_rsa", "id_ed25519"];
  if (filename === ".env" || filename.startsWith(".env.") || blockedTerms.some(term => filename.includes(term))) {
    throw new Error("This filename looks like a secrets file and is blocked from agent-side reading.");
  }
  const extension = filename.includes(".") ? filename.split(".").pop() : "";
  const allowed = ["txt","md","markdown","csv","json","js","mjs","cjs","ts","tsx","jsx","py","html","htm","css","xml","yaml","yml","toml","sh","bash","sql","log","ini","conf","java","kt","rs","go","c","h","cpp","hpp","cs","rb","php","swift","dart","gradle","properties"];
  if (["pem", "key", "p12", "pfx", "jks", "keystore", "asc", "gpg"].includes(extension)) throw new Error("Private-key and credential container files are blocked from agent-side reading.");
  if (!allowed.includes(extension)) throw new Error("Agent reading is limited to recognized text and source-code file types.");
  const response = await downloadTelegramFile(id, env);
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || "Could not download the file.");
  }
  const content = await response.text();
  if (content.includes(String.fromCharCode(0))) throw new Error("This file does not appear to be plain text.");
  const maxChars = 50000;
  return {
    file: { id: item.id, filename: item.filename, size: item.size, mimeType: item.mimeType },
    content: content.slice(0, maxChars),
    truncated: content.length > maxChars,
    maxChars
  };
}

export async function handleTelegramRequest(request, env) {
  const url = new URL(request.url);
  try {
    if (url.pathname === "/api/telegram/status" && request.method === "GET") {
      return json(await telegramStatus(env));
    }
    if (url.pathname === "/api/telegram/configure" && request.method === "POST") {
      const length = Number(request.headers.get("content-length") || 0);
      if (length > 4096) return json({ error: "Request too large." }, 413);
      const body = await request.json().catch(() => null);
      const result = await configureTelegram(env, body?.token);
      return json(result);
    }
    if (url.pathname === "/api/telegram/discover" && request.method === "POST") {
      return json(await discoverTelegramChannel(env));
    }
    if (url.pathname === "/api/telegram/verify-channel" && request.method === "POST") {
      const length = Number(request.headers.get("content-length") || 0);
      if (length > 4096) return json({ error: "Request too large." }, 413);
      const body = await request.json().catch(() => null);
      return json(await verifyTelegramChannel(env, body?.chatId));
    }
    if (url.pathname === "/api/telegram/files" && request.method === "GET") {
      const result = await listTelegramFiles(env, url.searchParams.get("q") || "", url.searchParams.get("limit") || 100);
      return json(result);
    }
    if (url.pathname === "/api/telegram/files" && request.method === "POST") {
      return await uploadTelegramFile(request, env);
    }
    const fileContentPrefix = "/api/telegram/files/";
    if (url.pathname.startsWith(fileContentPrefix) && url.pathname.endsWith("/content") && request.method === "GET") {
      const id = url.pathname.slice(fileContentPrefix.length, -"/content".length);
      if (id) return json(await readTelegramTextFile(env, id));
    }
    const download = url.pathname.match(/^\/api\/telegram\/files\/([a-f0-9-]+)\/download$/i);
    if (download && request.method === "GET") {
      return await downloadTelegramFile(download[1], env);
    }
    return json({ error: "Not found." }, 404);
  } catch (error) {
    return json({ error: String(error?.message || "Telegram storage request failed.").slice(0, 240) }, 400);
  }
}

export const telegramSetupHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Telegram Cloud Vault · AI Agent Hub</title>
<style>
:root{--bg:#070b14;--bg2:#0b1220;--surface:#0e1626;--surface2:#13203a;--surface3:#182a4a;--border:#22314f;--border2:#2e4066;--text:#eef3ff;--muted:#9db0d0;--accent:#7aa2ff;--accent-ink:#0a1226;--ok:#3ddc97;--warn:#ffc24d;--bad:#ff6b7a;--shadow:0 16px 40px rgba(0,0,0,.35);--spring:cubic-bezier(.22,1,.36,1);color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
html[data-theme="light"]{--bg:#eef2fa;--bg2:#e2eaf8;--surface:#fff;--surface2:#f2f6ff;--surface3:#e6eeff;--border:#cfdcf2;--border2:#b3c6e8;--text:#12203d;--muted:#4d628a;--accent:#2f5fe0;--accent-ink:#fff;--ok:#0a9d5c;--warn:#b97a06;--bad:#d92d42;--shadow:0 16px 40px rgba(30,55,110,.14);color-scheme:light}
*{box-sizing:border-box}html,body{overflow-x:hidden}
body{margin:0;min-height:100dvh;background:radial-gradient(900px 520px at 85% -10%,rgba(64,110,230,.28),transparent),var(--bg);color:var(--text)}
main{width:100%;max-width:820px;margin:0 auto;padding:24px 16px calc(48px + env(safe-area-inset-bottom))}
.top{display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:24px}
.eyebrow{color:var(--accent);font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase}
.title{font-size:clamp(26px,6vw,38px);font-weight:800;letter-spacing:-.03em;margin:8px 0}
.muted{color:var(--muted);line-height:1.55}.tiny{font-size:12px}
.back{color:var(--text);text-decoration:none;background:var(--surface3);border:1px solid var(--border2);border-radius:12px;padding:12px 16px;font-weight:700;min-height:44px;display:inline-flex;align-items:center}
.panel{background:linear-gradient(180deg,var(--surface2),var(--surface));border:1px solid var(--border);border-radius:20px;padding:20px;margin:16px 0;box-shadow:var(--shadow);min-width:0;animation:rise .35s var(--spring) both}
@keyframes rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
.panel h2{font-size:17px;margin:0 0 8px}
label{display:block;font-size:13px;font-weight:600;color:var(--muted);margin:16px 0 8px}
input{width:100%;min-width:0;background:var(--bg2);border:1px solid var(--border2);border-radius:12px;color:var(--text);padding:12px 16px;font:inherit;min-height:48px;outline:none}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(122,162,255,.25)}
button{font:inherit;cursor:pointer;border:0;border-radius:12px;min-height:48px;padding:8px 16px;background:var(--accent);color:var(--accent-ink);font-weight:700;transition:transform .18s var(--spring),opacity .18s;flex-shrink:0}
button:active{transform:scale(.96)}button:disabled{opacity:.55}
button.secondary{background:var(--surface3);color:var(--text);border:1px solid var(--border2)}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:16px}
.hidden{display:none!important}
.status{font-size:15px;line-height:1.55;overflow-wrap:break-word}
.good{color:var(--ok);font-weight:700}.warn{color:var(--warn);font-weight:700}
.message{font-size:14px;color:var(--muted);margin-top:12px;white-space:pre-wrap;overflow-wrap:break-word;line-height:1.5}
.file{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid var(--border);min-width:0}
.file div{min-width:0}.file strong{display:block;overflow-wrap:break-word}.file small{color:var(--muted)}
.secret-input{-webkit-text-security:disc;user-select:text!important;-webkit-user-select:text!important;-webkit-touch-callout:default}.secret-input.revealed{-webkit-text-security:none}
</style><script>document.documentElement.dataset.theme=localStorage.getItem("agent_hub_theme")||"dark";</script></head><body><main>
<div class="top"><div><div class="eyebrow">Private file storage</div><div class="title">Telegram Cloud Vault</div><div class="muted">One private file store for AI Agent Hub and Onion Browser.</div></div><a class="back" href="/">Back to AI Agent Hub</a></div>
<section id="login" class="panel"><h2>Unlock your workspace</h2><p class="muted">Use the same private workspace token as the AI Agent Hub. It is stored only in this browser.</p><label for="workspaceToken">Workspace access token</label><input class="secret-input" id="workspaceToken" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text"><div class="row"><button id="pasteToken" class="secondary" type="button">Paste token</button><button id="unlock">Unlock</button></div><div id="loginMsg" class="message"></div></section>
<div id="app" class="hidden">
<section class="panel"><h2>Connection status</h2><div id="status" class="status">Checking connection…</div><div class="row"><button id="refresh" class="secondary">Refresh status</button><button id="discover" class="secondary hidden">Find private channel</button></div><div id="statusMsg" class="message"></div></section>
<section id="verifyPanel" class="panel hidden"><h2>Verify the existing private channel directly</h2><p class="muted">If automatic discovery cannot see the channel post, paste its private message link or channel ID. This checks the existing bot's access without changing its webhook or sending a new test post.</p><label for="channelId">Private channel ID or message link</label><input id="channelId" inputmode="url" autocomplete="off" placeholder="-100… or https://t.me/c/…/…"><button id="verifyChannel">Verify existing channel</button><div id="verifyMsg" class="message"></div></section>
<section id="connectPanel" class="panel"><h2>Connect your BotFather bot</h2><p class="muted">Enter the bot token here. It is sent directly to this private Hub over HTTPS, encrypted before storage, and never returned to the browser. Do not paste it into chat.</p><label for="botToken">Telegram bot token</label><input class="secret-input" id="botToken" type="text" autocomplete="new-password" placeholder="Paste token from BotFather" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text"><button id="connect">Connect bot securely</button><div id="connectMsg" class="message"></div></section>
<section id="filesPanel" class="panel hidden"><h2>Files</h2><p class="muted tiny">Bot API limits: up to 50 MB per upload; downloads through the bot are limited to 20 MB.</p><label for="fileInput">Choose a file</label><input id="fileInput" type="file"><label for="caption">Optional note</label><input id="caption" maxlength="1024" placeholder="What is this file?"><button id="upload">Upload to private channel</button><div id="uploadMsg" class="message"></div><div class="row"><button id="reloadFiles" class="secondary">Refresh files</button></div><div id="files" style="margin-top:12px"></div></section>
</div>
</main>
<script>
const $=id=>document.getElementById(id);
const recoveryMatch=location.hash.match(/^#access=([A-Za-z0-9_.-]+)$/);if(recoveryMatch){localStorage.setItem("agent_hub_token",recoveryMatch[1]);history.replaceState(null,"",location.pathname+location.search);}
let token=localStorage.getItem("agent_hub_token")||"";
function auth(){return {"Authorization":"Bearer "+token};}
async function api(path,options={}){const r=await fetch(path,{...options,headers:{...auth(),...(options.headers||{})}});const type=r.headers.get("content-type")||"";const d=type.includes("application/json")?await r.json().catch(()=>({error:"Invalid response"})):null;if(!r.ok)throw new Error(d?.error||"Request failed ("+r.status+").");return d;}
function showApp(){ $("login").classList.add("hidden");$("app").classList.remove("hidden"); }
async function refreshStatus(){
 try{
  const d=await api("/api/telegram/status");
  $("status").replaceChildren();
  const line=document.createElement("div");line.className=d.channelConnected?"good":"warn";
  line.textContent=d.channelConnected?"Connected · "+d.channelTitle:"Bot "+(d.configured?"connected · @"+(d.botUsername||"unknown"):"not connected")+" · private channel not verified";
  const detail=document.createElement("div");detail.className="muted tiny";detail.style.marginTop="6px";
  detail.textContent=d.fileCount+" indexed files · "+(d.limits.uploadBytes/1048576)+" MB upload limit · "+(d.limits.downloadBytes/1048576)+" MB bot download limit";
  $("status").append(line,detail);
  $("connectPanel").classList.toggle("hidden",d.configured);
  $("discover").classList.toggle("hidden",!d.configured||d.channelConnected);
  $("verifyPanel").classList.toggle("hidden",!d.configured||d.channelConnected);
  $("filesPanel").classList.toggle("hidden",!d.channelConnected);
  if(d.channelConnected)await loadFiles();
 }catch(e){$("statusMsg").textContent=e.message;}
}
async function loadFiles(){
 try{
  const d=await api("/api/telegram/files");$("files").replaceChildren();
  if(!d.files.length){$("files").textContent="No files stored yet.";return;}
  for(const f of d.files){
   const row=document.createElement("div");row.className="file";
   const info=document.createElement("div");const name=document.createElement("strong");name.textContent=f.filename;
   const meta=document.createElement("small");meta.textContent=(f.size/1048576).toFixed(2)+" MB · "+new Date(f.uploadedAt).toLocaleString();
   info.append(name,meta);
   const button=document.createElement("button");button.className="secondary";button.textContent=Number(f.size)>20*1048576?"Stored · download limit":"Download";
   button.disabled=Number(f.size)>20*1048576;
   button.onclick=()=>downloadFile(f);
   row.append(info,button);$("files").append(row);
  }
 }catch(e){$("files").textContent=e.message;}
}
async function downloadFile(file){
 try{
  const r=await fetch("/api/telegram/files/"+encodeURIComponent(file.id)+"/download",{headers:auth()});
  if(!r.ok){const d=await r.json().catch(()=>({}));throw new Error(d.error||"Download failed.");}
  const blob=await r.blob();const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=file.filename;document.body.append(a);a.click();a.remove();URL.revokeObjectURL(url);
 }catch(e){$("uploadMsg").textContent=e.message;}
}
async function unlockWorkspace(){
 const entered=$("workspaceToken").value.trim();
 if(!entered){
  $("loginMsg").textContent="No workspace token is available here. First unlock AI Agent Hub in this same browser, then reopen this page. Or paste your existing workspace token.";
  $("workspaceToken").focus();
  return;
 }
 token=entered;
 const button=$("unlock");
 button.disabled=true;
 button.textContent="Checking…";
 $("loginMsg").textContent="Checking workspace access…";
 try{
  await api("/api/telegram/status");
  localStorage.setItem("agent_hub_token",token);
  showApp();
  await refreshStatus();
 }catch(e){
  $("loginMsg").textContent=e.message+" If you opened this page in a different browser or an in-app browser, open AI Agent Hub in this same browser first.";
  if(e.message==="Unauthorized."){
   token="";
   localStorage.removeItem("agent_hub_token");
  }
 }finally{
  button.disabled=false;
  button.textContent="Unlock";
 }
}
$("unlock").type="button";
$("pasteToken").onclick=async()=>{const b=$("pasteToken");let clipboardText="";b.disabled=true;b.textContent="Pasting...";try{if(!navigator.clipboard||typeof navigator.clipboard.readText!=="function")throw new Error("Clipboard read is unavailable in this browser.");clipboardText=await navigator.clipboard.readText();if(typeof clipboardText!=="string"||!clipboardText.trim())throw new Error("Clipboard is empty. Copy the token first.");$("workspaceToken").value=clipboardText.trim();$("workspaceToken").focus();$("loginMsg").textContent="Token pasted. Tap Unlock.";}catch(e){$("loginMsg").textContent="Automatic paste unavailable: "+e.message+" Tap the token field, long-press, and choose Paste, or use your keyboard clipboard button.";}finally{clipboardText="";b.disabled=false;b.textContent="Paste token";}};
$("unlock").onclick=unlockWorkspace;
$("workspaceToken").addEventListener("keydown",event=>{if(event.key==="Enter")unlockWorkspace();});
$("connect").onclick=async()=>{
 const botToken=$("botToken").value.trim();if(!botToken){$("connectMsg").textContent="Enter the BotFather token.";return;}
 $("connect").disabled=true;
 try{const d=await api("/api/telegram/configure",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token:botToken})});$("connectMsg").textContent="Connected to @"+(d.botUsername||"your bot")+". The token was encrypted and the input has been cleared.";$("botToken").value="";await refreshStatus();}
 catch(e){$("connectMsg").textContent=e.message;}
 finally{$("connect").disabled=false;}
};
$("discover").onclick=async()=>{
 $("discover").disabled=true;
 try{const d=await api("/api/telegram/discover",{method:"POST"});$("statusMsg").textContent="Verified "+d.channelTitle+" · "+d.permission;await refreshStatus();}
 catch(e){$("statusMsg").textContent=e.message;}
 finally{$("discover").disabled=false;}
};
$("verifyChannel").onclick=async()=>{
 const chatId=$("channelId").value.trim();
 if(!chatId){$("verifyMsg").textContent="Paste the channel ID or a message link first.";return;}
 $("verifyChannel").disabled=true;
 try{const d=await api("/api/telegram/verify-channel",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chatId})});$("verifyMsg").textContent="Verified "+d.channelTitle+" · "+d.permission;await refreshStatus();}
 catch(e){$("verifyMsg").textContent=e.message;}
 finally{$("verifyChannel").disabled=false;}
};
$("refresh").onclick=refreshStatus;$("reloadFiles").onclick=loadFiles;
$("upload").onclick=async()=>{
 const file=$("fileInput").files[0];if(!file){$("uploadMsg").textContent="Choose a file first.";return;}
 if(file.size>50*1048576){$("uploadMsg").textContent="This file is over Telegram's 50 MB bot upload limit.";return;}
 const form=new FormData();form.append("file",file,file.name);form.append("caption",$("caption").value);
 $("upload").disabled=true;
 try{const d=await api("/api/telegram/files",{method:"POST",body:form});$("uploadMsg").textContent="Uploaded "+d.file.filename+".";$("fileInput").value="";$("caption").value="";await refreshStatus();}
 catch(e){$("uploadMsg").textContent=e.message;}
 finally{$("upload").disabled=false;}
};
if(token){$("workspaceToken").value=token;unlockWorkspace();}
</script></body></html>`;

// Notification helpers (hub-extras): send a plain text to one chat id
// the owner configured, and discover private chats that have messaged
// the bot so the owner can pick theirs without hunting for a chat id.
export async function sendTelegramText(env, chatId, text) {
  const token = await readTelegramToken(env);
  if (!token) throw new Error("Telegram bot is not connected.");
  if (!/^-?\d{5,20}$/.test(String(chatId))) throw new Error("A valid Telegram chat ID is required.");
  await telegramCall(token, "sendMessage", {
    chat_id: String(chatId),
    text: String(text || "").slice(0, 1000),
    disable_web_page_preview: true
  });
  return { sent: true };
}

export async function findTelegramPrivateChats(env) {
  const token = await readTelegramToken(env);
  if (!token) throw new Error("Telegram bot is not connected.");
  const updates = await telegramCall(token, "getUpdates", { limit: 50, timeout: 0 });
  const chats = new Map();
  for (const update of Array.isArray(updates) ? updates : []) {
    const chat = update?.message?.chat || update?.my_chat_member?.chat;
    if (chat && chat.type === "private" && Number.isInteger(chat.id)) {
      chats.set(chat.id, {
        id: String(chat.id),
        firstName: chat.first_name || null,
        username: chat.username || null
      });
    }
  }
  return { chats: [...chats.values()] };
}
