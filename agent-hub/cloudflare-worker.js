import { WorkflowEntrypoint } from "cloudflare:workers";
import { browserStatus, browserOpen, browserNavigate, browserInspect, browserScreenshot, browserClickLink, browserFill, browserClose } from "./browser-automation.mjs";
import { saveIntegrationToken, deleteIntegrationToken, integrationStatus, testIntegration, readIntegrationToken, githubListRepositories, githubGetRepository, githubListRepositoryContents, githubGetFileContents, githubListPullRequests, githubListIssues, githubListCommits, notionSearchPages, notionReadPage, notionAppendBlocks, notionCreateChildPage } from "./integrations.mjs";
import { createForge3DBridge } from "./forge3d-bridge.mjs";
import { runReadOnlyIntegrationAgent } from "./read-only-agent.mjs";
import { handleMcp } from "./mcp-handler.mjs";
import { telegramSetupHtml, handleTelegramRequest, telegramStatus, listTelegramFiles, readTelegramTextFile, getTelegramFileRecord, downloadTelegramFile, sendTelegramText, findTelegramPrivateChats, uploadTelegramBytes } from "./telegram-storage.mjs";
import { createHubExtras, DEFAULT_AGENTS } from "./hub-extras.mjs";
import { createHubWave1 } from "./hub-wave1.mjs";
import { createHubWave2, isRotatable, summarizeUsage } from "./hub-wave2.mjs";
import { createHubWave3, SERVICE_WORKER_JS } from "./hub-wave3.mjs";
import { createHubWave4 } from "./hub-wave4.mjs";
import { createHubWave5 } from "./hub-wave5.mjs";
import { createHubWave6, diffLines, jsonPathLite, runRegexTests, convertUnit, generatePassword, enqueueOffline } from "./hub-wave6.mjs";
import { QR_LIB_JS } from "./qr-lib.mjs";
import { verifyGitHubRunnerToken } from "./analysis-runner.mjs";
import { createAnalysisJob, getAnalysisJob, claimNextAnalysisJob, getAnalysisJobForRunner, completeAnalysisJob, failAnalysisJob } from "./analysis-jobs.mjs";
import { createAnalysisStorageAdapter } from "./analysis-storage.mjs";
import { authorizeToken, rotateAccessToken, redeemOneTimeLink, deleteSession } from "./auth.mjs";
import { startOnionSignIn, handleOnionCallback } from "./onion-id.mjs";
import { PROVIDERS, getProvider, getCredentialProviders, getDefaultModel, getProviderTimeout } from "./provider-registry.mjs";
import { parseCron, cronMatches, cronNext, estimateWorkflowStepsPerDay } from "./cron-utils.mjs";
import { plainError, recordProviderTest, providerStatusList, recordActivity, listActivity } from "./status.mjs";
import { verifyFreebuffRunnerToken, createFreebuffJob, listFreebuffJobs, getFreebuffJob, cancelFreebuffJob, claimNextFreebuffJob, completeFreebuffJob, failFreebuffJob, freebuffStatus, reorderFreebuffJobs, setFreebuffPriority } from "./freebuff-jobs.mjs";
const WORKFLOW_DAILY_STEP_BUDGET = 2700;
const KV_SAFE_DAILY_SCHEDULED_RUNS = 40;
const analysisStorage = createAnalysisStorageAdapter({ getFileRecord: getTelegramFileRecord, downloadFile: downloadTelegramFile });
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY"
  }
});

async function readLimitedAnalysisJson(request, maxBytes) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    const error = new Error("Analysis runner request body is too large.");
    error.status = 413;
    throw error;
  }
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      const error = new Error("Analysis runner request body is too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch {
    const error = new Error("Analysis runner request body must be valid JSON.");
    error.status = 400;
    throw error;
  }
}

async function handleAnalysisRunnerRequest(request, env) {
  const url = new URL(request.url);
  const auth = request.headers.get("authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return json({ error: "Runner authentication is required." }, 401);
  let identity;
  try { identity = await verifyGitHubRunnerToken(match[1]); }
  catch { return json({ error: "Runner authentication failed." }, 401); }

  try {
    if (url.pathname === "/api/analysis/runner/claim" && request.method === "POST") {
      const job = await claimNextAnalysisJob(env, identity);
      return json({ job });
    }
    const route = url.pathname.match(/^\/api\/analysis\/runner\/jobs\/([a-f0-9-]{36})\/(dataset|result|fail)$/i);
    if (!route) return json({ error: "Not found." }, 404);
    const [, id, action] = route;
    if (action === "dataset" && request.method === "GET") {
      const job = await getAnalysisJobForRunner(env, id, identity);
      const file = await analysisStorage.getDataset(env, job.dataset.fileId);
      if (file.filename !== job.dataset.filename || file.size !== job.dataset.size) {
        return json({ error: "Stored dataset metadata changed after job creation." }, 409);
      }
      const downloaded = await analysisStorage.downloadDataset(env, job.dataset.fileId);
      if (!downloaded.ok) return json({ error: "The private dataset could not be retrieved from Onion Core storage." }, downloaded.status);
      return new Response(downloaded.body, {
        status: 200,
        headers: {
          "content-type": file.mimeType || "application/octet-stream",
          "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename),
          "content-length": String(file.size),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer"
        }
      });
    }
    if (action === "result" && request.method === "POST") {
      const body = await readLimitedAnalysisJson(request, 1100000);
      const result = await completeAnalysisJob(env, id, identity, body?.result);
      return json({ job: result });
    }
    if (action === "fail" && request.method === "POST") {
      const body = await readLimitedAnalysisJson(request, 4096);
      const result = await failAnalysisJob(env, id, identity, body?.error);
      return json({ job: result });
    }
    return json({ error: "Method not allowed." }, 405);
  } catch (error) {
    const message = String(error?.message || "Analysis runner request failed.").slice(0, 240);
    const status = error?.status || (/not found/i.test(message) ? 404 : /not authorized|authentication|expired|not running/i.test(message) ? 403 : 400);
    return json({ error: message }, status);
  }
}


async function handleFreebuffRunnerRequest(request, env) {
  const url = new URL(request.url);
  const auth = request.headers.get("authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || !await verifyFreebuffRunnerToken(match[1], env)) {
    return json({ error: "Runner authentication failed." }, 401);
  }
  try {
    if (url.pathname === "/api/freebuff/runner/claim" && request.method === "POST") {
      const job = await claimNextFreebuffJob(env);
      if (job) await recordActivity(env, { kind: "freebuff", title: "Freebuff task started: " + job.title, detail: "Sandbox " + job.sandbox, ok: true });
      return json({ job });
    }
    const route = url.pathname.match(/^\/api\/freebuff\/runner\/jobs\/([a-f0-9-]{36})\/(result|fail)$/i);
    if (!route) return json({ error: "Not found." }, 404);
    const [, id, action] = route;
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const body = await readLimitedAnalysisJson(request, 32768);
    if (action === "result") {
      const job = await completeFreebuffJob(env, id, body?.result || {});
      await recordActivity(env, { kind: "freebuff", title: "Freebuff task finished: " + job.title, detail: (job.result.files.length ? job.result.files.join(", ") : "No files changed") + (job.result.durationSeconds ? " · " + job.result.durationSeconds + "s" : ""), ok: true });
      await notifyAll(env, "Freebuff task finished: " + job.title + (job.result.files.length ? " (" + job.result.files.join(", ") + ")" : ""));
      return json({ job });
    }
    const job = await failFreebuffJob(env, id, body?.error, body?.sessionMeter);
    await recordActivity(env, { kind: "freebuff", title: "Freebuff task failed: " + job.title, detail: job.error || "", ok: false });
    await notifyAll(env, "Freebuff task failed: " + job.title + " — " + (job.error || ""));
    return json({ job });
  } catch (error) {
    return json({ error: String(error?.message || "Freebuff runner request failed.").slice(0, 300) }, error?.status || 400);
  }
}

const headers = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
};

const html = `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>AI Agent Hub</title>
<style>
:root{
--bg:#070b14;--bg2:#0b1220;--surface:#0e1626;--surface2:#13203a;--surface3:#182a4a;
--border:#22314f;--border2:#2e4066;--text:#eef3ff;--muted:#9db0d0;--faint:#6d81a3;
--accent:#7aa2ff;--accent-ink:#0a1226;--accent2:#38e1c6;--ok:#3ddc97;--warn:#ffc24d;--bad:#ff6b7a;
--ok-bg:#0d2b21;--warn-bg:#2e2410;--bad-bg:#33161d;--off-bg:#1a2740;
--r-lg:20px;--r-md:16px;--r-sm:12px;--shadow:0 16px 40px rgba(0,0,0,.35);
--spring:cubic-bezier(.22,1,.36,1);color-scheme:dark;
font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
html[data-theme="light"]{--bg:#eef2fa;--bg2:#e2eaf8;--surface:#ffffff;--surface2:#f2f6ff;--surface3:#e6eeff;
--border:#cfdcf2;--border2:#b3c6e8;--text:#12203d;--muted:#4d628a;--faint:#7c90b4;
--accent:#2f5fe0;--accent-ink:#ffffff;--accent2:#0a9d84;--ok:#0a9d5c;--warn:#b97a06;--bad:#d92d42;
--ok-bg:#e2f7ec;--warn-bg:#fdf0d7;--bad-bg:#fde4e8;--off-bg:#e6eeff;
--shadow:0 16px 40px rgba(30,55,110,.14);color-scheme:light}
*{box-sizing:border-box}
html,body{overflow-x:hidden}
body{margin:0;min-height:100dvh;background:radial-gradient(900px 520px at 85% -10%,rgba(64,110,230,.28),transparent),radial-gradient(700px 460px at -10% 10%,rgba(56,225,198,.12),transparent),var(--bg);color:var(--text)}
main{width:100%;max-width:1120px;margin:0 auto;padding:16px 16px 112px}
button{font:inherit;cursor:pointer;border:0;border-radius:var(--r-sm);min-height:44px;padding:8px 16px;background:var(--accent);color:var(--accent-ink);font-weight:700;transition:transform .18s var(--spring),opacity .18s,background .18s;flex-shrink:0}
button:active{transform:scale(.96)}
button:disabled{opacity:.55;cursor:wait}
button.secondary{background:var(--surface3);color:var(--text);border:1px solid var(--border2)}
button.ghost{background:transparent;color:var(--muted);border:1px solid var(--border)}
button.danger{background:var(--bad-bg);color:var(--bad);border:1px solid var(--bad)}
button.small{min-height:40px;padding:8px 12px;font-size:13px}
a{color:var(--accent)}
input,select,textarea{width:100%;min-width:0;background:var(--bg2);border:1px solid var(--border2);border-radius:var(--r-sm);color:var(--text);padding:12px 16px;font:inherit;min-height:48px;outline:none;transition:border-color .18s,box-shadow .18s}
textarea{min-height:104px;resize:vertical;line-height:1.5}
input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(122,162,255,.25)}
label{display:block;font-size:13px;font-weight:600;color:var(--muted);margin:16px 0 8px}
.secret-input{-webkit-text-security:disc;user-select:text!important;-webkit-user-select:text!important;-webkit-touch-callout:default}
.secret-input.revealed{-webkit-text-security:none}
.hidden{display:none!important}
.muted{color:var(--muted)}.small{font-size:13px}.tiny{font-size:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.row>*{min-width:0}
.message{font-size:14px;color:var(--muted);margin-top:12px;white-space:pre-wrap;overflow-wrap:break-word;line-height:1.5}
.message.error{color:var(--bad);background:var(--bad-bg);border:1px solid var(--bad);border-radius:12px;padding:12px 14px;font-size:15px}
.message:empty{margin-top:0}
/* top bar */
.topbar{position:sticky;top:0;z-index:40;display:flex;align-items:center;gap:12px;padding:12px 0;background:color-mix(in srgb,var(--bg) 82%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.logo{width:44px;height:44px;border-radius:14px;background:linear-gradient(135deg,var(--accent),var(--accent2));display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:var(--shadow)}
.logo svg{width:24px;height:24px;stroke:#fff}
.brand{min-width:0;flex:1}
.brand .name{font-size:19px;font-weight:800;letter-spacing:-.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.brand .sub{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iconbtn{width:44px;height:44px;padding:0;border-radius:14px;background:var(--surface2);border:1px solid var(--border);color:var(--text);display:flex;align-items:center;justify-content:center}
.iconbtn svg{width:20px;height:20px;stroke:currentColor}
/* cards + tiles */
.card{background:linear-gradient(180deg,var(--surface2),var(--surface));border:1px solid var(--border);border-radius:var(--r-lg);padding:20px;box-shadow:var(--shadow);min-width:0}
.card h2{font-size:17px;margin:0 0 4px;letter-spacing:-.01em}
.card h3{font-size:15px;margin:0;min-width:0;overflow-wrap:break-word}
.section{margin-top:24px}
.section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px}
.section-head h2{font-size:16px;margin:0}
.tiles{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
@media(min-width:760px){.tiles{grid-template-columns:repeat(4,1fr)}}
.tile{text-align:left;background:linear-gradient(180deg,var(--surface2),var(--surface));border:1px solid var(--border);border-radius:var(--r-lg);padding:16px;color:var(--text);font-weight:400;min-height:112px;display:flex;flex-direction:column;gap:8px;box-shadow:var(--shadow);min-width:0}
.tile .t-head{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.tile .t-head svg{width:18px;height:18px;stroke:currentColor;flex-shrink:0}
.tile .t-big{font-size:24px;font-weight:800;letter-spacing:-.02em;line-height:1.1;overflow-wrap:break-word}
.tile .t-sub{font-size:13px;color:var(--muted);line-height:1.4;overflow-wrap:break-word}
.grid{display:grid;grid-template-columns:1fr;gap:12px}
@media(min-width:760px){.grid{grid-template-columns:repeat(2,1fr)}.grid.wide{grid-template-columns:repeat(3,1fr)}}
/* status */
.dot{width:10px;height:10px;border-radius:50%;flex-shrink:0;background:var(--faint)}
.dot.working{background:var(--ok);box-shadow:0 0 0 4px var(--ok-bg)}
.dot.slow,.dot.untested{background:var(--warn);box-shadow:0 0 0 4px var(--warn-bg)}
.dot.failing{background:var(--bad);box-shadow:0 0 0 4px var(--bad-bg)}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;background:var(--off-bg);color:var(--muted);white-space:nowrap}
.badge.working{background:var(--ok-bg);color:var(--ok)}
.badge.slow,.badge.untested{background:var(--warn-bg);color:var(--warn)}
.badge.failing{background:var(--bad-bg);color:var(--bad)}
.prov-head{display:flex;align-items:center;gap:12px}
.prov-head .grow{flex:1;min-width:0}
.prov-meta{font-size:13px;color:var(--muted);line-height:1.5;margin-top:8px;overflow-wrap:break-word}
.prov-error{background:var(--bad-bg);border:1px solid var(--bad);border-radius:var(--r-sm);padding:12px 16px;margin-top:12px;font-size:13px;line-height:1.5;overflow-wrap:break-word}
.prov-error b{color:var(--bad)}
/* bottom nav */
.bottomnav{position:fixed;left:0;right:0;bottom:0;z-index:50;display:flex;gap:4px;padding:8px 12px calc(8px + env(safe-area-inset-bottom));background:color-mix(in srgb,var(--surface) 88%,transparent);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-top:1px solid var(--border)}
.bottomnav button{flex:1;background:transparent;color:var(--muted);border-radius:14px;min-height:52px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;font-size:11px;font-weight:700;padding:6px 2px}
.bottomnav button svg{width:22px;height:22px;stroke:currentColor}
.bottomnav button.active{background:var(--surface3);color:var(--text)}
@media(min-width:900px){.bottomnav{left:50%;right:auto;transform:translateX(-50%);bottom:16px;border:1px solid var(--border);border-radius:20px;box-shadow:var(--shadow);padding:8px}.bottomnav button{min-width:96px}}
/* views + motion */
.view{display:none}
.view.active{display:block;animation:viewIn .3s var(--spring)}
@keyframes viewIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.rise{animation:rise .35s var(--spring) both}
@keyframes rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
/* activity */
.feed{display:flex;flex-direction:column}
.feed-item{display:flex;gap:12px;padding:12px 0;border-bottom:1px solid var(--border);min-width:0}
.feed-item:last-child{border-bottom:0}
.feed-ic{width:36px;height:36px;border-radius:12px;background:var(--surface3);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.feed-ic svg{width:18px;height:18px;stroke:var(--muted)}
.feed-ic.bad{background:var(--bad-bg)}.feed-ic.bad svg{stroke:var(--bad)}
.feed-ic.good{background:var(--ok-bg)}.feed-ic.good svg{stroke:var(--ok)}
.feed-body{flex:1;min-width:0}
.feed-title{font-size:14px;font-weight:600;overflow-wrap:break-word}
.feed-detail{font-size:13px;color:var(--muted);line-height:1.45;overflow-wrap:break-word}
.feed-when{font-size:12px;color:var(--faint);white-space:nowrap;flex-shrink:0}
.empty{text-align:center;padding:32px 16px;color:var(--muted)}
.empty svg{width:40px;height:40px;stroke:var(--faint);margin-bottom:8px}
.empty p{margin:4px 0 16px;line-height:1.5}
.skel{border-radius:var(--r-md);background:linear-gradient(100deg,var(--surface2) 40%,var(--surface3) 50%,var(--surface2) 60%);background-size:200% 100%;animation:shimmer 1.2s infinite;min-height:88px}
@keyframes shimmer{to{background-position:-200% 0}}
/* toast + sheet */
.toast{position:fixed;left:16px;right:16px;bottom:calc(96px + env(safe-area-inset-bottom));z-index:80;background:var(--surface3);border:1px solid var(--border2);color:var(--text);border-radius:var(--r-md);padding:12px 16px;display:flex;align-items:center;gap:12px;box-shadow:var(--shadow);animation:rise .3s var(--spring)}
@media(min-width:900px){.toast{left:auto;right:24px;max-width:420px}}
.toast .grow{flex:1;min-width:0;font-size:14px;overflow-wrap:break-word}
.sheet-back{position:fixed;inset:0;z-index:70;background:rgba(3,6,14,.6);display:flex;align-items:flex-end;justify-content:center}
.sheet{background:var(--surface);border:1px solid var(--border);border-radius:24px 24px 0 0;width:100%;max-width:720px;max-height:82dvh;overflow-y:auto;padding:20px 20px calc(20px + env(safe-area-inset-bottom));animation:sheetIn .32s var(--spring)}
@keyframes sheetIn{from{transform:translateY(40px);opacity:0}to{transform:none;opacity:1}}
@media(min-width:760px){.sheet-back{align-items:center}.sheet{border-radius:24px}}
pre{white-space:pre-wrap;overflow-wrap:break-word;background:var(--bg2);border:1px solid var(--border);border-radius:var(--r-sm);padding:12px 16px;font-size:13px;line-height:1.55;margin:8px 0 0}
.checkline{display:flex;align-items:center;gap:12px;margin-top:16px;font-size:14px;color:var(--muted)}
.checkline input{width:22px;height:22px;min-height:22px;flex-shrink:0;accent-color:var(--accent)}
details.card summary{cursor:pointer;font-size:16px;font-weight:700;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:44px}
details.card summary::-webkit-details-marker{display:none}
details.card summary .chev{transition:transform .25s var(--spring);flex-shrink:0}
details.card[open] summary .chev{transform:rotate(180deg)}
.chev svg{width:20px;height:20px;stroke:var(--muted);display:block}
.unlock-wrap{max-width:440px;margin:8dvh auto 0}
.hero{text-align:center;padding:24px 8px 8px}
.hero .logo{width:64px;height:64px;border-radius:20px;margin:0 auto 16px}
.hero .logo svg{width:34px;height:34px}
.hero h1{font-size:28px;margin:0 0 8px;letter-spacing:-.03em}
.hero p{color:var(--muted);line-height:1.55;margin:0}
.bigbtn{width:100%;min-height:56px;font-size:16px;border-radius:16px}
.onionbtn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%}
.onionbtn svg{width:22px;height:22px;stroke:currentColor;flex-shrink:0}
.ordiv{display:flex;align-items:center;gap:12px;margin:20px 0 4px;color:var(--muted);font-size:13px}
.ordiv::before,.ordiv::after{content:"";flex:1;height:1px;background:var(--border)}
/* wave1: chat, chips, compare */
.chat-log{display:flex;flex-direction:column;gap:12px;margin-top:16px;min-width:0}
.bubble{max-width:88%;padding:12px 16px;border-radius:18px;line-height:1.55;font-size:15px;overflow-wrap:break-word;white-space:pre-wrap;min-width:0}
.bubble.user{align-self:flex-end;background:var(--accent);color:var(--accent-ink);border-bottom-right-radius:6px}
.bubble.assistant{align-self:flex-start;background:var(--surface3);color:var(--text);border:1px solid var(--border);border-bottom-left-radius:6px}
.bubble .b-meta{font-size:11px;opacity:.75;margin-top:8px;white-space:pre-wrap;line-height:1.45}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.chip{min-height:40px;padding:8px 14px;border-radius:999px;background:var(--surface3);color:var(--muted);border:1px solid var(--border2);font-size:13px;font-weight:700}
.chip.on{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}
.chip .ord{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--accent-ink);color:var(--accent);font-size:11px;margin-right:6px;vertical-align:-3px}
.conv-row{display:flex;gap:8px;align-items:center;width:100%;text-align:left;background:var(--surface3);color:var(--text);border:1px solid var(--border);border-radius:var(--r-sm);padding:10px 14px;min-height:44px;font-weight:600}
.conv-row.active{border-color:var(--accent)}
.conv-row .grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.compare-grid{display:grid;grid-template-columns:1fr;gap:12px;margin-top:12px}
@media(min-width:760px){.compare-grid{grid-template-columns:repeat(2,1fr)}}
.compare-card{background:var(--bg2);border:1px solid var(--border);border-radius:var(--r-md);padding:16px;min-width:0}
.compare-card.winner{border-color:var(--ok);box-shadow:0 0 0 2px var(--ok-bg)}
.fact-row{display:flex;gap:8px;align-items:flex-start;border-top:1px solid var(--border);padding:12px 0;min-width:0}
.fact-row .grow{flex:1;min-width:0;overflow-wrap:break-word;line-height:1.5}
.rank-row{display:flex;gap:8px;align-items:center;border-top:1px solid var(--border);padding:10px 0;min-width:0}
.rank-row .grow{flex:1;min-width:0}
.meter-bar{height:10px;border-radius:999px;background:var(--surface3);border:1px solid var(--border);margin-top:8px;overflow:hidden}
.meter-fill{height:100%;background:var(--accent);border-radius:999px;transition:width .3s ease}
.meter-fill.warm{background:#e8a13a}.meter-fill.hot{background:#e5484d}
.spin{width:16px;height:16px;border:2px solid currentColor;border-top-color:transparent;border-radius:50%;display:inline-block;vertical-align:-3px;animation:rot .7s linear infinite}
@keyframes rot{to{transform:rotate(360deg)}}
</style></head><body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<symbol id="i-hub" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3.2"/><circle cx="12" cy="4" r="1.8"/><circle cx="19" cy="16" r="1.8"/><circle cx="5" cy="16" r="1.8"/><path d="M12 7.2V8.8M14.6 13.8l2.7 1.4M9.4 13.8l-2.7 1.4"/></symbol>
<symbol id="i-home" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11l8-7 8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z"/></symbol>
<symbol id="i-bolt" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linejoin="round"><path d="M13 2L4.5 13.5H11L9.5 22 19 10h-6.5z"/></symbol>
<symbol id="i-clock" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></symbol>
<symbol id="i-vault" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15" r="1.6"/></symbol>
<symbol id="i-grid" viewBox="0 0 24 24" fill="none" stroke-width="2"><rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/></symbol>
<symbol id="i-wrench" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14 13l-3-3 3.7-3.7z"/></symbol>
<symbol id="i-sun" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.5 4.5l1.4 1.4M18.1 18.1l1.4 1.4M19.5 4.5l-1.4 1.4M5.9 18.1l-1.4 1.4"/></symbol>
<symbol id="i-moon" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/></symbol>
<symbol id="i-refresh" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5l5 5L19.5 7"/></symbol>
<symbol id="i-x" viewBox="0 0 24 24" fill="none" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></symbol>
<symbol id="i-chev" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9.5l6 6 6-6"/></symbol>
<symbol id="i-send" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linejoin="round"><path d="M21 3L10.5 13.5M21 3l-6.8 18-3.7-7.5L3 9.8z"/></symbol>
<symbol id="i-link" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 1 0-6.4-6.4l-1.5 1.5M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 1 0 6.4 6.4l1.5-1.5"/></symbol>
<symbol id="i-key" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><circle cx="8" cy="15" r="4.5"/><path d="M11.2 11.8L20 3M16.5 6.5l3 3"/></symbol>
<symbol id="i-bot" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><rect x="5" y="9" width="14" height="10" rx="3"/><path d="M12 9V5M12 5h.01"/><circle cx="9.5" cy="14" r=".6" fill="currentColor"/><circle cx="14.5" cy="14" r=".6" fill="currentColor"/></symbol>
<symbol id="i-onion" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c.6 1.8 1.8 3 3.4 4.2C17.6 8.8 19 10.6 19 13.4A7 7 0 0 1 5 13.4c0-2.8 1.4-4.6 3.6-6.2C10.2 6 11.4 4.8 12 3z"/><path d="M12 8.5c1.9 1.5 3.2 2.9 3.2 4.9a3.2 3.2 0 0 1-6.4 0c0-2 1.3-3.4 3.2-4.9z"/></symbol>
<symbol id="i-chat" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H4l2.3-2.9A8 8 0 1 1 21 12z"/><path d="M8.5 11h.01M12 11h.01M15.5 11h.01"/></symbol>
<symbol id="i-memory" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z"/></symbol>
<symbol id="i-scale" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M5 21h14M12 6H5m7 0h7M5 6l-2.5 6a3.5 3.5 0 0 0 5 0L5 6zm14 0l-2.5 6a3.5 3.5 0 0 0 5 0L19 6z"/></symbol>
<symbol id="i-route" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="19" r="2.4"/><circle cx="19" cy="5" r="2.4"/><path d="M7.4 19H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h.6"/></symbol>
<symbol id="i-gauge" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><path d="M4 14a8 8 0 1 1 16 0"/><path d="M12 14l4-4"/><circle cx="12" cy="14" r="1.6"/></symbol>
<symbol id="i-trophy" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M7 5H4a3 3 0 0 0 3 4M17 5h3a3 3 0 0 1-3 4M12 14v4M8 21h8M12 18v3"/></symbol>
<symbol id="i-life" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20s-7-4.3-9.3-9A5.2 5.2 0 0 1 12 6.4 5.2 5.2 0 0 1 21.3 11C19 15.7 12 20 12 20z"/></symbol>
<symbol id="i-activity" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l2.5-6 4 12L16 12h5"/></symbol>
</defs></svg>
<main>
<header class="topbar">
<div class="logo"><svg><use href="#i-hub"/></svg></div>
<div class="brand"><div class="name">AI Agent Hub</div><div class="sub" id="brandSub">Private workspace</div></div>
<button class="iconbtn" id="themeBtn" aria-label="Toggle light or dark theme"><svg><use href="#i-sun"/></svg></button>
<button class="iconbtn hidden" id="refreshBtn" aria-label="Refresh status"><svg><use href="#i-refresh"/></svg></button>
</header>

<section id="login" class="unlock-wrap">
<div class="hero"><div class="logo"><svg><use href="#i-hub"/></svg></div>
<h1>Welcome back</h1><p>Unlock your private workspace with your Onion ID, or with your workspace token. Every key inside is encrypted on the server.</p></div>
<div class="card" style="margin-top:24px">
<a href="/auth/onion/start" style="text-decoration:none"><button id="onionSignIn" class="bigbtn onionbtn" type="button"><svg aria-hidden="true"><use href="#i-onion"/></svg>Sign in with Onion ID</button></a>
<p style="color:var(--muted);font-size:13px;line-height:1.5;margin:12px 0 0;text-align:center">No token needed — your Onion ID account unlocks this workspace.</p>
<div class="ordiv">or use your workspace token</div>
<label for="token">Workspace access token</label>
<input class="secret-input" id="token" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste your token">
<div class="row" style="margin-top:12px">
<button id="pasteToken" class="secondary" style="flex:1">Paste token</button>
<button id="toggleToken" class="ghost" aria-pressed="false">Show token</button>
</div>
<button id="unlock" class="bigbtn" style="margin-top:16px">Unlock workspace</button>
<div id="loginMsg" class="message" role="status"></div>
</div>
</section>

<div id="app" class="hidden">

<!-- HOME -->
<section class="view" id="view-home">
<div id="homeSummary" class="rise" style="padding:8px 0 4px"></div>
<div class="tiles" id="homeTiles" style="margin-top:16px"></div>
<div class="section">
<div class="section-head"><h2>Quick actions</h2></div>
<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px">
<button id="qaChat" style="flex:1;min-height:52px">Chat with agents</button>
<button id="qaAgents" style="flex:1;min-height:52px">Run specialist agents</button>
<button id="qaTestAll" class="secondary" style="flex:1;min-height:52px">Test all providers</button>
<button id="qaNewJob" class="secondary" style="flex:1;min-height:52px">New scheduled job</button>
</div>
<div id="qaMsg" class="message" role="status"></div>
</div>
<div class="section">
<div class="section-head"><h2>Freebuff coding lane</h2><span class="badge" id="fbBadge">Checking…</span></div>
<div class="card">
<div class="prov-head"><span class="dot" id="fbDot"></span><div class="grow"><h3>Freebuff</h3><div class="prov-meta" id="fbStatus" style="margin-top:2px">Checking lane…</div></div></div>
<p class="muted small" style="line-height:1.5">Free coding agent running on your computer through its official app. Queue a task here; the local runner picks it up and works in a sandbox folder. Generic tasks only — Freebuff sees the prompt and code, so never send credentials, private projects, or personal data.</p>
<div class="prov-meta" id="fbMeter" style="margin-top:8px">Free hours: checking…</div>
<label for="fbModel">Model</label>
<select id="fbModel">
<option value="auto" selected>Auto — cheapest 1x model</option>
<option value="Solar Mini 4.5">Solar Mini 4.5 · 1x</option>
<option value="Solar Pro 4">Solar Pro 4 · 1x</option>
<option value="Glyph Cluster">Glyph Cluster · 1x</option>
<option value="DeepSeek V4.1 Flash Fast">DeepSeek V4.1 Flash Fast · 3x hours</option>
</select>
<div class="muted small" id="fbModelWarn" style="margin-top:8px">1x models use free hours at the normal rate.</div>
<label for="fbTitle">Task title</label><input id="fbTitle" maxlength="80" placeholder="e.g. CSV parser with tests">
<label for="fbPrompt">Task for Freebuff</label><textarea id="fbPrompt" maxlength="4000" placeholder="Describe the generic coding task..."></textarea>
<button id="fbQueue" class="bigbtn" style="margin-top:16px">Queue Freebuff task</button>
<div id="fbMsg" class="message" role="status"></div>
<div id="fbJobs" style="margin-top:8px"></div>
</div>
</div>
<div class="section">
<div class="section-head"><h2>Latest activity</h2><button class="ghost small" data-goto="more">See all</button></div>
<div class="card" style="padding:8px 20px"><div class="feed" id="homeFeed"></div></div>
</div>
</section>

<!-- CHAT -->
<section class="view" id="view-chat">
<div class="section-head" style="margin-top:8px"><h2>Chat with hub agents</h2><button id="chatNew" class="secondary small">New chat</button></div>
<div class="card">
<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
<div><label for="chatProvider" style="margin-top:0">Provider</label><select id="chatProvider"></select></div>
<div><label for="chatAgent" style="margin-top:0">Agent</label><select id="chatAgent"></select></div>
</div>
<label class="checkline" for="chatFallback"><input id="chatFallback" type="checkbox" checked><span>Fallback chain on — if a provider fails, retry the next one automatically</span></label>
<div class="prov-meta" id="routerPreview">Auto router picks by health, speed and task type. Pick a provider yourself to override it.</div>
<div id="chatConvs" style="margin-top:12px;display:flex;flex-direction:column;gap:8px"></div>
<div class="chat-log" id="chatMessages"></div>
<label for="chatInput">Message</label>
<textarea id="chatInput" maxlength="8000" placeholder="Ask anything... saved memory facts are included automatically."></textarea>
<button id="chatSend" class="bigbtn" style="margin-top:12px">Send message</button>
<div id="chatMsg" class="message" role="status"></div>
<p class="muted small" style="line-height:1.5">Replies arrive whole, not word-by-word — streaming is not wired for these free providers yet, so a reply can take a few seconds. Conversations are saved in the vault and survive reloads.</p>
</div>
<div class="section">
<div class="section-head"><h2>Smart router &amp; fallback log</h2><button id="routerRefresh" class="secondary small">Refresh</button></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">How the router ranks providers right now (health checks, last latency, task fit), and every recent routing decision with its fallback attempts.</p>
<div id="routerStatus">Checking...</div>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Recent decisions</h2></div>
<div id="routerLog">No routed calls yet.</div>
</div>
</div>
</section>

<!-- PROVIDERS -->
<section class="view" id="view-providers">
<div class="section-head" style="margin-top:8px"><h2>AI providers</h2><button id="refresh" class="secondary small">Refresh status</button></div>
<p class="muted small" style="margin:0 0 16px;line-height:1.5">Real status from your last test of each provider. Tap Test on any card to check it right now. Keys are encrypted before storage and never returned by the API.</p>
<div class="grid" id="providers"></div>
<div class="card section">
<div class="section-head" style="margin:0"><h2 style="font-size:17px">Provider health</h2><button id="healthRun" class="secondary small">Run check now</button></div>
<p class="muted small" style="line-height:1.5">Every connected provider gets a tiny automatic test each hour, so dead keys get flagged before you hit them. Lightweight pings only — free tiers stay safe.</p>
<div class="prov-meta" id="healthStatus">Checking…</div>
<div id="healthList" style="margin-top:8px"></div>
</div>
<div class="card section">
<div class="section-head" style="margin:0"><h2 style="font-size:17px">Cost meter — free-tier usage</h2><button id="costRefresh" class="secondary small">Refresh</button></div>
<p class="muted small" style="line-height:1.5" id="costNote">Counting real hub calls…</p>
<div id="costList"></div>
</div>
<div class="card section">
<div class="section-head" style="margin:0"><h2 style="font-size:17px">Provider latency</h2></div>
<p class="muted small" style="line-height:1.5">Reply time over time from the hourly health checks plus your real calls. Drawn from recorded data only.</p>
<label for="latencyProvider">Provider</label><select id="latencyProvider"></select>
<div id="latencyChart" style="margin-top:12px;color:var(--muted)"></div>
<div class="prov-meta" id="latencyMeta"></div>
</div>
<div class="card section">
<div class="section-head" style="margin:0"><h2 style="font-size:17px">Provider leaderboard</h2></div>
<p class="muted small" style="line-height:1.5" id="leaderNote">Ranking from recorded hub calls…</p>
<div id="leaderList"></div>
</div>
<details class="card section" id="keysCard">
<summary><span>Key rotation — backup keys per provider</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Save up to 5 keys per provider. When a key hits a rate limit or gets rejected, the hub automatically tries the next saved key. Keys are encrypted, shown only by their last 4 characters, and never returned by the API.</p>
<div id="keysList"></div>
<label for="keysProvider">Provider</label><select id="keysProvider"></select>
<label for="keysLabel">Label (optional)</label><input id="keysLabel" maxlength="40" placeholder="e.g. backup account">
<label for="keysInput">API key</label>
<input id="keysInput" class="secret-input" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste key here">
<button id="keysAdd" class="bigbtn" style="margin-top:12px">Encrypt and add to rotation</button>
<div id="keysMsg" class="message" role="status"></div>
</details>
<details class="card section" id="keyCard">
<summary><span>Connect an API key</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Paste a provider key directly into this page. It is sent over HTTPS, encrypted on the server, and the input is cleared after saving.</p>
<label for="provider">Provider</label><select id="provider"></select>
<div class="row" style="margin-top:8px"><a id="keyPortal" class="small" href="#" target="_blank" rel="noopener noreferrer">Open provider key console</a></div>
<label for="apiKey">API key</label>
<input id="apiKey" class="secret-input" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste key here">
<div class="row" style="margin-top:12px">
<button id="pasteKey" class="secondary">Paste into field</button>
<button id="toggleApiKey" class="ghost" aria-pressed="false">Show key</button>
</div>
<div class="row" style="margin-top:12px">
<button id="saveKey" style="flex:1;min-height:52px">Encrypt and save key</button>
<button id="testProvider" class="secondary" style="flex:1;min-height:52px">Test selected provider</button>
</div>
<div class="row" style="margin-top:12px">
<button id="importClipboard" class="ghost" style="flex:1">Import copied key securely</button>
<button id="removeKey" class="danger">Remove saved key</button>
</div>
<div id="keyMsg" class="message" role="status"></div>
</details>
</section>

<!-- JOBS -->
<section class="view" id="view-jobs">
<div class="section-head" style="margin-top:8px"><h2>Scheduled AI jobs</h2><button id="reloadJobs" class="secondary small">Refresh jobs</button></div>
<div id="jobs"></div>
<details class="card section" id="jobCard">
<summary><span>Create a scheduled job</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Private scheduled agents, capped at 40 runs/day to protect the free tier. Optionally allow read-only GitHub and Notion lookups. Jobs never write externally on their own; Notion sync below is the one owner-configured exception.</p>
<label for="jobName">Job name</label><input id="jobName" maxlength="80" placeholder="e.g. Weekly idea review">
<label for="jobCron">Schedule (cron, UTC)</label><input id="jobCron" maxlength="100" value="0 9 * * 1" placeholder="minute hour day month weekday">
<div class="muted small" style="margin-top:8px">Examples: 0 9 * * 1 = Mondays 09:00 UTC · */30 * * * * = every 30 minutes</div>
<label for="jobProvider">AI provider</label><select id="jobProvider"></select>
<label for="jobPrompt">Task prompt</label><textarea id="jobPrompt" maxlength="12000" placeholder="Describe the recurring analysis or output you want..."></textarea>
<label class="checkline" for="jobUseIntegrations"><input id="jobUseIntegrations" type="checkbox"><span>Allow read-only GitHub and Notion lookups for this job</span></label>
<button id="createJob" class="bigbtn" style="margin-top:16px">Create scheduled job</button>
<div id="jobMsg" class="message" role="status"></div>
</details>
<div class="section">
<div class="section-head"><h2>Job templates</h2><span class="badge">One tap</span></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5" id="tplNote">Ready-made scheduled jobs. One tap creates a real job you can pause, run, or delete like any other.</p>
<div id="tplList"></div>
<div id="tplMsg" class="message" role="status"></div>
<details style="margin-top:12px">
<summary><span>Save the job form above as my own template</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Fill in Create a scheduled job (name, schedule, provider, prompt), then save it here as a reusable template instead of creating the job.</p>
<button id="tplSaveCustom" class="secondary" style="width:100%;min-height:48px">Save form as template</button>
</details>
</div>
</div>
<details class="card section" id="chainsCard">
<summary><span>Job chains — B runs after A</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="chainNote">Chain jobs in order; each step receives the previous step's output as input. Start a chain manually, on a schedule, or automatically when a trigger job finishes.</p>
<div id="chainList"></div>
<label for="chainName">Chain name</label><input id="chainName" maxlength="80" placeholder="e.g. Research then write">
<label for="chainTrigger">Start automatically when this job finishes (optional)</label><select id="chainTrigger"></select>
<label>Step jobs — tap in run order (1 to 5)</label>
<div class="chips" id="chainSteps"></div>
<div class="prov-meta" id="chainStepsNote">No steps picked yet.</div>
<label for="chainCron">Or run on a schedule (cron, UTC, optional, max 2/day)</label><input id="chainCron" maxlength="100" placeholder="e.g. 0 15 * * 1">
<button id="chainCreate" class="bigbtn" style="margin-top:16px">Create chain</button>
<div id="chainMsg" class="message" role="status"></div>
<div id="chainRuns" style="margin-top:8px"></div>
</details>
<details class="card section" id="webhooksCard">
<summary><span>Webhooks — external triggers</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="hookNote">Give GitHub or any tool a URL + secret; when it fires, the linked job runs with the payload summary as input.</p>
<div id="hookList"></div>
<label for="hookName">Webhook name</label><input id="hookName" maxlength="80" placeholder="e.g. GitHub push — My-Coding-Space">
<label for="hookJob">Job to run on trigger</label><select id="hookJob"></select>
<button id="hookCreate" class="bigbtn" style="margin-top:16px">Create webhook</button>
<div id="hookMsg" class="message" role="status"></div>
<p class="muted small" style="line-height:1.5">GitHub setup: repo Settings, then Webhooks, Add webhook. Payload URL = the webhook URL, content type application/json, Secret = the secret shown once here. Push events then run your job; the signature is verified. Any other tool can POST with header X-Hub-Secret set to the secret.</p>
</details>
</section>

<!-- VAULT -->
<section class="view" id="view-vault">
<div class="section-head" style="margin-top:8px"><h2>Vault &amp; connections</h2></div>
<div class="card">
<div class="prov-head"><span class="dot" id="tgDot"></span><div class="grow"><h3>Telegram Cloud Vault</h3><div class="prov-meta" id="tgStatus" style="margin-top:2px">Checking connection…</div></div></div>
<a href="/telegram-setup" style="text-decoration:none"><button class="secondary" style="width:100%;margin-top:16px;min-height:52px">Open Telegram storage setup</button></a>
</div>
<div class="grid section">
<div class="card">
<div class="prov-head"><span class="dot" id="githubDot"></span><div class="grow"><h3>GitHub</h3><div class="prov-meta" id="githubStatus" style="margin-top:2px">Checking…</div></div></div>
<p class="muted small" style="line-height:1.5">Read-only research access. Create a fine-grained token with read-only Metadata, Contents, Issues, and Pull requests.</p>
<a class="small" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Create GitHub token</a>
<label for="githubToken">GitHub token</label>
<input class="secret-input" id="githubToken" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste token">
<div class="row" style="margin-top:12px"><button id="saveGithub" style="flex:1">Encrypt and save</button><button id="testGithub" class="secondary">Test</button><button id="removeGithub" class="danger">Remove</button></div>
</div>
<div class="card">
<div class="prov-head"><span class="dot" id="notionDot"></span><div class="grow"><h3>Notion</h3><div class="prov-meta" id="notionStatus" style="margin-top:2px">Checking…</div></div></div>
<p class="muted small" style="line-height:1.5">Create an internal integration with Read content capability, then share the pages you want it to access.</p>
<a class="small" href="https://www.notion.so/profile/integrations" target="_blank" rel="noopener noreferrer">Create Notion integration</a>
<label for="notionToken">Notion integration secret</label>
<input class="secret-input" id="notionToken" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste secret">
<div class="row" style="margin-top:12px"><button id="saveNotion" style="flex:1">Encrypt and save</button><button id="testNotion" class="secondary">Test</button><button id="removeNotion" class="danger">Remove</button></div>
</div>
</div>
<details class="card section">
<summary><span>Forge3D model improvement bridge</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<div class="prov-head" style="margin-top:12px"><span class="dot" id="forge3dDot"></span><div class="grow"><h3>Forge3D repository</h3><div class="prov-meta" id="forge3dStatus" style="margin-top:2px">Not connected</div></div></div>
<p class="muted small" style="line-height:1.5">Connect a separate fine-grained GitHub token restricted to <b>boo4blue/Forge3D</b>. Grant Metadata read-only, Contents read/write, and Pull requests read/write. Do not grant Actions, Administration, or access to other repositories.</p>
<a class="small" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Create Forge3D fine-grained token</a>
<label for="forge3dToken">Forge3D repository token</label>
<input class="secret-input" id="forge3dToken" type="text" autocomplete="off" placeholder="Paste the repo-limited token" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text">
<div class="row" style="margin-top:12px"><button id="saveForge3d" style="flex:1">Encrypt and save</button><button id="testForge3d" class="secondary">Test repository access</button><button id="removeForge3d" class="danger">Remove</button></div>
<label for="forge3dTask">Model improvement task</label>
<textarea id="forge3dTask" maxlength="3000" placeholder="Describe the model improvement, what must be preserved, and how success should look..."></textarea>
<label for="forge3dPaths">Source/test paths (comma-separated)</label>
<input id="forge3dPaths" value="src/silly-cartoon.ts" placeholder="src/silly-cartoon.ts, tests/astra-asset.test.mjs">
<label for="forge3dBase">Target branch</label>
<select id="forge3dBase"><option value="feature/silly-cartoon-character" selected>Current cartoon-character branch</option><option value="main">main</option></select>
<label for="forge3dProvider">Free AI provider</label><select id="forge3dProvider"></select>
<button id="runForge3d" class="bigbtn" style="margin-top:16px">Run five-agent model improvement</button>
<div id="forge3dRunMsg" class="message" role="status"></div>
<p class="muted small" style="line-height:1.5">Each run reads the selected files, performs five sequential specialist passes, and opens a draft pull request on a new branch. The Hub does not merge, deploy, or claim tests passed; GitHub Actions must verify the proposed code.</p>
</details>
<!-- vault browser + analysis + notify + backup (inserted before MORE) -->
<div class="section">
<div class="section-head"><h2>Vault files</h2><span class="badge" id="vaultCount">—</span></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Files stored in your private Telegram channel. Downloads stream through the bot — Telegram limits bot downloads to 20 MB, so bigger files stay stored but cannot download this way.</p>
<label for="vaultSearch" style="margin-top:0">Search files</label>
<div class="row"><input id="vaultSearch" placeholder="Type part of a filename…" style="flex:1;min-width:0"><button id="vaultSearchBtn" class="secondary">Search</button></div>
<label for="vaultUpload">Upload a file to the vault (max 50 MB; bigger files use Big files below)</label>
<div class="row"><input id="vaultUpload" type="file" style="flex:1;min-width:0"><button id="vaultUploadBtn" class="secondary">Upload</button></div>
<progress id="vaultProgress" class="hidden" max="100" value="0" style="width:100%;margin-top:12px"></progress>
<div id="vaultMsg" class="message" role="status"></div>
<div id="vaultFiles" style="margin-top:8px"></div>
</div>
</div>
<div class="section">
<div class="section-head"><h2>Organize &amp; share</h2><span class="badge">Wave 4</span></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Folders, tags and favorites live on top of your vault index — the files themselves stay in Telegram. Share links are signed, expire on time, and can be revoked; anyone with the link can download that one file until it expires, so treat it like a key.</p>
<label for="w4FolderName" style="margin-top:0">New folder</label>
<div class="row"><input id="w4FolderName" maxlength="60" placeholder="e.g. Photos" style="flex:1;min-width:0"><button id="w4FolderCreate" class="secondary">Create folder</button></div>
<label for="w4Filter">Show</label>
<select id="w4Filter"><option value="">All files</option><option value="fav">Favorites only</option></select>
<div id="w4Msg" class="message" role="status"></div>
<div id="w4Files" style="margin-top:8px"></div>
</div>
<details class="card section" id="w4SharesCard">
<summary><span>Share links</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Create a link from a file above. Files over 20 MB cannot be shared this way — Telegram's bot download limit — split those with Big files. Revoking can take up to about a minute to reach every edge location.</p>
<div id="w4Shares"></div>
</details>
<details class="card section" id="bigFilesCard">
<summary><span>Big files — split &amp; rejoin</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Files too big for one Telegram upload are split into chunks of at most 19 MB (so every chunk stays under the 20 MB bot download limit), each stored with a SHA-256 in a manifest. Downloading rejoins the chunks and verifies every hash before serving. One upload is capped at 100 MB — that is the Worker's memory limit, stated plainly. Deleting a manifest does not delete the chunks in Telegram.</p>
<label for="bigFileInput" style="margin-top:0">Big file (up to 100 MB)</label>
<div class="row"><input id="bigFileInput" type="file" style="flex:1;min-width:0"><button id="bigFileUpload" class="secondary">Split &amp; store</button></div>
<progress id="bigProgress" class="hidden" max="100" value="0" style="width:100%;margin-top:12px"></progress>
<div id="bigMsg" class="message" role="status"></div>
<div id="bigList" style="margin-top:8px"></div>
</details>
</div>
<div class="section">
<div class="section-head"><h2>Media studio</h2><span class="badge">Workers AI free lane</span></div>
<details class="card" id="imgGenCard">
<summary><span>Image generation</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">FLUX.1 schnell on Workers AI (free daily neurons, shared with chat). If that lane is down, a keyless Pollinations fallback is used and labeled. No key needed. Results save to the vault under Generated images.</p>
<label for="imgPrompt" style="margin-top:0">Describe the image</label>
<textarea id="imgPrompt" maxlength="1000" placeholder="e.g. a blue onion mascot with twin tails, sticker style"></textarea>
<button id="imgGenBtn" class="bigbtn" style="margin-top:12px">Generate image</button>
<div id="imgMsg" class="message" role="status"></div>
<img id="imgResult" class="hidden" alt="Generated image" style="width:100%;border-radius:12px;margin-top:12px">
</details>
<details class="card section" id="imgEditCard">
<summary><span>Image edit</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Real edits in your browser: resize/upscale (smooth interpolation — not AI super-resolution), remove a uniform background (best on white/plain backdrops), brightness/contrast/sharpen cleanup. AI background removal is not in the free lane, so it is not faked here.</p>
<label for="editInput" style="margin-top:0">Image to edit</label>
<input id="editInput" type="file" accept="image/*">
<canvas id="editCanvas" style="width:100%;border-radius:12px;margin-top:12px;background:repeating-conic-gradient(var(--surface3) 0% 25%,var(--surface2) 0% 50%) 0 0/24px 24px"></canvas>
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="editBg" class="secondary">Remove uniform background</button>
<button id="editUp" class="secondary">Upscale 2x</button>
<button id="editClean" class="secondary">Cleanup enhance</button>
<button id="editReset" class="secondary">Reset</button>
</div>
<div class="row" style="margin-top:12px">
<button id="editSave" style="flex:1">Save edited to vault</button>
<button id="editDownload" class="secondary">Download PNG</button>
</div>
<div id="editMsg" class="message" role="status"></div>
</details>
<details class="card section" id="ttsCard">
<summary><span>Text to speech</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">MeloTTS on Workers AI. Play it here or save it as a voice note in the vault.</p>
<label for="ttsText" style="margin-top:0">Text to speak (up to 1000 characters)</label>
<textarea id="ttsText" maxlength="1000" placeholder="Type something to hear it spoken"></textarea>
<div class="row" style="margin-top:12px"><button id="ttsBtn" style="flex:1">Speak</button><button id="ttsSaveBtn" class="secondary">Speak &amp; save to vault</button></div>
<audio id="ttsAudio" controls class="hidden" style="width:100%;margin-top:12px"></audio>
<div id="ttsMsg" class="message" role="status"></div>
</details>
<details class="card section" id="transcribeCard">
<summary><span>Transcribe audio</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Whisper large-v3-turbo on Workers AI. Audio up to 20 MB.</p>
<label for="transcribeInput" style="margin-top:0">Audio file</label>
<div class="row"><input id="transcribeInput" type="file" accept="audio/*" style="flex:1;min-width:0"><button id="transcribeBtn" class="secondary">Transcribe</button></div>
<pre id="transcribeOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:12px"></pre>
<div id="transcribeMsg" class="message" role="status"></div>
</details>
<details class="card section" id="ocrCard">
<summary><span>OCR — photo to text</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">A vision model reads the text (Workers AI, or your saved Gemini/Groq free key if connected). Great on clear print; handwriting and tiny text can be misread — check before trusting. Images up to 10 MB.</p>
<label for="ocrInput" style="margin-top:0">Photo or screenshot</label>
<div class="row"><input id="ocrInput" type="file" accept="image/*" style="flex:1;min-width:0"><button id="ocrBtn" class="secondary">Read text</button></div>
<pre id="ocrOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:12px"></pre>
<div id="ocrMsg" class="message" role="status"></div>
</details>
<details class="card section" id="voiceCard">
<summary><span>Voice chat — talk to the hub</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Tap, speak, tap again to send. Your browser will ask for microphone permission — nothing records until you allow it, and the recording goes only to this hub for transcription. The reply is spoken back.</p>
<button id="voiceBtn" class="bigbtn">Start recording</button>
<div id="voiceMsg" class="message" role="status"></div>
<div id="voiceLog" style="margin-top:8px"></div>
<audio id="voiceAudio" controls class="hidden" style="width:100%;margin-top:12px"></audio>
</details>
</div>
<div class="section">
<div class="section-head"><h2>Private data analysis</h2><span class="badge" id="analysisBadge">DuckDB</span></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Analyze a dataset from your vault (CSV, JSON, Parquet) on a private GitHub runner with DuckDB. The dataset streams straight to the runner and is never committed. Jobs and results expire after 24 hours. If no runner picks the job up, it stays queued and expires — that is shown honestly below.</p>
<label for="analysisFile" style="margin-top:0">Dataset from vault</label><select id="analysisFile"></select>
<label for="analysisMode">Mode</label>
<select id="analysisMode"><option value="inspect">Inspect — columns and shape</option><option value="sample">Sample — first rows</option><option value="query">Query — restricted SELECT</option></select>
<label for="analysisSql">SQL (query mode only, reads from table "data")</label>
<textarea id="analysisSql" maxlength="4000" placeholder="SELECT * FROM data LIMIT 20"></textarea>
<label for="analysisLimit">Row limit</label><input id="analysisLimit" type="number" min="1" max="1000" value="100">
<button id="analysisSubmit" class="bigbtn" style="margin-top:16px">Queue analysis</button>
<div id="analysisMsg" class="message" role="status"></div>
<div id="analysisJobs" style="margin-top:8px"></div>
</div>
</div>
<div class="section">
<div class="section-head"><h2>Notifications</h2><span class="badge" id="notifyBadge">Off</span></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Get a Telegram message from your vault bot when a scheduled job or Freebuff task finishes or fails. Only your chat gets messages — nobody else.</p>
<div class="prov-meta" id="notifyStatus">Checking…</div>
<div class="row" style="margin-top:12px"><button id="notifyDiscover" class="secondary" style="flex:1">Find my chat</button></div>
<p class="muted small" style="line-height:1.5">First send any message to your bot in Telegram, then tap Find my chat and pick yourself.</p>
<div id="notifyChats"></div>
<label for="notifyChatId">Telegram chat ID</label>
<input id="notifyChatId" inputmode="numeric" placeholder="e.g. 123456789">
<label class="checkline" for="notifyEnabled"><input id="notifyEnabled" type="checkbox" checked><span>Notifications on</span></label>
<div class="row" style="margin-top:12px"><button id="notifySave" style="flex:1">Save notifications</button><button id="notifyTest" class="secondary">Send test</button></div>
<div id="notifyMsg" class="message" role="status"></div>
</div>
</div>
<div class="section">
<div class="section-head"><h2>Watches &amp; sync</h2><span class="badge">Wave 3</span></div>
<details class="card" id="repoWatchCard">
<summary><span>Repo watch — GitHub alerts</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="repoNote">Checking connection…</p>
<div id="repoList"></div>
<label for="repoPick">Pick one of your repos</label><select id="repoPick"></select>
<div class="row" style="margin-top:8px"><button id="repoLoad" class="secondary" style="flex:1">Load my repos</button></div>
<label for="repoOwner">Or type owner</label><input id="repoOwner" maxlength="100" placeholder="e.g. boo4blue">
<label for="repoName">Repo name</label><input id="repoName" maxlength="100" placeholder="e.g. My-Coding-Space">
<label for="repoInterval">Check every</label>
<select id="repoInterval"><option value="60">Hour</option><option value="360" selected>6 hours</option><option value="720">12 hours</option><option value="1440">Day</option></select>
<button id="repoAdd" class="bigbtn" style="margin-top:16px">Watch this repo</button>
<div id="repoMsg" class="message" role="status"></div>
</details>
<details class="card section" id="rssCard">
<summary><span>RSS watch — feed summaries</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="rssNote">Feeds are checked on schedule; only new posts are summarized and sent to you.</p>
<div id="rssList"></div>
<label for="rssUrl">Feed URL (https)</label><input id="rssUrl" maxlength="500" placeholder="https://example.com/feed.xml" autocapitalize="off" autocorrect="off" spellcheck="false">
<label for="rssInterval">Check every</label>
<select id="rssInterval"><option value="60">Hour</option><option value="360" selected>6 hours</option><option value="720">12 hours</option><option value="1440">Day</option></select>
<button id="rssAdd" class="bigbtn" style="margin-top:16px">Watch this feed</button>
<div id="rssMsg" class="message" role="status"></div>
</details>
<details class="card section" id="notionSyncCard">
<summary><span>Notion sync — results to a page</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="notionSyncNote">Checking connection…</p>
<div class="prov-meta" id="notionSyncStatus"></div>
<div class="row" style="margin-top:12px"><button id="notionPagesLoad" class="secondary" style="flex:1">Load pages I can access</button></div>
<label for="notionPagePick">Target page</label><select id="notionPagePick"></select>
<div class="row" style="margin-top:12px"><button id="notionPageSave" style="flex:1">Use this page</button><button id="notionPageCreate" class="secondary">Create sync page under it</button></div>
<label class="checkline" for="notionAutoJobs"><input id="notionAutoJobs" type="checkbox"><span>Auto-append every finished job result</span></label>
<div class="row" style="margin-top:12px"><button id="notionDryRun" class="secondary" style="flex:1">Preview digest blocks (dry run)</button><button id="notionSyncDigest" style="flex:1">Sync digest now</button></div>
<div id="notionSyncMsg" class="message" role="status"></div>
<pre id="notionSyncPreview" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:12px;margin-top:12px"></pre>
</details>
<details class="card section" id="calendarCard">
<summary><span>Calendar — agents see your schedule</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="calNote">Checking…</p>
<div class="prov-meta" id="calStatus"></div>
<label for="calUrl">Private ICS / iCal URL</label>
<input class="secret-input" id="calUrl" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste ICS URL">
<div class="row" style="margin-top:12px"><button id="calSave" style="flex:1">Encrypt and connect</button><button id="calRemove" class="danger">Disconnect</button></div>
<div class="row" style="margin-top:12px"><button id="calEventsBtn" class="secondary" style="flex:1">Show next 14 days</button></div>
<div id="calEvents" style="margin-top:8px"></div>
<label for="calQuestion">Ask an agent about your schedule</label>
<input id="calQuestion" maxlength="1000" placeholder="e.g. When am I free Friday afternoon?">
<button id="calAsk" class="bigbtn" style="margin-top:12px">Ask</button>
<div id="calMsg" class="message" role="status"></div>
</details>
<details class="card section" id="digestCard">
<summary><span>Daily digest — email &amp; Telegram</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="digestNote">Checking…</p>
<div class="prov-meta" id="digestStatus"></div>
<label class="checkline" for="digestEnabled"><input id="digestEnabled" type="checkbox"><span>Send daily digest</span></label>
<label for="digestTime">Time (Chicago)</label><input id="digestTime" type="time" value="07:00">
<label class="checkline" for="digestTelegram"><input id="digestTelegram" type="checkbox" checked><span>Send to Telegram / push</span></label>
<label class="checkline" for="digestEmailOn"><input id="digestEmailOn" type="checkbox"><span>Send by email</span></label>
<label for="digestEmailTo">Your email address</label><input id="digestEmailTo" type="email" maxlength="160" placeholder="you@example.com" autocapitalize="off" autocorrect="off" spellcheck="false">
<label for="digestEmailKey">Resend API key (free tier, stored encrypted)</label>
<input class="secret-input" id="digestEmailKey" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste key — leave blank to keep saved key">
<div class="row" style="margin-top:12px"><button id="digestSave" style="flex:1">Save digest settings</button></div>
<div class="row" style="margin-top:12px"><button id="digestPreviewBtn" class="secondary" style="flex:1">Preview digest</button><button id="digestSend" style="flex:1">Send now</button></div>
<div id="digestMsg" class="message" role="status"></div>
<pre id="digestPreview" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:12px;margin-top:12px"></pre>
</details>
<details class="card section" id="pushQuietCard">
<summary><span>Push notifications &amp; quiet hours</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5" id="pushNote">Checking…</p>
<div class="prov-meta" id="pushStatus"></div>
<div class="row" style="margin-top:12px"><button id="pushEnable" style="flex:1">Enable push on this device</button><button id="pushTest" class="secondary">Send test push</button></div>
<div id="pushMsg" class="message" role="status"></div>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Quiet hours</h2></div>
<p class="muted small" style="line-height:1.5" id="quietNote">Notifications are held overnight and delivered as one morning bundle.</p>
<div class="prov-meta" id="quietStatus"></div>
<label class="checkline" for="quietEnabled"><input id="quietEnabled" type="checkbox" checked><span>Quiet hours on</span></label>
<label for="quietStart">Hold from</label><input id="quietStart" type="time" value="22:00">
<label for="quietEnd">Deliver at</label><input id="quietEnd" type="time" value="07:00">
<label for="quietTz">Timezone</label>
<select id="quietTz"><option value="America/Chicago" selected>America/Chicago</option><option value="America/New_York">America/New_York</option><option value="America/Denver">America/Denver</option><option value="America/Los_Angeles">America/Los_Angeles</option><option value="UTC">UTC</option></select>
<div class="row" style="margin-top:12px"><button id="quietSave" style="flex:1">Save quiet hours</button></div>
<div class="row" style="margin-top:12px"><button id="quietTest" class="secondary" style="flex:1">Send test notification</button><button id="quietFlush" class="secondary" style="flex:1">Deliver queued now</button></div>
<div id="quietMsg" class="message" role="status"></div>
</details>
</div>
<div class="section">
<div class="section-head"><h2>Backup &amp; restore</h2></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Export your scheduled jobs, agent setup, and notification settings as one file. Provider API keys and integration tokens are encrypted and are <b>not</b> in the backup — after a restore you re-paste them. That is deliberate: a backup file should never leak keys.</p>
<div class="row"><button id="backupExport" style="flex:1">Download backup</button></div>
<label for="backupImport">Restore from backup file</label>
<div class="row"><input id="backupImport" type="file" accept="application/json" style="flex:1;min-width:0"><button id="backupImportBtn" class="secondary">Restore</button></div>
<div id="backupMsg" class="message" role="status"></div>
</div>
</div>
</section>

<!-- TOOLS (Wave 5) -->
<section class="view" id="view-tools">
<div class="section-head" style="margin-top:8px"><h2>Tools</h2><span class="badge">Wave 5</span></div>
<p class="muted small" style="margin:0 0 16px;line-height:1.5">Everyday tools that run on your hub: PDFs, a sandboxed code runner, an API playground, summaries, translation, writing, research, charts, screenshot help and error explanations. Limits are stated on each card — nothing here fakes a result.</p>

<details class="card" id="pdfCard">
<summary><span>PDF tools — merge, split, read text</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Merge up to 10 PDFs (25 MB each, 50 MB total), extract pages like <b>1-3,5</b>, or pull the text layer out. Runs on the hub with a vendored PDF library — no outside service sees your files. Password-encrypted PDFs are refused honestly; scanned pages have no text layer (use OCR in Media studio).</p>
<label for="pdfFiles" style="margin-top:0">PDF file(s)</label>
<input id="pdfFiles" type="file" accept="application/pdf,.pdf" multiple>
<div id="pdfInfo" class="prov-meta" style="margin-top:8px"></div>
<label for="pdfPages">Pages to extract (split only, e.g. 1-3,5)</label>
<input id="pdfPages" maxlength="120" placeholder="e.g. 1-3,5" autocapitalize="off" autocorrect="off" spellcheck="false">
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="pdfMergeBtn" style="flex:1">Merge PDFs</button>
<button id="pdfSplitBtn" class="secondary" style="flex:1">Extract pages</button>
<button id="pdfTextBtn" class="secondary" style="flex:1">Read text</button>
</div>
<div id="pdfMsg" class="message" role="status"></div>
<div id="pdfResult" style="margin-top:8px"></div>
<pre id="pdfTextOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:12px;max-height:420px;overflow:auto"></pre>
</details>

<details class="card section" id="codeCard">
<summary><span>Code runner — sandboxed JavaScript</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Runs in a sealed worker in your browser: no network, no hub secrets, no files. Hard time limit (the worker is killed), output capped at 32 KB. Use <b>console.log</b> and <b>return</b> a value. Top-level await works.</p>
<label for="codeInput" style="margin-top:0">JavaScript</label>
<textarea id="codeInput" maxlength="20000" rows="8" spellcheck="false" autocapitalize="off" autocorrect="off" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px">console.log("hello from the sandbox");
const squares = [1,2,3,4,5].map(n => n * n);
console.log("squares", squares);
return squares.reduce((a, b) => a + b, 0);</textarea>
<label for="codeTimeout">Time limit</label>
<select id="codeTimeout"><option value="1000">1 second</option><option value="3000" selected>3 seconds</option><option value="5000">5 seconds</option></select>
<div class="row" style="margin-top:12px">
<button id="codeRunBtn" style="flex:1">Run code</button>
<button id="codeSaveBtn" class="secondary">Save snippet</button>
</div>
<div id="codeMsg" class="message" role="status"></div>
<pre id="codeOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:13px;margin-top:12px;font-family:ui-monospace,Menlo,Consolas,monospace"></pre>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Saved snippets</h2></div>
<div id="codeSnippets" class="muted small">No snippets yet.</div>
</details>

<details class="card section" id="apiCard">
<summary><span>API playground</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Send real requests from the hub and read the response. Private/local addresses are blocked and every redirect is re-checked. Anything you type in headers is sent to that API — only paste keys you mean to send there. Saved requests stay in your hub.</p>
<label for="apiMethod" style="margin-top:0">Method</label>
<select id="apiMethod"><option>GET</option><option>POST</option><option>PUT</option><option>PATCH</option><option>DELETE</option><option>HEAD</option></select>
<label for="apiUrl">URL</label>
<input id="apiUrl" maxlength="1000" placeholder="https://api.example.com/v1/status" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="url">
<label for="apiHeaders">Headers (one per line, Name: value)</label>
<textarea id="apiHeaders" maxlength="8000" rows="3" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="Accept: application/json"></textarea>
<label for="apiBody">Body (POST / PUT / PATCH)</label>
<textarea id="apiBody" maxlength="60000" rows="4" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="{&quot;hello&quot;: &quot;world&quot;}"></textarea>
<div class="row" style="margin-top:12px">
<button id="apiSendBtn" style="flex:1">Send request</button>
<button id="apiSaveBtn" class="secondary">Save request</button>
</div>
<div id="apiMsg" class="message" role="status"></div>
<div id="apiResult" style="margin-top:8px"></div>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Saved requests</h2></div>
<div id="apiSaved" class="muted small">No saved requests yet.</div>
</details>

<details class="card section" id="summarizeCard">
<summary><span>Summarize a URL</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Fetches a public web page, pulls the readable text, and summarizes it with key points. Pages that need JavaScript to render will say so honestly instead of inventing a summary.</p>
<label for="sumUrl" style="margin-top:0">Page URL</label>
<input id="sumUrl" maxlength="1000" placeholder="https://example.com/article" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="url">
<label class="checkline" for="sumSave"><input id="sumSave" type="checkbox"><span>Save summary to vault</span></label>
<button id="sumBtn" class="bigbtn" style="margin-top:12px">Summarize</button>
<div id="sumMsg" class="message" role="status"></div>
<div id="sumResult" style="margin-top:8px"></div>
</details>

<details class="card section" id="translateCard">
<summary><span>Translate text or document</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Translates up to 20,000 characters through your provider router. Pick a .txt/.md document to load it, then download or save the translation.</p>
<label for="trText" style="margin-top:0">Text</label>
<textarea id="trText" maxlength="20000" rows="6" placeholder="Type or paste text to translate"></textarea>
<label for="trFile">Or load a document (.txt / .md)</label>
<input id="trFile" type="file" accept=".txt,.md,text/plain,text/markdown">
<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
<div><label for="trSource">From</label><select id="trSource"><option value="auto">Auto-detect</option></select></div>
<div><label for="trTarget">To</label><select id="trTarget"></select></div>
</div>
<label class="checkline" for="trSave"><input id="trSave" type="checkbox"><span>Save translation to vault</span></label>
<button id="trBtn" class="bigbtn" style="margin-top:12px">Translate</button>
<div id="trMsg" class="message" role="status"></div>
<pre id="trOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:12px;max-height:420px;overflow:auto"></pre>
<div class="row" style="margin-top:12px"><button id="trDownload" class="secondary hidden">Download translation</button></div>
</details>

<details class="card section" id="writingCard">
<summary><span>Writing studio</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Draft, rewrite, polish, shorten, expand or fix grammar — with tone control. Every run saves a new version; your original is always version 1, so nothing is ever lost.</p>
<label for="wrText" style="margin-top:0">Your text (or a brief for Draft)</label>
<textarea id="wrText" maxlength="12000" rows="7" placeholder="Paste a draft, or describe what to write"></textarea>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
<div><label for="wrMode">Mode</label>
<select id="wrMode">
<option value="draft">Draft from brief</option>
<option value="rewrite">Rewrite</option>
<option value="polish" selected>Polish</option>
<option value="shorten">Shorten</option>
<option value="expand">Expand</option>
<option value="fix-grammar">Fix grammar</option>
</select></div>
<div><label for="wrTone">Tone</label><select id="wrTone"></select></div>
</div>
<button id="wrBtn" class="bigbtn" style="margin-top:12px">Run writing studio</button>
<div id="wrMsg" class="message" role="status"></div>
<pre id="wrOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:12px"></pre>
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="wrUse" class="secondary hidden">Use as my text</button>
<button id="wrCopy" class="secondary hidden">Copy result</button>
</div>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Documents &amp; versions</h2></div>
<div id="wrDocs" class="muted small">No documents yet.</div>
</details>

<details class="card section" id="researchCard">
<summary><span>Research reports</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Gathers real sources — Wikipedia, DuckDuckGo instant answers, Hacker News, plus fetched source pages — then writes a report where every claim carries a citation like [1]. Saved to your vault. It is not a full search-engine crawl, and the source list shows exactly what was used.</p>
<label for="rsTopic" style="margin-top:0">Topic</label>
<input id="rsTopic" maxlength="300" placeholder="e.g. how heat pumps work in cold climates">
<button id="rsBtn" class="bigbtn" style="margin-top:12px">Research it</button>
<div id="rsMsg" class="message" role="status"></div>
<div id="rsResult" style="margin-top:8px"></div>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Past reports</h2></div>
<div id="rsReports" class="muted small">No reports yet.</div>
</details>

<details class="card section" id="chartsCard">
<summary><span>Data charts from CSV</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Paste CSV or pick a file. Numeric columns become drawn charts with real stats, plus plain-language AI insights from those exact numbers.</p>
<label for="chCsv" style="margin-top:0">CSV data</label>
<textarea id="chCsv" maxlength="200000" rows="6" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="month,sales&#10;Jan,120&#10;Feb,180"></textarea>
<label for="chFile">Or load a CSV file</label>
<input id="chFile" type="file" accept=".csv,text/csv,text/plain">
<label for="chType">Chart type</label>
<select id="chType"><option value="bar">Bar</option><option value="line">Line</option><option value="pie">Pie (first series)</option></select>
<label class="checkline" for="chInsights"><input id="chInsights" type="checkbox" checked><span>AI insights from the numbers</span></label>
<button id="chBtn" class="bigbtn" style="margin-top:12px">Build charts</button>
<div id="chMsg" class="message" role="status"></div>
<div id="chResult" style="margin-top:8px"></div>
</details>

<details class="card section" id="shotCard">
<summary><span>Screenshot explainer</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Upload a screenshot and a vision model explains what it shows, what any error means, and the most useful next step. It can misread tiny text — check exact numbers against the image.</p>
<label for="shotFile" style="margin-top:0">Screenshot</label>
<input id="shotFile" type="file" accept="image/*">
<img id="shotPreview" class="hidden" alt="Screenshot preview" style="width:100%;border-radius:12px;margin-top:12px">
<label for="shotQuestion">Question (optional)</label>
<input id="shotQuestion" maxlength="500" placeholder="e.g. What went wrong here?">
<button id="shotBtn" class="bigbtn" style="margin-top:12px">Explain screenshot</button>
<div id="shotMsg" class="message" role="status"></div>
<div id="shotResult" style="margin-top:8px"></div>
</details>

<details class="card section" id="errorCard">
<summary><span>Error helper</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Paste any error message and get what it means, the likely cause, and concrete fix steps in plain language.</p>
<label for="errText" style="margin-top:0">Error message</label>
<textarea id="errText" maxlength="8000" rows="5" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="Paste the full error here"></textarea>
<label for="errContext">What were you doing? (optional)</label>
<input id="errContext" maxlength="1000" placeholder="e.g. installing the app on my phone">
<button id="errBtn" class="bigbtn" style="margin-top:12px">Explain this error</button>
<div id="errMsg" class="message" role="status"></div>
<div id="errResult" style="margin-top:8px"></div>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Recent errors</h2></div>
<div id="errHistory" class="muted small">Nothing yet.</div>
</details>
</section>
<!-- MORE -->
<!-- LIFE (Wave 6) -->
<section class="view" id="view-life">
<div class="section-head" style="margin-top:8px"><h2>Life</h2><span class="badge">Wave 6</span></div>
<p class="muted small" style="margin:0 0 16px;line-height:1.5">Everyday admin on your hub: weather and a morning brief, reminders, notes, bookmarks, price watches, and small tools that run right in your browser. Limits are stated on each card — nothing here fakes a result.</p>
<div id="offlineBar" class="card hidden" style="margin-bottom:16px">
<h3>Offline queue</h3>
<p class="muted small" style="line-height:1.5">Notes, reminders and bookmarks you create while offline wait here on this device and sync when you are back online and open the hub. Only those three create actions queue — everything else needs a connection.</p>
<div id="offlineList" class="prov-meta"></div>
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="offlineSync" class="secondary" style="flex:1">Sync now</button>
<button id="offlineClear" class="ghost" style="flex:1">Discard queued</button>
</div>
<div id="offlineMsg" class="message" role="status"></div>
</div>

<details class="card" id="weatherCard" open>
<summary><span>Weather and morning brief</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Live forecast from Open-Meteo (keyless). Default is Burkburnett, Texas. The morning brief bundles weather, reminders due, jobs coming up and price drops, and can send itself daily through the notification gate (quiet hours respected).</p>
<div id="weatherNow" class="prov-meta">Loading weather...</div>
<div id="weatherDays" style="margin-top:8px"></div>
<label for="weatherSearch">Change location</label>
<div class="row"><input id="weatherSearch" maxlength="80" placeholder="Type a town or city" style="flex:1;min-width:0"><button id="weatherSearchBtn" class="secondary">Search</button></div>
<div id="weatherPlaces" style="margin-top:8px"></div>
<label class="checkline" for="briefEnabled"><input id="briefEnabled" type="checkbox"><span>Send my morning brief every day</span></label>
<label for="briefTime">Brief time (local to the weather location)</label>
<input id="briefTime" type="time" value="07:00">
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="briefSave" class="secondary" style="flex:1">Save brief schedule</button>
<button id="briefShow" style="flex:1">Show today's brief</button>
<button id="briefSend" class="ghost" style="flex:1">Send brief now</button>
</div>
<pre id="briefOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:12px"></pre>
<div id="weatherMsg" class="message" role="status"></div>
</details>

<details class="card section" id="remindersCard">
<summary><span>Reminders</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Reminders fire through the hub notification gate, so quiet hours hold them for the morning bundle. If no Telegram or push channel is set up yet, the fire is still recorded here honestly.</p>
<label for="remText" style="margin-top:0">Remind me to</label>
<input id="remText" maxlength="300" placeholder="e.g. Take the trash out">
<label for="remDue">When</label>
<input id="remDue" type="datetime-local">
<label for="remRepeat">Repeat</label>
<select id="remRepeat"><option value="none">Once</option><option value="daily">Every day</option><option value="weekly">Every week</option></select>
<button id="remAdd" class="bigbtn" style="margin-top:16px">Set reminder</button>
<div id="remMsg" class="message" role="status"></div>
<div id="remList" style="margin-top:8px"></div>
</details>

<details class="card section" id="notesCard">
<summary><span>Quick notes</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Notes live on your hub and are searchable. Notion sync is optional per note and works once a Notion page is shared with the hub integration; until then notes stay local and say so.</p>
<label for="noteTitle" style="margin-top:0">Title (optional)</label>
<input id="noteTitle" maxlength="120" placeholder="First line becomes the title if blank">
<label for="noteText">Note</label>
<textarea id="noteText" maxlength="20000" rows="4" placeholder="Write it down..."></textarea>
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="noteAdd" style="flex:1">Save note</button>
</div>
<label for="noteSearch">Search notes</label>
<input id="noteSearch" maxlength="120" placeholder="Search title, text or tags">
<div id="noteMsg" class="message" role="status"></div>
<div id="noteList" style="margin-top:8px"></div>
</details>

<details class="card section" id="bookmarksCard">
<summary><span>Bookmarks</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Save a link and the hub reads the page, writes a short summary and tags it. If a page cannot be read, the link still saves and says why there is no summary.</p>
<label for="bmUrl" style="margin-top:0">Link</label>
<input id="bmUrl" maxlength="2000" placeholder="https://example.com/article" autocapitalize="off" autocorrect="off" spellcheck="false">
<button id="bmAdd" class="bigbtn" style="margin-top:16px">Save bookmark with summary</button>
<label for="bmSearch">Search bookmarks</label>
<input id="bmSearch" maxlength="120" placeholder="Search title, summary or tags">
<div id="bmMsg" class="message" role="status"></div>
<div id="bmList" style="margin-top:8px"></div>
</details>

<details class="card section" id="priceCard">
<summary><span>Price watch</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Watch a product page and get alerted when the price drops or hits your target. The hub reads structured price data first; pages that render prices with JavaScript or block bots may return no price — that is reported, never guessed. Checks run on the schedule you pick (every 6 hours by default).</p>
<label for="priceUrl" style="margin-top:0">Product page link</label>
<input id="priceUrl" maxlength="2000" placeholder="https://shop.example.com/item" autocapitalize="off" autocorrect="off" spellcheck="false">
<label for="priceLabel">Name (optional)</label>
<input id="priceLabel" maxlength="80" placeholder="e.g. Blue headphones">
<label for="priceTarget">Alert at or below (optional)</label>
<input id="priceTarget" type="number" min="0" step="0.01" placeholder="e.g. 49.99">
<button id="priceAdd" class="bigbtn" style="margin-top:16px">Watch this price</button>
<div id="priceMsg" class="message" role="status"></div>
<div id="priceList" style="margin-top:8px"></div>
</details>

<details class="card section" id="regexCard">
<summary><span>Regex builder</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Describe what you want to match and the hub writes the regex with test cases. Tests run right in your browser — edit anything and re-run instantly.</p>
<label for="regexDescribe" style="margin-top:0">Describe the match</label>
<input id="regexDescribe" maxlength="1000" placeholder="e.g. US phone numbers like 555-123-4567">
<button id="regexBuild" class="bigbtn" style="margin-top:16px">Build regex</button>
<label for="regexPattern">Pattern</label>
<input id="regexPattern" maxlength="500" placeholder="Pattern appears here" autocapitalize="off" autocorrect="off" spellcheck="false" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px">
<label for="regexFlags">Flags</label>
<input id="regexFlags" maxlength="8" value="g" autocapitalize="off" autocorrect="off" spellcheck="false">
<div id="regexExplain" class="prov-meta" style="margin-top:8px"></div>
<label for="regexTests">Test inputs (one per line; start a line with ! for should-not-match)</label>
<textarea id="regexTests" rows="5" spellcheck="false" autocapitalize="off" autocorrect="off" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px"></textarea>
<button id="regexRun" class="secondary" style="margin-top:12px;width:100%">Run tests in browser</button>
<div id="regexMsg" class="message" role="status"></div>
<div id="regexOut" style="margin-top:8px"></div>
</details>

<details class="card section" id="cronCard">
<summary><span>Cron builder</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Pick a schedule visually and get the cron expression plus the next run times. Hub schedules run in UTC — the preview shows UTC and your local time.</p>
<label for="cronFreq" style="margin-top:0">How often</label>
<select id="cronFreq">
<option value="daily">Every day</option>
<option value="weekdays">Weekdays (Mon-Fri)</option>
<option value="weekly">Once a week</option>
<option value="monthly">Once a month</option>
<option value="hourly">Every hour</option>
<option value="minutes">Every N minutes</option>
</select>
<div id="cronDayWrap" class="hidden">
<label for="cronDay">Day</label>
<select id="cronDay"><option value="0">Sunday</option><option value="1">Monday</option><option value="2">Tuesday</option><option value="3">Wednesday</option><option value="4">Thursday</option><option value="5">Friday</option><option value="6">Saturday</option></select>
</div>
<div id="cronDomWrap" class="hidden">
<label for="cronDom">Day of month</label>
<input id="cronDom" type="number" min="1" max="31" value="1">
</div>
<div id="cronMinWrap" class="hidden">
<label for="cronEveryMin">Every how many minutes</label>
<input id="cronEveryMin" type="number" min="1" max="59" value="15">
</div>
<div id="cronTimeWrap">
<label for="cronTime">Time (UTC)</label>
<input id="cronTime" type="time" value="14:00">
</div>
<label for="cronExpr">Cron expression</label>
<input id="cronExpr" maxlength="80" value="0 14 * * *" autocapitalize="off" autocorrect="off" spellcheck="false" style="font-family:ui-monospace,Menlo,Consolas,monospace">
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="cronPreview" style="flex:1">Preview next runs</button>
<button id="cronCopy" class="secondary" style="flex:1">Copy expression</button>
</div>
<div id="cronMsg" class="message" role="status"></div>
<div id="cronOut" style="margin-top:8px"></div>
</details>

<details class="card section" id="diffCard">
<summary><span>Diff viewer</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Paste or upload two texts and see line-by-line additions and removals. Runs in your browser; capped at 3,000 lines per side.</p>
<label for="diffA" style="margin-top:0">Original</label>
<textarea id="diffA" rows="6" spellcheck="false" autocapitalize="off" autocorrect="off" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px"></textarea>
<input id="diffFileA" type="file" accept="text/*,.md,.json,.js,.py,.csv" style="margin-top:8px">
<label for="diffB">Changed</label>
<textarea id="diffB" rows="6" spellcheck="false" autocapitalize="off" autocorrect="off" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px"></textarea>
<input id="diffFileB" type="file" accept="text/*,.md,.json,.js,.py,.csv" style="margin-top:8px">
<button id="diffRun" class="bigbtn" style="margin-top:16px">Compare</button>
<div id="diffMsg" class="message" role="status"></div>
<div id="diffOut" style="margin-top:8px;overflow-x:auto"></div>
</details>

<details class="card section" id="jsonCard">
<summary><span>JSON tools</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Format, validate and query JSON in your browser. Query is JSONPath-lite: $.items[0].name, $.items[*].id, $.* — filters are not supported and say so.</p>
<label for="jsonInput" style="margin-top:0">JSON</label>
<textarea id="jsonInput" rows="7" spellcheck="false" autocapitalize="off" autocorrect="off" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px" placeholder="Paste JSON here"></textarea>
<label for="jsonPath">Query (optional)</label>
<input id="jsonPath" maxlength="300" placeholder="$.items[*].name" autocapitalize="off" autocorrect="off" spellcheck="false" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px">
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="jsonFormat" style="flex:1">Format</button>
<button id="jsonMinify" class="secondary" style="flex:1">Minify</button>
<button id="jsonQuery" class="secondary" style="flex:1">Run query</button>
</div>
<div id="jsonMsg" class="message" role="status"></div>
<pre id="jsonOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:13px;margin-top:12px;max-height:420px;overflow:auto"></pre>
</details>

<details class="card section" id="qrCard">
<summary><span>QR tools</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Make a QR code or read one from an image — both run in your browser with vendored libraries. Nothing is uploaded.</p>
<label for="qrText" style="margin-top:0">Text or link for the QR code</label>
<input id="qrText" maxlength="1000" placeholder="https://example.com">
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="qrMake" style="flex:1">Make QR code</button>
<button id="qrDownload" class="secondary" style="flex:1" disabled>Download PNG</button>
</div>
<div id="qrCanvasWrap" style="margin-top:16px;text-align:center"></div>
<label for="qrFile">Read a QR code from an image</label>
<input id="qrFile" type="file" accept="image/*">
<div id="qrMsg" class="message" role="status"></div>
<pre id="qrOut" class="hidden" style="white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:12px"></pre>
</details>

<details class="card section" id="passwordCard">
<summary><span>Password generator</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5"><b>Client-side only.</b> Passwords are generated in your browser with crypto.getRandomValues and are never sent to the hub or anywhere else — the server has no password endpoint. Copy it straight into your password manager.</p>
<label for="pwLength" style="margin-top:0">Length</label>
<input id="pwLength" type="number" min="8" max="128" value="20">
<label class="checkline" for="pwLower"><input id="pwLower" type="checkbox" checked><span>Lowercase letters</span></label>
<label class="checkline" for="pwUpper"><input id="pwUpper" type="checkbox" checked><span>Uppercase letters</span></label>
<label class="checkline" for="pwDigits"><input id="pwDigits" type="checkbox" checked><span>Digits</span></label>
<label class="checkline" for="pwSymbols"><input id="pwSymbols" type="checkbox" checked><span>Symbols</span></label>
<button id="pwGen" class="bigbtn" style="margin-top:16px">Generate password</button>
<label for="pwOut">Your password (only on this device)</label>
<input id="pwOut" readonly autocapitalize="off" autocorrect="off" spellcheck="false" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px">
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="pwCopy" class="secondary" style="flex:1">Copy password</button>
</div>
<div id="pwMsg" class="message" role="status"></div>
</details>

<details class="card section" id="convertCard">
<summary><span>Unit and currency converter</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Units convert in your browser. Currency uses Frankfurter / European Central Bank daily reference rates (keyless) — a daily fix with its date shown, not a live trading price.</p>
<label for="convValue" style="margin-top:0">Amount</label>
<input id="convValue" type="number" step="any" value="1">
<label for="convFrom">From</label>
<select id="convFrom"></select>
<label for="convTo">To</label>
<select id="convTo"></select>
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="convRun" style="flex:1">Convert</button>
<button id="convSwap" class="secondary" style="flex:1">Swap</button>
</div>
<div id="convMsg" class="message" role="status"></div>
<div id="convOut" class="prov-meta" style="margin-top:8px;font-size:16px"></div>
</details>

<details class="card section" id="avatarsCard">
<summary><span>Agent avatars</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Each specialist gets a drawn avatar, a name and a personality. Edit them here; the roles and their instructions stay in Specialist agents setup.</p>
<div id="avatarList" style="margin-top:8px"></div>
<div id="avatarMsg" class="message" role="status"></div>
</details>

<details class="card section" id="activityCard">
<summary><span>Activity graph</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Runs, successes and failures per day from real hub activity and scheduled-job history (latest 300 events, kept 30 days).</p>
<label for="graphDays" style="margin-top:0">Range</label>
<select id="graphDays"><option value="7">Last 7 days</option><option value="14" selected>Last 14 days</option><option value="30">Last 30 days</option></select>
<button id="graphRun" class="secondary" style="margin-top:12px;width:100%">Draw graph</button>
<div id="graphOut" style="margin-top:12px;overflow-x:auto"></div>
<div id="graphMsg" class="message" role="status"></div>
</details>

<details class="card section" id="auditCard">
<summary><span>Audit log</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Every mutating hub API call is recorded from v1.16.0 on. Older entries marked backfill were reconstructed from the activity feed — labeled, not invented. Search and export as JSON or CSV.</p>
<label for="auditSearch" style="margin-top:0">Search audit log</label>
<input id="auditSearch" maxlength="120" placeholder="e.g. reminders, POST, 401">
<div class="row" style="margin-top:12px;flex-wrap:wrap">
<button id="auditRun" style="flex:1">Search</button>
<button id="auditExportJson" class="secondary" style="flex:1">Export JSON</button>
<button id="auditExportCsv" class="secondary" style="flex:1">Export CSV</button>
</div>
<div id="auditMsg" class="message" role="status"></div>
<div id="auditOut" style="margin-top:8px"></div>
</details>

<details class="card section" id="fbQueueCard">
<summary><span>Freebuff queue order</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">The runner claims highest priority first, then your manual order, then oldest. Move queued tasks up or down and set priority here.</p>
<button id="fbQueueRefresh" class="secondary" style="width:100%">Refresh queue</button>
<div id="fbQueueMsg" class="message" role="status"></div>
<div id="fbQueueList" style="margin-top:8px"></div>
</details>

<details class="card section" id="fbFilesCard">
<summary><span>Freebuff result files</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Browse finished Freebuff tasks: files changed, diff and summary. The hub stores names, diff and summary — the actual sandbox files live on your computer. Download the bundle or send it to your vault.</p>
<button id="fbFilesRefresh" class="secondary" style="width:100%">Refresh results</button>
<div id="fbFilesMsg" class="message" role="status"></div>
<div id="fbFilesList" style="margin-top:8px"></div>
</details>

<details class="card section" id="fbTemplatesCard">
<summary><span>Freebuff task templates</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">One-tap coding tasks: pick a template, add your details, queue it. Generic tasks only — Freebuff sees the prompt and code, never send credentials or private projects.</p>
<label for="fbTplDetails" style="margin-top:0">Your details (code, bug, feature...)</label>
<textarea id="fbTplDetails" maxlength="2000" rows="4" placeholder="Paste the generic code or describe the task"></textarea>
<div id="fbTplList" style="margin-top:8px"></div>
<label for="fbTplName">Save your own template</label>
<input id="fbTplName" maxlength="60" placeholder="Template name">
<label for="fbTplPrompt">Template prompt</label>
<textarea id="fbTplPrompt" maxlength="3500" rows="3" placeholder="Prompt sent to Freebuff; your details are appended"></textarea>
<button id="fbTplSave" class="secondary" style="margin-top:12px;width:100%">Save template</button>
<div id="fbTplMsg" class="message" role="status"></div>
</details>
</section>

<section class="view" id="view-more">
<div class="section-head" style="margin-top:8px"><h2>Run specialist agents</h2></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Five role passes — Coordinator, Researcher, Coder, Reviewer, Verifier — run sequentially on the selected model.</p>
<label for="modelProvider" style="margin-top:0">AI provider</label><select id="modelProvider"></select>
<div class="muted small" style="margin-top:8px">Auto uses configured providers and switches only after rate-limit, network or server errors. It never switches to a paid model.</div>
<label for="task">Task</label>
<textarea id="task" maxlength="12000" placeholder="Describe what you want the agents to work on..."></textarea>
<button id="run" class="bigbtn" style="margin-top:16px">Run five agents</button>
<div id="runMsg" class="message" role="status"></div>
<div id="results"></div>
</div>
<details class="card section">
<summary><span>Specialist agents setup</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Each specialist has its own instructions, provider pick, and tools. Researcher can use read-only GitHub/Notion lookups in scheduled jobs; the rest reason over prior notes. Changes apply to the next run.</p>
<div id="agentsConfig"></div>
<button id="agentsSave" class="bigbtn" style="margin-top:16px">Save agent setup</button>
<div id="agentsMsg" class="message" role="status"></div>
</details>
<div class="section">
<div class="section-head"><h2>Agent team pipeline</h2></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Chain specialists in order — each step reads the ones before it. Tap agents to build your pipeline (2 to 5 steps).</p>
<div class="chips" id="teamSteps"></div>
<label for="teamProvider">Provider</label><select id="teamProvider"></select>
<label class="checkline" for="teamFallback"><input id="teamFallback" type="checkbox" checked><span>Fallback chain on for every step</span></label>
<label for="teamTask">Task</label>
<textarea id="teamTask" maxlength="8000" placeholder="e.g. Design a tiny CSV parser with tests, then review it hard."></textarea>
<button id="teamRun" class="bigbtn" style="margin-top:12px">Run pipeline</button>
<div id="teamMsg" class="message" role="status"></div>
<div id="teamResults"></div>
<div class="section-head" style="margin-top:20px"><h2 style="font-size:15px">Past pipeline runs</h2></div>
<div id="teamRuns" class="muted small">No pipeline runs yet.</div>
</div>
</div>
<div class="section">
<div class="section-head"><h2>Model compare</h2></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Same prompt to several providers at once, side by side with real latency. Pick 2 to 4 — the cap protects free quotas. Vote for the winner; votes feed the leaderboard.</p>
<div class="chips" id="compareProviders"></div>
<label for="comparePrompt">Prompt</label>
<textarea id="comparePrompt" maxlength="4000" placeholder="e.g. Explain recursion in two sentences."></textarea>
<button id="compareRun" class="bigbtn" style="margin-top:12px">Run compare</button>
<div id="compareMsg" class="message" role="status"></div>
<div id="compareResults"></div>
<div class="prov-meta" id="compareTally"></div>
</div>
</div>
<div class="section">
<div class="section-head"><h2>Long-term memory</h2><span class="badge" id="memoryCount">-</span></div>
<div class="card">
<p class="muted small" style="margin-top:0;line-height:1.5">Facts saved here are included automatically in chat, agent pipelines and scheduled jobs. Only what you write — nothing is learned behind your back.</p>
<label for="memoryText" style="margin-top:0">New fact</label>
<div class="row"><input id="memoryText" maxlength="500" placeholder="e.g. I prefer short answers" style="flex:1;min-width:0"><button id="memoryAdd">Save fact</button></div>
<div id="memoryMsg" class="message" role="status"></div>
<div id="memoryList" style="margin-top:8px"></div>
<div class="row" style="margin-top:16px"><button id="memoryClear" class="danger">Clear all memory</button></div>
</div>
</div>
<div class="section">
<div class="section-head"><h2>Activity</h2><span class="badge" id="feedLive">Live</span></div>
<div class="card" style="padding:8px 20px"><div class="feed" id="fullFeed"></div></div>
</div>
<details class="card section">
<summary><span>Workspace access</span><span class="chev"><svg><use href="#i-chev"/></svg></span></summary>
<p class="muted small" style="line-height:1.5">Generate a new private token to invalidate the previous one. The browser creates it locally; the server stores only its SHA-256 hash.</p>
<div class="row"><button id="rotateToken">Generate new token</button><button id="copyConnectorToken" class="secondary" disabled>Copy connector token</button></div>
<input id="tokenFallback" class="hidden" readonly style="margin-top:12px" aria-label="New connector token">
<div id="tokenMsg" class="message" role="status"></div>
</details>
<div class="row" style="justify-content:space-between;margin-top:24px">
<span class="muted small" style="flex:1">Do not submit highly sensitive data unless the provider's terms permit it.</span>
<button id="lock" class="secondary">Lock workspace</button>
</div>
</section>
</div>
</main>

<nav class="bottomnav hidden" id="bottomNav" aria-label="Hub sections">
<button data-view="home" class="active"><svg><use href="#i-home"/></svg>Home</button>
<button data-view="chat"><svg><use href="#i-chat"/></svg>Chat</button>
<button data-view="providers"><svg><use href="#i-bolt"/></svg>Providers</button>
<button data-view="jobs"><svg><use href="#i-clock"/></svg>Jobs</button>
<button data-view="vault"><svg><use href="#i-vault"/></svg>Vault</button>
<button data-view="tools"><svg><use href="#i-wrench"/></svg>Tools</button>
<button data-view="life"><svg><use href="#i-life"/></svg>Life</button>
<button data-view="more"><svg><use href="#i-grid"/></svg>More</button>
</nav>
<div id="toastSlot"></div>
<div id="sheetSlot"></div>
<script>
const $=id=>document.getElementById(id);
const providerCatalog=${JSON.stringify(PROVIDERS)};
const onionFlag=new URLSearchParams(location.search).get("onion");if(onionFlag){history.replaceState(null,"",location.pathname);const m=document.getElementById("loginMsg");if(m){m.className="message error";m.textContent=onionFlag==="not-owner"?"That Onion ID account is not the owner of this workspace, so it cannot unlock it. Sign in with the owner account, or use the workspace token below.":"Onion ID sign-in did not finish. Tap Sign in with Onion ID to try again, or use the workspace token below.";m.scrollIntoView({block:"center"});}}
const recoveryMatch=location.hash.match(/^#access=([A-Za-z0-9_.-]+)$/);if(recoveryMatch){localStorage.setItem("agent_hub_token",recoveryMatch[1]);history.replaceState(null,"",location.pathname+location.search);}
const accessLinkBoot=!!recoveryMatch;
let token=localStorage.getItem("agent_hub_token")||"";
let connectorToken="";
let overview=null;
const keyProviderOptions=providerCatalog.filter(p=>p.requiresKey);
for(const p of keyProviderOptions){$("provider").add(new Option(p.label,p.id));}
$("modelProvider").add(new Option("Auto · all configured free providers","auto"));
for(const p of providerCatalog){$("modelProvider").add(new Option(p.label+" · "+p.defaultModel,p.id));}
for(const p of providerCatalog){$("jobProvider").add(new Option(p.label+" · "+p.defaultModel,p.id));}
$("forge3dProvider").add(new Option("Auto · configured free providers","auto"));
for(const p of providerCatalog){$("forge3dProvider").add(new Option(p.label,p.id));}

/* theme */
function applyTheme(t){document.documentElement.dataset.theme=t;localStorage.setItem("agent_hub_theme",t);$("themeBtn").innerHTML='<svg><use href="#i-'+(t==="dark"?"sun":"moon")+'"/></svg>';}
applyTheme(localStorage.getItem("agent_hub_theme")||"dark");
$("themeBtn").onclick=()=>applyTheme(document.documentElement.dataset.theme==="dark"?"light":"dark");

/* helpers */
function esc(s){const d=document.createElement("div");d.textContent=String(s==null?"":s);return d.innerHTML;}
function relTime(iso){if(!iso)return "never";const s=(Date.now()-new Date(iso).getTime())/1000;if(s<45)return "just now";if(s<3600)return Math.max(1,Math.round(s/60))+"m ago";if(s<86400)return Math.round(s/3600)+"h ago";if(s<604800)return Math.round(s/86400)+"d ago";return new Date(iso).toLocaleDateString();}
function futureTime(iso){if(!iso)return "not scheduled";const s=(new Date(iso).getTime()-Date.now())/1000;if(s<0)return "due now";if(s<3600)return "in "+Math.max(1,Math.round(s/60))+"m";if(s<86400)return "in "+Math.round(s/3600)+"h";return "in "+Math.round(s/86400)+"d";}
function auth(){return {"Authorization":"Bearer "+token}}
async function api(path,options={}){const r=await fetch(path,{...options,headers:{...auth(),...(options.headers||{})}});const d=await r.json().catch(()=>({error:"Invalid server response"}));if(!r.ok){const e=new Error(d.error||"Request failed");e.data=d;throw e;}return d}
function toast(msg,undoFn){
  $("toastSlot").replaceChildren();
  const t=document.createElement("div");t.className="toast";
  const body=document.createElement("div");body.className="grow";body.textContent=msg;t.append(body);
  let done=false;
  if(undoFn){const u=document.createElement("button");u.className="secondary small";u.textContent="Undo";u.onclick=()=>{done=true;undoFn();t.remove();};t.append(u);}
  const x=document.createElement("button");x.className="ghost small";x.textContent="Dismiss";x.onclick=()=>t.remove();t.append(x);
  $("toastSlot").append(t);
  setTimeout(()=>{if(t.isConnected)t.remove();},undoFn?6500:4200);
  return ()=>done;
}
function sheet(title,build){
  const back=document.createElement("div");back.className="sheet-back";
  const panel=document.createElement("div");panel.className="sheet";panel.setAttribute("role","dialog");panel.setAttribute("aria-label",title);
  const head=document.createElement("div");head.className="row";head.style.justifyContent="space-between";
  const h=document.createElement("h2");h.textContent=title;h.style.margin="0";h.style.fontSize="17px";
  const close=document.createElement("button");close.className="ghost small";close.textContent="Close";close.onclick=()=>back.remove();
  head.append(h,close);panel.append(head);
  build(panel);
  back.append(panel);back.onclick=e=>{if(e.target===back)back.remove();};
  $("sheetSlot").replaceChildren(back);
}
function stateLabel(p){
  if(p.state==="working")return "Working";
  if(p.state==="slow")return "Working · slow";
  if(p.state==="failing")return p.lastTest&&p.lastTest.error?p.lastTest.error.headline:"Failing";
  if(p.state==="untested")return "Not tested yet";
  return "Not connected";
}

/* navigation */
let currentView="home";
function goto(view){
  currentView=view;
  document.querySelectorAll(".view").forEach(v=>v.classList.toggle("active",v.id==="view-"+view));
  document.querySelectorAll("#bottomNav button").forEach(b=>b.classList.toggle("active",b.dataset.view===view));
  window.scrollTo({top:0});
}
document.querySelectorAll("#bottomNav button").forEach(b=>b.onclick=()=>goto(b.dataset.view));
document.querySelectorAll("[data-goto]").forEach(b=>b.onclick=()=>goto(b.dataset.goto));

/* rendering */
function feedItem(ev){
  const item=document.createElement("div");item.className="feed-item";
  const icons={"provider-test":"i-bolt","job-run":"i-clock","job":"i-clock","integration":"i-link","key":"i-key","agents":"i-bot","forge3d":"i-bot","freebuff":"i-bot"};
  const ic=document.createElement("div");ic.className="feed-ic "+(ev.ok?"good":"bad");
  ic.innerHTML='<svg><use href="#'+(icons[ev.kind]||"i-activity")+'"/></svg>';
  const body=document.createElement("div");body.className="feed-body";
  const title=document.createElement("div");title.className="feed-title";title.textContent=ev.title;
  body.append(title);
  if(ev.detail){const d=document.createElement("div");d.className="feed-detail";d.textContent=ev.detail;body.append(d);}
  const when=document.createElement("div");when.className="feed-when";when.textContent=relTime(ev.at);
  item.append(ic,body,when);
  return item;
}
function renderFeed(el,events){
  el.replaceChildren();
  if(!events||!events.length){
    const empty=document.createElement("div");empty.className="empty";
    empty.innerHTML='<svg><use href="#i-activity"/></svg><p>Nothing yet. Provider tests, job runs and uploads will show up here.</p>';
    el.append(empty);return;
  }
  for(const ev of events)el.append(feedItem(ev));
}
function tile(icon,label,big,sub,view){
  const b=document.createElement("button");b.className="tile rise";
  b.innerHTML='<span class="t-head"><svg><use href="#'+icon+'"/></svg>'+esc(label)+'</span><span class="t-big">'+esc(big)+'</span><span class="t-sub">'+esc(sub)+'</span>';
  b.onclick=()=>goto(view);
  return b;
}
function renderHome(){
  if(!overview)return;
  const ps=overview.providers;
  const working=ps.filter(p=>p.state==="working"||p.state==="slow").length;
  const failing=ps.filter(p=>p.state==="failing");
  const untested=ps.filter(p=>p.state==="untested").length;
  const jobs=overview.jobs, enabled=jobs.filter(j=>j.enabled);
  const next=enabled.map(j=>j.nextRunAt).filter(Boolean).sort()[0];
  const tg=overview.telegram;
  const ints=overview.integrations;
  const intCount=[ints.github,ints.notion,ints.forge3d].filter(i=>i.configured).length;
  let headline;
  if(failing.length)headline=failing.length+" provider"+(failing.length>1?"s need":" needs")+" attention";
  else if(working)headline="Everything connected is working";
  else headline="Your hub at a glance";
  const sub=failing.length?failing.map(p=>p.label+": "+stateLabel(p).toLowerCase()).join(" · "):working+" of "+ps.length+" providers working"+(untested?" · "+untested+" not tested yet":"");
  $("homeSummary").innerHTML='<div style="font-size:24px;font-weight:800;letter-spacing:-.02em;line-height:1.2">'+esc(headline)+'</div><div class="muted" style="margin-top:4px;line-height:1.5">'+esc(sub)+'</div>';
  const tiles=$("homeTiles");tiles.replaceChildren();
  tiles.append(
    tile("i-bolt","Providers",working+"/"+ps.length,failing.length?failing.length+" failing — tap to fix":"tap to test or connect","providers"),
    tile("i-clock","Jobs",String(enabled.length)+" on",jobs.length+" total · next "+futureTime(next),"jobs"),
    tile("i-vault","Telegram vault",tg.channelConnected?String(tg.fileCount)+" files":(tg.configured?"Bot ready":"Not set up"),tg.channelConnected?(tg.channelTitle||"Channel connected"):"Channel not verified yet","vault"),
    tile("i-link","Connections",intCount+"/3","GitHub · Notion · Forge3D","vault")
  );
  renderFeed($("homeFeed"),overview.activity.slice(0,6));
  renderFeed($("fullFeed"),overview.activity);
  $("brandSub").textContent="Private workspace · v"+overview.version;
}
function providerCard(p,index){
  const card=document.createElement("div");card.className="card rise";card.style.animationDelay=(index*40)+"ms";
  const head=document.createElement("div");head.className="prov-head";
  const dot=document.createElement("span");dot.className="dot "+p.state;
  const grow=document.createElement("div");grow.className="grow";
  const h=document.createElement("h3");h.textContent=p.label;
  const meta=document.createElement("div");meta.className="prov-meta";meta.style.marginTop="2px";meta.textContent=p.model;
  grow.append(h,meta);
  const badge=document.createElement("span");badge.className="badge "+p.state;badge.textContent=stateLabel(p);
  head.append(dot,grow,badge);card.append(head);
  const info=document.createElement("div");info.className="prov-meta";
  if(p.lastTest){
    info.textContent="Last test "+relTime(p.lastTest.at)+(p.lastTest.ok&&p.lastTest.latencyMs!=null?" · answered in "+(p.lastTest.latencyMs>=1000?(p.lastTest.latencyMs/1000).toFixed(1)+"s":p.lastTest.latencyMs+" ms"):"");
  }else if(p.configured){
    info.textContent=p.requiresKey?"Key saved. Not tested yet — tap Test to check it.":"No key needed. Not tested yet — tap Test to check it.";
  }else{
    info.textContent="No key saved yet.";
  }
  card.append(info);
  if(p.state==="failing"&&p.lastTest&&p.lastTest.error){
    const err=document.createElement("div");err.className="prov-error";
    err.innerHTML="<b>"+esc(p.lastTest.error.headline)+".</b> "+esc(p.lastTest.error.fix||"")+'<div class="tiny" style="margin-top:6px;opacity:.8">'+esc(p.lastTest.error.detail)+"</div>";
    card.append(err);
  }
  const actions=document.createElement("div");actions.className="row";actions.style.marginTop="16px";
  const test=document.createElement("button");test.className=p.state==="failing"?"":"secondary";test.style.flex="1";
  test.textContent=p.state==="failing"?"Test again":"Test";
  test.onclick=()=>testOneProvider(p,test);
  actions.append(test);
  if(p.requiresKey){
    const fix=document.createElement("button");fix.className="ghost";
    fix.textContent=p.configured?"Replace key":"Connect key";
    fix.onclick=()=>{goto("providers");$("provider").value=p.id;updateKeyPortal();$("keyCard").open=true;$("keyCard").scrollIntoView({behavior:"smooth"});setTimeout(()=>$("apiKey").focus(),350);};
    actions.append(fix);
    if(p.keyUrl){const a=document.createElement("a");a.href=p.keyUrl;a.target="_blank";a.rel="noopener noreferrer";a.className="small";a.textContent="Key console";actions.append(a);}
  }
  card.append(actions);
  const note=document.createElement("div");note.className="prov-meta tiny";note.textContent=p.freeAccess;
  card.append(note);
  return card;
}
function renderProviders(){
  if(!overview)return;
  const wrap=$("providers");wrap.replaceChildren();
  overview.providers.forEach((p,i)=>wrap.append(providerCard(p,i)));
}
function renderJobs(){
  if(!overview)return;
  const wrap=$("jobs");wrap.replaceChildren();
  const budget=document.createElement("div");budget.className="muted small";budget.style.marginBottom="12px";
  budget.textContent="Jobs "+overview.jobs.length+"/25 · safety cap "+overview.budget.kv.estimatedDailyRuns+"/"+overview.budget.kv.limit+" scheduled runs/day · Workflow "+overview.budget.workflow.estimatedDailySteps+"/"+overview.budget.workflow.limit+" steps/day"+(overview.budget.kv.estimatedDailyRuns>=overview.budget.kv.limit*0.8?" · Warning: near the daily run cap — new frequent jobs will be refused.":"")+(overview.jobs.length>=20?" · Warning: near the 25-job cap.":"");
  wrap.append(budget);
  if(!overview.jobs.length){
    const empty=document.createElement("div");empty.className="card empty";
    empty.innerHTML='<svg><use href="#i-clock"/></svg><p>No scheduled jobs yet. Create one and it runs itself on schedule.</p>';
    const b=document.createElement("button");b.textContent="Create your first job";
    b.onclick=()=>{$("jobCard").open=true;$("jobCard").scrollIntoView({behavior:"smooth"});};
    empty.append(b);wrap.append(empty);return;
  }
  overview.jobs.forEach((job,i)=>{
    const card=document.createElement("div");card.className="card rise";card.style.animationDelay=(i*40)+"ms";card.style.marginBottom="12px";
    const head=document.createElement("div");head.className="prov-head";
    const dot=document.createElement("span");dot.className="dot "+(job.lastStatus==="failed"?"failing":job.enabled?"working":"untested");
    const grow=document.createElement("div");grow.className="grow";
    const h=document.createElement("h3");h.textContent=job.name;
    const meta=document.createElement("div");meta.className="prov-meta";meta.style.marginTop="2px";
    meta.textContent=(job.enabled?"On":"Paused")+" · "+job.cron+" UTC · "+job.provider+(job.useIntegrations?" · GitHub/Notion lookups":"");
    grow.append(h,meta);
    const badge=document.createElement("span");badge.className="badge "+(job.lastStatus==="failed"?"failing":job.enabled?"working":"untested");
    badge.textContent=job.lastStatus==="failed"?"Last run failed":job.enabled?"Next "+futureTime(job.nextRunAt):"Paused";
    head.append(dot,grow,badge);card.append(head);
    const times=document.createElement("div");times.className="prov-meta";
    times.textContent="Last run "+relTime(job.lastRunAt)+(job.nextRunAt?" · next "+new Date(job.nextRunAt).toLocaleString():"");
    card.append(times);
    const prompt=document.createElement("div");prompt.className="prov-meta";prompt.textContent=job.prompt.length>220?job.prompt.slice(0,220)+"…":job.prompt;
    card.append(prompt);
    const controls=document.createElement("div");controls.className="row";controls.style.marginTop="16px";
    const runNow=document.createElement("button");runNow.textContent="Run now";runNow.style.flex="1";
    runNow.onclick=async()=>{runNow.disabled=true;runNow.innerHTML='<span class="spin"></span> Running…';
      try{const r=await api("/api/cron/jobs/"+job.id+"/run",{method:"POST"});toast(r.ok?job.name+" finished.":"Run failed: "+(r.record&&r.record.error?r.record.error:"unknown error"));}
      catch(e){toast(e.message);}
      runNow.disabled=false;runNow.textContent="Run now";await loadOverview();};
    const toggle=document.createElement("button");toggle.className="secondary";toggle.textContent=job.enabled?"Pause":"Resume";
    toggle.onclick=async()=>{try{await api("/api/cron/jobs/"+job.id,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({enabled:!job.enabled})});toast(job.name+(job.enabled?" paused.":" resumed."));await loadOverview();}catch(e){toast(e.message);}};
    const history=document.createElement("button");history.className="ghost";history.textContent="History";
    history.onclick=()=>showHistory(job);
    const del=document.createElement("button");del.className="danger";del.textContent="Delete";
    del.onclick=()=>{
      card.classList.add("hidden");
      let undone=false;
      toast("Deleted "+job.name+".",()=>{undone=true;card.classList.remove("hidden");});
      setTimeout(async()=>{if(undone)return;try{await api("/api/cron/jobs/"+job.id,{method:"DELETE"});await loadOverview();}catch(e){toast(e.message);card.classList.remove("hidden");}},6600);
    };
    controls.append(runNow,toggle,history,del);card.append(controls);
    wrap.append(card);
  });
}
async function showHistory(job){
  sheet(job.name+" — history",panel=>{
    const body=document.createElement("div");body.innerHTML='<div class="skel" style="margin-top:16px"></div>';panel.append(body);
    api("/api/cron/jobs/"+job.id+"/history").then(d=>{
      body.replaceChildren();
      if(!d.history.length){body.innerHTML='<div class="empty"><p>No runs yet.</p></div>';return;}
      for(const x of d.history){
        const item=document.createElement("div");item.style.marginTop="16px";
        const head=document.createElement("div");head.className="row";
        const badge=document.createElement("span");badge.className="badge "+(x.ok?"working":"failing");badge.textContent=x.ok?"Success":"Failed";
        const when=document.createElement("span");when.className="muted small";when.textContent=new Date(x.finishedAt||x.startedAt).toLocaleString()+" · "+relTime(x.finishedAt||x.startedAt);
        head.append(badge,when);item.append(head);
        const meta=document.createElement("div");meta.className="prov-meta";meta.textContent=(x.trigger||"scheduled")+(x.provider?" · "+x.provider:"")+(x.model?" · "+x.model:"")+(x.toolsUsed&&x.toolsUsed.length?" · tools: "+x.toolsUsed.join(", "):"");
        item.append(meta);
        const pre=document.createElement("pre");pre.textContent=x.ok?(x.output||""):(x.error||"Unknown error");
        item.append(pre);
        const rerun=document.createElement("button");rerun.className="secondary small";rerun.style.marginTop="8px";rerun.textContent="Rerun this job now";
        rerun.onclick=async()=>{rerun.disabled=true;rerun.textContent="Running…";try{const r=await api("/api/cron/jobs/"+job.id+"/run",{method:"POST"});toast(r.ok?job.name+" finished.":"Run failed.");await loadOverview();}catch(e){toast(e.message);}rerun.disabled=false;rerun.textContent="Rerun this job now";};
        item.append(rerun);body.append(item);
      }
    }).catch(e=>{body.innerHTML="";const m=document.createElement("div");m.className="message";m.textContent=e.message;body.append(m);});
  });
}
function renderVault(){
  if(!overview)return;
  const tg=overview.telegram;
  $("tgDot").className="dot "+(tg.channelConnected?"working":tg.configured?"untested":"failing");
  $("tgStatus").textContent=tg.channelConnected
    ?"Connected · "+(tg.channelTitle||"private channel")+" · "+tg.fileCount+" indexed files"
    :tg.configured?"Bot connected"+(tg.botUsername?" · @"+tg.botUsername:"")+" · private channel not verified yet"
    :"Bot not connected yet";
  const ints=overview.integrations;
  const setInt=(id,configured,label)=>{
    $(id+"Dot").className="dot "+(configured?"working":"untested");
    if(!$(id+"Status").dataset.touched)$(id+"Status").textContent=configured?"Connected · token encrypted":label;
  };
  setInt("github",ints.github.configured,"Not connected");
  setInt("notion",ints.notion.configured,"Not connected");
  setInt("forge3d",ints.forge3d.configured,"Not connected");
}

function fbStateLabel(job){
  if(job.status==="queued")return "Queued";
  if(job.status==="running")return "Running";
  if(job.status==="completed")return "Done";
  if(job.status==="failed")return "Failed";
  if(job.status==="expired")return "Expired";
  if(job.status==="cancelled")return "Cancelled";
  return job.status;
}
function renderFreebuff(){
  if(!overview||!overview.freebuff)return;
  const fb=overview.freebuff;
  const active=fb.queued+fb.running;
  $("fbDot").className="dot "+(fb.running?"slow":fb.queued?"untested":"working");
  $("fbBadge").className="badge "+(fb.running?"slow":fb.queued?"untested":"working");
  $("fbBadge").textContent=fb.running?"Running":fb.queued?fb.queued+" queued":"Lane ready";
  $("fbStatus").textContent=(fb.runnerSeenAt?"Runner last seen "+relTime(fb.runnerSeenAt):"Runner has not checked in yet")+" · "+active+"/"+fb.queueCap+" active tasks"+(fb.lastJob?" · last: "+fb.lastJob.title+" ("+fbStateLabel(fb.lastJob).toLowerCase()+")":"");
  const wrap=$("fbJobs");wrap.replaceChildren();
  if(!fb.jobs||!fb.jobs.length){
    const empty=document.createElement("div");empty.className="muted small";empty.style.marginTop="12px";
    empty.textContent="No Freebuff tasks yet. Queue one above.";
    wrap.append(empty);return;
  }
  for(const job of fb.jobs){
    const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="12px 0";
    const head=document.createElement("div");head.className="row";
    const badge=document.createElement("span");
    badge.className="badge "+(job.status==="completed"?"working":job.status==="failed"||job.status==="expired"?"failing":job.status==="running"?"slow":"untested");
    badge.textContent=fbStateLabel(job);
    const title=document.createElement("span");title.style.fontWeight="600";title.style.flex="1";title.textContent=job.title;
    const when=document.createElement("span");when.className="muted small";when.textContent=relTime(job.finishedAt||job.createdAt);
    head.append(badge,title,when);item.append(head);
    const meta=document.createElement("div");meta.className="prov-meta";
    meta.textContent="Sandbox "+job.sandbox+(job.result&&job.result.durationSeconds?" · "+job.result.durationSeconds+"s":"")+(job.result&&job.result.model?" · "+job.result.model:"");
    item.append(meta);
    if(job.status==="completed"&&job.result){
      if(job.result.files&&job.result.files.length){const f=document.createElement("div");f.className="prov-meta";f.textContent="Files: "+job.result.files.join(", ");item.append(f);}
      if(job.result.diff){const pre=document.createElement("pre");pre.textContent=job.result.diff;item.append(pre);}
    }
    if(job.error){const e=document.createElement("div");e.className="prov-error";e.textContent=job.error;item.append(e);}
    if(job.status==="queued"){
      const cancel=document.createElement("button");cancel.className="ghost small";cancel.style.marginTop="8px";cancel.textContent="Cancel task";
      cancel.onclick=async()=>{try{await api("/api/freebuff/jobs/"+job.id,{method:"DELETE"});toast("Task cancelled.");await loadOverview();}catch(e){toast(e.message);}};
      item.append(cancel);
    }
    wrap.append(item);
  }
}
$("fbQueue").onclick=async()=>{
  const title=$("fbTitle").value.trim(),prompt=$("fbPrompt").value.trim();
  if(!title||!prompt){$("fbMsg").textContent="Give the task a title and a description first.";return;}
  const b=$("fbQueue");b.disabled=true;b.innerHTML='<span class="spin"></span> Queueing…';
  try{
    await api("/api/freebuff/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title,prompt})});
    $("fbTitle").value="";$("fbPrompt").value="";
    $("fbMsg").textContent="Queued. The local runner picks it up when it next checks in.";
    toast("Freebuff task queued.");
    await loadOverview();
  }catch(e){$("fbMsg").textContent=e.message;}
  b.disabled=false;b.textContent="Queue Freebuff task";
};
function renderAll(){renderHome();renderProviders();renderJobs();renderVault();renderFreebuff();}
async function loadOverview(){
  overview=await api("/api/overview");
  renderAll();
  if(typeof renderExtras==="function")renderExtras();
}
async function refresh(){try{await loadOverview();}catch(e){$("keyMsg").textContent=e.message;}}
$("refresh").onclick=refresh;
$("refreshBtn").onclick=async()=>{await refresh();toast("Status refreshed.");};

/* provider actions */
async function testOneProvider(p,btn){
  const old=btn.textContent;btn.disabled=true;btn.innerHTML='<span class="spin"></span> Testing… slow providers can take up to 90s';
  try{
    const d=await api("/api/providers/test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider:p.id})});
    toast(p.label+" works · answered in "+(d.latencyMs>=1000?(d.latencyMs/1000).toFixed(1)+"s":d.latencyMs+" ms"));
  }catch(e){toast(p.label+": "+e.message);}
  btn.disabled=false;btn.textContent=old;
  await loadOverview();
}
$("qaTestAll").onclick=async()=>{
  const b=$("qaTestAll");b.disabled=true;b.innerHTML='<span class="spin"></span> Testing all…';
  const targets=(overview?overview.providers:providerCatalog).filter(p=>p.configured!==false);
  let ok=0;const failed=[];
  for(const p of targets){
    try{await api("/api/providers/test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider:p.id})});ok++;}
    catch(e){failed.push(p.label);}
  }
  b.disabled=false;b.textContent="Test all providers";
  toast(failed.length?ok+" working · failing: "+failed.join(", "):"All "+ok+" providers working.");
  await loadOverview();
};
$("qaAgents").onclick=()=>{goto("more");setTimeout(()=>$("task").focus(),300);};
$("qaNewJob").onclick=()=>{goto("jobs");$("jobCard").open=true;setTimeout(()=>$("jobName").focus(),300);};

/* jobs */
async function loadJobs(){await loadOverview();}
$("createJob").onclick=async()=>{
  const body={name:$("jobName").value.trim(),cron:$("jobCron").value.trim(),provider:$("jobProvider").value,prompt:$("jobPrompt").value.trim(),useIntegrations:$("jobUseIntegrations").checked};
  try{
    await api("/api/cron/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    $("jobMsg").textContent="";$("jobName").value="";$("jobPrompt").value="";$("jobUseIntegrations").checked=false;$("jobCard").open=false;
    toast("Scheduled job created: "+body.name);
    await loadOverview();
  }catch(e){$("jobMsg").textContent=e.message;}
};
$("reloadJobs").onclick=async()=>{await loadOverview();toast("Jobs refreshed.");};

/* integrations */
function updateKeyPortal(){const p=keyProviderOptions.find(x=>x.id===$("provider").value);$("keyPortal").href=p&&p.keyUrl?p.keyUrl:"#";$("keyPortal").textContent=p?"Create/manage "+p.label+" API key":"Provider key console";}
$("provider").addEventListener("change",updateKeyPortal);updateKeyPortal();
async function loadIntegrations(){await loadOverview();}
async function saveIntegration(id){
  const input=$(id+"Token"),status=$(id+"Status"),value=input.value.trim();
  if(!value){status.textContent="Paste a token first.";status.dataset.touched="1";return;}
  try{
    await api("/api/integrations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({integration:id,token:value})});
    input.value="";status.dataset.touched="1";status.textContent="Saved encrypted. Run Test to verify access.";
    toast(id+" token saved. Tap Test to verify.");
    await loadOverview();
  }catch(e){status.dataset.touched="1";status.textContent=e.message;}
}
async function testIntegration(id){
  const status=$(id+"Status");status.dataset.touched="1";status.textContent="Testing…";
  try{
    const result=await api("/api/integrations/test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({integration:id})});
    status.textContent=id==="github"?"Connected · "+(result.account||"GitHub account verified"):id==="forge3d"?"Connected · "+result.repository+" access verified; write permission is checked when opening a draft PR":"Connected · "+(result.workspace||result.name||"Notion integration verified");
    toast(id+" connected.");
  }catch(e){status.textContent=e.message;}
  await loadOverview();
}
async function removeIntegration(id){
  let undone=false;
  toast("Removed the saved "+id+" token.",()=>{undone=true;});
  setTimeout(async()=>{
    if(undone)return;
    try{await api("/api/integrations?integration="+encodeURIComponent(id),{method:"DELETE"});$(id+"Token").value="";delete $(id+"Status").dataset.touched;await loadOverview();}
    catch(e){toast(e.message);}
  },6600);
}
$("saveGithub").onclick=()=>saveIntegration("github");
$("testGithub").onclick=()=>testIntegration("github");
$("removeGithub").onclick=()=>removeIntegration("github");
$("saveNotion").onclick=()=>saveIntegration("notion");
$("testNotion").onclick=()=>testIntegration("notion");
$("removeNotion").onclick=()=>removeIntegration("notion");
$("saveForge3d").onclick=()=>saveIntegration("forge3d");
$("testForge3d").onclick=()=>testIntegration("forge3d");
$("removeForge3d").onclick=()=>removeIntegration("forge3d");
$("runForge3d").onclick=async()=>{
  const task=$("forge3dTask").value.trim();
  const paths=$("forge3dPaths").value.split(",").map(value=>value.trim()).filter(Boolean);
  const base=$("forge3dBase").value,provider=$("forge3dProvider").value,button=$("runForge3d");
  if(!task){$("forge3dRunMsg").textContent="Describe the improvement first.";return;}
  button.disabled=true;button.innerHTML='<span class="spin"></span> Running five specialist agents…';$("forge3dRunMsg").textContent="Reading selected Forge3D files and preparing a reviewed draft…";
  try{const result=await api("/api/forge3d/improve",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({task,paths,base,provider})});$("forge3dRunMsg").textContent="Draft PR #"+result.pullRequest+" opened · "+result.url+" · Build/tests still pending.";}
  catch(error){$("forge3dRunMsg").textContent=error.message;}
  finally{button.disabled=false;button.textContent="Run five-agent model improvement";}
};

/* unlock + paste (mobile paste must keep working) */
function showApp(){
  $("login").classList.add("hidden");$("app").classList.remove("hidden");
  $("bottomNav").classList.remove("hidden");$("refreshBtn").classList.remove("hidden");
  goto(currentView);
}
function lock(){
  const oldToken=token;if(oldToken){fetch("/api/logout",{method:"POST",headers:{authorization:"Bearer "+oldToken}}).catch(()=>{});}
  token="";localStorage.removeItem("agent_hub_token");
  $("app").classList.add("hidden");$("bottomNav").classList.add("hidden");$("refreshBtn").classList.add("hidden");
  $("login").classList.remove("hidden");$("token").value="";
}
$("lock").onclick=lock;
$("pasteToken").onclick=async()=>{const b=$("pasteToken");let clipboardText="";b.disabled=true;b.textContent="Pasting...";try{if(!navigator.clipboard||typeof navigator.clipboard.readText!=="function")throw new Error("Clipboard read is unavailable in this browser.");clipboardText=await navigator.clipboard.readText();if(typeof clipboardText!=="string"||!clipboardText.trim())throw new Error("Clipboard is empty. Copy the token first.");clipboardText=clipboardText.trim();if(clipboardText.length<8||clipboardText.length>4096)throw new Error("Clipboard content does not look like a workspace token.");$("token").value=clipboardText;$("token").focus();$("loginMsg").textContent="Token pasted. Tap Unlock workspace.";}catch(e){$("loginMsg").textContent="Automatic paste unavailable: "+e.message+" Tap the token field, long-press, and choose Paste, or use your keyboard clipboard button.";}finally{clipboardText="";b.disabled=false;b.textContent="Paste token";}};
$("toggleToken").onclick=()=>{const field=$("token"),button=$("toggleToken"),shown=field.classList.toggle("revealed");button.textContent=shown?"Hide token":"Show token";button.setAttribute("aria-pressed",String(shown));};
$("unlock").onclick=async()=>{
  token=$("token").value.trim();
  const b=$("unlock");b.disabled=true;b.innerHTML='<span class="spin"></span> Unlocking…';
  try{
    // Arriving from Onion ID / one-time link: the session may need a
    // few seconds to be visible everywhere — retry before refusing.
    let lastErr=null,loaded=false;
    for(let attempt=0;attempt<(accessLinkBoot?7:1);attempt++){
      try{await loadOverview();loaded=true;break;}
      catch(err){lastErr=err;if(!accessLinkBoot||err.message!=="Unauthorized."||attempt===6)break;$("loginMsg").className="message";$("loginMsg").textContent="Finishing sign-in…";await new Promise(r=>setTimeout(r,2000));}
    }
    if(!loaded)throw lastErr;
    localStorage.setItem("agent_hub_token",token);
    showApp();$("loginMsg").textContent="";
    toast("Workspace unlocked.");
  }catch(e){
    token="";
    $("loginMsg").className="message error";$("loginMsg").textContent=accessLinkBoot&&e.message==="Unauthorized."?"Sign-in did not finish — the session was not accepted. Tap Sign in with Onion ID to try again, or use the workspace token below.":e.message==="Unauthorized."?"That token was not accepted. Check you pasted the current token, with no extra spaces.":e.message;
  }finally{b.disabled=false;b.textContent="Unlock workspace";}
};
$("token").addEventListener("keydown",e=>{if(e.key==="Enter")$("unlock").click();});

/* API key connect */
$("testProvider").onclick=async()=>{
  const provider=$("provider").value;const b=$("testProvider");b.disabled=true;b.innerHTML='<span class="spin"></span> Testing… slow providers can take up to 90s';
  try{const d=await api("/api/providers/test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider})});$("keyMsg").textContent="Connection successful · "+d.provider+" · "+d.model+" · "+d.latencyMs+" ms";}
  catch(e){$("keyMsg").textContent="Connection test failed: "+e.message;}
  finally{b.disabled=false;b.textContent="Test selected provider";await loadOverview();}
};
$("pasteKey").onclick=async()=>{const b=$("pasteKey");let clipboardText="";b.disabled=true;b.textContent="Pasting...";try{if(!navigator.clipboard||typeof navigator.clipboard.readText!=="function")throw new Error("Clipboard read is unavailable in this browser.");clipboardText=await navigator.clipboard.readText();if(typeof clipboardText!=="string"||!clipboardText.trim())throw new Error("Clipboard is empty. Copy the API key first.");clipboardText=clipboardText.trim();if(clipboardText.length<8||clipboardText.length>4096)throw new Error("Clipboard content does not look like a supported API key.");$("apiKey").value=clipboardText;$("apiKey").focus();$("keyMsg").textContent="Key pasted into the field. Review it, then tap Encrypt and save key.";}catch(e){$("keyMsg").textContent="Automatic paste unavailable: "+e.message+" Tap the API key field, long-press, and choose Paste, or use your keyboard clipboard button.";}finally{clipboardText="";b.disabled=false;b.textContent="Paste into field";}};
$("toggleApiKey").onclick=()=>{const field=$("apiKey"),button=$("toggleApiKey"),shown=field.classList.toggle("revealed");button.textContent=shown?"Hide key":"Show key";button.setAttribute("aria-pressed",String(shown));};
$("saveKey").onclick=async()=>{
  const provider=$("provider").value;const apiKey=$("apiKey").value.trim();
  if(!apiKey){$("keyMsg").textContent="Enter a key first.";return;}
  try{
    await api("/api/credentials",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider,apiKey})});
    $("apiKey").value="";$("apiKey").classList.remove("revealed");$("toggleApiKey").textContent="Show key";$("toggleApiKey").setAttribute("aria-pressed","false");
    $("keyMsg").textContent="Key encrypted and saved. The field has been cleared. Tap Test to verify it.";
    toast("Key saved. Tap Test to verify.");
    await loadOverview();
  }catch(e){$("keyMsg").textContent=e.message;}
};
$("importClipboard").onclick=async()=>{
  const provider=$("provider").value;const b=$("importClipboard");let clipboardSecret="";let clipboardTimeout;
  b.disabled=true;b.textContent="Importing...";
  try{
    if(!navigator.clipboard||typeof navigator.clipboard.readText!=="function")throw new Error("Secure clipboard access is unavailable in this browser. Use the paste field instead.");
    clipboardSecret=await Promise.race([navigator.clipboard.readText(),new Promise((_,reject)=>{clipboardTimeout=setTimeout(()=>reject(new Error("Clipboard permission timed out. Allow clipboard access or use the paste field.")),8000);})]);
    clearTimeout(clipboardTimeout);clipboardTimeout=null;
    if(typeof clipboardSecret!=="string"||!clipboardSecret.trim())throw new Error("Clipboard is empty. Copy the provider API key first.");
    if(clipboardSecret.trim().length<8||clipboardSecret.trim().length>4096)throw new Error("Clipboard content does not look like a supported API key.");
    await api("/api/credentials",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider,apiKey:clipboardSecret.trim()})});
    clipboardSecret="";
    $("keyMsg").textContent="Key imported from clipboard and encrypted in the vault. Temporary input cleared.";
    await loadOverview();
  }catch(e){$("keyMsg").textContent="Clipboard import failed: "+e.message;}
  finally{if(clipboardTimeout)clearTimeout(clipboardTimeout);clipboardSecret="";b.disabled=false;b.textContent="Import copied key securely";}
};
$("removeKey").onclick=async()=>{
  const provider=$("provider").value;
  let undone=false;
  toast("Removed the saved key.",()=>{undone=true;});
  setTimeout(async()=>{
    if(undone)return;
    try{await api("/api/credentials?provider="+encodeURIComponent(provider),{method:"DELETE"});$("keyMsg").textContent="Saved key removed.";await loadOverview();}
    catch(e){$("keyMsg").textContent=e.message;}
  },6600);
};

/* agents */
$("run").onclick=async()=>{
  const task=$("task").value.trim();if(!task){$("runMsg").textContent="Enter a task first.";return;}
  const b=$("run");b.disabled=true;b.innerHTML='<span class="spin"></span> Running agents...';
  $("results").replaceChildren();$("runMsg").textContent="Five specialist passes are running. This can take a little while.";
  try{
    const d=await api("/api/agents/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider:$("modelProvider").value,task})});
    $("runMsg").textContent="Completed · "+d.providersUsed.join(", ")+" · "+d.model;
    d.outputs.forEach((item,i)=>{
      const section=document.createElement("section");section.className="card rise";section.style.marginTop="12px";section.style.animationDelay=(i*50)+"ms";
      const h=document.createElement("h3");h.textContent=item.agent+" · "+item.provider+" · "+item.model;
      const pre=document.createElement("pre");pre.textContent=item.output;
      section.append(h,pre);$("results").append(section);
    });
    toast("Agent run finished.");
  }catch(e){$("runMsg").textContent=e.message;}
  finally{b.disabled=false;b.textContent="Run five agents";}
};

/* token rotation */
$("rotateToken").onclick=async()=>{
  const bytes=crypto.getRandomValues(new Uint8Array(32));
  const newToken=btoa(String.fromCharCode(...bytes)).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/g,"");
  try{
    await api("/api/rotate-access-token",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({newToken})});
    token=newToken;connectorToken=newToken;localStorage.setItem("agent_hub_token",newToken);
    $("copyConnectorToken").disabled=false;$("tokenFallback").classList.add("hidden");
    $("tokenMsg").textContent="New token created. The previous token is now invalid. Copy the new token into the connector's authentication settings.";
  }catch(e){$("tokenMsg").textContent=e.message;}
};
$("copyConnectorToken").onclick=async()=>{
  if(!connectorToken)return;
  try{await navigator.clipboard.writeText(connectorToken);$("tokenMsg").textContent="Connector token copied. Paste it into the AI Agent Hub Connector's authentication settings.";}
  catch(e){$("tokenFallback").value=connectorToken;$("tokenFallback").classList.remove("hidden");$("tokenFallback").focus();$("tokenFallback").select();$("tokenMsg").textContent="Clipboard access is unavailable. Copy the selected token field into the connector settings.";}
};

/* live refresh: activity + status while unlocked and visible */
setInterval(async()=>{
  if(!token||document.hidden||$("app").classList.contains("hidden"))return;
  try{await loadOverview();}catch(e){/* keep last good state */}
},20000);

if(token){$("token").value=token;$("unlock").click();}
/* ---- hub extras UI (v1.11.0) ---- */
function fmtBytes(n){if(n==null)return "?";if(n<1024)return n+" B";if(n<1048576)return (n/1024).toFixed(1)+" KB";return (n/1048576).toFixed(1)+" MB";}
let vaultFileCache=[];
async function loadVaultFiles(){
  const q=$("vaultSearch").value.trim();
  try{
    const d=await api("/api/telegram/files?limit=100"+(q?"&q="+encodeURIComponent(q):""));
    vaultFileCache=d.files||[];
    $("vaultCount").textContent=d.totalMatched+" file"+(d.totalMatched===1?"":"s");
    const wrap=$("vaultFiles");wrap.replaceChildren();
    if(!vaultFileCache.length){const e=document.createElement("div");e.className="muted small";e.textContent="No files match. Upload one above.";wrap.append(e);}
    for(const f of vaultFileCache){
      const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="12px 0";
      const head=document.createElement("div");head.className="row";
      const name=document.createElement("span");name.style.fontWeight="600";name.style.flex="1";name.style.minWidth="0";name.style.overflowWrap="anywhere";name.textContent=f.filename;
      const dl=document.createElement("button");dl.className="secondary small";
      if(f.size>20*1024*1024){dl.textContent="Over 20 MB";dl.disabled=true;dl.title="Telegram bot downloads are limited to 20 MB";}
      else{dl.textContent="Download";dl.onclick=()=>downloadVaultFile(f,dl);}
      head.append(name,dl);item.append(head);
      const meta=document.createElement("div");meta.className="prov-meta";
      meta.textContent=fmtBytes(f.size)+" · "+relTime(f.uploadedAt)+(f.size>20*1024*1024?" · stored, but bot download limit is 20 MB":"");
      item.append(meta);wrap.append(item);
    }
    const sel=$("analysisFile");const keep=sel.value;sel.replaceChildren();
    const datasets=vaultFileCache.filter(f=>/\.(csv|json|ndjson|parquet|tsv)$/i.test(f.filename));
    if(!datasets.length){const o=document.createElement("option");o.value="";o.textContent="No datasets in vault — upload a CSV/JSON/Parquet above";sel.append(o);}
    for(const f of datasets){const o=document.createElement("option");o.value=f.id;o.textContent=f.filename+" ("+fmtBytes(f.size)+")";sel.append(o);}
    if(keep)sel.value=keep;
  }catch(e){$("vaultMsg").textContent=e.message;}
}
async function downloadVaultFile(f,btn){
  btn.disabled=true;btn.textContent="Downloading…";
  try{
    const r=await fetch("/api/telegram/files/"+f.id+"/download",{headers:auth()});
    if(!r.ok){const d=await r.json().catch(()=>({}));throw new Error(d.error||"Download failed");}
    const blob=await r.blob();const a=document.createElement("a");
    a.href=URL.createObjectURL(blob);a.download=f.filename;a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),4000);
    toast("Downloaded "+f.filename);
  }catch(e){toast(e.message);}
  btn.disabled=false;btn.textContent="Download";
}
$("vaultSearchBtn").onclick=loadVaultFiles;
$("vaultSearch").addEventListener("keydown",e=>{if(e.key==="Enter")loadVaultFiles();});
$("vaultUploadBtn").onclick=async()=>{
  const input=$("vaultUpload");const file=input.files&&input.files[0];
  if(!file){$("vaultMsg").textContent="Choose a file first.";return;}
  if(file.size>50*1024*1024){$("vaultMsg").textContent="Telegram bot uploads are limited to 50 MB.";return;}
  const b=$("vaultUploadBtn");b.disabled=true;b.textContent="Uploading…";
  try{
    const form=new FormData();form.append("file",file,file.name);
    await xhrUpload("/api/vault/upload",form,$("vaultProgress"));
    $("vaultMsg").textContent="Stored "+file.name+" in the vault.";input.value="";
    toast("File stored in vault.");await loadVaultFiles();if(typeof loadWave4==="function")loadWave4();await loadOverview();
  }catch(e){$("vaultMsg").textContent=e.message;}
  $("vaultProgress").classList.add("hidden");
  b.disabled=false;b.textContent="Upload";
};
async function loadAnalysisJobs(){
  try{
    const d=await api("/api/analysis/jobs");
    const wrap=$("analysisJobs");wrap.replaceChildren();
    if(!d.jobs.length){const e=document.createElement("div");e.className="muted small";e.textContent="No analysis jobs yet.";wrap.append(e);return;}
    for(const job of d.jobs){
      const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="12px 0";
      const head=document.createElement("div");head.className="row";
      const badge=document.createElement("span");
      badge.className="badge "+(job.status==="completed"?"working":job.status==="failed"||job.status==="expired"?"failing":job.status==="running"?"slow":"untested");
      badge.textContent=job.status.charAt(0).toUpperCase()+job.status.slice(1);
      const title=document.createElement("span");title.style.fontWeight="600";title.style.flex="1";title.style.minWidth="0";title.style.overflowWrap="anywhere";title.textContent=job.filename+" · "+job.mode;
      const when=document.createElement("span");when.className="muted small";when.textContent=relTime(job.createdAt);
      head.append(badge,title,when);item.append(head);
      if(job.status==="queued"){const m=document.createElement("div");m.className="prov-meta";m.textContent="Waiting for the private runner to claim it. Expires "+relTime(job.expiresAt).replace("ago","from now")+".";item.append(m);}
      if(job.error){const e=document.createElement("div");e.className="prov-error";e.textContent=job.error;item.append(e);}
      if(job.status==="completed"&&job.hasResult){
        const view=document.createElement("button");view.className="secondary small";view.style.marginTop="8px";view.textContent="View result";
        view.onclick=async()=>{try{const full=await api("/api/analysis/jobs/"+job.id);sheet("Analysis result",panel=>{const pre=document.createElement("pre");pre.textContent=JSON.stringify(full.job.result,null,2).slice(0,20000);panel.append(pre);});}catch(e){toast(e.message);}};
        item.append(view);
      }
      wrap.append(item);
    }
  }catch(e){$("analysisMsg").textContent=e.message;}
}
$("analysisSubmit").onclick=async()=>{
  const fileId=$("analysisFile").value;
  if(!fileId){$("analysisMsg").textContent="Upload a dataset to the vault first, then pick it here.";return;}
  const mode=$("analysisMode").value;
  const body={file_id:fileId,mode,limit:Number($("analysisLimit").value||100)};
  if(mode==="query")body.sql=$("analysisSql").value.trim();
  const b=$("analysisSubmit");b.disabled=true;b.innerHTML='<span class="spin"></span> Queueing…';
  try{
    await api("/api/analysis/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    $("analysisMsg").textContent="Queued. The private runner claims it on its next check.";
    toast("Analysis queued.");await loadAnalysisJobs();
  }catch(e){$("analysisMsg").textContent=e.message;}
  b.disabled=false;b.textContent="Queue analysis";
};
async function loadNotify(){
  try{
    const d=await api("/api/notify/settings");
    $("notifyBadge").className="badge "+(d.configured&&d.enabled?"working":"untested");
    $("notifyBadge").textContent=d.configured?(d.enabled?"On":"Paused"):"Off";
    $("notifyStatus").textContent=d.configured?"Sending to chat ending "+d.chatIdMasked+(d.enabled?"":" (paused)"):"Not set up yet — find your chat below.";
    $("notifyEnabled").checked=d.enabled!==false;
  }catch(e){$("notifyStatus").textContent=e.message;}
}
$("notifyDiscover").onclick=async()=>{
  const b=$("notifyDiscover");b.disabled=true;b.textContent="Looking…";
  try{
    const d=await api("/api/notify/discover",{method:"POST"});
    const wrap=$("notifyChats");wrap.replaceChildren();
    if(!d.chats.length){const m=document.createElement("div");m.className="muted small";m.style.marginTop="8px";m.textContent="No chats found. Send any message to your bot in Telegram first, then tap Find my chat again.";wrap.append(m);}
    for(const c of d.chats){
      const btn=document.createElement("button");btn.className="secondary";btn.style.width="100%";btn.style.marginTop="8px";
      btn.textContent="Use "+(c.firstName||"chat")+(c.username?" (@"+c.username+")":"")+" · "+c.id;
      btn.onclick=()=>{$("notifyChatId").value=c.id;$("notifyMsg").textContent="Chat picked. Tap Save notifications.";};
      wrap.append(btn);
    }
  }catch(e){$("notifyMsg").textContent=e.message;}
  b.disabled=false;b.textContent="Find my chat";
};
$("notifySave").onclick=async()=>{
  try{
    await api("/api/notify/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chatId:$("notifyChatId").value.trim(),enabled:$("notifyEnabled").checked})});
    $("notifyMsg").textContent="Saved. Tap Send test to prove it.";
    toast("Notifications saved.");await loadNotify();
  }catch(e){$("notifyMsg").textContent=e.message;}
};
$("notifyTest").onclick=async()=>{
  try{await api("/api/notify/test",{method:"POST"});$("notifyMsg").textContent="Test sent — check Telegram.";toast("Test notification sent.");}
  catch(e){$("notifyMsg").textContent=e.message;}
};
$("backupExport").onclick=async()=>{
  try{
    const d=await api("/api/backup/export");
    const blob=new Blob([JSON.stringify(d,null,2)],{type:"application/json"});
    const a=document.createElement("a");a.href=URL.createObjectURL(blob);
    a.download="agent-hub-backup-"+new Date().toISOString().slice(0,10)+".json";a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),4000);
    $("backupMsg").textContent="Backup downloaded. Keys are not inside it — by design.";
  }catch(e){$("backupMsg").textContent=e.message;}
};
$("backupImportBtn").onclick=async()=>{
  const input=$("backupImport");const file=input.files&&input.files[0];
  if(!file){$("backupMsg").textContent="Choose a backup file first.";return;}
  try{
    const backup=JSON.parse(await file.text());
    const d=await api("/api/backup/import",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({backup})});
    $("backupMsg").textContent="Restored: "+d.imported.cronJobs+" jobs imported, "+d.imported.skipped+" skipped"+(d.imported.agents?", agent setup restored":"")+(d.imported.notify?", notifications restored":"")+". Re-paste provider keys if this is a fresh hub.";
    toast("Backup restored.");await loadOverview();
  }catch(e){$("backupMsg").textContent=e.message;}
};
async function loadHealth(){
  try{
    const d=await api("/api/providers/health");
    $("healthStatus").textContent=d.lastRunAt?"Last automatic check "+relTime(d.lastRunAt)+" · checks run hourly":"No automatic check yet — first one runs within the hour, or tap Run check now.";
    const wrap=$("healthList");wrap.replaceChildren();
    for(const p of overview.providers){
      const sum=(d.summary||{})[p.id]||{state:"untested"};
      const hist=(d.history||{})[p.id]||[];
      const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="10px 0";
      const head=document.createElement("div");head.className="row";
      const badge=document.createElement("span");
      badge.className="badge "+(sum.state==="working"?"working":sum.state==="slow"?"slow":sum.state==="failing"||sum.state==="dead-key"?"failing":"untested");
      badge.textContent=sum.state==="dead-key"?"Dead key":sum.state.replace("-"," ");
      const name=document.createElement("span");name.style.fontWeight="600";name.style.flex="1";name.textContent=p.label;
      head.append(badge,name);item.append(head);
      const meta=document.createElement("div");meta.className="prov-meta";
      const recent=hist.slice(-8).map(h=>h.ok?"ok":"fail").join(" · ");
      meta.textContent=(sum.lastOkAt?"Last OK "+relTime(sum.lastOkAt):"No successful check recorded")+(sum.failuresInRow?" · "+sum.failuresInRow+" failures in a row":"")+(recent?" · recent: "+recent:"");
      item.append(meta);
      if(sum.state==="dead-key"){const e=document.createElement("div");e.className="prov-error";e.textContent="This key looks dead — paste a fresh key below, then test.";item.append(e);}
      wrap.append(item);
    }
  }catch(e){$("healthStatus").textContent=e.message;}
}
$("healthRun").onclick=async()=>{
  const b=$("healthRun");b.disabled=true;b.innerHTML='<span class="spin"></span> Checking all providers…';
  try{await api("/api/providers/health/run",{method:"POST"});toast("Provider health check done.");await loadOverview();}
  catch(e){toast(e.message);}
  b.disabled=false;b.textContent="Run check now";
};
let agentsCache=[];
async function loadAgentsConfig(){
  try{
    const d=await api("/api/agents/config");
    agentsCache=d.agents;
    const wrap=$("agentsConfig");wrap.replaceChildren();
    d.agents.forEach((a,i)=>{
      const box=document.createElement("div");box.style.borderTop="1px solid var(--border)";box.style.padding="12px 0";
      const title=document.createElement("div");title.style.fontWeight="700";title.textContent=a.role;
      box.append(title);
      const lab=document.createElement("label");lab.textContent="Instructions";box.append(lab);
      const ta=document.createElement("textarea");ta.maxLength=2000;ta.value=a.instruction;ta.id="agentInstr"+i;box.append(ta);
      const lab2=document.createElement("label");lab2.textContent="Provider for this agent";box.append(lab2);
      const sel=document.createElement("select");sel.id="agentProv"+i;
      const auto=document.createElement("option");auto.value="auto";auto.textContent="Auto (fallback order)";sel.append(auto);
      for(const p of providerCatalog){const o=document.createElement("option");o.value=p.id;o.textContent=p.label;sel.append(o);}
      sel.value=a.provider||"auto";box.append(sel);
      const tools=document.createElement("div");tools.className="prov-meta";
      tools.textContent="Tools: "+((a.tools&&a.tools.length)?a.tools.join(", "):"none — reasoning only");
      box.append(tools);wrap.append(box);
    });
  }catch(e){$("agentsMsg").textContent=e.message;}
}
$("agentsSave").onclick=async()=>{
  const agents=agentsCache.map((a,i)=>({role:a.role,instruction:$("agentInstr"+i).value.trim(),provider:$("agentProv"+i).value,tools:a.tools||[]}));
  try{
    await api("/api/agents/config",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({agents})});
    $("agentsMsg").textContent="Agent setup saved. Next run uses it.";
    toast("Specialist agents saved.");
  }catch(e){$("agentsMsg").textContent=e.message;}
};
function renderExtras(){
  if(!overview)return;
  const fb=overview.freebuff||{};
  const meter=$("fbMeter");
  if(meter){
    meter.textContent=fb.meter&&(fb.meter.hoursLeft!=null||fb.meter.raw)
      ?"Free usage: "+(fb.meter.hoursLeft!=null?"about "+fb.meter.hoursLeft+"h left":"")+(fb.meter.raw?(fb.meter.hoursLeft!=null?" · ":"")+fb.meter.raw+" used":"")+" (checked "+relTime(fb.meter.at)+")"
      :"Free usage: not reported yet — shows after the next task runs.";
  }
  loadVaultFiles();loadAnalysisJobs();loadNotify();loadHealth();loadAgentsConfig();if(typeof loadWave1Once==="function")loadWave1Once();if(typeof loadWave2==="function")loadWave2();if(typeof loadWave3==="function")loadWave3();if(typeof loadWave4==="function")loadWave4();if(typeof loadWave5==="function")loadWave5();if(typeof loadWave6==="function")loadWave6();
}
$("fbQueue").onclick=async()=>{
  const title=$("fbTitle").value.trim(),prompt=$("fbPrompt").value.trim(),model=$("fbModel").value;
  if(!title||!prompt){$("fbMsg").textContent="Give the task a title and a description first.";return;}
  const b=$("fbQueue");b.disabled=true;b.innerHTML='<span class="spin"></span> Queueing…';
  try{
    await api("/api/freebuff/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title,prompt,model})});
    $("fbTitle").value="";$("fbPrompt").value="";
    $("fbMsg").textContent="Queued on "+(model==="auto"?"auto (cheapest 1x)":model)+". The local runner picks it up when it next checks in.";
    toast("Freebuff task queued.");
    await loadOverview();
  }catch(e){$("fbMsg").textContent=e.message;}
  b.disabled=false;b.textContent="Queue Freebuff task";
};
$("fbModel").addEventListener("change",()=>{
  $("fbModelWarn").textContent=$("fbModel").value==="DeepSeek V4.1 Flash Fast"
    ?"Warning: this model burns free hours at 3x. It can block when hours run low."
    :"1x models use free hours at the normal rate.";
});


/* ---- wave 1 UI (v1.11.0): chat, teams, memory, compare, router ---- */
let wave1Loaded=false;
let currentConvId=null;
let chatConvsCache=[];
let teamStepOrder=["Researcher","Coder","Reviewer"];
let compareSelected=["workers-ai","gemini","groq"];
const AGENT_ROLES_UI=["Coordinator","Researcher","Coder","Reviewer","Verifier"];
function providerLabel(id){const p=providerCatalog.find(x=>x.id===id);return p?p.label:id;}
function fmtMs(ms){if(ms==null)return "";return ms>=1000?(ms/1000).toFixed(1)+"s":ms+" ms";}
function attemptsText(attempts){
  if(!attempts||attempts.length<2)return "";
  return "Fallback chain: "+attempts.map(a=>providerLabel(a.provider)+(a.ok?" answered ("+fmtMs(a.latencyMs)+")":" failed ("+(a.error||"error")+")")).join(" -> ");
}
function fillProviderSelect(sel,autoLabel){
  sel.replaceChildren();
  const auto=document.createElement("option");auto.value="auto";auto.textContent=autoLabel;sel.append(auto);
  for(const p of providerCatalog){const o=document.createElement("option");o.value=p.id;o.textContent=p.label+" · "+p.defaultModel;sel.append(o);}
}
async function loadWave1Once(){
  if(wave1Loaded)return;wave1Loaded=true;
  fillProviderSelect($("chatProvider"),"Auto · smart router picks");
  fillProviderSelect($("teamProvider"),"Auto · smart router picks per step");
  const agentSel=$("chatAgent");agentSel.replaceChildren();
  const gen=document.createElement("option");gen.value="General";gen.textContent="General assistant";agentSel.append(gen);
  for(const role of AGENT_ROLES_UI){const o=document.createElement("option");o.value=role;o.textContent=role+" agent";agentSel.append(o);}
  renderTeamSteps();renderCompareChips();
  loadConversations();loadMemory();loadTeamRuns();loadRouter();loadCompareTally();
  updateRouterPreview();
}
$("qaChat").onclick=()=>{goto("chat");setTimeout(()=>$("chatInput").focus(),300);};

/* chat */
async function loadConversations(){
  try{
    const d=await api("/api/chat/conversations");
    chatConvsCache=d.conversations||[];
    renderConvList();
  }catch(e){$("chatMsg").textContent=e.message;}
}
function renderConvList(){
  const wrap=$("chatConvs");wrap.replaceChildren();
  if(!chatConvsCache.length){
    const e=document.createElement("div");e.className="muted small";
    e.textContent="No saved conversations yet. Send a message below to start one.";
    wrap.append(e);return;
  }
  for(const c of chatConvsCache.slice(0,8)){
    const row=document.createElement("div");row.className="row";
    const b=document.createElement("button");
    b.className="conv-row"+(c.id===currentConvId?" active":"");
    b.style.flex="1";
    const t=document.createElement("span");t.className="grow";t.textContent=c.title||"Conversation";
    const meta=document.createElement("span");meta.className="badge";meta.textContent=c.messageCount+" msgs · "+relTime(c.updatedAt);
    b.append(t,meta);
    b.onclick=()=>openConversation(c.id);
    const del=document.createElement("button");del.className="danger small";del.textContent="Delete";
    del.onclick=()=>{
      let undone=false;row.classList.add("hidden");
      toast("Deleted conversation.",()=>{undone=true;row.classList.remove("hidden");});
      setTimeout(async()=>{
        if(undone)return;
        try{
          await api("/api/chat/conversations/"+c.id,{method:"DELETE"});
          if(currentConvId===c.id){currentConvId=null;$("chatMessages").replaceChildren();}
          await loadConversations();
        }catch(e){toast(e.message);row.classList.remove("hidden");}
      },6600);
    };
    row.append(b,del);wrap.append(row);
  }
}
function bubble(msg){
  const b=document.createElement("div");
  b.className="bubble "+(msg.role==="user"?"user":"assistant");
  const body=document.createElement("div");body.textContent=msg.content;b.append(body);
  if(msg.role==="assistant"&&msg.provider){
    const meta=document.createElement("div");meta.className="b-meta";
    let text=providerLabel(msg.provider)+" · "+(msg.model||"")+" · "+fmtMs(msg.latencyMs);
    if(msg.router&&msg.router.reason)text+="\\n"+msg.router.reason;
    const att=attemptsText(msg.attempts);
    if(att)text+="\\n"+att;
    meta.textContent=text;b.append(meta);
  }
  return b;
}
function renderMessages(messages){
  const wrap=$("chatMessages");wrap.replaceChildren();
  for(const m of messages||[])wrap.append(bubble(m));
  if(wrap.lastChild)wrap.lastChild.scrollIntoView({block:"nearest"});
}
async function openConversation(id){
  try{
    const d=await api("/api/chat/conversations/"+id);
    currentConvId=id;
    $("chatProvider").value=d.conversation.provider||"auto";
    $("chatAgent").value=d.conversation.agent||"General";
    renderMessages(d.conversation.messages);
    renderConvList();updateRouterPreview();
  }catch(e){$("chatMsg").textContent=e.message;}
}
$("chatNew").onclick=()=>{
  currentConvId=null;$("chatMessages").replaceChildren();
  $("chatMsg").textContent="New conversation. Pick a provider and agent, then send.";
  renderConvList();$("chatInput").focus();
};
let previewTimer=null;
async function updateRouterPreview(){
  try{
    const d=await api("/api/router/preview",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({task:$("chatInput").value.trim()||"hello",provider:$("chatProvider").value})});
    $("routerPreview").textContent=d.reason+" Chain: "+d.chain.map(providerLabel).join(" -> ");
  }catch(e){/* preview is advisory; keep last text */}
}
$("chatInput").addEventListener("input",()=>{clearTimeout(previewTimer);previewTimer=setTimeout(updateRouterPreview,700);});
$("chatProvider").addEventListener("change",updateRouterPreview);
$("chatSend").onclick=async()=>{
  const message=$("chatInput").value.trim();
  if(!message){$("chatMsg").textContent="Write a message first.";return;}
  const b=$("chatSend");b.disabled=true;b.innerHTML='<span class="spin"></span> Waiting for reply...';
  $("chatMsg").textContent="";
  const wrap=$("chatMessages");
  wrap.append(bubble({role:"user",content:message}));
  const typing=document.createElement("div");typing.className="bubble assistant";
  typing.innerHTML='<span class="spin"></span> Thinking...';
  wrap.append(typing);typing.scrollIntoView({block:"nearest"});
  try{
    const d=await api("/api/chat",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({message,provider:$("chatProvider").value,agent:$("chatAgent").value,
        fallback:$("chatFallback").checked,conversationId:currentConvId})});
    currentConvId=d.conversation.id;
    $("chatInput").value="";
    renderMessages(d.conversation.messages);
    $("chatMsg").textContent=d.router.reason+(attemptsText(d.attempts)?" "+attemptsText(d.attempts):"");
    await loadConversations();loadRouter();
  }catch(e){
    typing.remove();
    const att=e.data&&e.data.attempts?attemptsText(e.data.attempts):"";
    $("chatMsg").className="message error";
    $("chatMsg").textContent="No reply: "+e.message+(att?" "+att:"")+" Your message is still in the box below.";
    setTimeout(()=>{$("chatMsg").className="message";},8000);
    loadRouter();
  }
  b.disabled=false;b.textContent="Send message";
};
$("chatInput").addEventListener("keydown",e=>{
  if(e.key==="Enter"&&(e.metaKey||e.ctrlKey))$("chatSend").click();
});

/* router status + log */
async function loadRouter(){
  try{
    const d=await api("/api/router/status");
    const wrap=$("routerStatus");wrap.replaceChildren();
    const head=document.createElement("div");head.className="prov-meta";
    head.textContent=d.reason;wrap.append(head);
    for(const r of d.ranked){
      const row=document.createElement("div");row.className="rank-row";
      const badge=document.createElement("span");
      badge.className="badge "+(r.state==="working"?"working":r.state==="slow"||r.state==="untested"?"slow":r.configured?"failing":"");
      badge.textContent=r.configured?r.state.replace("-"," "):"needs key";
      const grow=document.createElement("div");grow.className="grow";
      const name=document.createElement("div");name.style.fontWeight="600";name.textContent=r.label;
      const why=document.createElement("div");why.className="prov-meta";why.style.marginTop="2px";
      why.textContent=(r.configured?"Score "+r.score+" · ":"")+(r.why||[]).join(", ");
      grow.append(name,why);row.append(badge,grow);wrap.append(row);
    }
    const log=await api("/api/router/log");
    const lw=$("routerLog");lw.replaceChildren();
    if(!log.log.length){lw.textContent="No routed calls yet. Send a chat message and the decision shows here.";return;}
    for(const entry of log.log.slice(0,10)){
      const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="10px 0";
      const title=document.createElement("div");title.style.fontWeight="600";title.style.fontSize="14px";
      title.textContent=(entry.ok?"Answered by "+providerLabel(entry.used):"All providers failed")+" · "+entry.kind+" · "+relTime(entry.at);
      const detail=document.createElement("div");detail.className="prov-meta";
      detail.textContent=entry.reason+(attemptsText(entry.attempts)?" "+attemptsText(entry.attempts):"")+(entry.error?" "+entry.error:"");
      item.append(title,detail);lw.append(item);
    }
  }catch(e){$("routerStatus").textContent=e.message;}
}
$("routerRefresh").onclick=()=>{loadRouter();updateRouterPreview();toast("Router status refreshed.");};

/* teams */
function renderTeamSteps(){
  const wrap=$("teamSteps");wrap.replaceChildren();
  for(const role of AGENT_ROLES_UI){
    const idx=teamStepOrder.indexOf(role);
    const chip=document.createElement("button");
    chip.className="chip"+(idx>=0?" on":"");
    chip.innerHTML=(idx>=0?'<span class="ord">'+(idx+1)+"</span>":"")+esc(role);
    chip.onclick=()=>{
      if(idx>=0)teamStepOrder.splice(idx,1);else teamStepOrder.push(role);
      renderTeamSteps();
    };
    wrap.append(chip);
  }
}
function renderTeamRun(run,wrap){
  wrap.replaceChildren();
  if(run.error){
    const e=document.createElement("div");e.className="prov-error";e.textContent=run.error;
    if(run.failedStep) {const a=document.createElement("div");a.className="tiny";a.style.marginTop="6px";a.textContent=attemptsText(run.failedStep.attempts);e.append(a);}
    wrap.append(e);
  }
  (run.outputs||[]).forEach((o,i)=>{
    const section=document.createElement("section");section.className="card rise";
    section.style.marginTop="12px";section.style.animationDelay=(i*50)+"ms";
    const h=document.createElement("h3");
    h.textContent=(i+1)+". "+o.agent+" · "+providerLabel(o.provider)+" · "+fmtMs(o.latencyMs);
    const meta=document.createElement("div");meta.className="prov-meta";
    meta.textContent=(o.routerReason||"")+(attemptsText(o.attempts)?" "+attemptsText(o.attempts):"");
    const pre=document.createElement("pre");pre.textContent=o.output;
    section.append(h,meta,pre);wrap.append(section);
  });
}
async function loadTeamRuns(){
  try{
    const d=await api("/api/teams/runs");
    const wrap=$("teamRuns");wrap.replaceChildren();
    if(!d.runs.length){wrap.textContent="No pipeline runs yet.";return;}
    for(const run of d.runs.slice(0,5)){
      const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="10px 0";
      const title=document.createElement("div");title.style.fontWeight="600";title.style.color="var(--text)";
      title.textContent=run.steps.join(" -> ")+" · "+run.status+" · "+relTime(run.createdAt);
      const detail=document.createElement("div");detail.className="prov-meta";detail.textContent=run.task;
      item.append(title,detail);wrap.append(item);
    }
  }catch(e){$("teamRuns").textContent=e.message;}
}
$("teamRun").onclick=async()=>{
  const task=$("teamTask").value.trim();
  if(teamStepOrder.length<2){$("teamMsg").textContent="Pick at least 2 agents for the pipeline.";return;}
  if(!task){$("teamMsg").textContent="Describe the task first.";return;}
  const b=$("teamRun");b.disabled=true;b.innerHTML='<span class="spin"></span> Running '+teamStepOrder.length+' steps...';
  $("teamMsg").textContent="Steps run one after another. Each can take a few seconds.";
  $("teamResults").replaceChildren();
  try{
    const d=await api("/api/teams/run",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({task,steps:teamStepOrder,provider:$("teamProvider").value,fallback:$("teamFallback").checked})});
    renderTeamRun(d.run,$("teamResults"));
    $("teamMsg").textContent=d.run.status==="completed"
      ?"Pipeline finished: "+d.run.outputs.map(o=>o.agent+" via "+providerLabel(o.provider)).join(" · ")
      :"Pipeline stopped: "+(d.run.error||"a step failed");
    toast(d.run.status==="completed"?"Pipeline finished.":"Pipeline failed at a step.");
    loadTeamRuns();loadRouter();
  }catch(e){$("teamMsg").textContent=e.message;}
  b.disabled=false;b.textContent="Run pipeline";
};

/* compare */
function renderCompareChips(){
  const wrap=$("compareProviders");wrap.replaceChildren();
  for(const p of providerCatalog){
    const on=compareSelected.includes(p.id);
    const chip=document.createElement("button");
    chip.className="chip"+(on?" on":"");chip.textContent=p.label;
    chip.onclick=()=>{
      if(on)compareSelected=compareSelected.filter(id=>id!==p.id);
      else{
        if(compareSelected.length>=4){$("compareMsg").textContent="Compare is capped at 4 providers per run to protect free quotas.";return;}
        compareSelected.push(p.id);
      }
      renderCompareChips();
    };
    wrap.append(chip);
  }
}
async function loadCompareTally(){
  try{
    const d=await api("/api/compare/tally");
    renderTally(d.tally);
  }catch(e){/* tally is advisory */}
}
function renderTally(tally){
  const entries=Object.entries(tally||{}).filter(([,n])=>n>0).sort((a,b)=>b[1]-a[1]);
  $("compareTally").textContent=entries.length
    ?"Compare wins so far: "+entries.map(([id,n])=>providerLabel(id)+" "+n).join(" · ")
    :"No compare votes yet. Run a compare and vote for the best answer.";
}
let currentCompareRun=null;
function renderCompare(run){
  currentCompareRun=run;
  const wrap=$("compareResults");wrap.replaceChildren();
  const grid=document.createElement("div");grid.className="compare-grid";
  for(const r of run.results){
    const card=document.createElement("div");
    card.className="compare-card"+(run.winner===r.provider?" winner":"");
    const h=document.createElement("h3");h.textContent=r.label;
    const meta=document.createElement("div");meta.className="prov-meta";
    meta.textContent=r.model+(r.ok?" · answered in "+fmtMs(r.latencyMs):" · did not answer");
    card.append(h,meta);
    if(r.ok){
      const pre=document.createElement("pre");pre.textContent=r.output;card.append(pre);
      const vote=document.createElement("button");
      vote.className=run.winner===r.provider?"":"secondary";
      vote.style.marginTop="12px";vote.style.width="100%";
      vote.textContent=run.winner===r.provider?"Your winner":"Vote winner";
      vote.onclick=async()=>{
        try{
          const d=await api("/api/compare/"+run.id+"/vote",{method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({provider:r.provider})});
          renderCompare(d.run);renderTally(d.tally);
          toast("Vote saved: "+r.label+" wins this one.");
        }catch(e){toast(e.message);}
      };
      card.append(vote);
    }else{
      const e=document.createElement("div");e.className="prov-error";e.textContent=r.error||"Provider failed.";
      card.append(e);
    }
    grid.append(card);
  }
  wrap.append(grid);
}
$("compareRun").onclick=async()=>{
  const prompt=$("comparePrompt").value.trim();
  if(compareSelected.length<2){$("compareMsg").textContent="Pick at least 2 providers to compare.";return;}
  if(!prompt){$("compareMsg").textContent="Write a prompt first.";return;}
  const b=$("compareRun");b.disabled=true;b.innerHTML='<span class="spin"></span> Asking '+compareSelected.length+' providers...';
  $("compareMsg").textContent="All providers answer at the same time. Slow ones can take a while.";
  try{
    const d=await api("/api/compare",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({prompt,providers:compareSelected})});
    renderCompare(d.run);
    const ok=d.run.results.filter(r=>r.ok).length;
    $("compareMsg").textContent=ok+" of "+d.run.results.length+" providers answered. Vote for the best one.";
    toast("Compare finished.");
  }catch(e){$("compareMsg").textContent=e.message;}
  b.disabled=false;b.textContent="Run compare";
};

/* memory */
async function loadMemory(){
  try{
    const d=await api("/api/memory");
    renderMemory(d.facts||[]);
  }catch(e){$("memoryMsg").textContent=e.message;}
}
function renderMemory(facts){
  $("memoryCount").textContent=facts.length+" fact"+(facts.length===1?"":"s");
  const wrap=$("memoryList");wrap.replaceChildren();
  if(!facts.length){
    const e=document.createElement("div");e.className="muted small";
    e.textContent="Nothing saved yet. Add a fact above and agents will use it automatically.";
    wrap.append(e);return;
  }
  for(const fact of facts){
    const row=document.createElement("div");row.className="fact-row";
    const text=document.createElement("div");text.className="grow";text.textContent=fact.text;
    const edit=document.createElement("button");edit.className="secondary small";edit.textContent="Edit";
    edit.onclick=()=>{
      const input=document.createElement("input");input.value=fact.text;input.maxLength=500;
      input.style.flex="1";input.style.minWidth="0";
      const save=document.createElement("button");save.className="small";save.textContent="Save";
      const cancel=document.createElement("button");cancel.className="ghost small";cancel.textContent="Cancel";
      row.replaceChildren(input,save,cancel);input.focus();
      cancel.onclick=loadMemory;
      save.onclick=async()=>{
        try{
          await api("/api/memory/"+fact.id,{method:"PATCH",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({text:input.value.trim()})});
          toast("Fact updated.");loadMemory();
        }catch(e){toast(e.message);}
      };
    };
    const del=document.createElement("button");del.className="danger small";del.textContent="Delete";
    del.onclick=()=>{
      let undone=false;row.classList.add("hidden");
      toast("Fact deleted.",()=>{undone=true;row.classList.remove("hidden");});
      setTimeout(async()=>{
        if(undone)return;
        try{await api("/api/memory/"+fact.id,{method:"DELETE"});loadMemory();}
        catch(e){toast(e.message);row.classList.remove("hidden");}
      },6600);
    };
    row.append(text,edit,del);wrap.append(row);
  }
}
$("memoryAdd").onclick=async()=>{
  const text=$("memoryText").value.trim();
  if(!text){$("memoryMsg").textContent="Write a fact first.";return;}
  try{
    await api("/api/memory",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text})});
    $("memoryText").value="";$("memoryMsg").textContent="Saved. Agents will use it from now on.";
    toast("Fact saved to memory.");loadMemory();
  }catch(e){$("memoryMsg").textContent=e.message;}
};
$("memoryText").addEventListener("keydown",e=>{if(e.key==="Enter")$("memoryAdd").click();});
$("memoryClear").onclick=async()=>{
  try{
    const d=await api("/api/memory/clear",{method:"POST"});
    loadMemory();
    if(d.cleared>0){
      toast("Cleared "+d.cleared+" fact"+(d.cleared===1?"":"s")+" from memory.",async()=>{
        try{await api("/api/memory/restore",{method:"POST"});loadMemory();toast("Memory restored.");}
        catch(e){toast(e.message);}
      });
    }else toast("Memory was already empty.");
  }catch(e){$("memoryMsg").textContent=e.message;}
};

/* ---- wave 2 UI (v1.12.0): cost meter, latency chart, leaderboard, key rotation ---- */
function fmtMs(ms){if(ms===null||ms===undefined)return "—";return ms>=1000?(ms/1000).toFixed(1)+"s":Math.round(ms)+" ms";}
function fmtCountdown(iso){
  if(!iso)return "";
  const diff=Date.parse(iso)-Date.now();
  if(diff<=0)return "reset due";
  const h=Math.floor(diff/3600000),d=Math.floor(h/24);
  if(d>=1)return "resets in "+d+"d "+(h%24)+"h";
  if(h>=1)return "resets in "+h+"h "+Math.floor((diff%3600000)/60000)+"m";
  return "resets in "+Math.max(1,Math.floor(diff/60000))+"m";
}
async function loadCostMeter(){
  const wrap=$("costList");if(!wrap)return;
  try{
    const d=await api("/api/usage");
    $("costNote").textContent=d.trackingSince
      ?"Counting real hub calls since "+new Date(d.trackingSince).toLocaleString()+" ("+d.recordedCalls+" recorded, last "+d.cap+" kept). Token counts appear only where the provider reports usage; otherwise requests are counted and labeled. Limits marked unknown are not guessed."
      :"No calls recorded yet — the meter starts counting with the next provider call. Token counts appear only where the provider reports usage.";
    wrap.replaceChildren();
    for(const r of d.rows){
      const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="12px 0";
      const head=document.createElement("div");head.className="row";
      const name=document.createElement("span");name.style.fontWeight="700";name.style.flex="1";name.style.minWidth="0";name.textContent=r.label;
      const badge=document.createElement("span");
      badge.className="badge "+(r.quota.known==="published"?"working":r.quota.known==="estimated"?"slow":"untested");
      badge.textContent=r.quota.known==="published"?"limit published":r.quota.known==="estimated"?"limit estimated":"limit unknown";
      head.append(name,badge);item.append(head);
      const meta=document.createElement("div");meta.className="prov-meta";
      let text="Today: "+r.today.requests+" requests ("+r.today.ok+" ok, "+r.today.failed+" failed, incl. "+r.today.tests+" health tests)";
      text+=" · This month: "+r.month.requests+" requests";
      if(r.month.callsWithUsage>0)text+=" · Tokens reported: "+r.month.tokensTotal.toLocaleString()+" over "+r.month.callsWithUsage+" calls";
      else text+=" · Tokens: not reported by this provider";
      if(r.quota.limit!==null&&r.quota.unit==="requests")text+=" · Recorded limit: "+r.quota.limit.toLocaleString()+" requests/"+r.quota.window;
      else if(r.quota.limit!==null)text+=" · Recorded limit: "+r.quota.limit.toLocaleString()+" "+r.quota.unit+"/"+r.quota.window+" (not measurable from hub counts)";
      if(r.quota.resetAt)text+=" · "+fmtCountdown(r.quota.resetAt);
      meta.textContent=text;item.append(meta);
      if(r.quota.pct!==null){
        const bar=document.createElement("div");bar.className="meter-bar";
        const fill=document.createElement("div");fill.className="meter-fill"+(r.quota.pct>=80?" hot":r.quota.pct>=50?" warm":"");
        fill.style.width=Math.max(2,r.quota.pct)+"%";bar.append(fill);item.append(bar);
        const pct=document.createElement("div");pct.className="prov-meta";pct.textContent=r.quota.pct+"% of the recorded "+r.quota.window+" limit used by this hub.";
        item.append(pct);
      }
      const note=document.createElement("div");note.className="prov-meta";note.textContent=r.quota.note+(r.quota.resetNote?" "+r.quota.resetNote:"");
      item.append(note);
      if(r.quota.warning){const w=document.createElement("div");w.className="prov-error";w.textContent=r.quota.warning;item.append(w);}
      wrap.append(item);
    }
  }catch(e){$("costNote").textContent=e.message;}
}
async function loadLatency(){
  const wrap=$("latencyChart");if(!wrap)return;
  try{
    const d=await api("/api/latency");
    const sel=$("latencyProvider");
    if(sel&&!sel.options.length){
      for(const s of d.series){const o=document.createElement("option");o.value=s.id;o.textContent=s.label;sel.append(o);}
      const firstWithData=d.series.find(s=>s.samples>0);
      if(firstWithData)sel.value=firstWithData.id;
      sel.onchange=()=>loadLatency();
    }
    const series=d.series.find(s=>s.id===(sel?sel.value:""))||d.series.find(s=>s.samples>0)||d.series[0];
    if(sel&&series)sel.value=series.id;
    wrap.replaceChildren();
    if(!series||!series.points.length){
      const p=document.createElement("div");p.className="prov-meta";
      p.textContent="No latency points yet for this provider — hourly health checks and real calls will draw the chart.";
      wrap.append(p);$("latencyMeta").textContent="";return;
    }
    const pts=series.points;
    const W=640,H=180,PAD=28;
    const t0=Date.parse(pts[0].at),t1=Date.parse(pts[pts.length-1].at);
    const maxMs=Math.max(1000,...pts.map(p=>p.ms))*1.1;
    const x=at=>PAD+(t1===t0?0.5:(Date.parse(at)-t0)/(t1-t0))*(W-PAD*2);
    const y=ms=>H-PAD-(ms/maxMs)*(H-PAD*2);
    const NS="http://www.w3.org/2000/svg";
    const svg=document.createElementNS(NS,"svg");
    svg.setAttribute("viewBox","0 0 "+W+" "+H);svg.setAttribute("width","100%");
    svg.setAttribute("role","img");svg.setAttribute("aria-label","Latency chart for "+series.label);
    const axis=document.createElementNS(NS,"line");
    axis.setAttribute("x1",PAD);axis.setAttribute("x2",W-PAD);
    axis.setAttribute("y1",H-PAD);axis.setAttribute("y2",H-PAD);
    axis.setAttribute("stroke","currentColor");axis.setAttribute("stroke-opacity","0.35");
    svg.append(axis);
    const okPts=pts.filter(p=>p.ok);
    if(okPts.length>1){
      const line=document.createElementNS(NS,"polyline");
      line.setAttribute("points",okPts.map(p=>x(p.at).toFixed(1)+","+y(p.ms).toFixed(1)).join(" "));
      line.setAttribute("fill","none");line.setAttribute("stroke","var(--accent)");
      line.setAttribute("stroke-width","2.5");line.setAttribute("stroke-linejoin","round");
      svg.append(line);
    }
    for(const p of pts){
      const c=document.createElementNS(NS,"circle");
      c.setAttribute("cx",x(p.at).toFixed(1));c.setAttribute("cy",y(p.ms).toFixed(1));
      c.setAttribute("r",p.source==="call"?4:3);
      c.setAttribute("fill",p.ok?"var(--accent)":"var(--danger,#e5484d)");
      const title=document.createElementNS(NS,"title");
      title.textContent=new Date(p.at).toLocaleString()+" · "+fmtMs(p.ms)+" · "+(p.ok?"ok":"failed")+" · "+p.source;
      c.append(title);svg.append(c);
    }
    const maxLabel=document.createElementNS(NS,"text");
    maxLabel.setAttribute("x",PAD);maxLabel.setAttribute("y",16);
    maxLabel.setAttribute("fill","currentColor");maxLabel.setAttribute("font-size","12");
    maxLabel.textContent="top of chart: "+fmtMs(maxMs);
    svg.append(maxLabel);
    wrap.append(svg);
    $("latencyMeta").textContent=series.label+" · "+series.model+" · "+series.samples+" points (dots: health checks, bigger dots: real calls, red: failed) · median "+fmtMs(series.p50Ms)+" · fastest "+fmtMs(series.fastestMs)+".";
  }catch(e){$("latencyMeta").textContent=e.message;}
}
async function loadLeaderboard(){
  const wrap=$("leaderList");if(!wrap)return;
  try{
    const d=await api("/api/leaderboard");
    $("leaderNote").textContent=d.scoring;
    wrap.replaceChildren();
    for(const r of d.rows){
      const item=document.createElement("div");item.className="rank-row";
      const rank=document.createElement("span");rank.className="badge "+(r.rank===1?"working":r.ranked?"untested":"failing");
      rank.textContent=r.ranked?"#"+r.rank:"—";
      const grow=document.createElement("div");grow.className="grow";
      const name=document.createElement("div");name.style.fontWeight="700";
      name.textContent=r.label+(r.score!==null?" · "+r.score+"/100":"");
      const meta=document.createElement("div");meta.className="prov-meta";
      meta.textContent=r.ranked
        ?("Success "+(r.successRate===null?"—":Math.round(r.successRate*100)+"%")+" ("+r.okCalls+"/"+r.calls+" calls) · median "+fmtMs(r.p50Ms)+" · compare votes "+r.votes+" · router picks "+r.routerPicks+" · "+r.sampleNote)
        :r.sampleNote;
      grow.append(name,meta);item.append(rank,grow);wrap.append(item);
    }
  }catch(e){$("leaderNote").textContent=e.message;}
}
async function loadKeys(){
  const wrap=$("keysList");if(!wrap)return;
  try{
    const d=await api("/api/keys");
    const sel=$("keysProvider");
    if(sel&&!sel.options.length){
      for(const p of d.providers){const o=document.createElement("option");o.value=p.id;o.textContent=p.label;sel.append(o);}
    }
    wrap.replaceChildren();
    for(const p of d.providers){
      const item=document.createElement("div");item.style.borderTop="1px solid var(--border)";item.style.padding="10px 0";
      const head=document.createElement("div");head.className="row";
      const name=document.createElement("span");name.style.fontWeight="700";name.style.flex="1";name.style.minWidth="0";name.textContent=p.label;
      const badge=document.createElement("span");
      badge.className="badge "+(p.configured?"working":"failing");
      badge.textContent=p.configured?p.keys.length+" key"+(p.keys.length===1?"":"s")+" saved":"needs key";
      head.append(name,badge);item.append(head);
      if(!p.configured){
        const meta=document.createElement("div");meta.className="prov-meta";
        meta.textContent="No key saved — this lane stays off until you paste one below.";
        item.append(meta);
      }
      for(const k of p.keys){
        const row=document.createElement("div");row.className="rank-row";
        const grow=document.createElement("div");grow.className="grow";
        const title=document.createElement("div");title.style.fontWeight="600";
        title.textContent=k.label+" · "+k.hint+(k.primary?" · tried first":"");
        const meta=document.createElement("div");meta.className="prov-meta";
        meta.textContent="Health: "+k.health.okCount+" ok, "+k.health.failCount+" failed"
          +(k.health.lastOkAt?" · last ok "+relTime(k.health.lastOkAt):"")
          +(k.health.lastError?" · last error: "+k.health.lastError:"");
        grow.append(title,meta);
        const del=document.createElement("button");del.className="danger small";del.textContent="Remove";
        del.onclick=()=>{
          let undone=false;
          toast("Removed "+k.label+" for "+p.label+".",()=>{undone=true;});
          row.classList.add("hidden");
          setTimeout(async()=>{
            if(undone){row.classList.remove("hidden");return;}
            try{
              await api("/api/keys?provider="+encodeURIComponent(p.id)+"&id="+encodeURIComponent(k.id),{method:"DELETE"});
              await loadOverview();
            }catch(e){toast(e.message);row.classList.remove("hidden");}
          },6600);
        };
        row.append(grow,del);item.append(row);
      }
      wrap.append(item);
    }
  }catch(e){$("keysMsg").textContent=e.message;}
}
$("keysAdd").onclick=async()=>{
  const provider=$("keysProvider").value;
  const apiKey=$("keysInput").value.trim();
  const label=$("keysLabel").value.trim();
  if(!apiKey){$("keysMsg").textContent="Paste a key first.";return;}
  try{
    await api("/api/keys",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider,apiKey,label})});
    $("keysInput").value="";$("keysLabel").value="";
    $("keysMsg").textContent="Key encrypted and added to the rotation. The field has been cleared. Tap Test on the provider card to verify.";
    toast("Key added to rotation.");
    await loadOverview();
  }catch(e){$("keysMsg").textContent=e.message;}
};
$("costRefresh").onclick=()=>{loadCostMeter();loadLatency();loadLeaderboard();loadKeys();};
function loadWave2(){loadCostMeter();loadLatency();loadLeaderboard();loadKeys();}
/* ---- wave 3 UI (v1.13.0): templates, chains, webhooks, watches, sync, digest, push, quiet ---- */
let wave3Data=null;
let wave3LoadedAt=0;
let chainStepOrder=[];
function w3El(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
function w3Row(){const r=w3El("div","row");r.style.marginTop="12px";return r;}
function w3Item(){const d=document.createElement("div");d.style.borderTop="1px solid var(--border)";d.style.padding="12px 0";return d;}
function w3Head(title,badgeText,badgeCls){
  const head=w3El("div","row");
  const name=w3El("span","",title);name.style.fontWeight="700";name.style.flex="1";name.style.minWidth="0";
  head.append(name);
  if(badgeText)head.append(w3El("span","badge "+(badgeCls||"untested"),badgeText));
  return head;
}
function w3Meta(text){const m=w3El("div","prov-meta");m.textContent=text;return m;}
function w3Btn(label,cls,fn){const b=w3El("button",cls||"secondary small",label);b.onclick=fn;return b;}
function w3UndoDelete(label,doDelete,after){
  toast(label+" deleted.",()=>{toast("Delete undone.");});
  let undone=false;
  const slot=$("toastSlot");
  const undoBtn=slot.querySelector(".toast button.secondary");
  if(undoBtn)undoBtn.addEventListener("click",()=>{undone=true;});
  setTimeout(async()=>{if(undone)return;try{await doDelete();await after();}catch(e){toast(e.message);}},6600);
}
async function loadWave3(force){
  if(!force&&wave3Data&&Date.now()-wave3LoadedAt<30000){renderWave3();return;}
  try{
    wave3Data=await api("/api/wave3/overview");
    wave3LoadedAt=Date.now();
    renderWave3();
  }catch(e){
    const note=$("tplNote");if(note)note.textContent="Wave 3 tools could not load: "+e.message;
  }
}
function renderWave3(){
  if(!wave3Data)return;
  renderTemplates();renderChains();renderWebhooks();
  renderRepoWatch();renderRss();renderNotionSync();
  renderCalendar();renderDigest();renderPushQuiet();
}
function renderTemplates(){
  const d=wave3Data.templates;
  $("tplNote").textContent=d.note;
  const wrap=$("tplList");wrap.replaceChildren();
  const all=d.builtins.concat(d.custom);
  for(const t of all){
    const item=w3Item();
    item.append(w3Head(t.name,t.builtin?"built-in":"yours",t.builtin?"untested":"working"));
    item.append(w3Meta(t.description+" · "+t.cron+" UTC"+(t.useIntegrations?" · read-only GitHub/Notion lookups":"")));
    const row=w3Row();
    const create=w3Btn("Create this job","",async()=>{
      create.disabled=true;create.textContent="Creating…";
      try{
        await api("/api/templates/"+t.id+"/create",{method:"POST"});
        toast("Job created: "+t.name);
        await loadOverview();await loadWave3(true);
      }catch(e){$("tplMsg").textContent=e.message;}
      create.disabled=false;create.textContent="Create this job";
    });
    create.style.flex="1";row.append(create);
    if(!t.builtin){
      row.append(w3Btn("Delete template","danger small",()=>{
        item.classList.add("hidden");
        w3UndoDelete(t.name,()=>api("/api/templates/"+t.id,{method:"DELETE"}),()=>loadWave3(true));
      }));
    }
    item.append(row);wrap.append(item);
  }
}
$("tplSaveCustom").onclick=async()=>{
  const body={name:$("jobName").value.trim(),cron:$("jobCron").value.trim(),
    provider:$("jobProvider").value,prompt:$("jobPrompt").value.trim(),
    useIntegrations:$("jobUseIntegrations").checked};
  try{
    await api("/api/templates",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    toast("Template saved: "+body.name);
    await loadWave3(true);
  }catch(e){$("tplMsg").textContent=e.message;}
};
function renderChains(){
  const d=wave3Data.chains;
  $("chainNote").textContent=d.note;
  const trigger=$("chainTrigger");const keepTrigger=trigger.value;
  trigger.replaceChildren();
  trigger.add(new Option("No trigger — manual or schedule only",""));
  for(const j of d.jobs)trigger.add(new Option(j.name,j.id));
  trigger.value=keepTrigger;
  const chips=$("chainSteps");chips.replaceChildren();
  chainStepOrder=chainStepOrder.filter(id=>d.jobs.some(j=>j.id===id));
  for(const j of d.jobs){
    const idx=chainStepOrder.indexOf(j.id);
    const chip=w3El("button","chip"+(idx>=0?" on":""),(idx>=0?(idx+1)+". ":"")+j.name);
    chip.onclick=()=>{
      const at=chainStepOrder.indexOf(j.id);
      if(at>=0)chainStepOrder.splice(at,1);
      else if(chainStepOrder.length<5)chainStepOrder.push(j.id);
      else toast("Chains hold at most 5 steps.");
      renderChains();
    };
    chips.append(chip);
  }
  if(!d.jobs.length)chips.append(w3Meta("Create at least one scheduled job first, then chain it."));
  $("chainStepsNote").textContent=chainStepOrder.length
    ?"Run order: "+chainStepOrder.map(id=>{const j=d.jobs.find(x=>x.id===id);return j?j.name:"?";}).join(" then ")
    :"No steps picked yet.";
  const wrap=$("chainList");wrap.replaceChildren();
  if(!d.chains.length)wrap.append(w3Meta("No chains yet."));
  for(const c of d.chains){
    const item=w3Item();
    item.append(w3Head(c.name,c.enabled===false?"paused":(c.lastStatus||"ready"),
      c.enabled===false?"untested":(c.lastStatus==="failed"?"failing":"working")));
    let meta="Steps: "+c.stepNames.join(" then ");
    if(c.triggerJobName)meta+=' · starts when '+c.triggerJobName+' finishes';
    if(c.cron)meta+=" · schedule "+c.cron+" UTC";
    if(c.lastRunAt)meta+=" · last run "+relTime(c.lastRunAt);
    item.append(w3Meta(meta));
    const row=w3Row();
    const run=w3Btn("Run chain now","",async()=>{
      run.disabled=true;run.textContent="Running… steps run one after another";
      try{
        const r=await api("/api/chains/"+c.id+"/run",{method:"POST"});
        toast(r.run.ok?"Chain finished: "+c.name:"Chain failed — see run log below.");
      }catch(e){toast(e.message);}
      run.disabled=false;run.textContent="Run chain now";
      await loadOverview();await loadWave3(true);
    });
    run.style.flex="1";row.append(run);
    row.append(w3Btn(c.enabled===false?"Resume":"Pause","secondary small",async()=>{
      try{
        await api("/api/chains/"+c.id,{method:"PATCH",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({enabled:c.enabled===false})});
        await loadWave3(true);
      }catch(e){toast(e.message);}
    }));
    row.append(w3Btn("Delete","danger small",()=>{
      item.classList.add("hidden");
      w3UndoDelete(c.name,()=>api("/api/chains/"+c.id,{method:"DELETE"}),()=>loadWave3(true));
    }));
    item.append(row);wrap.append(item);
  }
  const runs=$("chainRuns");runs.replaceChildren();
  if(d.runs&&d.runs.length){
    runs.append(w3El("div","prov-meta","Recent chain runs"));
    for(const r of d.runs.slice(0,5)){
      runs.append(w3Meta((r.ok?"OK":"Failed")+" · "+r.chainName+" · "+relTime(r.startedAt)+" · "+
        r.steps.map(s=>s.jobName+(s.ok?"":" (failed)")).join(" then ")));
    }
  }
}
$("chainCreate").onclick=async()=>{
  const body={name:$("chainName").value.trim(),steps:chainStepOrder.slice(),
    triggerJobId:$("chainTrigger").value||null,cron:$("chainCron").value.trim()||null};
  try{
    await api("/api/chains",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    $("chainName").value="";$("chainCron").value="";chainStepOrder=[];
    toast("Chain created: "+body.name);
    await loadWave3(true);
  }catch(e){$("chainMsg").textContent=e.message;}
};
function showSecretSheet(title,url,secret){
  sheet(title,panel=>{
    panel.append(w3Meta("Copy both now. The secret is shown once and stored encrypted — rotate it later if you lose it."));
    const urlLabel=w3El("label","","Webhook URL");panel.append(urlLabel);
    const urlInput=document.createElement("input");urlInput.readOnly=true;urlInput.value=url;panel.append(urlInput);
    const secretLabel=w3El("label","","Secret");panel.append(secretLabel);
    const secretInput=document.createElement("input");secretInput.readOnly=true;secretInput.value=secret;
    secretInput.className="secret-input";panel.append(secretInput);
    const row=w3Row();
    row.append(w3Btn("Copy URL","secondary",async()=>{
      try{await navigator.clipboard.writeText(url);toast("URL copied.");}catch(e){urlInput.select();}
    }));
    row.append(w3Btn("Copy secret","",async()=>{
      try{await navigator.clipboard.writeText(secret);toast("Secret copied.");}catch(e){secretInput.select();}
    }));
    panel.append(row);
  });
}
function renderWebhooks(){
  const d=wave3Data.webhooks;
  $("hookNote").textContent=d.note;
  const jobSelect=$("hookJob");const keep=jobSelect.value;
  jobSelect.replaceChildren();
  jobSelect.add(new Option("No job — just notify me",""));
  for(const j of d.jobs)jobSelect.add(new Option(j.name,j.id));
  jobSelect.value=keep;
  const wrap=$("hookList");wrap.replaceChildren();
  if(!d.webhooks.length)wrap.append(w3Meta("No webhooks yet."));
  for(const h of d.webhooks){
    const item=w3Item();
    item.append(w3Head(h.name,h.enabled===false?"disabled":(h.hits+" hit"+(h.hits===1?"":"s")),
      h.enabled===false?"untested":"working"));
    item.append(w3Meta(h.url));
    item.append(w3Meta((h.jobName?"Runs job: "+h.jobName:"Notifies you only")+
      (h.lastHitAt?" · last hit "+relTime(h.lastHitAt)+" ("+(h.lastEvent||"webhook")+")":" · never triggered")));
    const row=w3Row();
    row.append(w3Btn("Copy URL","secondary small",async()=>{
      try{await navigator.clipboard.writeText(h.url);toast("Webhook URL copied.");}catch(e){toast(h.url);}
    }));
    row.append(w3Btn("Rotate secret","secondary small",async()=>{
      try{
        const r=await api("/api/webhooks/"+h.id+"/rotate",{method:"POST"});
        showSecretSheet("New secret for "+h.name,h.url,r.secret);
        await loadWave3(true);
      }catch(e){toast(e.message);}
    }));
    row.append(w3Btn(h.enabled===false?"Enable":"Disable","secondary small",async()=>{
      try{
        await api("/api/webhooks/"+h.id,{method:"PATCH",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({enabled:h.enabled===false})});
        await loadWave3(true);
      }catch(e){toast(e.message);}
    }));
    row.append(w3Btn("Delete","danger small",()=>{
      item.classList.add("hidden");
      w3UndoDelete(h.name,()=>api("/api/webhooks/"+h.id,{method:"DELETE"}),()=>loadWave3(true));
    }));
    item.append(row);wrap.append(item);
  }
}
$("hookCreate").onclick=async()=>{
  const body={name:$("hookName").value.trim(),jobId:$("hookJob").value||null};
  try{
    const r=await api("/api/webhooks",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    $("hookName").value="";
    showSecretSheet("Webhook ready: "+r.webhook.name,r.webhook.url,r.secret);
    await loadWave3(true);
  }catch(e){$("hookMsg").textContent=e.message;}
};
function renderRepoWatch(){
  const d=wave3Data.repo;
  $("repoNote").textContent=d.note;
  const wrap=$("repoList");wrap.replaceChildren();
  if(!d.watches.length)wrap.append(w3Meta("No repos watched yet."));
  for(const w of d.watches){
    const item=w3Item();
    item.append(w3Head(w.owner+"/"+w.repo,w.lastError?"error":"watching",w.lastError?"failing":"working"));
    let meta="Every "+Math.round((w.intervalMin||360)/60*10)/10+"h";
    if(w.counts)meta+=" · "+w.counts.openPrs+" open PR(s), "+w.counts.openIssues+" open issue(s)";
    if(w.lastCheckedAt)meta+=" · checked "+relTime(w.lastCheckedAt);
    item.append(w3Meta(meta));
    if(w.lastError)item.append(w3Meta("Last error: "+w.lastError));
    if(w.lastSummary)item.append(w3Meta(w.lastSummary.slice(0,600)));
    const row=w3Row();
    const check=w3Btn("Check now","",async()=>{
      check.disabled=true;check.textContent="Checking GitHub…";
      try{
        const r=await api("/api/repo-watch/"+w.id+"/check",{method:"POST"});
        toast(r.fresh?r.fresh+" new item(s) in "+w.repo:"No new activity in "+w.repo);
      }catch(e){toast(e.message);}
      check.disabled=false;check.textContent="Check now";
      await loadWave3(true);
    });
    check.style.flex="1";row.append(check);
    row.append(w3Btn("Stop watching","danger small",()=>{
      item.classList.add("hidden");
      w3UndoDelete(w.owner+"/"+w.repo,()=>api("/api/repo-watch/"+w.id,{method:"DELETE"}),()=>loadWave3(true));
    }));
    item.append(row);wrap.append(item);
  }
}
$("repoLoad").onclick=async()=>{
  try{
    const d=await api("/api/repo-watch/repos");
    const pick=$("repoPick");pick.replaceChildren();
    for(const r of d.repositories)pick.add(new Option(r.fullName+(r.private?" (private)":""),r.fullName));
    if(!d.repositories.length)pick.add(new Option("No repos returned by GitHub",""));
    toast(d.repositories.length+" repo(s) loaded.");
  }catch(e){$("repoMsg").textContent=e.message;}
};
$("repoPick").addEventListener("change",()=>{
  const value=$("repoPick").value;
  const slash=value.indexOf("/");
  if(slash>0){$("repoOwner").value=value.slice(0,slash);$("repoName").value=value.slice(slash+1);}
});
$("repoAdd").onclick=async()=>{
  const body={owner:$("repoOwner").value.trim(),repo:$("repoName").value.trim(),
    intervalMin:Number($("repoInterval").value)};
  try{
    const r=await api("/api/repo-watch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    toast("Watching "+body.owner+"/"+body.repo+(r.watch.lastError?" (first check hit an error — see card)":""));
    await loadWave3(true);
  }catch(e){$("repoMsg").textContent=e.message;}
};
function renderRss(){
  const d=wave3Data.rss;
  $("rssNote").textContent=d.note;
  const wrap=$("rssList");wrap.replaceChildren();
  if(!d.feeds.length)wrap.append(w3Meta("No feeds watched yet."));
  for(const f of d.feeds){
    const item=w3Item();
    item.append(w3Head(f.title||f.url,f.lastError?"error":"watching",f.lastError?"failing":"working"));
    item.append(w3Meta(f.url+" · every "+Math.round((f.intervalMin||360)/60*10)/10+"h"+
      (f.lastCheckedAt?" · checked "+relTime(f.lastCheckedAt):"")));
    if(f.lastError)item.append(w3Meta("Last error: "+f.lastError));
    if(f.lastSummary)item.append(w3Meta(f.lastSummary.slice(0,600)));
    if(f.latest&&f.latest.length){
      item.append(w3Meta("Latest: "+f.latest.slice(0,3).map(i=>i.title).join(" · ").slice(0,300)));
    }
    const row=w3Row();
    const check=w3Btn("Check now","",async()=>{
      check.disabled=true;check.textContent="Fetching feed…";
      try{
        const r=await api("/api/rss-watch/"+f.id+"/check",{method:"POST"});
        toast(r.fresh?r.fresh+" new post(s) summarized":"No new posts.");
      }catch(e){toast(e.message);}
      check.disabled=false;check.textContent="Check now";
      await loadWave3(true);
    });
    check.style.flex="1";row.append(check);
    row.append(w3Btn("Stop watching","danger small",()=>{
      item.classList.add("hidden");
      w3UndoDelete(f.title||"Feed",()=>api("/api/rss-watch/"+f.id,{method:"DELETE"}),()=>loadWave3(true));
    }));
    item.append(row);wrap.append(item);
  }
}
$("rssAdd").onclick=async()=>{
  const body={url:$("rssUrl").value.trim(),intervalMin:Number($("rssInterval").value)};
  try{
    const r=await api("/api/rss-watch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    $("rssUrl").value="";
    toast("Watching feed: "+(r.feed.title||body.url));
    await loadWave3(true);
  }catch(e){$("rssMsg").textContent=e.message;}
};
function renderNotionSync(){
  const d=wave3Data.notion;
  $("notionSyncNote").textContent=d.note;
  $("notionSyncStatus").textContent=d.pageId
    ?"Target: "+(d.pageTitle||d.pageId)+(d.lastSyncAt?" · last sync "+relTime(d.lastSyncAt):" · never synced")+
      (d.lastError?" · last error: "+d.lastError:"")
    :"No target page picked yet.";
  $("notionAutoJobs").checked=d.autoJobs===true;
}
$("notionPagesLoad").onclick=async()=>{
  try{
    const d=await api("/api/notion-sync/pages");
    const pick=$("notionPagePick");pick.replaceChildren();
    for(const p of d.pages)pick.add(new Option(p.title||"(untitled page)",p.id));
    if(!d.pages.length)pick.add(new Option("No pages shared with the integration yet",""));
    toast(d.pages.length+" page(s) loaded.");
  }catch(e){$("notionSyncMsg").textContent=e.message;}
};
$("notionPageSave").onclick=async()=>{
  const pick=$("notionPagePick");
  if(!pick.value){$("notionSyncMsg").textContent="Load pages and pick one first.";return;}
  try{
    await api("/api/notion-sync",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({pageId:pick.value,pageTitle:pick.options[pick.selectedIndex].textContent,
        enabled:true,autoJobs:$("notionAutoJobs").checked})});
    toast("Notion target saved.");
    await loadWave3(true);
  }catch(e){$("notionSyncMsg").textContent=e.message;}
};
$("notionPageCreate").onclick=async()=>{
  const pick=$("notionPagePick");
  if(!pick.value){$("notionSyncMsg").textContent="Load pages and pick a parent page first.";return;}
  try{
    const r=await api("/api/notion-sync/create-page",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({parentPageId:pick.value,title:"Agent Hub sync"})});
    toast("Created Notion page: "+r.page.title);
    await loadWave3(true);
  }catch(e){$("notionSyncMsg").textContent=e.message;}
};
$("notionAutoJobs").addEventListener("change",async()=>{
  try{
    await api("/api/notion-sync",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({autoJobs:$("notionAutoJobs").checked,enabled:true})});
    toast($("notionAutoJobs").checked?"Job results will auto-append to Notion.":"Auto-append off.");
    await loadWave3(true);
  }catch(e){$("notionSyncMsg").textContent=e.message;}
});
$("notionDryRun").onclick=async()=>{
  try{
    const r=await api("/api/notion-sync/run",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({source:"digest",dryRun:true})});
    const pre=$("notionSyncPreview");
    pre.textContent="Dry run — "+r.blocks+" block(s) would append to "+(r.pageTitle||"the target page")+":\\n\\n"+r.preview;
    pre.classList.remove("hidden");
  }catch(e){$("notionSyncMsg").textContent=e.message;}
};
$("notionSyncDigest").onclick=async()=>{
  try{
    const r=await api("/api/notion-sync/run",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({source:"digest"})});
    toast("Digest synced to Notion ("+r.blocks+" blocks).");
    await loadWave3(true);
  }catch(e){$("notionSyncMsg").textContent=e.message;}
};
function renderCalendar(){
  const d=wave3Data.calendar;
  $("calNote").textContent=d.note;
  $("calStatus").textContent=d.connected
    ?"Connected: "+(d.label||"calendar")+" since "+relTime(d.connectedAt)
    :"Not connected — no events are shown or invented.";
}
$("calSave").onclick=async()=>{
  const value=$("calUrl").value.trim();
  if(!value){$("calMsg").textContent="Paste your private ICS URL first.";return;}
  try{
    const r=await api("/api/calendar",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({icsUrl:value,label:"My calendar"})});
    $("calUrl").value="";
    toast("Calendar connected — "+r.events+" upcoming event(s) read.");
    await loadWave3(true);
  }catch(e){$("calMsg").textContent=e.message;}
};
$("calRemove").onclick=async()=>{
  try{
    await api("/api/calendar",{method:"DELETE"});
    $("calEvents").replaceChildren();
    toast("Calendar disconnected. The stored URL was erased.");
    await loadWave3(true);
  }catch(e){$("calMsg").textContent=e.message;}
};
$("calEventsBtn").onclick=async()=>{
  const wrap=$("calEvents");wrap.replaceChildren(w3Meta("Reading calendar…"));
  try{
    const d=await api("/api/calendar/events?days=14");
    wrap.replaceChildren();
    if(!d.connected){wrap.append(w3Meta(d.note));return;}
    if(!d.events.length){wrap.append(w3Meta("Nothing on the calendar in the next 14 days."));return;}
    for(const e of d.events){
      const when=e.allDay
        ?new Date(e.start).toLocaleDateString(undefined,{weekday:"short",month:"short",day:"numeric"})+" · all day"
        :new Date(e.start).toLocaleString(undefined,{weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
      wrap.append(w3Meta(when+" · "+e.title+(e.location?" @ "+e.location:"")));
    }
  }catch(e){wrap.replaceChildren(w3Meta(e.message));}
};
$("calAsk").onclick=async()=>{
  const question=$("calQuestion").value.trim();
  if(!question)return;
  $("calMsg").textContent="Asking agent with your real events…";
  try{
    const r=await api("/api/calendar/ask",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({question})});
    $("calMsg").textContent=r.answer+" ("+r.eventsConsidered+" event(s) considered via "+r.provider+")";
  }catch(e){$("calMsg").textContent=e.message;}
};
function renderDigest(){
  const d=wave3Data.digest;
  $("digestNote").textContent=d.note;
  $("digestStatus").textContent=(d.enabled?"Daily digest on at "+d.time+" "+d.tz:"Daily digest off")+
    " · email "+(d.emailConnected?"connected ("+d.emailTo+")":"not connected")+
    (d.lastSentAt?" · last sent "+relTime(d.lastSentAt):" · never sent")+
    (d.lastError?" · last error: "+d.lastError:"");
  $("digestEnabled").checked=d.enabled===true;
  $("digestTime").value=d.time||"07:00";
  $("digestTelegram").checked=d.channels.telegram!==false;
  $("digestEmailOn").checked=d.channels.email===true;
  if(d.emailTo)$("digestEmailTo").value=d.emailTo;
}
$("digestSave").onclick=async()=>{
  const body={enabled:$("digestEnabled").checked,time:$("digestTime").value,
    channels:{telegram:$("digestTelegram").checked,email:$("digestEmailOn").checked},
    emailTo:$("digestEmailTo").value.trim()};
  const key=$("digestEmailKey").value.trim();
  if(key)body.emailApiKey=key;
  try{
    await api("/api/digest",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    $("digestEmailKey").value="";
    toast("Digest settings saved.");
    await loadWave3(true);
  }catch(e){$("digestMsg").textContent=e.message;}
};
$("digestPreviewBtn").onclick=async()=>{
  try{
    const d=await api("/api/digest/preview");
    const pre=$("digestPreview");
    pre.textContent=d.text;
    pre.classList.remove("hidden");
  }catch(e){$("digestMsg").textContent=e.message;}
};
$("digestSend").onclick=async()=>{
  $("digestMsg").textContent="Building and sending digest…";
  try{
    const r=await api("/api/digest/send",{method:"POST"});
    $("digestMsg").textContent=r.sent
      ?"Digest sent (Telegram/push: "+r.results.telegram+" · email: "+r.results.email+")."
      :"Digest built but not delivered — needs connect: "+(r.results.needsConnect.join(", ")||"check settings")+
        (r.results.emailError?" · "+r.results.emailError:"");
    await loadWave3(true);
  }catch(e){$("digestMsg").textContent=e.message;}
};
function urlBase64ToUint8Array(base64String){
  const padding="=".repeat((4-base64String.length%4)%4);
  const base64=(base64String+padding).replace(/-/g,"+").replace(/_/g,"/");
  const raw=atob(base64);
  const out=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)out[i]=raw.charCodeAt(i);
  return out;
}
function renderPushQuiet(){
  const p=wave3Data.push;
  $("pushNote").textContent=p.note;
  $("pushStatus").textContent=p.subscriptions
    ?p.subscriptions+" device(s) subscribed: "+p.devices.map(d=>d.label).join(", ")
    :"No device subscribed yet.";
  const q=wave3Data.quiet;
  $("quietNote").textContent=q.note;
  $("quietStatus").textContent=(q.enabled
    ?"On: hold "+q.start+" to "+q.end+" "+q.tz+(q.quietNow?" · quiet right now":" · not quiet right now")
    :"Off — notifications deliver immediately")+
    " · "+q.queued+" held in queue";
  $("quietEnabled").checked=q.enabled===true;
  $("quietStart").value=q.start;$("quietEnd").value=q.end;$("quietTz").value=q.tz;
}
$("pushEnable").onclick=async()=>{
  const msg=$("pushMsg");
  if(!("serviceWorker" in navigator)||!("PushManager" in window)){
    msg.textContent="This browser does not support web push here. On iPhone, add the hub to your Home Screen first, then open it from there. Telegram notifications still work.";
    return;
  }
  try{
    msg.textContent="Registering service worker…";
    const status=await api("/api/push/status");
    const registration=await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    const permission=await Notification.requestPermission();
    if(permission!=="granted"){
      msg.textContent="Notification permission was not granted, so push stays off. You can allow it in browser site settings.";
      return;
    }
    const subscription=await registration.pushManager.subscribe({
      userVisibleOnly:true,
      applicationServerKey:urlBase64ToUint8Array(status.vapidPublicKey)
    });
    await api("/api/push/subscribe",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({subscription:subscription.toJSON(),
        label:navigator.platform||"This device"})});
    msg.textContent="Push enabled on this device. Send a test push to prove it.";
    await loadWave3(true);
  }catch(e){msg.textContent="Push setup failed: "+e.message;}
};
$("pushTest").onclick=async()=>{
  try{
    const r=await api("/api/push/test",{method:"POST"});
    $("pushMsg").textContent=r.note+" (sent "+r.sent+", failed "+r.failed+")";
    await loadWave3(true);
  }catch(e){$("pushMsg").textContent=e.message;}
};
$("quietSave").onclick=async()=>{
  try{
    await api("/api/quiet",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({enabled:$("quietEnabled").checked,start:$("quietStart").value,
        end:$("quietEnd").value,tz:$("quietTz").value})});
    toast("Quiet hours saved.");
    await loadWave3(true);
  }catch(e){$("quietMsg").textContent=e.message;}
};
$("quietTest").onclick=async()=>{
  try{
    const r=await api("/api/quiet/test",{method:"POST"});
    $("quietMsg").textContent=r.note;
    await loadWave3(true);
  }catch(e){$("quietMsg").textContent=e.message;}
};
$("quietFlush").onclick=async()=>{
  try{
    const r=await api("/api/quiet/flush",{method:"POST"});
    $("quietMsg").textContent=r.flushed
      ?"Delivered "+r.flushed+" held notification(s)."
      :r.held?"Still held: no channel reached you. Set up Telegram or push, then deliver again."
      :"Queue is empty — nothing held.";
    await loadWave3(true);
  }catch(e){$("quietMsg").textContent=e.message;}
};

/* ---- wave 4 UI (v1.14.0): vault organize/share, big files, media studio, voice ---- */
let wave4Data=null;
function w4El(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
function w4Item(){const d=document.createElement("div");d.style.borderTop="1px solid var(--border)";d.style.padding="12px 0";return d;}
function xhrUpload(path,form,progressEl){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open("POST",path);
    xhr.setRequestHeader("Authorization","Bearer "+token);
    xhr.upload.onprogress=e=>{
      if(progressEl&&e.lengthComputable){progressEl.classList.remove("hidden");progressEl.value=Math.round(e.loaded/e.total*100);}
    };
    xhr.onload=()=>{
      let d={};try{d=JSON.parse(xhr.responseText);}catch(err){}
      if(xhr.status>=200&&xhr.status<300)resolve(d);
      else reject(new Error(d.error||("Upload failed ("+xhr.status+")")));
    };
    xhr.onerror=()=>reject(new Error("Upload failed — connection dropped. The file was not stored."));
    xhr.send(form);
  });
}
async function loadWave4(){
  try{
    const filter=$("w4Filter").value;
    const q=filter==="fav"?"?fav=1":filter?"?folder="+encodeURIComponent(filter):"";
    const d=await api("/api/vault/files"+q);
    wave4Data=d;
    const sel=$("w4Filter");const keep=sel.value;
    sel.replaceChildren();
    sel.add(new Option("All files",""));
    sel.add(new Option("Favorites only","fav"));
    for(const f of d.folders)sel.add(new Option("Folder: "+f,f));
    sel.value=keep;
    const wrap=$("w4Files");wrap.replaceChildren();
    if(!d.files.length)wrap.append(w4El("div","muted small","No files here yet. Upload one above, then organize it."));
    for(const f of d.files){
      const item=w4Item();
      const head=w4El("div","row");
      const name=w4El("span","",f.filename);
      name.style.fontWeight="600";name.style.flex="1";name.style.minWidth="0";name.style.overflowWrap="anywhere";
      const fav=w4El("button","secondary small",f.fav?"Favorited":"Favorite");
      fav.onclick=async()=>{await api("/api/vault/meta",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fileId:f.id,fav:!f.fav})});toast(f.fav?"Removed from favorites.":"Added to favorites.");loadWave4();};
      head.append(name,fav);item.append(head);
      const meta=w4El("div","prov-meta",fmtBytes(f.size)+" · "+relTime(f.uploadedAt)+(f.folder?" · "+f.folder:"")+(f.tags.length?" · tags: "+f.tags.join(", "):""));
      item.append(meta);
      const row=w4El("div","row");row.style.marginTop="8px";row.style.flexWrap="wrap";
      const folderSel=document.createElement("select");folderSel.style.flex="1";folderSel.style.minWidth="120px";
      folderSel.add(new Option("No folder",""));
      for(const fo of d.folders)folderSel.add(new Option(fo,fo));
      folderSel.value=f.folder||"";
      folderSel.onchange=async()=>{await api("/api/vault/meta",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fileId:f.id,folder:folderSel.value||null})});toast("Moved to "+(folderSel.value||"no folder")+".");loadWave4();};
      const tagInput=document.createElement("input");
      tagInput.placeholder="tags, comma separated";tagInput.value=f.tags.join(", ");
      tagInput.style.flex="1";tagInput.style.minWidth="140px";
      const tagBtn=w4El("button","secondary small","Save tags");
      tagBtn.onclick=async()=>{await api("/api/vault/meta",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fileId:f.id,tags:tagInput.value})});toast("Tags saved.");loadWave4();};
      const shareBtn=w4El("button","secondary small","Share link");
      if(f.size>20*1024*1024){shareBtn.disabled=true;shareBtn.title="Over Telegram's 20 MB bot download limit";}
      shareBtn.onclick=()=>w4Share(f);
      row.append(folderSel,tagInput,tagBtn,shareBtn);
      item.append(row);
      wrap.append(item);
    }
    await loadWave4Shares();
    await loadBigFiles();
  }catch(e){$("w4Msg").textContent=e.message;}
}
function w4Share(f){
  sheet("Share "+f.filename,panel=>{
    panel.append(w4El("p","muted small","Anyone with this link can download this one file until it expires. You can revoke it any time from Share links."));
    const label=w4El("label","","Link expires in");
    const sel=document.createElement("select");
    sel.add(new Option("1 hour","60"));
    sel.add(new Option("1 day","1440"));
    sel.add(new Option("7 days","10080"));
    sel.add(new Option("30 days","43200"));
    sel.value="1440";
    const btn=w4El("button","bigbtn","Create share link");btn.style.marginTop="16px";
    const out=document.createElement("input");out.readOnly=true;out.className="hidden";out.style.marginTop="12px";
    const msg=w4El("div","message");
    btn.onclick=async()=>{
      btn.disabled=true;btn.textContent="Creating…";
      try{
        const d=await api("/api/vault/share",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fileId:f.id,ttlMinutes:Number(sel.value)})});
        out.value=d.url;out.classList.remove("hidden");out.select();
        msg.textContent="Expires "+new Date(d.expiresAt).toLocaleString()+". Copy it now — it is shown once here (revoke it any time below).";
        if(navigator.clipboard&&navigator.clipboard.writeText){try{await navigator.clipboard.writeText(d.url);msg.textContent+=" Copied to clipboard.";}catch(e){}}
        loadWave4Shares();
      }catch(e){msg.textContent=e.message;}
      btn.disabled=false;btn.textContent="Create share link";
    };
    panel.append(label,sel,btn,out,msg);
  });
}
async function loadWave4Shares(){
  try{
    const d=await api("/api/vault/share");
    const wrap=$("w4Shares");wrap.replaceChildren();
    if(!d.shares.length){wrap.append(w4El("div","muted small","No share links yet."));return;}
    for(const s of d.shares){
      const item=w4Item();
      const head=w4El("div","row");
      const name=w4El("span","",s.filename);
      name.style.fontWeight="600";name.style.flex="1";name.style.minWidth="0";name.style.overflowWrap="anywhere";
      const badge=w4El("span","badge "+(s.state==="active"?"working":"failing"),s.state);
      head.append(name,badge);item.append(head);
      item.append(w4El("div","prov-meta",fmtBytes(s.size)+" · "+s.downloads+" download(s) · expires "+new Date(s.exp).toLocaleString()));
      if(s.state==="active"){
        const row=w4El("div","row");row.style.marginTop="8px";
        const revoke=w4El("button","danger small","Revoke link");
        revoke.onclick=async()=>{
          await api("/api/vault/share/"+s.id,{method:"DELETE"});
          toast("Share link revoked.",async()=>{
            await api("/api/vault/share/"+s.id+"/restore",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
            toast("Share link restored.");loadWave4Shares();
          });
          loadWave4Shares();
        };
        row.append(revoke);item.append(row);
      }
      wrap.append(item);
    }
  }catch(e){$("w4Msg").textContent=e.message;}
}
$("w4FolderCreate").onclick=async()=>{
  const name=$("w4FolderName").value.trim();
  if(!name){$("w4Msg").textContent="Name the folder first.";return;}
  try{
    await api("/api/vault/meta",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"create-folder",name})});
    $("w4FolderName").value="";toast("Folder created.");loadWave4();
  }catch(e){$("w4Msg").textContent=e.message;}
};
$("w4Filter").onchange=loadWave4;
async function loadBigFiles(){
  try{
    const d=await api("/api/bigfiles");
    const wrap=$("bigList");wrap.replaceChildren();
    if(!d.bigfiles.length){wrap.append(w4El("div","muted small","No big files stored yet."));return;}
    for(const m of d.bigfiles){
      const item=w4Item();
      const head=w4El("div","row");
      const name=w4El("span","",m.filename);
      name.style.fontWeight="600";name.style.flex="1";name.style.minWidth="0";name.style.overflowWrap="anywhere";
      const dl=w4El("button","secondary small","Download rejoined");
      dl.onclick=async()=>{
        dl.disabled=true;dl.textContent="Rejoining…";
        try{
          const r=await fetch("/api/bigfiles/"+m.id+"/download",{headers:auth()});
          if(!r.ok){const e=await r.json().catch(()=>({}));throw new Error(e.error||"Download failed");}
          const blob=await r.blob();const a=document.createElement("a");
          a.href=URL.createObjectURL(blob);a.download=m.filename;a.click();
          setTimeout(()=>URL.revokeObjectURL(a.href),4000);
          toast("Downloaded "+m.filename+" (hash verified).");
        }catch(e){toast(e.message);}
        dl.disabled=false;dl.textContent="Download rejoined";
      };
      head.append(name,dl);item.append(head);
      item.append(w4El("div","prov-meta",fmtBytes(m.size)+" · "+m.chunkCount+" chunks · sha256 "+m.sha256.slice(0,16)+"… · "+relTime(m.createdAt)));
      const row=w4El("div","row");row.style.marginTop="8px";
      const del=w4El("button","danger small","Delete manifest");
      del.onclick=async()=>{
        const d2=await api("/api/bigfiles/"+m.id,{method:"DELETE"});
        toast("Manifest deleted. Chunks stay in Telegram.",async()=>{
          await api("/api/bigfiles/"+m.id+"/restore",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({manifest:d2.manifest})});
          toast("Manifest restored.");loadBigFiles();
        });
        loadBigFiles();
      };
      row.append(del);item.append(row);
      wrap.append(item);
    }
  }catch(e){$("bigMsg").textContent=e.message;}
}
$("bigFileUpload").onclick=async()=>{
  const input=$("bigFileInput");const file=input.files&&input.files[0];
  if(!file){$("bigMsg").textContent="Choose a file first.";return;}
  if(file.size>100*1024*1024){$("bigMsg").textContent="One upload is capped at 100 MB (Worker memory). Split it on your device first for anything bigger.";return;}
  const b=$("bigFileUpload");b.disabled=true;b.textContent="Splitting & storing…";
  const form=new FormData();form.append("file",file,file.name);
  try{
    const d=await xhrUpload("/api/bigfiles",form,$("bigProgress"));
    $("bigMsg").textContent="Stored "+d.manifest.filename+" as "+d.manifest.chunks.length+" chunks. SHA-256 "+d.manifest.sha256.slice(0,16)+"…";
    input.value="";toast("Big file stored.");loadBigFiles();loadWave4();
  }catch(e){$("bigMsg").textContent=e.message;}
  $("bigProgress").classList.add("hidden");
  b.disabled=false;b.textContent="Split & store";
};
$("imgGenBtn").onclick=async()=>{
  const prompt=$("imgPrompt").value.trim();
  if(!prompt){$("imgMsg").textContent="Describe the image first.";return;}
  const b=$("imgGenBtn");b.disabled=true;b.textContent="Generating…";
  try{
    const d=await api("/api/media/image",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({prompt})});
    const img=$("imgResult");
    img.src="data:"+d.mimeType+";base64,"+d.imageBase64;
    img.classList.remove("hidden");
    $("imgMsg").textContent="Generated with "+d.source+" ("+d.model+"), "+fmtBytes(d.size)+(d.file?", saved to vault as "+d.file.filename:"")+".";
    loadWave4();
  }catch(e){$("imgMsg").textContent=e.message;}
  b.disabled=false;b.textContent="Generate image";
};
/* image edit: real canvas ops */
let editOriginal=null;
function editDraw(img){
  const canvas=$("editCanvas");
  canvas.width=img.naturalWidth||img.width;canvas.height=img.naturalHeight||img.height;
  canvas.getContext("2d").drawImage(img,0,0);
}
$("editInput").onchange=()=>{
  const file=$("editInput").files&&$("editInput").files[0];
  if(!file)return;
  const img=new Image();
  img.onload=()=>{editOriginal=img;editDraw(img);$("editMsg").textContent="Loaded "+file.name+" ("+img.naturalWidth+"x"+img.naturalHeight+"). Pick an edit.";};
  img.onerror=()=>{$("editMsg").textContent="That image could not be loaded in this browser.";};
  img.src=URL.createObjectURL(file);
};
$("editReset").onclick=()=>{if(editOriginal){editDraw(editOriginal);$("editMsg").textContent="Back to the original.";}};
$("editUp").onclick=()=>{
  const canvas=$("editCanvas");
  if(!canvas.width){$("editMsg").textContent="Load an image first.";return;}
  const copy=document.createElement("canvas");copy.width=canvas.width;copy.height=canvas.height;
  copy.getContext("2d").drawImage(canvas,0,0);
  canvas.width=Math.min(4096,copy.width*2);canvas.height=Math.round(copy.height*canvas.width/copy.width);
  const ctx=canvas.getContext("2d");ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";
  ctx.drawImage(copy,0,0,canvas.width,canvas.height);
  $("editMsg").textContent="Upscaled to "+canvas.width+"x"+canvas.height+" (smooth interpolation, not AI).";
};
$("editBg").onclick=()=>{
  const canvas=$("editCanvas");
  if(!canvas.width){$("editMsg").textContent="Load an image first.";return;}
  const ctx=canvas.getContext("2d");
  const data=ctx.getImageData(0,0,canvas.width,canvas.height);
  const px=data.data,w=canvas.width,h=canvas.height;
  const corners=[[0,0],[w-1,0],[0,h-1],[w-1,h-1]];
  let r=0,g=0,b=0;
  for(const c of corners){const i=(c[1]*w+c[0])*4;r+=px[i];g+=px[i+1];b+=px[i+2];}
  r/=4;g/=4;b/=4;
  let removed=0;
  for(let i=0;i<px.length;i+=4){
    const dist=Math.sqrt((px[i]-r)*(px[i]-r)+(px[i+1]-g)*(px[i+1]-g)+(px[i+2]-b)*(px[i+2]-b));
    if(dist<42){px[i+3]=0;removed++;}
    else if(dist<80){px[i+3]=Math.round(px[i+3]*(dist-42)/38);}
  }
  ctx.putImageData(data,0,0);
  $("editMsg").textContent="Removed the uniform background ("+Math.round(removed/(w*h)*100)+"% of pixels). Busy backgrounds need AI removal, which is not in the free lane.";
};
$("editClean").onclick=()=>{
  const canvas=$("editCanvas");
  if(!canvas.width){$("editMsg").textContent="Load an image first.";return;}
  const copy=document.createElement("canvas");copy.width=canvas.width;copy.height=canvas.height;
  const cctx=copy.getContext("2d");
  cctx.filter="brightness(1.06) contrast(1.12) saturate(1.08)";
  cctx.drawImage(canvas,0,0);
  const ctx=canvas.getContext("2d");ctx.drawImage(copy,0,0);
  $("editMsg").textContent="Cleanup enhance applied (brightness/contrast/saturation).";
};
function editPngBase64(){
  return $("editCanvas").toDataURL("image/png").split(",")[1];
}
$("editSave").onclick=async()=>{
  if(!$("editCanvas").width){$("editMsg").textContent="Load and edit an image first.";return;}
  try{
    const d=await api("/api/media/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({base64:editPngBase64(),filename:"hub-edited-"+Date.now()+".png"})});
    $("editMsg").textContent="Saved to vault as "+d.file.filename+".";
    toast("Edited image saved.");loadWave4();
  }catch(e){$("editMsg").textContent=e.message;}
};
$("editDownload").onclick=()=>{
  if(!$("editCanvas").width){$("editMsg").textContent="Load and edit an image first.";return;}
  const a=document.createElement("a");a.href=$("editCanvas").toDataURL("image/png");a.download="hub-edited.png";a.click();
};
async function runTts(save){
  const text=$("ttsText").value.trim();
  if(!text){$("ttsMsg").textContent="Type something to speak first.";return;}
  $("ttsMsg").textContent="Speaking…";
  try{
    const d=await api("/api/media/tts",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text,save})});
    const audio=$("ttsAudio");
    audio.src="data:"+d.mimeType+";base64,"+d.audioBase64;
    audio.classList.remove("hidden");
    audio.play().catch(()=>{});
    $("ttsMsg").textContent="Spoken with "+d.model+", "+fmtBytes(d.size)+(d.file?", saved to vault as "+d.file.filename:"")+".";
    if(d.file)loadWave4();
  }catch(e){$("ttsMsg").textContent=e.message;}
}
$("ttsBtn").onclick=()=>runTts(false);
$("ttsSaveBtn").onclick=()=>runTts(true);
async function runFileTool(inputId,btnId,path,outId,msgId,busyLabel){
  const input=$(inputId);const file=input.files&&input.files[0];
  if(!file){$(msgId).textContent="Choose a file first.";return;}
  const b=$(btnId);b.disabled=true;const old=b.textContent;b.textContent=busyLabel;
  try{
    const form=new FormData();form.append("file",file,file.name);
    const r=await fetch(path,{method:"POST",headers:auth(),body:form});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||"Request failed");
    const out=$(outId);out.textContent=d.text||"(no text)";out.classList.remove("hidden");
    $(msgId).textContent="Done with "+d.model+(d.note?". "+d.note:"");
  }catch(e){$(msgId).textContent=e.message;}
  b.disabled=false;b.textContent=old;
}
$("transcribeBtn").onclick=()=>runFileTool("transcribeInput","transcribeBtn","/api/media/transcribe","transcribeOut","transcribeMsg","Transcribing…");
$("ocrBtn").onclick=()=>runFileTool("ocrInput","ocrBtn","/api/media/ocr","ocrOut","ocrMsg","Reading…");
/* voice chat */
let voiceRecorder=null,voiceChunks=[],voiceStream=null;
$("voiceBtn").onclick=async()=>{
  const btn=$("voiceBtn"),msg=$("voiceMsg");
  if(voiceRecorder&&voiceRecorder.state==="recording"){voiceRecorder.stop();return;}
  if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia||typeof MediaRecorder==="undefined"){
    msg.textContent="This browser does not support microphone recording here. Try Chrome, or use Transcribe with an audio file instead.";
    return;
  }
  try{
    voiceStream=await navigator.mediaDevices.getUserMedia({audio:true});
  }catch(e){
    msg.textContent="Microphone permission was not granted, so nothing recorded. Allow the mic in your browser site settings, then tap again.";
    return;
  }
  voiceChunks=[];
  voiceRecorder=new MediaRecorder(voiceStream);
  voiceRecorder.ondataavailable=e=>{if(e.data&&e.data.size)voiceChunks.push(e.data);};
  voiceRecorder.onstop=async()=>{
    voiceStream.getTracks().forEach(t=>t.stop());
    btn.textContent="Start recording";btn.disabled=true;
    msg.textContent="Transcribing and thinking…";
    try{
      const blob=new Blob(voiceChunks,{type:voiceRecorder.mimeType||"audio/webm"});
      const form=new FormData();form.append("file",blob,"voice.webm");
      const r=await fetch("/api/media/voice",{method:"POST",headers:auth(),body:form});
      const d=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(d.error||"Voice request failed");
      const log=$("voiceLog");
      const you=w4Item();you.append(w4El("div","prov-meta","You said"),w4El("div","",d.transcript));
      const hub=w4Item();hub.append(w4El("div","prov-meta","Hub replied"),w4El("div","",d.reply));
      log.prepend(hub);log.prepend(you);
      const audio=$("voiceAudio");
      audio.src="data:"+d.mimeType+";base64,"+d.audioBase64;
      audio.classList.remove("hidden");
      audio.play().catch(()=>{});
      msg.textContent="Heard with "+d.models.transcribe+", spoken with "+d.models.tts+".";
    }catch(e){msg.textContent=e.message;}
    btn.disabled=false;
  };
  voiceRecorder.start();
  btn.textContent="Stop and send";
  msg.textContent="Recording… speak now, then tap Stop and send.";
};

/* ---- wave 5 UI (v1.15.0): tools ---- */
let wave5Overview=null;
let wrCurrentDocId=null;
let trLastTranslation="";
function w5El(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
function w5Item(){const d=document.createElement("div");d.style.borderTop="1px solid var(--border)";d.style.padding="12px 0";return d;}
function w5Pre(text){const p=w5El("pre","",text);p.style.whiteSpace="pre-wrap";p.style.wordBreak="break-word";p.style.fontSize="14px";p.style.lineHeight="1.55";p.style.margin="8px 0";return p;}
async function w5Busy(btn,label,fn){
  const old=btn.textContent;btn.disabled=true;btn.innerHTML='<span class="spin"></span> '+label;
  try{return await fn();}finally{btn.disabled=false;btn.textContent=old;}
}
function w5Download(blob,filename){
  const url=URL.createObjectURL(blob);
  const a=document.createElement("a");a.href=url;a.download=filename;
  document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),4000);
}
async function w5FetchBlob(path,form){
  const r=await fetch(path,{method:"POST",headers:auth(),body:form});
  if(!r.ok){const d=await r.json().catch(()=>({}));throw new Error(d.error||("Request failed ("+r.status+")"));}
  return {blob:await r.blob(),headers:r.headers};
}
function w5ResultActions(wrap,blob,filename){
  const row=w5El("div","row");row.style.marginTop="12px";row.style.flexWrap="wrap";
  const dl=w5El("button","secondary","Download "+filename);
  dl.onclick=()=>w5Download(blob,filename);
  const save=w5El("button","secondary","Save to vault");
  save.onclick=async()=>{
    await w5Busy(save,"Saving...",async()=>{
      try{
        const form=new FormData();
        form.append("file",new File([blob],filename,{type:blob.type||"application/octet-stream"}));
        form.append("folder","Tools");
        await xhrUpload("/api/vault/upload",form,null);
        toast("Saved to vault under Tools.");
        if(typeof loadWave4==="function")loadWave4();
      }catch(e){toast(e.message);}
    });
  };
  row.append(dl,save);wrap.append(row);
}
async function loadWave5(){
  try{
    const d=await api("/api/wave5/overview");
    wave5Overview=d;
    const src=$("trSource"),tgt=$("trTarget");
    if(src.options.length<=1){
      for(const lang of d.languages){src.add(new Option(lang,lang));tgt.add(new Option(lang,lang));}
      tgt.value="Spanish";
    }
    const tone=$("wrTone");
    if(!tone.options.length)for(const t of d.writingTones)tone.add(new Option(t,t));
    await Promise.all([w5LoadSnippets(),w5LoadApiSaved(),w5LoadDocs(),w5LoadReports(),w5LoadErrors()]);
  }catch(e){/* tools load quietly; cards report their own errors */}
}

/* PDF tools */
$("pdfFiles").onchange=async()=>{
  const files=[...$("pdfFiles").files];
  const info=$("pdfInfo");info.textContent="";
  if(!files.length)return;
  info.textContent=files.map(f=>f.name+" ("+fmtBytes(f.size)+")").join(", ");
  if(files.length===1){
    try{
      const form=new FormData();form.append("file",files[0]);
      const d=await api("/api/pdf/info",{method:"POST",body:form});
      info.textContent=files[0].name+" — "+d.pages+" page(s)"+(d.title?", title: "+d.title:"")+" ("+fmtBytes(d.size)+")";
    }catch(e){info.textContent=e.message;}
  }
};
$("pdfMergeBtn").onclick=async()=>{
  const files=[...$("pdfFiles").files];
  if(files.length<2){$("pdfMsg").textContent="Pick at least two PDFs to merge.";return;}
  await w5Busy($("pdfMergeBtn"),"Merging...",async()=>{
    try{
      const form=new FormData();
      for(const f of files)form.append("files",f);
      const {blob,headers}=await w5FetchBlob("/api/pdf/merge",form);
      const wrap=$("pdfResult");wrap.replaceChildren();
      wrap.append(w5El("div","prov-meta","Merged "+files.length+" PDFs into "+headers.get("x-hub-pages")+" pages ("+fmtBytes(blob.size)+")."));
      w5ResultActions(wrap,blob,"merged.pdf");
      $("pdfMsg").textContent="Merged. Download it or save it to the vault.";
    }catch(e){$("pdfMsg").textContent=e.message;}
  });
};
$("pdfSplitBtn").onclick=async()=>{
  const file=$("pdfFiles").files[0];
  if(!file){$("pdfMsg").textContent="Pick a PDF first.";return;}
  const pages=$("pdfPages").value.trim();
  if(!pages){$("pdfMsg").textContent="Tell me which pages, like 1-3,5.";return;}
  await w5Busy($("pdfSplitBtn"),"Extracting...",async()=>{
    try{
      const form=new FormData();form.append("file",file);form.append("pages",pages);
      const {blob,headers}=await w5FetchBlob("/api/pdf/split",form);
      const wrap=$("pdfResult");wrap.replaceChildren();
      wrap.append(w5El("div","prov-meta","Extracted "+headers.get("x-hub-pages")+" of "+headers.get("x-hub-source-pages")+" pages ("+fmtBytes(blob.size)+")."));
      w5ResultActions(wrap,blob,file.name.replace(/\\.pdf$/i,"")+"-pages.pdf");
      $("pdfMsg").textContent="Pages extracted.";
    }catch(e){$("pdfMsg").textContent=e.message;}
  });
};
$("pdfTextBtn").onclick=async()=>{
  const file=$("pdfFiles").files[0];
  if(!file){$("pdfMsg").textContent="Pick a PDF first.";return;}
  await w5Busy($("pdfTextBtn"),"Reading...",async()=>{
    try{
      const form=new FormData();form.append("file",file);
      const d=await api("/api/pdf/text",{method:"POST",body:form});
      const out=$("pdfTextOut");
      out.textContent=d.text||"(no text layer found)";
      out.classList.remove("hidden");
      $("pdfMsg").textContent=d.pageCount+" page(s), "+d.chars+" characters. "+d.note;
    }catch(e){$("pdfMsg").textContent=e.message;}
  });
};

/* Code runner: sealed Blob worker, hard terminate timeout, output cap.
   The worker source template comes from the hub so the exact bytes the
   tests exercise are the bytes that run here. */
function w5RunCode(code,timeoutMs){
  return new Promise((resolve)=>{
    if(!wave5Overview||!wave5Overview.runnerTemplate){
      resolve({ok:false,error:"Runner not loaded yet — reopen Tools in a second.",output:""});
      return;
    }
    const source=wave5Overview.runnerTemplate.replace("/*__USER_CODE__*/",()=>code);
    const url=URL.createObjectURL(new Blob([source],{type:"text/javascript"}));
    const worker=new Worker(url);
    const start=Date.now();
    let settled=false;
    const finish=(result)=>{
      if(settled)return;settled=true;
      clearTimeout(timer);worker.terminate();URL.revokeObjectURL(url);
      result.timeMs=Date.now()-start;
      resolve(result);
    };
    const timer=setTimeout(()=>finish({ok:false,timedOut:true,output:"",
      error:"Killed at the "+(timeoutMs/1000)+"s time limit. The worker was terminated — an infinite loop cannot survive that."}),timeoutMs);
    worker.onmessage=e=>finish(e.data||{ok:false,error:"Empty runner reply.",output:""});
    worker.onerror=e=>finish({ok:false,output:"",error:"Runner error: "+(e.message||"unknown")});
  });
}
$("codeRunBtn").onclick=async()=>{
  const code=$("codeInput").value;
  if(!code.trim()){$("codeMsg").textContent="Write some code first.";return;}
  await w5Busy($("codeRunBtn"),"Running...",async()=>{
    const result=await w5RunCode(code,Number($("codeTimeout").value)||3000);
    const out=$("codeOut");out.classList.remove("hidden");
    let text=result.output||"";
    if(result.truncated)text+="\\n[output capped at 32 KB]";
    if(result.ok&&result.result!==null&&result.result!==undefined)text+="=> "+result.result+"\\n";
    if(!result.ok)text+=(text?"\\n":"")+(result.error||"Failed.");
    out.textContent=text||"(no output)";
    $("codeMsg").textContent=result.ok
      ?"Finished in "+result.timeMs+" ms. No network was available to the code."
      :(result.timedOut?"Timed out and killed in "+result.timeMs+" ms.":"Error after "+result.timeMs+" ms.");
  });
};
$("codeSaveBtn").onclick=async()=>{
  const code=$("codeInput").value;
  if(!code.trim()){$("codeMsg").textContent="Write some code first.";return;}
  const name=prompt("Snippet name:","My snippet");
  if(name===null)return;
  try{
    await api("/api/code/snippets",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({name:name||"Untitled snippet",code})});
    toast("Snippet saved.");w5LoadSnippets();
  }catch(e){$("codeMsg").textContent=e.message;}
};
async function w5LoadSnippets(){
  const wrap=$("codeSnippets");if(!wrap)return;
  try{
    const d=await api("/api/code/snippets");
    wrap.replaceChildren();
    if(!d.items.length){wrap.append(w5El("div","muted small","No snippets yet."));return;}
    for(const item of d.items){
      const row=w5Item();
      const head=w5El("div","row");
      const name=w5El("span","",item.name);name.style.fontWeight="700";name.style.flex="1";name.style.minWidth="0";
      const load=w5El("button","secondary small","Load");
      load.onclick=()=>{$("codeInput").value=item.code;$("codeCard").open=true;$("codeInput").scrollIntoView({block:"center"});};
      const del=w5El("button","danger small","Delete");
      del.onclick=async()=>{
        const removed=await api("/api/code/snippets/"+item.id,{method:"DELETE"});
        toast("Snippet deleted.",async()=>{
          await api("/api/code/snippets/"+item.id+"/restore",{method:"POST",
            headers:{"Content-Type":"application/json"},body:JSON.stringify({item:removed.item})});
          w5LoadSnippets();
        });
        w5LoadSnippets();
      };
      head.append(name,load,del);row.append(head);
      row.append(w5El("div","prov-meta",relTime(item.createdAt)+" · "+item.code.length+" chars"));
      wrap.append(row);
    }
  }catch(e){wrap.textContent=e.message;}
}

/* API playground */
function w5ParseHeaders(text){
  const headers={};
  for(const line of String(text||"").split("\\n")){
    const idx=line.indexOf(":");
    if(idx>0)headers[line.slice(0,idx).trim()]=line.slice(idx+1).trim();
  }
  return headers;
}
function w5HeadersText(headers){
  return Object.entries(headers||{}).map(([k,v])=>k+": "+v).join("\\n");
}
$("apiSendBtn").onclick=async()=>{
  const url=$("apiUrl").value.trim();
  if(!url){$("apiMsg").textContent="Enter a URL first.";return;}
  await w5Busy($("apiSendBtn"),"Sending...",async()=>{
    try{
      const d=await api("/api/apiplay/send",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({method:$("apiMethod").value,url,
          headers:w5ParseHeaders($("apiHeaders").value),body:$("apiBody").value})});
      const wrap=$("apiResult");wrap.replaceChildren();
      const badge=w5El("span","badge "+(d.status<400?"working":"failing"),d.status+" "+(d.statusText||""));
      const head=w5El("div","row");head.append(badge,
        w5El("span","prov-meta",d.timeMs+" ms · "+d.finalUrl));
      wrap.append(head);
      if(d.redirects&&d.redirects.length)
        wrap.append(w5El("div","prov-meta","Redirects: "+d.redirects.map(r=>r.status+" -> "+r.to).join("  ")));
      const headerText=Object.entries(d.headers).map(([k,v])=>k+": "+v).join("\\n");
      wrap.append(w5El("div","prov-meta","Response headers"));
      const hp=w5Pre(headerText);hp.style.fontSize="12px";wrap.append(hp);
      wrap.append(w5El("div","prov-meta","Response body"+(d.truncated?" (cut at 512 KB)":"")));
      const bp=w5Pre(d.prettyJson||d.body||"(empty body)");
      bp.style.fontSize="12px";bp.style.maxHeight="420px";bp.style.overflow="auto";
      wrap.append(bp);
      $("apiMsg").textContent="Done in "+d.timeMs+" ms.";
    }catch(e){$("apiMsg").textContent=e.message;}
  });
};
$("apiSaveBtn").onclick=async()=>{
  const url=$("apiUrl").value.trim();
  if(!url){$("apiMsg").textContent="Enter a URL first.";return;}
  const name=prompt("Request name:",$("apiMethod").value+" "+url.slice(0,40));
  if(name===null)return;
  try{
    await api("/api/apiplay/requests",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({name,method:$("apiMethod").value,url,
        headers:w5ParseHeaders($("apiHeaders").value),body:$("apiBody").value})});
    toast("Request saved.");w5LoadApiSaved();
  }catch(e){$("apiMsg").textContent=e.message;}
};
async function w5LoadApiSaved(){
  const wrap=$("apiSaved");if(!wrap)return;
  try{
    const d=await api("/api/apiplay/requests");
    wrap.replaceChildren();
    if(!d.items.length){wrap.append(w5El("div","muted small","No saved requests yet."));return;}
    for(const item of d.items){
      const row=w5Item();
      const head=w5El("div","row");
      const name=w5El("span","",item.name);name.style.fontWeight="700";name.style.flex="1";name.style.minWidth="0";
      const load=w5El("button","secondary small","Load");
      load.onclick=()=>{
        $("apiMethod").value=item.method;$("apiUrl").value=item.url;
        $("apiHeaders").value=w5HeadersText(item.headers);$("apiBody").value=item.body||"";
        $("apiCard").open=true;$("apiUrl").scrollIntoView({block:"center"});
      };
      const del=w5El("button","danger small","Delete");
      del.onclick=async()=>{
        const removed=await api("/api/apiplay/requests/"+item.id,{method:"DELETE"});
        toast("Saved request deleted.",async()=>{
          await api("/api/apiplay/requests/"+item.id+"/restore",{method:"POST",
            headers:{"Content-Type":"application/json"},body:JSON.stringify({item:removed.item})});
          w5LoadApiSaved();
        });
        w5LoadApiSaved();
      };
      head.append(name,load,del);row.append(head);
      row.append(w5El("div","prov-meta",item.method+" "+item.url));
      wrap.append(row);
    }
  }catch(e){wrap.textContent=e.message;}
}

/* Summarize URL */
$("sumBtn").onclick=async()=>{
  const url=$("sumUrl").value.trim();
  if(!url){$("sumMsg").textContent="Paste a page URL first.";return;}
  await w5Busy($("sumBtn"),"Fetching and summarizing...",async()=>{
    try{
      const d=await api("/api/tools/summarize-url",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({url,save:$("sumSave").checked})});
      const wrap=$("sumResult");wrap.replaceChildren();
      if(d.title)wrap.append(w5El("div","",d.title)).firstChild;
      wrap.children[0]&&(wrap.children[0].style.fontWeight="700");
      wrap.append(w5El("div","prov-meta",d.finalUrl+" · "+d.extractedChars+" chars read · "+d.provider+(d.model?" / "+d.model:"")));
      wrap.append(w5Pre(d.summary));
      if(d.file)wrap.append(w5El("div","prov-meta","Saved to vault: "+d.file.filename));
      if(d.saveError)wrap.append(w5El("div","prov-meta","Vault save failed: "+d.saveError));
      $("sumMsg").textContent="Summary ready.";
    }catch(e){$("sumMsg").textContent=e.message;}
  });
};

/* Translate */
$("trFile").onchange=async()=>{
  const file=$("trFile").files[0];if(!file)return;
  const text=await file.text();
  $("trText").value=text.slice(0,20000);
  $("trMsg").textContent="Loaded "+file.name+" ("+text.length+" chars"+(text.length>20000?", cut at 20,000":"")+").";
};
$("trBtn").onclick=async()=>{
  const text=$("trText").value;
  if(!text.trim()){$("trMsg").textContent="Type or paste text first.";return;}
  await w5Busy($("trBtn"),"Translating...",async()=>{
    try{
      const d=await api("/api/tools/translate",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({text,target:$("trTarget").value,source:$("trSource").value,save:$("trSave").checked})});
      trLastTranslation=d.translated;
      const out=$("trOut");out.textContent=d.translated;out.classList.remove("hidden");
      $("trDownload").classList.remove("hidden");
      $("trMsg").textContent="Translated to "+d.target+" via "+d.provider+(d.model?" / "+d.model:"")+
        (d.file?". Saved to vault: "+d.file.filename:"")+(d.saveError?". Vault save failed: "+d.saveError:"");
    }catch(e){$("trMsg").textContent=e.message;}
  });
};
$("trDownload").onclick=()=>{
  if(trLastTranslation)w5Download(new Blob([trLastTranslation],{type:"text/plain"}),
    "translation-"+$("trTarget").value.toLowerCase().replace(/[^a-z]+/g,"-")+".txt");
};

/* Writing studio */
$("wrBtn").onclick=async()=>{
  const text=$("wrText").value;
  if(!text.trim()){$("wrMsg").textContent="Write or paste something first.";return;}
  await w5Busy($("wrBtn"),"Writing...",async()=>{
    try{
      const d=await api("/api/tools/writing",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({text,mode:$("wrMode").value,tone:$("wrTone").value,docId:wrCurrentDocId})});
      wrCurrentDocId=d.doc.id;
      const out=$("wrOut");out.textContent=d.result;out.classList.remove("hidden");
      $("wrUse").classList.remove("hidden");$("wrCopy").classList.remove("hidden");
      $("wrMsg").textContent="Saved as version "+d.doc.versions.length+" of \\""+d.doc.title+"\\" via "+d.provider+".";
      w5LoadDocs();
    }catch(e){$("wrMsg").textContent=e.message;}
  });
};
$("wrUse").onclick=()=>{$("wrText").value=$("wrOut").textContent;toast("Result is now your text. Run again to keep iterating.");};
$("wrCopy").onclick=async()=>{
  try{await navigator.clipboard.writeText($("wrOut").textContent);toast("Copied.");}
  catch(e){toast("Copy failed — long-press the text instead.");}
};
async function w5LoadDocs(){
  const wrap=$("wrDocs");if(!wrap)return;
  try{
    const d=await api("/api/tools/writing/docs");
    wrap.replaceChildren();
    if(!d.docs.length){wrap.append(w5El("div","muted small","No documents yet."));return;}
    for(const doc of d.docs){
      const row=w5Item();
      const head=w5El("div","row");
      const name=w5El("span","",doc.title);name.style.fontWeight="700";name.style.flex="1";name.style.minWidth="0";
      const del=w5El("button","danger small","Delete");
      del.onclick=async()=>{
        const removed=await api("/api/tools/writing/docs/"+doc.id,{method:"DELETE"});
        if(wrCurrentDocId===doc.id)wrCurrentDocId=null;
        toast("Document deleted.",async()=>{
          await api("/api/tools/writing/docs/"+doc.id+"/restore",{method:"POST",
            headers:{"Content-Type":"application/json"},body:JSON.stringify({item:removed.item})});
          w5LoadDocs();
        });
        w5LoadDocs();
      };
      head.append(name,del);row.append(head);
      row.append(w5El("div","prov-meta",doc.versions.length+" version(s) · updated "+relTime(doc.updatedAt)));
      const versions=w5El("div","row");versions.style.flexWrap="wrap";versions.style.marginTop="8px";
      doc.versions.forEach((v,i)=>{
        const btn=w5El("button","secondary small","v"+(i+1)+" "+v.mode);
        btn.onclick=()=>{
          wrCurrentDocId=doc.id;
          $("wrText").value=v.text;
          const out=$("wrOut");out.textContent=v.text;out.classList.remove("hidden");
          $("wrUse").classList.remove("hidden");$("wrCopy").classList.remove("hidden");
          $("wrMsg").textContent="Loaded version "+(i+1)+" ("+v.mode+") of \\""+doc.title+"\\". New runs add versions to this document.";
          $("writingCard").open=true;
        };
        versions.append(btn);
      });
      row.append(versions);
      wrap.append(row);
    }
  }catch(e){wrap.textContent=e.message;}
}

/* Research */
function w5RenderReport(wrap,report){
  wrap.replaceChildren();
  wrap.append(w5Pre(report.report));
  wrap.append(w5El("div","prov-meta","Sources"));
  for(const s of report.sources){
    const line=w5El("div","prov-meta");
    const a=w5El("a","", "["+s.n+"] "+s.title);
    a.href=s.url;a.target="_blank";a.rel="noopener noreferrer";
    line.append(a,w5El("span",""," — "+s.origin));
    wrap.append(line);
  }
  if(report.file)wrap.append(w5El("div","prov-meta","Saved to vault: "+report.file.filename));
}
$("rsBtn").onclick=async()=>{
  const topic=$("rsTopic").value.trim();
  if(topic.length<3){$("rsMsg").textContent="Give it a topic first.";return;}
  await w5Busy($("rsBtn"),"Researching real sources...",async()=>{
    try{
      const d=await api("/api/tools/research",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({topic,save:true})});
      w5RenderReport($("rsResult"),d.report);
      $("rsMsg").textContent=d.report.sources.length+" sources cited. "+d.note+
        (d.saveError?" Vault save failed: "+d.saveError:"");
      w5LoadReports();
    }catch(e){$("rsMsg").textContent=e.message;}
  });
};
async function w5LoadReports(){
  const wrap=$("rsReports");if(!wrap)return;
  try{
    const d=await api("/api/tools/research/reports");
    wrap.replaceChildren();
    if(!d.reports.length){wrap.append(w5El("div","muted small","No reports yet."));return;}
    for(const report of d.reports){
      const row=w5Item();
      const head=w5El("div","row");
      const name=w5El("span","",report.topic);name.style.fontWeight="700";name.style.flex="1";name.style.minWidth="0";
      const open=w5El("button","secondary small","Open");
      open.onclick=()=>{w5RenderReport($("rsResult"),report);$("researchCard").open=true;$("rsResult").scrollIntoView({block:"start"});};
      const del=w5El("button","danger small","Delete");
      del.onclick=async()=>{
        const removed=await api("/api/tools/research/reports/"+report.id,{method:"DELETE"});
        toast("Report deleted.",async()=>{
          await api("/api/tools/research/reports/"+report.id+"/restore",{method:"POST",
            headers:{"Content-Type":"application/json"},body:JSON.stringify({item:removed.item})});
          w5LoadReports();
        });
        w5LoadReports();
      };
      head.append(name,open,del);row.append(head);
      row.append(w5El("div","prov-meta",report.sources.length+" sources · "+relTime(report.createdAt)));
      wrap.append(row);
    }
  }catch(e){wrap.textContent=e.message;}
}

/* Data charts: drawn SVG, no chart library, no CDN */
const W5_COLORS=["#7aa2ff","#38e1c6","#ffc24d","#ff6b7a","#b48cff","#3ddc97"];
function w5SvgEl(tag,attrs){
  const e=document.createElementNS("http://www.w3.org/2000/svg",tag);
  for(const [k,v] of Object.entries(attrs||{}))e.setAttribute(k,v);
  return e;
}
function w5DrawChart(data,type){
  const W=640,H=340,padL=56,padR=16,padT=18,padB=64;
  const svg=w5SvgEl("svg",{viewBox:"0 0 "+W+" "+H,style:"width:100%;height:auto;display:block"});
  const all=data.series.flatMap(s=>s.values).filter(v=>v!==null&&v!==undefined);
  if(!all.length)return svg;
  if(type==="pie"){
    const values=data.series[0].values.map(v=>Math.max(0,v||0));
    const total=values.reduce((a,b)=>a+b,0)||1;
    let angle=-Math.PI/2;
    const cx=200,cy=170,r=140;
    values.forEach((v,i)=>{
      if(!v)return;
      const sweep=v/total*Math.PI*2;
      const x1=cx+r*Math.cos(angle),y1=cy+r*Math.sin(angle);
      angle+=sweep;
      const x2=cx+r*Math.cos(angle),y2=cy+r*Math.sin(angle);
      const large=sweep>Math.PI?1:0;
      svg.append(w5SvgEl("path",{
        d:"M"+cx+" "+cy+" L"+x1.toFixed(1)+" "+y1.toFixed(1)+
          " A"+r+" "+r+" 0 "+large+" 1 "+x2.toFixed(1)+" "+y2.toFixed(1)+" Z",
        fill:W5_COLORS[i%W5_COLORS.length],stroke:"var(--surface)","stroke-width":"2"
      }));
    });
    data.labels.forEach((label,i)=>{
      const y=40+i*24;if(y>H-10)return;
      svg.append(w5SvgEl("rect",{x:380,y:y-11,width:12,height:12,rx:3,fill:W5_COLORS[i%W5_COLORS.length]}));
      const t=w5SvgEl("text",{x:400,y:y,fill:"var(--text)","font-size":"13"});
      t.textContent=label.slice(0,26)+" ("+(data.series[0].values[i]??"—")+")";
      svg.append(t);
    });
    return svg;
  }
  let min=Math.min(0,...all),max=Math.max(...all);
  if(max===min)max=min+1;
  const plotW=W-padL-padR,plotH=H-padT-padB;
  const y=v=>padT+plotH-(v-min)/(max-min)*plotH;
  for(let g=0;g<=4;g++){
    const value=min+(max-min)*g/4,gy=y(value);
    svg.append(w5SvgEl("line",{x1:padL,x2:W-padR,y1:gy,y2:gy,stroke:"var(--border)","stroke-width":"1"}));
    const t=w5SvgEl("text",{x:padL-8,y:gy+4,"text-anchor":"end",fill:"var(--muted)","font-size":"11"});
    t.textContent=Math.abs(value)>=1000?Math.round(value).toLocaleString():String(Math.round(value*100)/100);
    svg.append(t);
  }
  const n=data.labels.length;
  const slot=plotW/Math.max(1,n);
  const labelEvery=Math.max(1,Math.ceil(n/10));
  data.labels.forEach((label,i)=>{
    if(i%labelEvery!==0)return;
    const t=w5SvgEl("text",{x:padL+slot*(i+0.5),y:H-padB+18,"text-anchor":"middle",fill:"var(--muted)","font-size":"11"});
    t.textContent=label.slice(0,12);
    svg.append(t);
  });
  if(type==="line"){
    data.series.forEach((s,si)=>{
      const points=s.values.map((v,i)=>v===null||v===undefined?null:
        (padL+slot*(i+0.5)).toFixed(1)+","+y(v).toFixed(1)).filter(Boolean).join(" ");
      svg.append(w5SvgEl("polyline",{points,fill:"none",stroke:W5_COLORS[si%W5_COLORS.length],
        "stroke-width":"3","stroke-linejoin":"round","stroke-linecap":"round"}));
      s.values.forEach((v,i)=>{
        if(v===null||v===undefined)return;
        svg.append(w5SvgEl("circle",{cx:padL+slot*(i+0.5),cy:y(v),r:4,fill:W5_COLORS[si%W5_COLORS.length]}));
      });
    });
  }else{
    const groupW=slot*0.78,barW=groupW/Math.max(1,data.series.length);
    data.series.forEach((s,si)=>{
      s.values.forEach((v,i)=>{
        if(v===null||v===undefined)return;
        const x=padL+slot*i+(slot-groupW)/2+barW*si;
        const top=y(Math.max(v,0)),bottom=y(Math.min(v,0));
        svg.append(w5SvgEl("rect",{x:x.toFixed(1),y:top.toFixed(1),width:Math.max(2,barW-2).toFixed(1),
          height:Math.max(1,bottom-top).toFixed(1),rx:3,fill:W5_COLORS[si%W5_COLORS.length]}));
      });
    });
  }
  return svg;
}
$("chFile").onchange=async()=>{
  const file=$("chFile").files[0];if(!file)return;
  $("chCsv").value=(await file.text()).slice(0,200000);
  $("chMsg").textContent="Loaded "+file.name+".";
};
$("chBtn").onclick=async()=>{
  const csv=$("chCsv").value;
  if(!csv.trim()){$("chMsg").textContent="Paste CSV data or pick a file first.";return;}
  await w5Busy($("chBtn"),"Building charts...",async()=>{
    try{
      const d=await api("/api/tools/charts",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({csv,insights:$("chInsights").checked})});
      const wrap=$("chResult");wrap.replaceChildren();
      const legend=w5El("div","row");legend.style.flexWrap="wrap";
      d.series.forEach((s,i)=>{
        const chip=w5El("span","badge");
        const dot=w5El("span","");
        dot.style.display="inline-block";dot.style.width="10px";dot.style.height="10px";
        dot.style.borderRadius="3px";dot.style.marginRight="6px";
        dot.style.background=W5_COLORS[i%W5_COLORS.length];
        chip.append(dot,w5El("span","",s.name));
        legend.append(chip);
      });
      wrap.append(legend);
      const chartHolder=w5El("div","");
      chartHolder.append(w5DrawChart(d,$("chType").value));
      wrap.append(chartHolder);
      $("chType").onchange=()=>{chartHolder.replaceChildren(w5DrawChart(d,$("chType").value));};
      for(const s of d.stats){
        wrap.append(w5El("div","prov-meta",
          s.name+": min "+s.min+", max "+s.max+", average "+(Math.round(s.mean*100)/100)+
          ", median "+s.median+", total "+s.sum+" ("+s.count+" values)"));
      }
      if(d.pointsTruncated)wrap.append(w5El("div","prov-meta","Chart shows the first 200 points; stats cover all "+d.rowCount+" rows."));
      if(d.insights){wrap.append(w5El("div","prov-meta","AI insights ("+d.provider+")"));wrap.append(w5Pre(d.insights));}
      if(d.insightsError)wrap.append(w5El("div","prov-meta","Insights unavailable: "+d.insightsError+" — chart and stats above are exact."));
      $("chMsg").textContent=d.rowCount+" rows, "+d.series.length+" numeric series.";
    }catch(e){$("chMsg").textContent=e.message;}
  });
};

/* Screenshot explainer */
$("shotFile").onchange=()=>{
  const file=$("shotFile").files[0];
  const img=$("shotPreview");
  if(!file){img.classList.add("hidden");return;}
  img.src=URL.createObjectURL(file);
  img.classList.remove("hidden");
};
$("shotBtn").onclick=async()=>{
  const file=$("shotFile").files[0];
  if(!file){$("shotMsg").textContent="Pick a screenshot first.";return;}
  await w5Busy($("shotBtn"),"Looking at it...",async()=>{
    try{
      const form=new FormData();form.append("file",file);
      form.append("question",$("shotQuestion").value.trim());
      const d=await api("/api/tools/screenshot",{method:"POST",body:form});
      const wrap=$("shotResult");wrap.replaceChildren();
      wrap.append(w5Pre(d.explanation));
      wrap.append(w5El("div","prov-meta",d.model+" · "+d.note));
      $("shotMsg").textContent="Explanation ready.";
    }catch(e){$("shotMsg").textContent=e.message;}
  });
};

/* Error helper */
$("errBtn").onclick=async()=>{
  const error=$("errText").value.trim();
  if(!error){$("errMsg").textContent="Paste the error first.";return;}
  await w5Busy($("errBtn"),"Explaining...",async()=>{
    try{
      const d=await api("/api/tools/error",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({error,context:$("errContext").value.trim()})});
      const wrap=$("errResult");wrap.replaceChildren();
      wrap.append(w5Pre(d.answer));
      wrap.append(w5El("div","prov-meta","via "+d.provider+(d.model?" / "+d.model:"")));
      $("errMsg").textContent="Explained.";
      w5LoadErrors();
    }catch(e){$("errMsg").textContent=e.message;}
  });
};
async function w5LoadErrors(){
  const wrap=$("errHistory");if(!wrap)return;
  try{
    const d=await api("/api/tools/errors");
    wrap.replaceChildren();
    if(!d.errors.length){wrap.append(w5El("div","muted small","Nothing yet."));return;}
    for(const entry of d.errors.slice(0,5)){
      const row=w5Item();
      row.append(w5El("div","prov-meta",relTime(entry.createdAt)+" · "+entry.error.slice(0,120)));
      const open=w5El("button","secondary small","Show explanation");
      open.onclick=()=>{
        const wrap2=$("errResult");wrap2.replaceChildren(w5Pre(entry.answer));
        $("errorCard").open=true;$("errResult").scrollIntoView({block:"start"});
      };
      row.append(open);
      wrap.append(row);
    }
  }catch(e){wrap.textContent=e.message;}
}
/* ---- wave 6 UI (v1.16.0): life/admin ---- */
let wave6Overview=null;
function w6El(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
function w6Item(){const d=document.createElement("div");d.style.borderTop="1px solid var(--border)";d.style.padding="12px 0";return d;}
async function w6Busy(btn,label,fn){
  const old=btn.textContent;btn.disabled=true;btn.innerHTML='<span class="spin"></span> '+label;
  try{return await fn();}finally{btn.disabled=false;btn.textContent=old;}
}
function w6DeleteBtn(label,path,restorePath,after){
  const b=w6El("button","danger small",label);
  b.onclick=async()=>{
    try{
      const d=await api(path,{method:"DELETE"});
      toast(label+" done.",async()=>{
        try{await api(restorePath,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({item:d.item})});toast("Restored.");after();}
        catch(e){toast(e.message);}
      });
      after();
    }catch(e){toast(e.message);}
  };
  return b;
}
${diffLines.toString().replace('function diffLines','function w6DiffLines')}
${jsonPathLite.toString().replace('function jsonPathLite','function w6JsonPathLite')}
${runRegexTests.toString().replace('function runRegexTests','function w6RunRegexTests')}
${convertUnit.toString().replace('function convertUnit','function w6ConvertUnit')}
${generatePassword.toString().replace('function generatePassword','function w6GeneratePassword')}
${enqueueOffline.toString().replace('function enqueueOffline','function w6EnqueueOffline')}

/* offline queue: notes/reminders/bookmarks creates only */
const W6_OFFLINE_KEY="agent_hub_offline_queue";
const W6_OFFLINE_PATHS={note:"/api/life/notes",reminder:"/api/life/reminders",bookmark:"/api/life/bookmarks"};
function w6OfflineRead(){try{const v=JSON.parse(localStorage.getItem(W6_OFFLINE_KEY)||"[]");return Array.isArray(v)?v:[];}catch(e){return[];}}
function w6OfflineWrite(q){localStorage.setItem(W6_OFFLINE_KEY,JSON.stringify(q));w6RenderOffline();}
function w6RenderOffline(){
  const q=w6OfflineRead();
  const bar=$("offlineBar");if(!bar)return;
  bar.classList.toggle("hidden",q.length===0);
  const list=$("offlineList");list.replaceChildren();
  if(q.length)list.textContent=q.length+" queued: "+q.map(i=>i.type).join(", ")+(navigator.onLine?" — ready to sync.":" — waiting for connection.");
}
async function w6Submit(type,payload){
  const path=W6_OFFLINE_PATHS[type];
  if(!navigator.onLine){
    const q=w6EnqueueOffline(w6OfflineRead(),{clientId:"c"+Date.now()+"-"+Math.random().toString(36).slice(2,8),type:type,payload:payload,queuedAt:new Date().toISOString()});
    w6OfflineWrite(q);
    return {queuedOffline:true};
  }
  try{
    return await api(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
  }catch(e){
    if(e instanceof TypeError){
      const q=w6EnqueueOffline(w6OfflineRead(),{clientId:"c"+Date.now()+"-"+Math.random().toString(36).slice(2,8),type:type,payload:payload,queuedAt:new Date().toISOString()});
      w6OfflineWrite(q);
      return {queuedOffline:true};
    }
    throw e;
  }
}
async function w6SyncOffline(){
  let q=w6OfflineRead();
  if(!q.length){$("offlineMsg").textContent="Nothing queued.";return {synced:0,left:0};}
  let synced=0;
  const remaining=[];
  for(const item of q){
    try{
      await api(W6_OFFLINE_PATHS[item.type],{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(item.payload)});
      synced++;
    }catch(e){item.tries=(item.tries||0)+1;remaining.push(item);}
  }
  w6OfflineWrite(remaining);
  $("offlineMsg").textContent="Synced "+synced+" item(s)."+(remaining.length?" "+remaining.length+" still queued (server refused or still offline).":"");
  if(synced)loadWave6();
  return {synced:synced,left:remaining.length};
}
window.addEventListener("online",()=>{w6RenderOffline();w6SyncOffline();});
window.addEventListener("offline",w6RenderOffline);

async function loadWave6(){
  w6RenderOffline();
  try{
    const d=await api("/api/wave6/overview");
    wave6Overview=d;
    w6RenderPrices(d.prices);w6RenderReminders(d.reminders);
    w6RenderNotes(d.notes);w6RenderBookmarks(d.bookmarks);
    w6RenderAvatars(d.avatars);w6RenderTemplates(d.templates);
    $("briefEnabled").checked=d.weather.brief.enabled;
    $("briefTime").value=d.weather.brief.time;
    w6LoadWeather();w6LoadFbQueue();w6LoadFbFiles();
  }catch(e){/* life cards report their own errors */}
}

/* weather */
async function w6LoadWeather(){
  try{
    const d=await api("/api/life/weather");
    const w=d.weather;
    $("weatherNow").textContent=d.location.name+": "+w.current.label+", "+Math.round(w.current.temperatureF)+"F (feels "+Math.round(w.current.feelsLikeF)+"F), humidity "+Math.round(w.current.humidity)+"%, wind "+Math.round(w.current.windMph)+" mph. Today high "+Math.round(w.today.highF)+"F / low "+Math.round(w.today.lowF)+"F, rain chance "+Math.round(w.today.precipChance)+"%. Source: "+w.source+".";
    const days=$("weatherDays");days.replaceChildren();
    for(const day of w.days){
      const row=w6Item();
      row.append(w6El("div","",day.date+" — "+day.label+", "+Math.round(day.lowF)+"–"+Math.round(day.highF)+"F, rain "+Math.round(day.precipChance||0)+"%"));
      days.append(row);
    }
  }catch(e){$("weatherMsg").textContent=e.message;}
}
$("weatherSearchBtn").onclick=async()=>{
  const q=$("weatherSearch").value.trim();
  if(q.length<2){$("weatherMsg").textContent="Type at least 2 letters.";return;}
  await w6Busy($("weatherSearchBtn"),"Searching...",async()=>{
    try{
      const d=await api("/api/life/weather/search?q="+encodeURIComponent(q));
      const wrap=$("weatherPlaces");wrap.replaceChildren();
      if(!d.places.length)wrap.append(w6El("div","prov-meta","No places found for that name."));
      for(const place of d.places){
        const row=w6Item();const b=w6El("button","secondary small","Use "+place.name);
        b.onclick=async()=>{
          try{
            await api("/api/life/weather/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({location:place})});
            toast("Weather location set to "+place.name+".");
            wrap.replaceChildren();w6LoadWeather();loadWave6();
          }catch(e){toast(e.message);}
        };
        row.append(b);wrap.append(row);
      }
    }catch(e){$("weatherMsg").textContent=e.message;}
  });
};
$("briefSave").onclick=async()=>{
  await w6Busy($("briefSave"),"Saving...",async()=>{
    try{
      const d=await api("/api/life/weather/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({brief:{enabled:$("briefEnabled").checked,time:$("briefTime").value}})});
      $("weatherMsg").textContent=d.note+" Schedule: "+(d.brief.enabled?"daily at "+d.brief.time:"off")+".";
    }catch(e){$("weatherMsg").textContent=e.message;}
  });
};
$("briefShow").onclick=async()=>{
  await w6Busy($("briefShow"),"Building...",async()=>{
    try{
      const d=await api("/api/life/brief");
      const out=$("briefOut");out.classList.remove("hidden");out.textContent=d.brief;
    }catch(e){$("weatherMsg").textContent=e.message;}
  });
};
$("briefSend").onclick=async()=>{
  await w6Busy($("briefSend"),"Sending...",async()=>{
    try{
      const d=await api("/api/life/brief/send",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
      const out=$("briefOut");out.classList.remove("hidden");out.textContent=d.brief;
      $("weatherMsg").textContent=d.note;
    }catch(e){$("weatherMsg").textContent=e.message;}
  });
};

/* reminders */
function w6RenderReminders(items){
  const wrap=$("remList");wrap.replaceChildren();
  if(!items||!items.length){wrap.append(w6El("div","prov-meta","No reminders yet."));return;}
  for(const r of items){
    const row=w6Item();
    const head=w6El("div","row");head.style.justifyContent="space-between";
    head.append(w6El("strong","",r.text),w6El("span","badge"+(r.status==="pending"?" working":""),r.status));
    row.append(head);
    row.append(w6El("div","prov-meta","Due "+new Date(r.dueAt).toLocaleString()+(r.repeat!=="none"?" · repeats "+r.repeat:"")+(r.snoozedUntil?" · snoozed until "+new Date(r.snoozedUntil).toLocaleString():"")+(r.lastNotify?" · last fire: "+(r.lastNotify.queued?"held by quiet hours":r.lastNotify.delivered?"delivered":"no channel reached"):"")));
    const actions=w6El("div","row");actions.style.marginTop="8px";actions.style.flexWrap="wrap";
    if(r.status==="pending"){
      const snooze=w6El("button","secondary small","Snooze 1h");
      snooze.onclick=async()=>{try{await api("/api/life/reminders/"+r.id+"/snooze",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({minutes:60})});toast("Snoozed for an hour.");loadWave6();}catch(e){toast(e.message);}};
      const done=w6El("button","secondary small","Done");
      done.onclick=async()=>{try{await api("/api/life/reminders/"+r.id+"/done",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});toast("Marked done.");loadWave6();}catch(e){toast(e.message);}};
      actions.append(snooze,done);
    }
    actions.append(w6DeleteBtn("Delete","/api/life/reminders/"+r.id,"/api/life/reminders/"+r.id+"/restore",loadWave6));
    row.append(actions);wrap.append(row);
  }
}
$("remAdd").onclick=async()=>{
  const text=$("remText").value.trim(),due=$("remDue").value;
  if(!text||!due){$("remMsg").textContent="Write the reminder and pick when.";return;}
  await w6Busy($("remAdd"),"Setting...",async()=>{
    try{
      const d=await w6Submit("reminder",{text:text,dueAt:new Date(due).toISOString(),repeat:$("remRepeat").value});
      $("remMsg").textContent=d.queuedOffline?"Offline — queued on this device, will sync when you are back.":d.note;
      $("remText").value="";if(!d.queuedOffline)loadWave6();
    }catch(e){$("remMsg").textContent=e.message;}
  });
};

/* notes */
function w6RenderNotes(items){
  const wrap=$("noteList");wrap.replaceChildren();
  if(!items||!items.length){wrap.append(w6El("div","prov-meta","No notes yet."));return;}
  for(const n of items){
    const row=w6Item();
    const head=w6El("div","row");head.style.justifyContent="space-between";
    head.append(w6El("strong","",(n.pinned?"Pinned · ":"")+n.title),
      w6El("span","badge",n.notion?"In Notion":"Local"));
    row.append(head);
    row.append(w6El("div","prov-meta",n.text.slice(0,240)+(n.text.length>240?"...":"")));
    row.append(w6El("div","prov-meta","Updated "+relTime(n.updatedAt)+((n.tags&&n.tags.length)?" · tags: "+n.tags.join(", "):"")));
    const actions=w6El("div","row");actions.style.marginTop="8px";actions.style.flexWrap="wrap";
    const pin=w6El("button","secondary small",n.pinned?"Unpin":"Pin");
    pin.onclick=async()=>{try{await api("/api/life/notes/"+n.id,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({pinned:!n.pinned})});loadWave6();}catch(e){toast(e.message);}};
    const sync=w6El("button","secondary small","Sync to Notion");
    sync.onclick=async()=>{
      await w6Busy(sync,"Syncing...",async()=>{
        try{const d=await api("/api/life/notes/"+n.id+"/notion",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});toast(d.note);loadWave6();}
        catch(e){toast(e.message);}
      });
    };
    actions.append(pin,sync,w6DeleteBtn("Delete","/api/life/notes/"+n.id,"/api/life/notes/"+n.id+"/restore",loadWave6));
    row.append(actions);wrap.append(row);
  }
}
$("noteAdd").onclick=async()=>{
  const text=$("noteText").value.trim();
  if(!text){$("noteMsg").textContent="Write the note first.";return;}
  await w6Busy($("noteAdd"),"Saving...",async()=>{
    try{
      const d=await w6Submit("note",{title:$("noteTitle").value.trim(),text:text});
      $("noteMsg").textContent=d.queuedOffline?"Offline — queued on this device, will sync when you are back.":d.note;
      $("noteText").value="";$("noteTitle").value="";if(!d.queuedOffline)loadWave6();
    }catch(e){$("noteMsg").textContent=e.message;}
  });
};
let w6NoteSearchTimer=null;
$("noteSearch").addEventListener("input",()=>{
  clearTimeout(w6NoteSearchTimer);
  w6NoteSearchTimer=setTimeout(async()=>{
    try{const d=await api("/api/life/notes?q="+encodeURIComponent($("noteSearch").value.trim()));w6RenderNotes(d.items);}
    catch(e){$("noteMsg").textContent=e.message;}
  },300);
});

/* bookmarks */
function w6RenderBookmarks(items){
  const wrap=$("bmList");wrap.replaceChildren();
  if(!items||!items.length){wrap.append(w6El("div","prov-meta","No bookmarks yet."));return;}
  for(const b of items){
    const row=w6Item();
    const link=w6El("a","",b.title);link.href=b.url;link.target="_blank";link.rel="noopener noreferrer";
    link.style.fontWeight="700";link.style.overflowWrap="break-word";
    row.append(link);
    if(b.summary)row.append(w6El("div","prov-meta",b.summary));
    row.append(w6El("div","prov-meta",b.url+((b.tags&&b.tags.length)?" · tags: "+b.tags.join(", "):"")+(b.summarySource?" · "+b.summarySource:"")));
    const actions=w6El("div","row");actions.style.marginTop="8px";
    actions.append(w6DeleteBtn("Delete","/api/life/bookmarks/"+b.id,"/api/life/bookmarks/"+b.id+"/restore",loadWave6));
    row.append(actions);wrap.append(row);
  }
}
$("bmAdd").onclick=async()=>{
  const url=$("bmUrl").value.trim();
  if(!url){$("bmMsg").textContent="Paste a link first.";return;}
  await w6Busy($("bmAdd"),"Reading page...",async()=>{
    try{
      const d=await w6Submit("bookmark",{url:url});
      $("bmMsg").textContent=d.queuedOffline?"Offline — queued on this device; summary runs after sync.":"Saved: "+d.item.title;
      $("bmUrl").value="";if(!d.queuedOffline)loadWave6();
    }catch(e){$("bmMsg").textContent=e.message;}
  });
};
let w6BmSearchTimer=null;
$("bmSearch").addEventListener("input",()=>{
  clearTimeout(w6BmSearchTimer);
  w6BmSearchTimer=setTimeout(async()=>{
    try{const d=await api("/api/life/bookmarks?q="+encodeURIComponent($("bmSearch").value.trim()));w6RenderBookmarks(d.items);}
    catch(e){$("bmMsg").textContent=e.message;}
  },300);
});

/* price watch */
function w6RenderPrices(items){
  const wrap=$("priceList");wrap.replaceChildren();
  if(!items||!items.length){wrap.append(w6El("div","prov-meta","No price watches yet."));return;}
  for(const p of items){
    const row=w6Item();
    const head=w6El("div","row");head.style.justifyContent="space-between";
    head.append(w6El("strong","",p.label),
      w6El("span","badge"+(p.lastPrice!=null?" working":""),p.lastPrice!=null?(p.currency+" "+p.lastPrice):"no price yet"));
    row.append(head);
    const hist=(p.history||[]).slice(-5).map(h=>h.price).join(" → ");
    row.append(w6El("div","prov-meta",p.url+(p.targetPrice?" · alert at/below "+p.targetPrice:"")+" · checks every "+p.intervalHours+"h"+(p.lastCheckedAt?" · checked "+relTime(p.lastCheckedAt):"")+(hist?" · history: "+hist:"")+(p.priceSource?" · via "+p.priceSource:"")));
    if(p.lastError)row.append(w6El("div","prov-meta","Last check: "+p.lastError));
    const actions=w6El("div","row");actions.style.marginTop="8px";actions.style.flexWrap="wrap";
    const check=w6El("button","secondary small","Check now");
    check.onclick=async()=>{
      await w6Busy(check,"Checking...",async()=>{
        try{const d=await api("/api/life/prices/"+p.id+"/check",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});toast(d.note);loadWave6();}
        catch(e){toast(e.message);}
      });
    };
    actions.append(check,w6DeleteBtn("Delete","/api/life/prices/"+p.id,"/api/life/prices/"+p.id+"/restore",loadWave6));
    row.append(actions);wrap.append(row);
  }
}
$("priceAdd").onclick=async()=>{
  const url=$("priceUrl").value.trim();
  if(!url){$("priceMsg").textContent="Paste the product page link.";return;}
  await w6Busy($("priceAdd"),"Checking price...",async()=>{
    try{
      const d=await api("/api/life/prices",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:url,label:$("priceLabel").value.trim(),targetPrice:$("priceTarget").value?Number($("priceTarget").value):null})});
      $("priceMsg").textContent=d.note||"Watching.";
      $("priceUrl").value="";$("priceLabel").value="";$("priceTarget").value="";
      loadWave6();
    }catch(e){$("priceMsg").textContent=e.message;}
  });
};

/* regex builder */
function w6RegexTestsFromUi(){
  return $("regexTests").value.split("\\n").filter(l=>l.length).map(l=>
    l.startsWith("!")?{input:l.slice(1),shouldMatch:false}:{input:l,shouldMatch:true});
}
function w6RenderRegexRun(run){
  const wrap=$("regexOut");wrap.replaceChildren();
  if(!run.ok){$("regexMsg").textContent=run.error;return;}
  $("regexMsg").textContent="Passed "+run.passed+" of "+run.total+" test(s) in your browser.";
  for(const r of run.results){
    const row=w6Item();
    row.append(w6El("div","",(r.pass?"PASS":"FAIL")+" — "+(r.shouldMatch?"should match":"should not match")+": "+r.input));
    if(r.matches.length)row.append(w6El("div","prov-meta","Matches: "+r.matches.map(m=>JSON.stringify(m.match)+" at "+m.index).join(", ")));
    wrap.append(row);
  }
}
$("regexBuild").onclick=async()=>{
  const describe=$("regexDescribe").value.trim();
  if(!describe){$("regexMsg").textContent="Describe what to match.";return;}
  await w6Busy($("regexBuild"),"Building...",async()=>{
    try{
      const d=await api("/api/life/regex",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({describe:describe})});
      $("regexPattern").value=d.pattern;$("regexFlags").value=d.flags;
      $("regexExplain").textContent=d.explanation+" (via "+d.provider+") "+d.note;
      $("regexTests").value=d.tests.map(t=>(t.shouldMatch===false?"!":"")+t.input).join("\\n");
      w6RenderRegexRun(w6RunRegexTests(d.pattern,d.flags,w6RegexTestsFromUi()));
    }catch(e){$("regexMsg").textContent=e.message;}
  });
};
$("regexRun").onclick=()=>{
  w6RenderRegexRun(w6RunRegexTests($("regexPattern").value,$("regexFlags").value,w6RegexTestsFromUi()));
};

/* cron builder */
function w6CronFromPicker(){
  const freq=$("cronFreq").value;
  const time=($("cronTime").value||"14:00").split(":");
  const minute=Number(time[1]||0),hour=Number(time[0]||0);
  if(freq==="daily")return minute+" "+hour+" * * *";
  if(freq==="weekdays")return minute+" "+hour+" * * 1-5";
  if(freq==="weekly")return minute+" "+hour+" * * "+$("cronDay").value;
  if(freq==="monthly")return minute+" "+hour+" "+Math.min(31,Math.max(1,Number($("cronDom").value)||1))+" * *";
  if(freq==="hourly")return minute+" * * * *";
  if(freq==="minutes")return "*/"+Math.min(59,Math.max(1,Number($("cronEveryMin").value)||15))+" * * * *";
  return "0 14 * * *";
}
function w6CronPickerChanged(){
  const freq=$("cronFreq").value;
  $("cronDayWrap").classList.toggle("hidden",freq!=="weekly");
  $("cronDomWrap").classList.toggle("hidden",freq!=="monthly");
  $("cronMinWrap").classList.toggle("hidden",freq!=="minutes");
  $("cronTimeWrap").classList.toggle("hidden",freq==="minutes");
  $("cronExpr").value=w6CronFromPicker();
}
["cronFreq","cronDay","cronDom","cronEveryMin","cronTime"].forEach(id=>{
  $(id).addEventListener("change",w6CronPickerChanged);
  $(id).addEventListener("input",w6CronPickerChanged);
});
$("cronPreview").onclick=async()=>{
  await w6Busy($("cronPreview"),"Previewing...",async()=>{
    try{
      const d=await api("/api/life/cron-preview",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({cron:$("cronExpr").value.trim(),count:5})});
      const wrap=$("cronOut");wrap.replaceChildren();
      wrap.append(w6El("div","",d.description));
      for(const run of d.nextRuns){
        wrap.append(w6El("div","prov-meta",run.replace("T"," ").slice(0,16)+" UTC · your time "+new Date(run).toLocaleString()));
      }
      $("cronMsg").textContent="Use this expression in Jobs when creating a scheduled job.";
    }catch(e){$("cronMsg").textContent=e.message;}
  });
};
$("cronCopy").onclick=async()=>{
  try{await navigator.clipboard.writeText($("cronExpr").value);toast("Cron expression copied.");}
  catch(e){$("cronExpr").select();toast("Select and copy the expression.");}
};

/* diff viewer */
function w6LoadDiffFile(input,target){
  input.addEventListener("change",()=>{
    const file=input.files&&input.files[0];if(!file)return;
    file.text().then(t=>{$(target).value=t.slice(0,200000);$("diffMsg").textContent="Loaded "+file.name+".";})
      .catch(e=>{$("diffMsg").textContent="Could not read that file: "+e.message;});
  });
}
w6LoadDiffFile($("diffFileA"),"diffA");w6LoadDiffFile($("diffFileB"),"diffB");
$("diffRun").onclick=()=>{
  try{
    const d=w6DiffLines($("diffA").value,$("diffB").value);
    $("diffMsg").textContent="Added "+d.stats.added+" line(s), removed "+d.stats.removed+", unchanged "+d.stats.same+".";
    const wrap=$("diffOut");wrap.replaceChildren();
    const pre=w6El("pre");pre.style.fontSize="13px";pre.style.lineHeight="1.5";
    for(const op of d.ops){
      const line=w6El("div","",(op.type==="add"?"+ ":op.type==="del"?"- ":"  ")+op.text);
      line.style.whiteSpace="pre-wrap";line.style.wordBreak="break-word";
      if(op.type==="add"){line.style.background="var(--ok-bg)";line.style.color="var(--ok)";}
      if(op.type==="del"){line.style.background="var(--bad-bg)";line.style.color="var(--bad)";}
      pre.append(line);
    }
    wrap.append(pre);
  }catch(e){$("diffMsg").textContent=e.message;}
};

/* JSON tools */
function w6ParseJsonUi(){
  try{return {value:JSON.parse($("jsonInput").value)};}
  catch(e){return {error:"Invalid JSON: "+e.message};}
}
$("jsonFormat").onclick=()=>{
  const r=w6ParseJsonUi();
  if(r.error){$("jsonMsg").textContent=r.error;return;}
  $("jsonInput").value=JSON.stringify(r.value,null,2);
  $("jsonMsg").textContent="Valid JSON, formatted.";
};
$("jsonMinify").onclick=()=>{
  const r=w6ParseJsonUi();
  if(r.error){$("jsonMsg").textContent=r.error;return;}
  $("jsonInput").value=JSON.stringify(r.value);
  $("jsonMsg").textContent="Valid JSON, minified to "+$("jsonInput").value.length+" characters.";
};
$("jsonQuery").onclick=()=>{
  const r=w6ParseJsonUi();
  if(r.error){$("jsonMsg").textContent=r.error;return;}
  try{
    const results=w6JsonPathLite(r.value,$("jsonPath").value.trim()||"$");
    const out=$("jsonOut");out.classList.remove("hidden");
    out.textContent=JSON.stringify(results,null,2);
    $("jsonMsg").textContent=results.length+" result(s) for "+($("jsonPath").value.trim()||"$")+".";
  }catch(e){$("jsonMsg").textContent=e.message;}
};

/* QR tools (vendored lib, lazy-loaded, browser only) */
let w6QrLibPromise=null;
function w6LoadQrLib(){
  if(window.qrcode&&window.jsQR)return Promise.resolve();
  if(!w6QrLibPromise){
    w6QrLibPromise=new Promise((resolve,reject)=>{
      const s=document.createElement("script");
      s.src="/vendor/qr.js";s.onload=resolve;
      s.onerror=()=>reject(new Error("QR library failed to load."));
      document.head.append(s);
    });
  }
  return w6QrLibPromise;
}
let w6QrCanvas=null;
async function w6MakeQr(text){
  await w6LoadQrLib();
  const qr=window.qrcode(0,"M");qr.addData(text);qr.make();
  const n=qr.getModuleCount(),scale=8,quiet=4,size=(n+quiet*2)*scale;
  const canvas=document.createElement("canvas");canvas.width=size;canvas.height=size;
  canvas.style.maxWidth="280px";canvas.style.width="100%";canvas.style.height="auto";
  canvas.style.borderRadius="12px";canvas.setAttribute("role","img");
  canvas.setAttribute("aria-label","QR code for "+text.slice(0,60));
  const ctx=canvas.getContext("2d");
  ctx.fillStyle="#ffffff";ctx.fillRect(0,0,size,size);
  ctx.fillStyle="#000000";
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){
    if(qr.isDark(y,x))ctx.fillRect((x+quiet)*scale,(y+quiet)*scale,scale,scale);
  }
  return canvas;
}
$("qrMake").onclick=async()=>{
  const text=$("qrText").value.trim();
  if(!text){$("qrMsg").textContent="Type the text or link first.";return;}
  await w6Busy($("qrMake"),"Making...",async()=>{
    try{
      w6QrCanvas=await w6MakeQr(text);
      const wrap=$("qrCanvasWrap");wrap.replaceChildren(w6QrCanvas);
      $("qrDownload").disabled=false;
      $("qrMsg").textContent="QR code made in your browser. Nothing was uploaded.";
    }catch(e){$("qrMsg").textContent="Could not make that QR code: "+e.message+" (very long text may not fit).";}
  });
};
$("qrDownload").onclick=()=>{
  if(!w6QrCanvas)return;
  w6QrCanvas.toBlob(blob=>{
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a");a.href=url;a.download="agent-hub-qr.png";
    document.body.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),4000);
  },"image/png");
};
async function w6ReadQrFile(file){
  await w6LoadQrLib();
  const bitmap=await createImageBitmap(file);
  const maxSide=1600;
  const scale=Math.min(1,maxSide/Math.max(bitmap.width,bitmap.height));
  const canvas=document.createElement("canvas");
  canvas.width=Math.round(bitmap.width*scale);canvas.height=Math.round(bitmap.height*scale);
  const ctx=canvas.getContext("2d");
  ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
  const image=ctx.getImageData(0,0,canvas.width,canvas.height);
  const found=window.jsQR(image.data,canvas.width,canvas.height);
  return found?found.data:null;
}
$("qrFile").addEventListener("change",async()=>{
  const file=$("qrFile").files&&$("qrFile").files[0];if(!file)return;
  $("qrMsg").textContent="Reading image in your browser...";
  try{
    const data=await w6ReadQrFile(file);
    const out=$("qrOut");
    if(data){out.classList.remove("hidden");out.textContent=data;$("qrMsg").textContent="QR code read. Nothing was uploaded.";}
    else{out.classList.add("hidden");$("qrMsg").textContent="No QR code found in that image. Try a sharper, straighter photo.";}
  }catch(e){$("qrMsg").textContent="Could not read that image: "+e.message;}
});

/* password generator: client-side only, no network */
$("pwGen").onclick=()=>{
  try{
    const result=w6GeneratePassword({
      length:Number($("pwLength").value)||20,
      lower:$("pwLower").checked,upper:$("pwUpper").checked,
      digits:$("pwDigits").checked,symbols:$("pwSymbols").checked
    });
    $("pwOut").value=result.password;
    $("pwMsg").textContent="About "+result.entropyBits+" bits of entropy from a "+result.poolSize+
      "-character pool. Generated on this device only — never sent anywhere.";
  }catch(e){$("pwMsg").textContent=e.message;}
};
$("pwCopy").onclick=async()=>{
  if(!$("pwOut").value){$("pwMsg").textContent="Generate one first.";return;}
  try{await navigator.clipboard.writeText($("pwOut").value);toast("Password copied.");}
  catch(e){$("pwOut").select();toast("Select and copy the password.");}
};

/* converter */
const W6_UNIT_GROUPS=[
  ["Length",["m","km","cm","mm","mi","yd","ft","in"]],
  ["Mass",["kg","g","mg","lb","oz","t"]],
  ["Volume",["l","ml","gal","qt","cup","floz"]],
  ["Speed",["m/s","km/h","mph","kn"]],
  ["Data",["B","KB","MB","GB","TB","KiB","MiB","GiB"]],
  ["Time",["s","min","h","day","week"]],
  ["Area",["m2","km2","ft2","acre","ha"]],
  ["Temperature",["C","F","K"]]
];
const W6_CURRENCIES=["USD","EUR","GBP","JPY","CAD","AUD","CHF","CNY","INR","MXN","BRL","KRW"];
function w6FillConvert(){
  for(const id of ["convFrom","convTo"]){
    const sel=$(id);sel.replaceChildren();
    for(const pair of W6_UNIT_GROUPS){
      const group=document.createElement("optgroup");group.label=pair[0];
      for(const unit of pair[1])group.append(new Option(unit,unit));
      sel.append(group);
    }
    const money=document.createElement("optgroup");money.label="Currency (ECB daily)";
    for(const code of W6_CURRENCIES)money.append(new Option(code,code));
    sel.append(money);
  }
  $("convFrom").value="mi";$("convTo").value="km";
}
w6FillConvert();
$("convSwap").onclick=()=>{
  const from=$("convFrom").value;$("convFrom").value=$("convTo").value;$("convTo").value=from;
};
$("convRun").onclick=async()=>{
  const value=Number($("convValue").value),from=$("convFrom").value,to=$("convTo").value;
  if(!Number.isFinite(value)){$("convMsg").textContent="Enter a number.";return;}
  const fromMoney=W6_CURRENCIES.includes(from),toMoney=W6_CURRENCIES.includes(to);
  if(fromMoney!==toMoney){$("convMsg").textContent="Currency converts to currency; units convert to units.";return;}
  if(!fromMoney){
    try{
      const result=w6ConvertUnit(value,from,to);
      $("convOut").textContent=value+" "+from+" = "+Number(result.toPrecision(10))+" "+to;
      $("convMsg").textContent="Converted in your browser.";
    }catch(e){$("convMsg").textContent=e.message;}
    return;
  }
  await w6Busy($("convRun"),"Getting rates...",async()=>{
    try{
      const d=await api("/api/life/currency?base="+from);
      const rate=from===to?1:d.rates[to];
      if(!rate)throw new Error("No "+to+" rate in the "+d.date+" fix.");
      $("convOut").textContent=value+" "+from+" = "+Number((value*rate).toPrecision(10))+" "+to;
      $("convMsg").textContent="Rate 1 "+from+" = "+rate+" "+to+". "+d.source+" Fix date: "+d.date+(d.cached?" (cached)":"")+".";
    }catch(e){$("convMsg").textContent=e.message;}
  });
};

/* avatars */
function w6RenderAvatars(avatars){
  const wrap=$("avatarList");wrap.replaceChildren();
  if(!avatars)return;
  for(const a of avatars){
    const row=w6Item();
    const head=w6El("div","row");head.style.alignItems="flex-start";
    const pic=w6El("div");pic.innerHTML=a.svg;
    pic.style.width="64px";pic.style.height="64px";pic.style.flexShrink="0";
    pic.firstChild.style.width="64px";pic.firstChild.style.height="64px";
    const body=w6El("div");body.style.flex="1";body.style.minWidth="0";
    body.append(w6El("strong","",a.name+" · "+a.role));
    body.append(w6El("div","prov-meta",a.personality));
    head.append(pic,body);row.append(head);
    const name=w6El("input");name.value=a.name;name.maxLength=40;name.setAttribute("aria-label",a.role+" name");
    name.style.marginTop="12px";
    const personality=w6El("textarea");personality.value=a.personality;personality.maxLength=400;
    personality.rows=2;personality.style.marginTop="8px";
    personality.setAttribute("aria-label",a.role+" personality");
    const hue=w6El("input");hue.type="range";hue.min="0";hue.max="360";hue.value=String(a.hue);
    hue.style.marginTop="8px";hue.setAttribute("aria-label",a.role+" color");
    const style=w6El("select");style.style.marginTop="8px";
    for(const s of ["rings","orbit","blocks","shield","check"])style.append(new Option(s,s));
    style.value=a.style;
    const actions=w6El("div","row");actions.style.marginTop="12px";actions.style.flexWrap="wrap";
    const save=w6El("button","secondary small","Save "+a.role);
    save.onclick=async()=>{
      await w6Busy(save,"Saving...",async()=>{
        try{
          const d=await api("/api/life/avatars/"+a.role,{method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({name:name.value,personality:personality.value,hue:Number(hue.value),style:style.value})});
          w6RenderAvatars(d.avatars);toast(a.role+" avatar saved.");
        }catch(e){toast(e.message);}
      });
    };
    const reset=w6El("button","ghost small","Reset");
    reset.onclick=async()=>{
      try{
        const d=await api("/api/life/avatars/"+a.role,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({reset:true})});
        w6RenderAvatars(d.avatars);toast(a.role+" avatar reset.");
      }catch(e){toast(e.message);}
    };
    actions.append(save,reset);
    row.append(name,personality,hue,style,actions);
    wrap.append(row);
  }
}

/* activity graph (drawn SVG from real data) */
$("graphRun").onclick=async()=>{
  await w6Busy($("graphRun"),"Drawing...",async()=>{
    try{
      const d=await api("/api/life/activity-graph?days="+$("graphDays").value);
      const wrap=$("graphOut");wrap.replaceChildren();
      const max=Math.max(1,...d.days.map(day=>day.ok+day.fail));
      const barW=26,gap=8,height=150,width=d.days.length*(barW+gap)+gap;
      let svg='<svg viewBox="0 0 '+width+' '+(height+34)+'" width="'+width+'" height="'+(height+34)+'" role="img" aria-label="Activity graph">';
      d.days.forEach((day,i)=>{
        const x=gap+i*(barW+gap);
        const okH=Math.round(day.ok/max*height),failH=Math.round(day.fail/max*height);
        svg+='<rect x="'+x+'" y="'+(height-okH)+'" width="'+barW+'" height="'+okH+'" rx="4" fill="var(--ok)"><title>'+day.day+": "+day.ok+" ok</title></rect>";
        if(failH)svg+='<rect x="'+x+'" y="'+(height-okH-failH)+'" width="'+barW+'" height="'+failH+'" rx="4" fill="var(--bad)"><title>'+day.day+": "+day.fail+" failed</title></rect>";
        svg+='<text x="'+(x+barW/2)+'" y="'+(height+16)+'" text-anchor="middle" font-size="9" fill="var(--muted)">'+day.day.slice(5)+"</text>";
        const total=day.ok+day.fail;
        if(total)svg+='<text x="'+(x+barW/2)+'" y="'+(height-okH-failH-4)+'" text-anchor="middle" font-size="10" font-weight="700" fill="var(--text)">'+total+"</text>";
      });
      svg+="</svg>";
      const holder=w6El("div");holder.innerHTML=svg;wrap.append(holder);
      const kinds=Object.entries(d.byKind).sort((a,b)=>b[1]-a[1]).map(pair=>pair[0]+" "+pair[1]).join(" · ");
      wrap.append(w6El("div","prov-meta",d.total+" events: "+d.okTotal+" ok, "+d.failTotal+" failed. By kind: "+(kinds||"none")+". "+d.note));
      $("graphMsg").textContent="";
    }catch(e){$("graphMsg").textContent=e.message;}
  });
};

/* audit log */
async function w6LoadAudit(){
  const q=$("auditSearch").value.trim();
  const d=await api("/api/life/audit"+(q?"?q="+encodeURIComponent(q):""));
  const wrap=$("auditOut");wrap.replaceChildren();
  wrap.append(w6El("div","prov-meta",d.entries.length+" shown of "+d.total+" recorded. "+d.note));
  for(const e of d.entries.slice(0,60)){
    const row=w6Item();
    row.append(w6El("div","",e.method+" "+e.path+" → "+e.status+(e.source==="backfill-activity"?" (backfill)":"")));
    row.append(w6El("div","prov-meta",new Date(e.at).toLocaleString()+(e.detail?" · "+e.detail:"")));
    wrap.append(row);
  }
  return d;
}
$("auditRun").onclick=async()=>{
  await w6Busy($("auditRun"),"Searching...",async()=>{
    try{await w6LoadAudit();$("auditMsg").textContent="";}
    catch(e){$("auditMsg").textContent=e.message;}
  });
};
async function w6AuditExport(format){
  const q=$("auditSearch").value.trim();
  const r=await fetch("/api/life/audit/export?format="+format+(q?"&q="+encodeURIComponent(q):""),{headers:auth()});
  if(!r.ok){const d=await r.json().catch(()=>({}));throw new Error(d.error||"Export failed.");}
  const blob=await r.blob();
  const url=URL.createObjectURL(blob);
  const a=document.createElement("a");a.href=url;a.download="agent-hub-audit."+format;
  document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),4000);
}
$("auditExportJson").onclick=async()=>{try{await w6AuditExport("json");toast("Audit JSON downloaded.");}catch(e){toast(e.message);}};
$("auditExportCsv").onclick=async()=>{try{await w6AuditExport("csv");toast("Audit CSV downloaded.");}catch(e){toast(e.message);}};

/* Freebuff queue order */
async function w6LoadFbQueue(){
  try{
    const d=await api("/api/life/freebuff/queue");
    const wrap=$("fbQueueList");wrap.replaceChildren();
    wrap.append(w6El("div","prov-meta",d.note));
    if(!d.queued.length)wrap.append(w6El("div","prov-meta","Queue is empty. Queue a task on Home or from a template below."));
    d.queued.forEach((job,index)=>{
      const row=w6Item();
      const head=w6El("div","row");head.style.justifyContent="space-between";
      head.append(w6El("strong","","#"+job.queuePosition+" "+job.title),
        w6El("span","badge","priority "+job.priority));
      row.append(head);
      row.append(w6El("div","prov-meta","Queued "+relTime(job.createdAt)+" · sandbox "+job.sandbox+" · model "+job.model));
      const actions=w6El("div","row");actions.style.marginTop="8px";actions.style.flexWrap="wrap";
      const up=w6El("button","secondary small","Move up");up.disabled=index===0;
      const down=w6El("button","secondary small","Move down");down.disabled=index===d.queued.length-1;
      async function move(dir){
        const ids=d.queued.map(j=>j.id);
        const other=index+dir;
        const tmp=ids[index];ids[index]=ids[other];ids[other]=tmp;
        try{
          await api("/api/life/freebuff/reorder",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({orderedIds:ids})});
          toast("Queue reordered.");w6LoadFbQueue();
        }catch(e){toast(e.message);}
      }
      up.onclick=()=>move(-1);down.onclick=()=>move(1);
      const prio=w6El("select");prio.style.width="auto";prio.setAttribute("aria-label","Priority for "+job.title);
      for(const p of [5,2,0,-2,-5])prio.append(new Option(p===5?"Highest (5)":p===2?"High (2)":p===0?"Normal (0)":p===-2?"Low (-2)":"Lowest (-5)",String(p)));
      prio.value=String(job.priority);
      prio.onchange=async()=>{
        try{
          await api("/api/life/freebuff/jobs/"+job.id+"/priority",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({priority:Number(prio.value)})});
          toast("Priority set.");w6LoadFbQueue();
        }catch(e){toast(e.message);}
      };
      actions.append(up,down,prio);
      row.append(actions);wrap.append(row);
    });
  }catch(e){$("fbQueueMsg").textContent=e.message;}
}
$("fbQueueRefresh").onclick=()=>w6LoadFbQueue();

/* Freebuff result files */
async function w6LoadFbFiles(){
  try{
    const d=await api("/api/life/freebuff/files");
    const wrap=$("fbFilesList");wrap.replaceChildren();
    wrap.append(w6El("div","prov-meta",d.note));
    if(!d.jobs.length)wrap.append(w6El("div","prov-meta","No finished Freebuff tasks yet."));
    for(const job of d.jobs){
      const row=w6Item();
      const head=w6El("div","row");head.style.justifyContent="space-between";
      head.append(w6El("strong","",job.title),
        w6El("span","badge"+(job.status==="completed"?" working":" failing"),job.status));
      row.append(head);
      row.append(w6El("div","prov-meta","Sandbox "+job.sandbox+" · finished "+(job.finishedAt?relTime(job.finishedAt):"unknown")+
        (job.files.length?" · files: "+job.files.join(", "):" · no files changed")));
      if(job.summary)row.append(w6El("div","prov-meta",job.summary.slice(0,300)));
      if(job.error)row.append(w6El("div","prov-meta","Error: "+job.error));
      const actions=w6El("div","row");actions.style.marginTop="8px";actions.style.flexWrap="wrap";
      async function download(kind,label){
        const r=await fetch("/api/life/freebuff/files/"+job.id+"/download?kind="+kind,{headers:auth()});
        if(!r.ok){const dd=await r.json().catch(()=>({}));toast(dd.error||"Download failed.");return;}
        const blob=await r.blob();
        const url=URL.createObjectURL(blob);
        const a=document.createElement("a");a.href=url;
        a.download="freebuff-"+job.id.slice(0,8)+"-"+kind+(kind==="diff"?".patch":".md");
        document.body.append(a);a.click();a.remove();
        setTimeout(()=>URL.revokeObjectURL(url),4000);
        toast(label+" downloaded.");
      }
      const bundle=w6El("button","secondary small","Download bundle");
      bundle.onclick=()=>download("bundle","Result bundle");
      actions.append(bundle);
      if(job.hasDiff){
        const diff=w6El("button","secondary small","Download diff");
        diff.onclick=()=>download("diff","Diff");
        actions.append(diff);
      }
      const vault=w6El("button","secondary small","Send to vault");
      vault.onclick=async()=>{
        await w6Busy(vault,"Saving...",async()=>{
          try{
            const dd=await api("/api/life/freebuff/files/"+job.id+"/to-vault",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
            toast(dd.note);
          }catch(e){toast(e.message);}
        });
      };
      actions.append(vault);
      row.append(actions);wrap.append(row);
    }
  }catch(e){$("fbFilesMsg").textContent=e.message;}
}
$("fbFilesRefresh").onclick=()=>w6LoadFbFiles();

/* Freebuff templates */
function w6RenderTemplates(templates){
  const wrap=$("fbTplList");wrap.replaceChildren();
  if(!templates)return;
  for(const t of templates){
    const row=w6Item();
    const head=w6El("div","row");head.style.justifyContent="space-between";
    head.append(w6El("strong","",t.name),w6El("span","badge",t.builtin?"built-in":"yours"));
    row.append(head);
    row.append(w6El("div","prov-meta",t.prompt.slice(0,180)+"..."));
    const actions=w6El("div","row");actions.style.marginTop="8px";actions.style.flexWrap="wrap";
    const queue=w6El("button","small","Queue "+t.name);
    queue.onclick=async()=>{
      await w6Busy(queue,"Queueing...",async()=>{
        try{
          const d=await api("/api/life/freebuff/templates/"+t.id+"/queue",{method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({details:$("fbTplDetails").value.trim()})});
          $("fbTplMsg").textContent=d.note+" Task: "+d.job.title+" (position "+(d.job.queuePosition||"next")+").";
          toast("Template task queued.");w6LoadFbQueue();
        }catch(e){$("fbTplMsg").textContent=e.message;}
      });
    };
    actions.append(queue);
    if(!t.builtin){
      actions.append(w6DeleteBtn("Delete","/api/life/freebuff/templates/"+t.id,
        "/api/life/freebuff/templates/"+t.id+"/restore",loadWave6));
    }
    row.append(actions);wrap.append(row);
  }
}
$("fbTplSave").onclick=async()=>{
  const name=$("fbTplName").value.trim(),prompt=$("fbTplPrompt").value.trim();
  if(!name||!prompt){$("fbTplMsg").textContent="Give the template a name and a prompt.";return;}
  await w6Busy($("fbTplSave"),"Saving...",async()=>{
    try{
      await api("/api/life/freebuff/templates",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:name,prompt:prompt})});
      $("fbTplName").value="";$("fbTplPrompt").value="";
      $("fbTplMsg").textContent="Template saved.";
      loadWave6();
    }catch(e){$("fbTplMsg").textContent=e.message;}
  });
};
$("offlineSync").onclick=()=>w6SyncOffline();
$("offlineClear").onclick=()=>{
  const q=w6OfflineRead();
  w6OfflineWrite([]);
  toast("Discarded "+q.length+" queued item(s).",()=>{w6OfflineWrite(q);});
};
w6CronPickerChanged();

/* proof hooks: the exact functions the cards run */
window.__w6={
  diffLines:w6DiffLines,jsonPathLite:w6JsonPathLite,runRegexTests:w6RunRegexTests,
  convertUnit:w6ConvertUnit,generatePassword:w6GeneratePassword,
  enqueueOffline:w6EnqueueOffline,makeQr:w6MakeQr,readQrFile:w6ReadQrFile,
  submit:w6Submit,syncOffline:w6SyncOffline,offlineRead:w6OfflineRead,
  loadWave6:loadWave6,loadAudit:w6LoadAudit
};

</script></body></html>
`;

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromB64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const equal = (a,b) => { if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a[i]^b[i];return d===0; };

async function decryptValue(env, item) {
  const raw = fromB64(env.MASTER_KEY);
  const key = await crypto.subtle.importKey("raw", raw, {name:"AES-GCM"}, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(item.iv)}, key, fromB64(item.data));
  return new TextDecoder().decode(plain);
}
async function encryptValue(env, value) {
  const raw = fromB64(env.MASTER_KEY);
  const key = await crypto.subtle.importKey("raw", raw, {name:"AES-GCM"}, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({name:"AES-GCM",iv}, key, new TextEncoder().encode(value));
  return {iv:b64(iv),data:b64(new Uint8Array(cipher))};
}
let hubWave2 = null; // assigned below; callProvider uses it for usage + rotation
let hubWave3 = null; // assigned below; notifyAll routes through quiet hours + push
async function notifyAll(env, text) {
  if (hubWave3) return hubWave3.notify(env, text);
  return hubExtras.notify(env, text);
}
function providerError(response, label, payload={}) {
  const detail=String(payload?.error?.message||payload?.message||"").replace(/(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,})/g,"[redacted]").slice(0,240);
  const error=new Error(label+" request failed (HTTP "+response.status+")"+(detail?": "+detail:". Check the key, model, quota and account settings."));
  error.status=response.status;
  return error;
}
function usageFromOpenAI(d) {
  const u=d?.usage;
  if(!u||typeof u!=="object")return null;
  const tokensIn=Number(u.prompt_tokens),tokensOut=Number(u.completion_tokens);
  const tokensTotal=Number(u.total_tokens)||((tokensIn||0)+(tokensOut||0));
  if(!Number.isFinite(tokensTotal)||tokensTotal<=0)return null;
  return {tokensIn:Number.isFinite(tokensIn)?tokensIn:null,tokensOut:Number.isFinite(tokensOut)?tokensOut:null,tokensTotal};
}
async function callOpenAI(base, key, model, messages, extra={}, timeoutMs=60000, maxTokens=1200) {
  const headers={"content-type":"application/json",...extra};
  if(key)headers.authorization="Bearer "+key;
  const r=await fetch(base+"/chat/completions",{method:"POST",headers,body:JSON.stringify({model,messages,temperature:0.2,max_tokens:maxTokens}),signal:AbortSignal.timeout(timeoutMs)});
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw providerError(r,"Provider",d);
  const content=d?.choices?.[0]?.message?.content;
  if(typeof content!=="string"||!content)throw new Error("Provider returned an empty or unsupported chat response.");
  return {text:content,usage:usageFromOpenAI(d)};
}
// One attempt with one key (or keyless). Returns {text, usage|null}.
async function callProviderOnce(env, id, key, messages, options={}) {
  const timeoutMs=getProviderTimeout(id);
  const maxTokens=options.test?256:(options.maxTokens||1200);
  const provider=getProvider(id);if(!provider)throw new Error("Unknown provider.");
  if(id==="workers-ai"){
    const result=await env.AI.run(provider.defaultModel,{messages, max_tokens:maxTokens});
    const text=result?.response||result?.result?.response||JSON.stringify(result);
    return {text,usage:usageFromOpenAI(result)};
  }
  if(id==="pollinations"){
    // Genuinely keyless anonymous lane (OpenAI-compatible POST, no auth).
    const r=await fetch(provider.endpoint+"/openai",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model:provider.defaultModel,messages,temperature:0.2,max_tokens:maxTokens}),signal:AbortSignal.timeout(timeoutMs)});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw providerError(r,"Pollinations",d);
    const content=d?.choices?.[0]?.message?.content;
    if(typeof content!=="string"||!content)throw new Error("Pollinations returned an empty or unsupported chat response.");
    return {text:content,usage:usageFromOpenAI(d)};
  }
  if(id==="gemini"){
    const prompt=messages.map(m=>m.role.toUpperCase()+": "+m.content).join("\n\n");
    const model=getDefaultModel(id);
    const r=await fetch(provider.endpoint+"/models/"+encodeURIComponent(model)+":generateContent",{method:"POST",headers:{"content-type":"application/json","x-goog-api-key":key},body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:options.test?{temperature:0,maxOutputTokens:256,thinkingConfig:{thinkingLevel:"low"}}:{temperature:0.2,maxOutputTokens:maxTokens}}),signal:AbortSignal.timeout(timeoutMs)});
    const d=await r.json().catch(()=>({}));if(!r.ok)throw providerError(r,"Gemini",d);
    const text=d?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("");
    if(!text)throw new Error("Gemini returned an empty or unsupported response.");
    const um=d?.usageMetadata;
    const usage=um?{tokensIn:Number(um.promptTokenCount)||null,tokensOut:Number(um.candidatesTokenCount)||null,tokensTotal:Number(um.totalTokenCount)||null}:null;
    return {text,usage:usage&&usage.tokensTotal?usage:null};
  }
  if(id==="cohere"){
    const r=await fetch(provider.endpoint+"/chat",{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+key},body:JSON.stringify({model:getDefaultModel(id),messages,temperature:0.2,max_tokens:maxTokens}),signal:AbortSignal.timeout(timeoutMs)});
    const d=await r.json().catch(()=>({}));if(!r.ok)throw providerError(r,"Cohere",d);
    const text=d?.message?.content?.map(p=>p.text||"").join("");
    if(!text)throw new Error("Cohere returned an empty or unsupported response.");
    const t=d?.usage?.tokens;
    const usage=t?{tokensIn:Number(t.input_tokens)||null,tokensOut:Number(t.output_tokens)||null,tokensTotal:(Number(t.input_tokens)||0)+(Number(t.output_tokens)||0)}:null;
    return {text,usage:usage&&usage.tokensTotal?usage:null};
  }
  if(["groq","nvidia","openrouter","mistral","cerebras"].includes(id)){
    const extra=id==="openrouter"?{"HTTP-Referer":"https://free-ai-agent-hub.blueblazer82.workers.dev","X-Title":"Private Free AI Agent Hub"}:{};
    return callOpenAI(provider.endpoint,key,provider.defaultModel,messages,extra,timeoutMs,maxTokens);
  }
  throw new Error("Unsupported provider.");
}
// Key rotation: try saved keys in order, moving to the next only on
// auth/rate-limit failure (that key's problem, not the provider's).
// Every attempt lands in the Wave 2 usage log (cost meter + latency).
async function callProvider(env, id, messages, options={}) {
  const provider=getProvider(id);if(!provider)throw new Error("Unknown provider.");
  const kind=options.test?"test":"call";
  const record=async(ok,latencyMs,usage,error)=>{
    if(hubWave2)await hubWave2.recordUsage(env,{provider:id,model:provider.defaultModel,ok,latencyMs,kind,
      usageReported:Boolean(usage),tokensIn:usage?.tokensIn,tokensOut:usage?.tokensOut,tokensTotal:usage?.tokensTotal,
      errorHeadline:error?plainError(provider.label,error).headline:null}).catch(()=>{});
  };
  if(!provider.requiresKey){
    const start=Date.now();
    try{
      const r=await callProviderOnce(env,id,null,messages,options);
      await record(true,Date.now()-start,r.usage,null);
      return r.text;
    }catch(error){await await record(false,Date.now()-start,null,error);throw error;}
  }
  const keys=hubWave2?await hubWave2.getKeysForCall(env,id):[];
  if(!keys.length)throw new Error(provider.label+" key is not configured.");
  let lastError=null;
  for(const entry of keys){
    const start=Date.now();
    try{
      const r=await callProviderOnce(env,id,entry.value,messages,options);
      await record(true,Date.now()-start,r.usage,null);
      if(hubWave2)await hubWave2.markKeyResult(env,id,entry.id,true,null);
      return r.text;
    }catch(error){
      lastError=error;
      await record(false,Date.now()-start,null,error);
      if(hubWave2)await hubWave2.markKeyResult(env,id,entry.id,false,plainError(provider.label,error).headline);
      if(!isRotatable(Number(error?.status||0)))throw error;
    }
  }
  throw lastError||new Error(provider.label+" request failed.");
}
async function handle(request, env, ctx) {
  const url=new URL(request.url);
  if(request.method==="GET"&&url.pathname==="/api/health")return json({ok:true,service:"Private AI Agent Hub",version:"1.16.0"});
  if(request.method==="GET"&&url.pathname==="/sw.js")return new Response(SERVICE_WORKER_JS,{headers:{"content-type":"application/javascript; charset=utf-8","cache-control":"no-cache","service-worker-allowed":"/"}});
  if(request.method==="GET"&&url.pathname==="/manifest.webmanifest")return new Response(JSON.stringify({name:"AI Agent Hub",short_name:"Agent Hub",start_url:"/",display:"standalone",background_color:"#0b0f1a",theme_color:"#0b0f1a",icons:[{src:"/icon.svg",sizes:"any",type:"image/svg+xml",purpose:"any"}]}),{headers:{"content-type":"application/manifest+json","cache-control":"no-cache"}});
  if(request.method==="GET"&&url.pathname==="/icon.svg")return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#0b0f1a"/><circle cx="50" cy="38" r="16" fill="none" stroke="#6ea8fe" stroke-width="6"/><path d="M28 78c6-12 14-18 22-18s16 6 22 18" fill="none" stroke="#6ea8fe" stroke-width="6" stroke-linecap="round"/></svg>',{headers:{"content-type":"image/svg+xml","cache-control":"public, max-age=86400"}});
  if(request.method==="GET"&&url.pathname==="/vendor/qr.js")return new Response(QR_LIB_JS,{headers:{"content-type":"application/javascript; charset=utf-8","cache-control":"public, max-age=86400","x-content-type-options":"nosniff"}});
  if(url.pathname.startsWith("/hooks/"))return hubWave3.handlePublic(request,env,url,ctx);
  if(url.pathname.startsWith("/share/"))return hubWave4.handlePublic(request,env,url);
  if(url.pathname.startsWith("/api/analysis/runner/"))return handleAnalysisRunnerRequest(request,env);
  if(url.pathname.startsWith("/api/freebuff/runner/"))return handleFreebuffRunnerRequest(request,env);
  if(request.method==="GET"&&url.pathname==="/api/cron/status"){
    const [lastTick,lastErrorRaw,jobs]=await Promise.all([
      env.VAULT.get("system:cron:last_tick"),
      env.VAULT.get("system:cron:last_error"),
      getCronIndex(env)
    ]);
    const enabledJobs=jobs.filter(job=>job.enabled).length;
    const budget=getSchedulerBudget(jobs);
    return json({enabled:true,lastTick:lastTick?JSON.parse(lastTick):null,lastError:lastErrorRaw?JSON.parse(lastErrorRaw):null,timezone:"UTC",jobs:{total:jobs.length,enabled:enabledJobs,max:25},budget,note:"Cloudflare Cron Triggers use UTC. Jobs perform AI inference and, only when enabled per job, up to four allowlisted read-only GitHub/Notion API calls. They cannot perform external writes or use interactive browser sessions."});
  }
  if(request.method==="GET"&&url.pathname==="/auth/onion/start")return startOnionSignIn(request,env);
  if(request.method==="GET"&&url.pathname==="/auth/onion/callback")return handleOnionCallback(request,env);
  if(request.method==="GET"&&url.pathname==="/access"){
    const code=url.searchParams.get("code")||"";const next=url.searchParams.get("next")==="/telegram-setup"?"/telegram-setup":"/";
    const session=await redeemOneTimeLink(code,env);
    if(!session)return new Response("This one-time access link is invalid, expired, or already used. Request a new link.",{status:410,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer"}});
    return new Response(null,{status:302,headers:{location:next+"#access="+session,"cache-control":"no-store","referrer-policy":"no-referrer"}});
  }
  if(request.method==="GET"&&url.pathname==="/")return new Response(html,{headers});
  if(request.method==="GET"&&url.pathname==="/telegram-setup")return new Response(telegramSetupHtml,{headers});
  if(!url.pathname.startsWith("/api/")&&url.pathname!=="/mcp")return json({error:"Not found."},404);
  if(!env.APP_ACCESS_TOKEN && !await env.VAULT.get("app:access_token_hash"))return json({error:"Workspace access is not configured."},503);
  const supplied=(request.headers.get("authorization")||"").replace(/^Bearer\s+/i,"");
  if(!supplied||!await authorizeToken(supplied,env))return json({error:"Unauthorized."},401);
  const extrasResponse=await hubExtras.handle(request,env,url);
  if(extrasResponse)return extrasResponse;
  const wave1Response=await hubWave1.handle(request,env,url);
  if(wave1Response)return wave1Response;
  const wave2Response=await hubWave2.handle(request,env,url);
  if(wave2Response)return wave2Response;
  const wave3Response=await hubWave3.handle(request,env,url);
  if(wave3Response)return wave3Response;
  const wave4Response=await hubWave4.handle(request,env,url);
  if(wave4Response)return wave4Response;
  const wave5Response=await hubWave5.handle(request,env,url);
  if(wave5Response)return wave5Response;
  const wave6Response=await hubWave6.handle(request,env,url);
  if(wave6Response)return wave6Response;
  if(url.pathname==="/api/logout"&&request.method==="POST"){await deleteSession(supplied,env);return json({ok:true});}
  if(url.pathname==="/api/cron/jobs"&&request.method==="GET"){
    const storedJobs=await getCronJobs(env);
    const jobs=storedJobs.map(job=>({...job,nextRunAt:job.enabled?cronNext(job.cron,new Date() )?.toISOString()||null:null}));
    jobs.sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
    return json({jobs,timezone:"UTC",maxJobs:25,budget:getSchedulerBudget(storedJobs)});
  }
  if(url.pathname==="/api/cron/jobs"&&request.method==="POST"){
    const body=await request.json().catch(()=>null);
    try{
      const job=await createScheduledJob(env,body||{});
      const budget=getSchedulerBudget(await getCronJobs(env));
      return json({job:{...job,nextRunAt:cronNext(job.cron,new Date())?.toISOString()||null},timezone:"UTC",budget},201);
    }catch(e){return json({error:e.message,budget:e.budget||undefined},e.status||400);}
  }
  const cronJobMatch=url.pathname.match(/^\/api\/cron\/jobs\/([a-f0-9-]+)(?:\/(history|run))?$/i);
  if(cronJobMatch){
    const [,id,action]=cronJobMatch,key="cron:job:"+id,raw=await env.VAULT.get(key);
    if(!raw)return json({error:"Scheduled job not found."},404);
    const job=JSON.parse(raw);
    if(action==="history"&&request.method==="GET"){
      const entries=await env.VAULT.list({prefix:"cron:history:"+id+":",limit:20});
      const history=[];for(const item of entries.keys){const value=await env.VAULT.get(item.name);if(value)history.push(JSON.parse(value));}
      history.sort((a,b)=>String(b.startedAt).localeCompare(String(a.startedAt)));
      return json({history:history.slice(0,20)});
    }
    if(action==="run"&&request.method==="POST"){
      const result=await executeCronJob(env,job,"manual");
      return json(result,result.ok?200:502);
    }
    if(!action&&request.method==="PATCH"){
      const body=await request.json().catch(()=>null);
      if(typeof body?.enabled!=="boolean")return json({error:"Set enabled to true or false."},400);
      const currentJobs=await getCronJobsFast(env);
      const candidate=currentJobs.map(item=>item.id===job.id?{...item,enabled:body.enabled}:item);
      const budget=getSchedulerBudget(candidate);
      if(body.enabled&&!job.enabled&&budget.exceeded)return json({error:schedulerBudgetError(budget),budget},409);
      job.enabled=body.enabled;job.updatedAt=new Date().toISOString();
      await markCronIndexDirty(env);
      await env.VAULT.put(key,JSON.stringify(job));
      await writeCronIndex(env,candidate);
      return json({job:{...job,nextRunAt:job.enabled?cronNext(job.cron,new Date())?.toISOString()||null:null},budget});
    }
    if(!action&&request.method==="DELETE"){
      const currentJobs=await getCronJobsFast(env);
      const remainingJobs=currentJobs.filter(item=>item.id!==job.id);
      await markCronIndexDirty(env);
      await env.VAULT.delete(key);
      await writeCronIndex(env,remainingJobs);
      return json({deleted:true,id});
    }
    return json({error:"Method not allowed."},405);
  }
  if(url.pathname==="/api/freebuff/jobs"&&request.method==="GET"){
    return json({jobs:await listFreebuffJobs(env,20),status:await freebuffStatus(env)});
  }
  if(url.pathname==="/api/freebuff/jobs"&&request.method==="POST"){
    const len=Number(request.headers.get("content-length")||0);if(len>16384)return json({error:"Request too large."},413);
    const body=await request.json().catch(()=>null);
    try{
      const job=await createFreebuffJob(env,body||{});
      await recordActivity(env,{kind:"freebuff",title:"Freebuff task queued: "+job.title,detail:"Sandbox "+job.sandbox+" · generic tasks only",ok:true});
      return json({job},201);
    }catch(error){return json({error:error?.message||"Could not queue Freebuff task."},error?.status||400);}
  }
  const freebuffJobMatch=url.pathname.match(/^\/api\/freebuff\/jobs\/([a-f0-9-]{36})$/i);
  if(freebuffJobMatch){
    const id=freebuffJobMatch[1];
    if(request.method==="GET"){
      const job=await getFreebuffJob(env,id);
      return job?json({job}):json({error:"Freebuff task not found."},404);
    }
    if(request.method==="DELETE"){
      try{return json({job:await cancelFreebuffJob(env,id)});}
      catch(error){return json({error:error?.message||"Could not cancel task."},error?.status||400);}
    }
    return json({error:"Method not allowed."},405);
  }
  if(request.method==="GET"&&url.pathname==="/api/integrations")return json(await integrationStatus(env));
  if(request.method==="POST"&&url.pathname==="/api/integrations"){
    const body=await request.json().catch(()=>null);
    const integration=String(body?.integration||"");
    try{
      const result=await saveIntegrationToken(env,integration,body?.token);
      await recordActivity(env,{kind:"integration",title:integration+" token saved",detail:"Encrypted in the vault. Run Test to verify access.",ok:true});
      return json(result);
    }catch(error){return json({error:error?.message||"Could not save integration."},400);}
  }
  if(request.method==="DELETE"&&url.pathname==="/api/integrations"){
    const integration=url.searchParams.get("integration")||"";
    try{const result=await deleteIntegrationToken(env,integration);await recordActivity(env,{kind:"integration",title:integration+" disconnected",detail:"",ok:true});return json(result);}
    catch(error){return json({error:error?.message||"Could not remove integration."},400);}
  }
  if(request.method==="POST"&&url.pathname==="/api/integrations/test"){
    const body=await request.json().catch(()=>null);
    try{const result=await testIntegration(env,String(body?.integration||""));await recordActivity(env,{kind:"integration",title:String(body?.integration||"integration")+" test passed",detail:"",ok:true});return json(result);}
    catch(error){return json({error:error?.message||"Integration test failed."},502);}
  }
  if(url.pathname.startsWith("/api/telegram/"))return handleTelegramRequest(request,env);
  if(url.pathname==="/mcp")return handleMcp(request,{
    getStatus:async()=>{
      const r=await handle(new Request(new URL("/api/providers",request.url),{headers:{authorization:"Bearer "+supplied}}),env);
      if(!r.ok)throw new Error("Could not read provider status.");
      return r.json();
    },
    runAgents:async({task,provider})=>{
      const r=await handle(new Request(new URL("/api/agents/run",request.url),{method:"POST",headers:{authorization:"Bearer "+supplied,"content-type":"application/json"},body:JSON.stringify({task,provider})}),env);
      const result=await r.json();
      if(!r.ok)throw new Error(result.error||"Agent run failed.");
      return result;
    },
    telegramStatus:async()=>telegramStatus(env),
    telegramListFiles:async({query,limit})=>listTelegramFiles(env,query||"",limit||50),
    telegramReadTextFile:async({id})=>readTelegramTextFile(env,id),
    analysisSubmitJob:async(args)=>{const file=await analysisStorage.getDataset(env,args.file_id);return createAnalysisJob(env,args,file);},
    analysisGetJob:async({job_id})=>{const job=await getAnalysisJob(env,job_id);if(!job)throw new Error("Analysis job was not found or has expired.");return job;},
    browserStatus:async()=>browserStatus(env),
    browserOpen:async(args)=>browserOpen(env,args),
    browserNavigate:async(args)=>browserNavigate(env,args),
    browserInspect:async()=>browserInspect(env),
    browserScreenshot:async()=>browserScreenshot(env),
    browserClickLink:async(args)=>browserClickLink(env,args),
    browserFill:async(args)=>browserFill(env,args),
    browserClose:async()=>browserClose(env),
    githubStatus:async()=>(await integrationStatus(env)).github,
    githubListRepositories:async(args)=>githubListRepositories(env,args),
    githubGetRepository:async(args)=>githubGetRepository(env,args),
    githubListRepositoryContents:async(args)=>githubListRepositoryContents(env,args),
    githubGetFileContents:async(args)=>githubGetFileContents(env,args),
    githubListPullRequests:async(args)=>githubListPullRequests(env,args),
    githubListIssues:async(args)=>githubListIssues(env,args),
    forge3dStatus:async()=>forge3dBridge.status(env),
    forge3dRunImprovement:async(args)=>forge3dBridge.runImprovement(env,args),
    notionStatus:async()=>(await integrationStatus(env)).notion,
    notionSearchPages:async(args)=>notionSearchPages(env,args),
    notionReadPage:async(args)=>notionReadPage(env,args),
    testProvider:async({provider})=>{
      const r=await handle(new Request(new URL("/api/providers/test",request.url),{method:"POST",headers:{authorization:"Bearer "+supplied,"content-type":"application/json"},body:JSON.stringify({provider})}),env);
      const result=await r.json();
      if(!r.ok)throw new Error(result.error||"Provider test failed.");
      return result;
    }
  });
  if(request.method==="POST"&&url.pathname==="/api/rotate-access-token"){
    const body=await request.json().catch(()=>null);
    try{await rotateAccessToken(body?.newToken,supplied,env);return json({rotated:true});}
    catch(e){return json({error:e?.message||"Token rotation failed."},400);}
  }
  if(request.method==="GET"&&url.pathname==="/api/providers"){
    const providers=await providerStatusList(env,PROVIDERS);
    return json({providers,agents:["Coordinator","Researcher","Coder","Reviewer","Verifier"],routing:["explicit","auto-fallback"]});
  }
  if(request.method==="GET"&&url.pathname==="/api/overview"){
    const [providers,jobs,integrations,telegram,lastTickRaw,freebuff]=await Promise.all([
      providerStatusList(env,PROVIDERS),getCronJobs(env),integrationStatus(env),telegramStatus(env),env.VAULT.get("system:cron:last_tick"),freebuffStatus(env)
    ]);
    const jobViews=jobs.map(job=>({...job,nextRunAt:job.enabled?cronNext(job.cron,new Date())?.toISOString()||null:null}));
    jobViews.sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
    const activity=await listActivity(env,jobs,12);
    return json({version:"1.16.0",providers,jobs:jobViews,budget:getSchedulerBudget(jobs),integrations,telegram,freebuff,activity,extras:await hubExtras.overviewExtras(env),scheduler:{lastTick:lastTickRaw?JSON.parse(lastTickRaw):null}});
  }
  if(request.method==="GET"&&url.pathname==="/api/activity"){
    const jobs=await getCronJobs(env);
    return json({activity:await listActivity(env,jobs,40)});
  }
  if(request.method==="POST"&&url.pathname==="/api/providers/test"){
    const body=await request.json().catch(()=>null);const provider=getProvider(String(body?.provider||""));
    if(!provider)return json({error:"Unsupported provider."},400);
    const start=Date.now();
    try{
      await callProvider(env,provider.id,[{role:"user",content:"Reply with exactly: OK"}],{test:true});
      const latencyMs=Date.now()-start;
      const lastTest=await recordProviderTest(env,provider.id,{ok:true,latencyMs,model:provider.defaultModel,label:provider.label});
      await recordActivity(env,{kind:"provider-test",title:provider.label+" test passed",detail:provider.defaultModel+" · "+latencyMs+" ms",ok:true});
      return json({ok:true,provider:provider.label,model:provider.defaultModel,latencyMs,lastTest});
    }
    catch(e){
      const plain=plainError(provider.label,e);
      const lastTest=await recordProviderTest(env,provider.id,{ok:false,model:provider.defaultModel,label:provider.label,error:e});
      await recordActivity(env,{kind:"provider-test",title:provider.label+" test failed",detail:plain.headline+" — "+plain.detail,ok:false});
      return json({error:plain.headline+": "+plain.detail,plain,lastTest},Number(e?.status)>=400&&Number(e?.status)<500?Number(e.status):502);
    }
  }
  if(request.method==="POST"&&url.pathname==="/api/credentials"){
    const body=await request.json().catch(()=>null);
    if(!body||!getCredentialProviders().some(p=>p.id===body.provider)||typeof body.apiKey!=="string"||body.apiKey.trim().length<8||body.apiKey.length>4096)return json({error:"Provide a supported provider and a valid API key."},400);
    return json(await hubWave2.setPrimaryKey(env,body.provider,body.apiKey));
  }
  if(request.method==="DELETE"&&url.pathname==="/api/credentials"){
    const provider=url.searchParams.get("provider");
    if(!getCredentialProviders().some(p=>p.id===provider))return json({error:"Unsupported provider."},400);
    return json(await hubWave2.removeAllKeys(env,provider));
  }
  if(request.method==="POST"&&url.pathname==="/api/forge3d/improve"){
    const len=Number(request.headers.get("content-length")||0);if(len>16000)return json({error:"Request too large."},413);
    const body=await request.json().catch(()=>null);
    try{return json(await forge3dBridge.runImprovement(env,body||{}));}
    catch(error){return json({error:String(error?.message||"Forge3D improvement failed.").slice(0,500)},error?.status||400);}
  }
  if(request.method==="POST"&&url.pathname==="/api/agents/run"){
    const len=Number(request.headers.get("content-length")||0);if(len>16000)return json({error:"Request too large."},413);
    const body=await request.json().catch(()=>null);const task=String(body?.task||"").trim();const provider=String(body?.provider||"workers-ai");
    if(!task||task.length>12000)return json({error:"Provide a task between 1 and 12,000 characters."},400);
    if(provider!=="auto"&&!getProvider(provider))return json({error:"Unsupported provider."},400);
    const system="You are a specialist agent in a coordinated AI workflow. Be factual, concise, state assumptions, distinguish evidence from inference, and never claim to have used tools or verified facts unless actually done."+await hubWave1.memoryPrompt(env);
    let roles=DEFAULT_AGENTS;
    try{const rawCfg=await env.VAULT.get("agents:config");if(rawCfg){const parsed=JSON.parse(rawCfg);if(Array.isArray(parsed.agents)&&parsed.agents.length)roles=parsed.agents;}}catch{}
    const outputs=[];
    for(const agent of roles){
      const notes=outputs.length?"\n\nPrior agent notes:\n"+outputs.map(x=>x.agent+" ("+x.provider+"): "+x.output).join("\n\n"):"";
      const toolNote=agent.tools&&agent.tools.length?" Tools configured for this role: "+agent.tools.join(", ")+". Only claim tool results you actually received in the notes.":"";
      const messages=[{role:"system",content:system+" Your role ("+agent.role+"): "+agent.instruction+toolNote},{role:"user",content:task+notes}];
      const stepProvider=agent.provider&&agent.provider!=="auto"&&getProvider(agent.provider)?agent.provider:provider;
      const executed=await hubWave1.callRouted(env,{provider:stepProvider,taskText:task,messages,fallback:true,kind:"agents:"+agent.role});
      outputs.push({agent:agent.role,provider:executed.provider,model:getDefaultModel(executed.provider),tools:agent.tools||[],attempts:executed.attempts,routerReason:executed.router.reason,output:executed.result});
    }
    const providersUsed=[...new Set(outputs.map(x=>x.provider))];
    return json({provider:provider==="auto"?"auto":provider,providersUsed,model:providersUsed.length===1?getDefaultModel(providersUsed[0]):"multiple free providers",outputs,note:"Five sequential specialist passes; Auto may use different configured providers for different passes. Fallback occurs only for rate-limit, network or server failures; it does not switch after authentication/validation errors. This is not independent-model consensus."});
  }
  return json({error:"Not found."},404);
}
async function callJobModel(env,provider,messages){
  const taskText=messages.filter(m=>m.role==="user").map(m=>m.content).join("\n").slice(0,2000);
  const executed=await hubWave1.callRouted(env,{provider,taskText,messages,fallback:true,kind:"job"});
  return {provider:executed.provider,result:executed.result,attempts:executed.attempts,router:executed.router};
}
const forge3dBridge = createForge3DBridge({
  readToken: readIntegrationToken,
  callModel: async (env,provider,messages)=>callJobModel(env,provider,messages)
});
const hubExtras = createHubExtras({
  json,
  createAnalysisJob,
  getAnalysisJob,
  getDatasetRecord: (env,fileId)=>analysisStorage.getDataset(env,fileId),
  recordActivity,
  PROVIDERS,
  getProvider,
  callProvider,
  recordProviderTest,
  plainError,
  getCronJobs,
  writeCronIndex,
  markCronIndexDirty,
  integrationStatus,
  sendTelegramText,
  findTelegramPrivateChats
});
const hubWave1 = createHubWave1({
  json,
  PROVIDERS,
  getProvider,
  getDefaultModel,
  callProvider,
  recordActivity,
  plainError,
  DEFAULT_AGENTS
});
hubWave2 = createHubWave2({
  json,
  PROVIDERS,
  getProvider,
  recordActivity,
  encryptValue,
  decryptValue,
  plainError
});
hubWave3 = createHubWave3({
  json,
  recordActivity,
  encryptValue,
  decryptValue,
  getProvider,
  createScheduledJob,
  listJobs: getCronJobsFast,
  getJob: async (env, id) => {
    const raw = await env.VAULT.get("cron:job:" + id);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  },
  runJob: runJobById,
  callModel: callJobModel,
  notifyTelegram: (env, text) => hubExtras.notify(env, text),
  integrationStatus,
  github: {
    listRepositories: githubListRepositories,
    listCommits: githubListCommits,
    listPullRequests: githubListPullRequests,
    listIssues: githubListIssues
  },
  notion: {
    searchPages: notionSearchPages,
    appendBlocks: notionAppendBlocks,
    createChildPage: notionCreateChildPage
  },
  listActivity,
  usageSummary: async env => summarizeUsage(await hubWave2.readUsage(env), PROVIDERS)
});
const hubWave4 = createHubWave4({
  json,
  recordActivity,
  listFiles: (env, query, limit) => listTelegramFiles(env, query, limit),
  getFileRecord: (env, id) => getTelegramFileRecord(env, id),
  downloadFile: (id, env) => downloadTelegramFile(id, env),
  uploadBytes: (env, input) => uploadTelegramBytes(env, input),
  getProviderKeys: (env, id) => hubWave2.getKeysForCall(env, id),
  getDefaultModel,
  callChat: async (env, messages) => {
    const executed = await hubWave1.callRouted(env, { provider: "auto", taskText: messages.at(-1)?.content || "", messages, fallback: true, kind: "voice", maxTokens: 300 });
    return executed.result;
  }
});
const hubWave5 = createHubWave5({
  json,
  recordActivity,
  uploadBytes: (env, input) => uploadTelegramBytes(env, input),
  getProviderKeys: (env, id) => hubWave2.getKeysForCall(env, id),
  getDefaultModel,
  callRouted: (env, opts) => hubWave1.callRouted(env, opts)
});
const hubWave6 = createHubWave6({
  json,
  recordActivity,
  notify: (env, text) => hubWave3.notify(env, text),
  callRouted: (env, opts) => hubWave1.callRouted(env, opts),
  uploadBytes: (env, input) => uploadTelegramBytes(env, input),
  guardedFetch: (url, options) => hubWave5.guardedFetch(url, options),
  listJobs: env => getCronJobsFast(env),
  listActivity,
  freebuff: {
    list: (env, limit) => listFreebuffJobs(env, limit),
    get: (env, id) => getFreebuffJob(env, id),
    create: (env, input) => createFreebuffJob(env, input),
    reorder: (env, orderedIds) => reorderFreebuffJobs(env, orderedIds),
    setPriority: (env, id, priority) => setFreebuffPriority(env, id, priority)
  },
  notion: {
    searchPages: notionSearchPages,
    appendBlocks: notionAppendBlocks,
    createChildPage: notionCreateChildPage
  }
});
async function executeReadOnlyIntegrationTool(env,name,args){
  switch(name){
    case "github_list_repositories":return githubListRepositories(env,args);
    case "github_get_repository":return githubGetRepository(env,args);
    case "github_list_repository_contents":return githubListRepositoryContents(env,args);
    case "github_get_file_contents":return githubGetFileContents(env,args);
    case "github_list_pull_requests":return githubListPullRequests(env,args);
    case "github_list_issues":return githubListIssues(env,args);
    case "notion_search_pages":return notionSearchPages(env,args);
    case "notion_read_page":return notionReadPage(env,args);
    default:throw new Error("Tool is not in the read-only allowlist.");
  }
}
async function runToolEnabledJob(env,job){
  const status=await integrationStatus(env);
  const available=[];
  if(status.github.configured)available.push("github_list_repositories(limit?)","github_get_repository(owner,repo)","github_list_repository_contents(owner,repo,path?,ref?)","github_get_file_contents(owner,repo,path,ref?)","github_list_pull_requests(owner,repo,state?,limit?)","github_list_issues(owner,repo,state?,limit?)");
  if(status.notion.configured)available.push("notion_search_pages(query?,limit?)","notion_read_page(page_id)");
  return runReadOnlyIntegrationAgent({
    job,
    availableTools:available,
    callModel:messages=>callJobModel(env,job.provider,messages),
    executeTool:(name,args)=>executeReadOnlyIntegrationTool(env,name,args)
  });
}

async function createScheduledJob(env,body){
  const name=String(body?.name||"").trim(),prompt=String(body?.prompt||"").trim(),cron=String(body?.cron||"").trim(),provider=String(body?.provider||"workers-ai");
  const fail=(message,status=400,budget)=>{const e=new Error(message);e.status=status;e.budget=budget;throw e;};
  if(!name||name.length>80||!prompt||prompt.length>12000)fail("Provide a name (1–80 characters) and prompt (1–12,000 characters).");
  if(provider!=="auto"&&!getProvider(provider))fail("Unsupported provider.");
  try{parseCron(cron);}catch(e){fail(e.message);}
  const currentJobs=await getCronJobsFast(env);
  if(currentJobs.length>=25)fail("Job cap reached: the hub allows up to 25 scheduled jobs so free-tier limits stay safe. Delete or merge a job first.",409,getSchedulerBudget(currentJobs));
  const id=crypto.randomUUID(),now=new Date().toISOString();
  const job={id,name,prompt,cron,provider,useIntegrations:body?.useIntegrations===true,enabled:true,createdAt:now,updatedAt:now,lastRunAt:null,lastStatus:null};
  const candidate=[...currentJobs,job];
  const budget=getSchedulerBudget(candidate);
  if(budget.exceeded)fail(schedulerBudgetError(budget),409,budget);
  await markCronIndexDirty(env);
  await env.VAULT.put("cron:job:"+id,JSON.stringify(job));
  await writeCronIndex(env,candidate);
  await recordActivity(env,{kind:"job",title:"Scheduled job created: "+name,detail:cron+" UTC · "+provider,ok:true});
  return job;
}
async function runJobById(env,jobId,trigger,extraInput){
  const raw=await env.VAULT.get("cron:job:"+jobId);
  if(!raw){const e=new Error("Scheduled job not found.");e.status=404;throw e;}
  return executeCronJob(env,JSON.parse(raw),trigger||"manual",extraInput||null);
}
async function executeCronJob(env,job,trigger="scheduled",extraInput=null){
  const startedAt=new Date().toISOString();
  try{
    const memory=await hubWave1.memoryPrompt(env);
    const inputNote=extraInput?"\n\nInput from the previous step / trigger:\n"+String(extraInput).slice(0,6000):"";
    const executed=job.useIntegrations
      ? await runToolEnabledJob(env,{...job,prompt:job.prompt+inputNote+memory})
      : await callJobModel(env,job.provider,[{role:"system",content:"You are a scheduled AI agent. Be factual, concise, state assumptions, distinguish evidence from inference, and never claim to have used tools or verified facts unless actually done. You cannot browse the web, use external connectors, change accounts, make purchases, or perform actions. Return a useful result for the task."+memory},{role:"user",content:job.prompt+inputNote}]);
    const record={id:crypto.randomUUID(),jobId:job.id,trigger,startedAt,finishedAt:new Date().toISOString(),ok:true,provider:executed.provider,providersUsed:executed.providersUsed||[executed.provider],toolsUsed:executed.toolsUsed||[],model:getDefaultModel(executed.provider),output:String(executed.result).slice(0,12000)};
    await env.VAULT.put("cron:history:"+job.id+":"+Date.now()+":"+record.id,JSON.stringify(record),{expirationTtl:2592000});
    job.lastRunAt=record.finishedAt;job.lastStatus="success";job.updatedAt=record.finishedAt;
    await env.VAULT.put("cron:job:"+job.id,JSON.stringify(job));
    await notifyAll(env,"Scheduled job finished: "+job.name);
    if(hubWave3)await hubWave3.onJobFinished(env,job,record,trigger);
    return {ok:true,record};
  }catch(e){
    const message=String(e?.message||"Scheduled job failed.").replace(/(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,})/g,"[redacted]").slice(0,300);
    const record={id:crypto.randomUUID(),jobId:job.id,trigger,startedAt,finishedAt:new Date().toISOString(),ok:false,error:message};
    await env.VAULT.put("cron:history:"+job.id+":"+Date.now()+":"+record.id,JSON.stringify(record),{expirationTtl:2592000});
    job.lastRunAt=record.finishedAt;job.lastStatus="failed";job.updatedAt=record.finishedAt;
    await env.VAULT.put("cron:job:"+job.id,JSON.stringify(job));
    await notifyAll(env,"Scheduled job failed: "+job.name+" — "+message);
    return {ok:false,record};
  }
}
export class ScheduledJobWorkflow extends WorkflowEntrypoint {
  async run(event,step){
    return step.do("execute scheduled AI job",{
      retries:{limit:3,delay:"30 seconds",backoff:"exponential"},
      timeout:"3 minutes"
    },async()=>{
      const raw=await this.env.VAULT.get("cron:job:"+event.payload.jobId);
      if(!raw)return {ok:true,skipped:true,reason:"Job was deleted before execution."};
      const job=JSON.parse(raw);
      if(!job.enabled)return {ok:true,skipped:true,reason:"Job was paused before execution."};
      const result=await executeCronJob(this.env,job,"scheduled");
      if(!result.ok)throw new Error(result.record?.error||"Scheduled job failed.");
      return {ok:true,record:result.record};
    });
  }
}
async function getCronJobsFast(env){
  // KV list() lags writes, so a job created seconds ago can be missing
  // from getCronJobs. The single-key cron index is written on every
  // create/delete, so merge index ids (fetched by key) with the list.
  const [listed, index] = await Promise.all([getCronJobs(env), getCronIndex(env)]);
  const byId = new Map(listed.map(job => [job.id, job]));
  for (const entry of index) {
    if (byId.has(entry.id)) continue;
    const raw = await env.VAULT.get("cron:job:" + entry.id);
    if (raw) { try { byId.set(entry.id, JSON.parse(raw)); } catch {} }
  }
  return [...byId.values()];
}
async function getCronJobs(env){
  const listed=await env.VAULT.list({prefix:"cron:job:",limit:100});
  const jobs=[];
  for(const item of listed.keys){
    const raw=await env.VAULT.get(item.name);if(!raw)continue;
    try{jobs.push(JSON.parse(raw));}catch{}
  }
  return jobs;
}
function cronIndexEntries(jobs){
  return jobs.map(job=>({id:job.id,cron:job.cron,enabled:job.enabled===true}));
}
async function markCronIndexDirty(env){
  await env.VAULT.put("cron:jobs:index_dirty","1",{expirationTtl:1800});
}
async function writeCronIndex(env,jobs){
  await env.VAULT.put("cron:jobs:index",JSON.stringify({updatedAt:Date.now(),jobs:cronIndexEntries(jobs)}),{expirationTtl:900});
  const dirty=await env.VAULT.get("cron:jobs:index_dirty");
  if(dirty)await env.VAULT.delete("cron:jobs:index_dirty");
}
async function getCronIndex(env){
  const [dirty,raw]=await Promise.all([
    env.VAULT.get("cron:jobs:index_dirty"),
    env.VAULT.get("cron:jobs:index")
  ]);
  if(!dirty&&raw){
    try{const cached=JSON.parse(raw);if(Array.isArray(cached.jobs))return cached.jobs;}catch{}
  }
  const jobs=await getCronJobs(env);
  const index=cronIndexEntries(jobs);
  await env.VAULT.put("cron:jobs:index",JSON.stringify({updatedAt:Date.now(),jobs:index}),{expirationTtl:600});
  if(dirty)await env.VAULT.delete("cron:jobs:index_dirty");
  return index;
}
function getWorkflowStepBudget(jobs){
  const validEnabled=jobs.filter(job=>{
    if(!job?.enabled)return false;
    try{parseCron(job.cron);return true;}catch{return false;}
  });
  const estimatedDailySteps=estimateWorkflowStepsPerDay(validEnabled);
  return {
    limit:WORKFLOW_DAILY_STEP_BUDGET,
    estimatedDailySteps,
    remaining:Math.max(0,WORKFLOW_DAILY_STEP_BUDGET-estimatedDailySteps),
    exceeded:estimatedDailySteps>WORKFLOW_DAILY_STEP_BUDGET
  };
}
function getKvRunBudget(jobs){
  const validEnabled=jobs.filter(job=>{
    if(!job?.enabled)return false;
    try{parseCron(job.cron);return true;}catch{return false;}
  });
  const estimatedDailyRuns=estimateWorkflowStepsPerDay(validEnabled);
  return {
    limit:KV_SAFE_DAILY_SCHEDULED_RUNS,
    estimatedDailyRuns,
    remaining:Math.max(0,KV_SAFE_DAILY_SCHEDULED_RUNS-estimatedDailyRuns),
    exceeded:estimatedDailyRuns>KV_SAFE_DAILY_SCHEDULED_RUNS
  };
}
function getSchedulerBudget(jobs){
  const workflow=getWorkflowStepBudget(jobs);
  const kv=getKvRunBudget(jobs);
  const jobCap={count:jobs.length,limit:25,remaining:Math.max(0,25-jobs.length),exceeded:jobs.length>25};
  return {workflow,kv,jobCap,exceeded:workflow.exceeded||kv.exceeded};
}
function schedulerBudgetError(budget){
  if(budget.kv.exceeded){
    return "These schedules could run up to "+budget.kv.estimatedDailyRuns+" times per day, exceeding the Hub's free-tier safety cap of "+budget.kv.limit+" scheduled runs/day. The cap reserves KV write capacity for retries, heartbeats, index refreshes, and other Hub data. Reduce job frequency or pause another job.";
  }
  return "These schedules could use up to "+budget.workflow.estimatedDailySteps+" Workflow steps per day, exceeding the Hub safety budget of "+budget.workflow.limit+". Reduce job frequency or pause another job. Cloudflare Workers Free includes 3,000 Workflow steps per day.";
}
async function runDueCronJobs(controller,env,ctx,previousScheduledTime){
  const workflow=ctx?.exports?.ScheduledJobWorkflow;
  if(!workflow)throw new Error("ScheduledJobWorkflow is not registered in Worker exports. Deploy the Workflow export before enabling scheduled jobs.");
  const jobs=await getCronIndex(env);
  const budget=getSchedulerBudget(jobs);
  if(budget.exceeded){
    const message=schedulerBudgetError(budget);
    const existingErrorRaw=await env.VAULT.get("system:cron:last_error");
    let existingError=null;try{existingError=existingErrorRaw?JSON.parse(existingErrorRaw):null;}catch{}
    if(existingError?.message!==message)await env.VAULT.put("system:cron:last_error",JSON.stringify({at:Date.now(),message}),{expirationTtl:604800});
    throw new Error(message);
  }
  const nowMs=Number(controller.scheduledTime||Date.now());
  const currentMinute=Math.floor(nowMs/60000)*60000;
  const previous=Number(previousScheduledTime||0);
  const firstMinute=previous?Math.max(previous+60000,currentMinute-4*60000):currentMinute;
  for(const job of jobs){
    try{if(!job.enabled)continue;parseCron(job.cron);}catch{continue;}
    for(let slot=firstMinute;slot<=currentMinute;slot+=60000){
      const scheduledAt=new Date(slot);
      if(!cronMatches(job.cron,scheduledAt))continue;
      const instanceId="job-"+job.id+"-"+scheduledAt.toISOString().slice(0,16).replace(/[-:T]/g,"");
      try{
        await workflow.create({id:instanceId,params:{jobId:job.id,scheduledTime:scheduledAt.toISOString()}});
      }catch(error){
        try{await workflow.get(instanceId);}catch{throw error;}
      }
    }
  }
}
async function recordCronTick(controller,env){
  const tick={cron:String(controller.cron||""),scheduledTime:Number(controller.scheduledTime||Date.now()),executedAt:Date.now(),version:"1.16.0"};
  if(new Date(tick.scheduledTime).getUTCMinutes()%10!==0)return;
  await env.VAULT.put("system:cron:last_tick",JSON.stringify(tick),{expirationTtl:604800});
  const lastError=await env.VAULT.get("system:cron:last_error");
  if(lastError)await env.VAULT.delete("system:cron:last_error");
}
export default {
  async fetch(request,env,ctx){try{const response=await handle(request,env,ctx);try{const auditUrl=new URL(request.url);if(request.method!=="GET"&&(auditUrl.pathname.startsWith("/api/")||auditUrl.pathname==="/mcp")&&!auditUrl.pathname.startsWith("/api/freebuff/runner/")&&!auditUrl.pathname.startsWith("/api/analysis/runner/")){const auditWrite=hubWave6.audit(env,{method:request.method,path:auditUrl.pathname,status:response.status});if(ctx&&ctx.waitUntil)ctx.waitUntil(auditWrite);else await auditWrite;}}catch{}return response;}catch(e){return json({error:e?.message||"Request failed."},502);}},
  async scheduled(controller,env,ctx){const previousRaw=await env.VAULT.get("system:cron:last_tick");const previous=previousRaw?JSON.parse(previousRaw).scheduledTime:null;try{await runDueCronJobs(controller,env,ctx,previous);await hubWave3.tick(env,Number(controller.scheduledTime||Date.now()));await hubWave6.tick(env,Number(controller.scheduledTime||Date.now()));await recordCronTick(controller,env);if(new Date(controller.scheduledTime||Date.now()).getUTCMinutes()===7&&ctx&&ctx.waitUntil)ctx.waitUntil(hubExtras.runProviderHealth(env).catch(()=>{}));}catch(error){const message=String(error?.message||"Cron scheduler failed.").slice(0,300);try{const raw=await env.VAULT.get("system:cron:last_error");let existing=null;try{existing=raw?JSON.parse(raw):null;}catch{}if(existing?.message!==message)await env.VAULT.put("system:cron:last_error",JSON.stringify({at:Date.now(),message}),{expirationTtl:604800});}catch{}throw error;}}
};
