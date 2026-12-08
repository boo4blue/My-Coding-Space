import { WorkflowEntrypoint } from "cloudflare:workers";
import { browserStatus, browserOpen, browserNavigate, browserInspect, browserScreenshot, browserClickLink, browserFill, browserClose } from "./browser-automation.mjs";
import { saveIntegrationToken, deleteIntegrationToken, integrationStatus, testIntegration, readIntegrationToken, githubListRepositories, githubGetRepository, githubListRepositoryContents, githubGetFileContents, githubListPullRequests, githubListIssues, notionSearchPages, notionReadPage } from "./integrations.mjs";
import { createForge3DBridge } from "./forge3d-bridge.mjs";
import { runReadOnlyIntegrationAgent } from "./read-only-agent.mjs";
import { handleMcp } from "./mcp-handler.mjs";
import { telegramSetupHtml, handleTelegramRequest, telegramStatus, listTelegramFiles, readTelegramTextFile, getTelegramFileRecord, downloadTelegramFile } from "./telegram-storage.mjs";
import { verifyGitHubRunnerToken } from "./analysis-runner.mjs";
import { createAnalysisJob, getAnalysisJob, claimNextAnalysisJob, getAnalysisJobForRunner, completeAnalysisJob, failAnalysisJob } from "./analysis-jobs.mjs";
import { createAnalysisStorageAdapter } from "./analysis-storage.mjs";
import { authorizeToken, rotateAccessToken, redeemOneTimeLink } from "./auth.mjs";
import { PROVIDERS, getProvider, getCredentialProviders, getDefaultModel } from "./provider-registry.mjs";
import { getProviderOrder, runWithFallback } from "./provider-routing.mjs";
import { parseCron, cronMatches, cronNext, estimateWorkflowStepsPerDay } from "./cron-utils.mjs";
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


const headers = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
};

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Private AI Agent Hub</title>
<style>
:root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;background:#090d17;color:#e8edf7}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(900px 500px at 80% -10%,#20325c66,transparent),#090d17}
main{max-width:980px;margin:auto;padding:34px 20px 70px}.top{display:flex;justify-content:space-between;gap:20px;align-items:center;margin-bottom:30px}.eyebrow{color:#90a8d9;font-size:12px;letter-spacing:.16em;text-transform:uppercase}.title{font-size:clamp(27px,5vw,42px);letter-spacing:-.04em;margin:8px 0}.muted{color:#9aa8bf;line-height:1.6}.pill{border:1px solid #2c3b58;border-radius:99px;padding:8px 12px;color:#a8c2ff;font-size:12px}
.panel{background:#111a2a;border:1px solid #26344d;border-radius:18px;padding:22px;margin:16px 0;box-shadow:0 14px 40px #0003}
h2{font-size:18px;margin:0 0 8px}h3{font-size:14px;margin:0 0 8px;color:#cdd9ef}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px}.provider{background:#0c1422;border:1px solid #26344d;border-radius:13px;padding:14px}.status{font-size:12px;color:#9aa8bf}.ok{color:#7ee0b2}.off{color:#f0c47a}
label{display:block;font-size:12px;color:#aab8cf;margin:14px 0 6px}input,select,textarea{width:100%;background:#09111f;border:1px solid #34445f;border-radius:10px;color:#f4f7ff;padding:12px;font:inherit;outline:none}textarea{min-height:120px;resize:vertical}input:focus,textarea:focus,select:focus{border-color:#7fa4ff}.secret-input{-webkit-text-security:disc;user-select:text!important;-webkit-user-select:text!important;-webkit-touch-callout:default}.secret-input.revealed{-webkit-text-security:none}
button{border:0;border-radius:10px;padding:11px 16px;background:#8fb0ff;color:#0b1220;font-weight:700;cursor:pointer;margin-top:12px}button.secondary{background:#263650;color:#dbe6fa}button.danger{background:#47252d;color:#ffdce2}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.hidden{display:none!important}.message{font-size:13px;white-space:pre-wrap;color:#a9bad4;margin-top:10px}.output{white-space:pre-wrap;overflow-wrap:anywhere;background:#08101c;border:1px solid #26344d;border-radius:12px;padding:14px;line-height:1.55;font-size:13px;max-height:560px;overflow:auto}.small{font-size:12px}.notice{border-left:3px solid #8fb0ff;padding:10px 13px;background:#0c1729;color:#bac9e4;border-radius:6px;font-size:13px;line-height:1.55}.agent{border-top:1px solid #26344d;padding:14px 0}.agent:first-child{border-top:0}.agent pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 ui-monospace,monospace;color:#d8e4f7}
@media(max-width:600px){main{padding:24px 14px}.panel{padding:17px}.top{align-items:flex-start;flex-direction:column}}
</style></head><body><main>
<div class="top"><div><div class="eyebrow">Private workspace · server-side secrets</div><div class="title">AI Agent Hub</div><div class="muted">A private control panel for your AI providers and specialist agents.</div></div><div class="pill">Encrypted credential vault</div></div>
<section id="login" class="panel"><h2>Unlock your workspace</h2><p class="muted">Enter the private access token generated for this deployment. It stays in this browser's local storage.</p><label for="token">Workspace access token</label><input id="token" type="password" autocomplete="off" placeholder="Paste your workspace token"><div class="row"><button id="unlock">Unlock workspace</button></div><div id="loginMsg" class="message"></div></section>
<div id="app" class="hidden">
<section class="panel"><h2>Telegram Cloud Vault</h2><p class="muted small">Connect one private Telegram storage channel for AI Agent Hub and Onion Browser.</p><a class="pill" href="/telegram-setup" style="display:inline-block;text-decoration:none">Open Telegram storage setup</a></section>
<section class="panel"><h2>Workspace access</h2><p class="muted small">Generate a new private token to invalidate the previous one. The browser creates it locally; the server stores only its SHA-256 hash. Copy it into the AI Agent Hub Connector's authentication settings.</p><div class="row"><button id="rotateToken" class="secondary">Generate new connector token</button><button id="copyConnectorToken" class="secondary" disabled>Copy connector token</button></div><input id="tokenFallback" class="hidden" type="password" readonly autocomplete="off" aria-label="New connector token"><div id="tokenMsg" class="message"></div></section>

<section class="panel"><div class="row" style="justify-content:space-between"><div><h2>Provider connections</h2><div class="muted small">Keys are encrypted before storage and never returned by the API.</div></div><button id="refresh" class="secondary">Refresh status</button></div><div id="providers" class="grid" style="margin-top:16px"></div></section>
<section class="panel"><h2>Connect an API key</h2><p class="muted small">Paste a provider key directly into this page. It is sent over HTTPS, encrypted on the server, and the input is cleared after saving. The assistant does not receive the key.</p>
<label for="provider">Provider</label><select id="provider"></select><a id="keyPortal" class="small" href="#" target="_blank" rel="noopener noreferrer">Open provider key console</a>
<label for="apiKey">API key</label><input id="apiKey" class="secret-input" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Paste key here"><div class="row"><button id="pasteKey" class="secondary">Paste into field</button><button id="toggleApiKey" class="secondary" aria-pressed="false">Show key</button><button id="saveKey">Encrypt and save key</button><button id="importClipboard" class="secondary">Save copied key directly</button><button id="removeKey" class="danger">Remove selected key</button><button id="testProvider" class="secondary">Test selected provider</button></div><div id="keyMsg" class="message"></div></section>
<section class="panel"><h2>Connect GitHub and Notion</h2><p class="muted small">Optional, free read-only connections for agent research. Tokens are encrypted in the private vault and never returned to ChatGPT. Paste them here, not into chat.</p>
<div class="grid">
<div class="provider"><h3>GitHub</h3><div class="status">Create a fine-grained token with read-only Metadata, Contents, Issues, and Pull requests access.</div><a class="small" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Create GitHub token</a><label for="githubToken">GitHub token</label><input id="githubToken" type="password" autocomplete="off" placeholder="Paste GitHub token"><div class="row"><button id="saveGithub">Encrypt and save</button><button id="testGithub" class="secondary">Test</button><button id="removeGithub" class="danger">Remove</button></div><div id="githubStatus" class="message">Not connected</div></div>
<div class="provider"><h3>Notion</h3><div class="status">Create an internal integration with Read content capability, then share the pages you want it to access.</div><a class="small" href="https://www.notion.so/profile/integrations" target="_blank" rel="noopener noreferrer">Create Notion integration</a><label for="notionToken">Notion integration token</label><input id="notionToken" type="password" autocomplete="off" placeholder="Paste Notion token"><div class="row"><button id="saveNotion">Encrypt and save</button><button id="testNotion" class="secondary">Test</button><button id="removeNotion" class="danger">Remove</button></div><div id="notionStatus" class="message">Not connected</div></div>
</div><div class="muted small">These connections are read-only. Creating or editing GitHub and Notion content is not enabled by these tools.</div></section>
<section class="panel"><h2>Forge3D model improvement bridge</h2><p class="muted small">Connect a separate fine-grained GitHub token restricted to <b>boo4blue/Forge3D</b>. Grant Metadata read-only, Contents read/write, and Pull requests read/write. Do not grant Actions, Administration, or access to other repositories. The token is encrypted in this Hub's private vault.</p><a class="small" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Create Forge3D fine-grained token</a><label for="forge3dToken">Forge3D repository token</label><input id="forge3dToken" type="password" autocomplete="off" placeholder="Paste the repo-limited token"><div class="row"><button id="saveForge3d">Encrypt and save</button><button id="testForge3d" class="secondary">Test repository access</button><button id="removeForge3d" class="danger">Remove</button></div><div id="forge3dStatus" class="message">Not connected</div><label for="forge3dTask">Model improvement task</label><textarea id="forge3dTask" maxlength="3000" placeholder="Describe the model improvement, what must be preserved, and how success should look..."></textarea><label for="forge3dPaths">Source/test paths (comma-separated)</label><input id="forge3dPaths" value="src/silly-cartoon.ts" placeholder="src/silly-cartoon.ts, tests/astra-asset.test.mjs"><label for="forge3dBase">Target branch</label><select id="forge3dBase"><option value="feature/silly-cartoon-character" selected>Current cartoon-character branch</option><option value="main">main</option></select><label for="forge3dProvider">Free AI provider</label><select id="forge3dProvider"><option value="workers-ai">Cloudflare Workers AI</option><option value="auto">Auto · configured free providers</option><option value="gemini">Gemini</option><option value="groq">Groq</option><option value="cohere">Cohere</option><option value="sambanova">SambaNova</option><option value="nvidia">NVIDIA NIM</option><option value="openrouter">OpenRouter free models</option></select><div class="row"><button id="runForge3d">Run five-agent model improvement</button></div><div id="forge3dRunMsg" class="message"></div><p class="muted small">Each run reads the selected files, performs five sequential specialist passes, and opens a draft pull request on a new branch. The Hub does not merge, deploy, or claim tests passed; GitHub Actions must verify the proposed code.</p></section>
<section class="panel"><h2>Run specialist agents</h2><p class="muted small">Choose Cloudflare Workers AI (no separate provider key) or a connected provider. Five role passes run sequentially on the selected model.</p>
<label for="modelProvider">AI provider</label><select id="modelProvider"></select><div class="muted small">Auto uses configured providers and switches only after rate-limit, network or server errors. It never switches to a paid model.</div>
<label for="task">Task</label><textarea id="task" maxlength="12000" placeholder="Describe what you want the agents to work on..."></textarea><button id="run">Run five agents</button><div id="runMsg" class="message"></div><div id="results"></div></section>
<section class="panel"><h2>Scheduled AI jobs</h2><p class="muted small">Create private scheduled agents. They use AI inference; optionally enable read-only GitHub and Notion lookups. A conservative upper-bound estimate caps schedules at 40 runs/day to protect KV writes, with a separate 2,700 Workflow-step/day ceiling. Day/month restrictions are ignored when estimating. No external writes, form submissions or account changes.</p><label for="jobName">Job name</label><input id="jobName" maxlength="80" placeholder="e.g. Weekly idea review"><label for="jobCron">Cron expression (UTC)</label><input id="jobCron" maxlength="100" value="0 9 * * 1" placeholder="minute hour day month weekday"><div class="muted small">Examples: 0 9 * * 1 = Mondays at 09:00 UTC · */30 * * * * = every 30 minutes</div><label for="jobProvider">AI provider</label><select id="jobProvider"></select><label for="jobPrompt">Task prompt</label><textarea id="jobPrompt" maxlength="12000" placeholder="Describe the recurring analysis or output you want..."></textarea><label for="jobUseIntegrations"><input id="jobUseIntegrations" type="checkbox" style="width:auto;vertical-align:middle"> Allow read-only GitHub and Notion lookups for this job</label><div class="muted small">Only enabled integrations are available. Retrieved content is treated as untrusted data. This option never permits writes.</div><div class="row"><button id="createJob">Create scheduled job</button><button id="reloadJobs" class="secondary">Refresh jobs</button></div><div id="jobMsg" class="message"></div><div id="jobs"></div></section><div class="row" style="justify-content:space-between"><span class="muted small">Do not submit highly sensitive data unless the provider's terms permit it.</span><button id="lock" class="secondary">Lock workspace</button></div>
</div></main>
<script>
const $=id=>document.getElementById(id);
const providerCatalog=${JSON.stringify(PROVIDERS)};
const recoveryMatch=location.hash.match(/^#access=([A-Za-z0-9_-]+)$/);if(recoveryMatch){localStorage.setItem("agent_hub_token",recoveryMatch[1]);history.replaceState(null,"",location.pathname+location.search);}
let token=localStorage.getItem("agent_hub_token")||"";
let connectorToken="";
const keyProviderOptions=providerCatalog.filter(p=>p.requiresKey);
for(const p of keyProviderOptions){$("provider").add(new Option(p.label,p.id));}
$("modelProvider").add(new Option("Auto · all configured free providers","auto"));
for(const p of providerCatalog){$("modelProvider").add(new Option(p.label+" · "+p.defaultModel,p.id));}
for(const p of providerCatalog){$("jobProvider").add(new Option(p.label+" · "+p.defaultModel,p.id));}
async function loadJobs(){
 try{
  const d=await api("/api/cron/jobs");$("jobs").replaceChildren();
  const budget=document.createElement("div");budget.className="status";budget.textContent="Conservative upper bound: "+d.budget.kv.estimatedDailyRuns+"/"+d.budget.kv.limit+" scheduled runs/day · Workflow "+d.budget.workflow.estimatedDailySteps+"/"+d.budget.workflow.limit+" steps/day";$("jobs").append(budget);
  if(!d.jobs.length){const empty=document.createElement("div");empty.className="status";empty.textContent="No scheduled jobs yet."; $("jobs").append(empty);return;}
  for(const job of d.jobs){
   const card=document.createElement("div");card.className="agent";
   const h=document.createElement("h3");h.textContent=job.name+" · "+(job.enabled?"Enabled":"Paused");
   const meta=document.createElement("div");meta.className="status";meta.textContent=job.cron+" UTC · "+job.provider+(job.useIntegrations?" · Read-only GitHub/Notion enabled":" · Inference only")+" · Next: "+(job.nextRunAt||"not scheduled")+" · Last: "+(job.lastRunAt||"never");
   const prompt=document.createElement("div");prompt.className="status";prompt.style.marginTop="6px";prompt.textContent=job.prompt;
   const controls=document.createElement("div");controls.className="row";
   const toggle=document.createElement("button");toggle.className="secondary";toggle.textContent=job.enabled?"Pause":"Resume";toggle.onclick=async()=>{try{await api("/api/cron/jobs/"+job.id,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({enabled:!job.enabled})});await loadJobs();}catch(e){$("jobMsg").textContent=e.message;}};
   const runNow=document.createElement("button");runNow.className="secondary";runNow.textContent="Run now";runNow.onclick=async()=>{runNow.disabled=true;try{const r=await api("/api/cron/jobs/"+job.id+"/run",{method:"POST"});$("jobMsg").textContent=r.ok?"Run completed. Open history to view output.":"Run failed: "+(r.record?.error||"Unknown error");}catch(e){$("jobMsg").textContent=e.message;}finally{runNow.disabled=false;await loadJobs();}};
   const history=document.createElement("button");history.className="secondary";history.textContent="History";history.onclick=async()=>{try{const d=await api("/api/cron/jobs/"+job.id+"/history");const lines=d.history.map(x=>(x.finishedAt||x.startedAt)+" · "+(x.ok?"Success"+(x.toolsUsed?.length?" · Tools: "+x.toolsUsed.join(", "):"")+" · "+(x.output||"").slice(0,1200):"Failed · "+x.error));$("jobMsg").textContent=lines.join("\\n\\n")||"No execution history yet.";}catch(e){$("jobMsg").textContent=e.message;}};
   const del=document.createElement("button");del.className="danger";del.textContent="Delete";del.onclick=async()=>{if(!confirm("Delete this scheduled job and its configuration?"))return;await api("/api/cron/jobs/"+job.id,{method:"DELETE"});await loadJobs();};
   controls.append(toggle,runNow,history,del);card.append(h,meta,prompt,controls);$("jobs").append(card);
  }
 }catch(e){$("jobMsg").textContent=e.message;}
}
$("createJob").onclick=async()=>{const body={name:$("jobName").value.trim(),cron:$("jobCron").value.trim(),provider:$("jobProvider").value,prompt:$("jobPrompt").value.trim(),useIntegrations:$("jobUseIntegrations").checked};try{await api("/api/cron/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});$("jobMsg").textContent="Scheduled job created.";$("jobName").value="";$("jobPrompt").value="";$("jobUseIntegrations").checked=false;await loadJobs();}catch(e){$("jobMsg").textContent=e.message;}};
$("reloadJobs").onclick=loadJobs;
function updateKeyPortal(){const p=keyProviderOptions.find(x=>x.id===$("provider").value);$("keyPortal").href=p?.keyUrl||"#";$("keyPortal").textContent=p?"Create/manage "+p.label+" API key":"Provider key console";}
$("provider").addEventListener("change",updateKeyPortal);updateKeyPortal();
function auth(){return {"Authorization":"Bearer "+token}}
async function api(path,options={}){const r=await fetch(path,{...options,headers:{...auth(),...(options.headers||{})}});const d=await r.json().catch(()=>({error:"Invalid server response"}));if(!r.ok)throw new Error(d.error||"Request failed");return d}
async function loadIntegrations(){
 const d=await api("/api/integrations");
 $("githubStatus").textContent=d.github.configured?"Connected · token encrypted":"Not connected";
 $("notionStatus").textContent=d.notion.configured?"Connected · token encrypted":"Not connected";
 $("forge3dStatus").textContent=d.forge3d.configured?"Connected · separate token encrypted":"Not connected";
}
async function saveIntegration(id){
 const input=$(id+"Token"),status=$(id+"Status"),value=input.value.trim();
 if(!value){status.textContent="Paste a token first.";return;}
 try{
  await api("/api/integrations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({integration:id,token:value})});
  input.value="";
  status.textContent="Saved encrypted. Run Test to verify access.";
  await loadIntegrations();
 }catch(e){status.textContent=e.message;}
}
async function testIntegration(id){
 const status=$(id+"Status");
 try{
  const result=await api("/api/integrations/test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({integration:id})});
  status.textContent=id==="github"?"Connected · "+(result.account||"GitHub account verified"):id==="forge3d"?"Connected · "+result.repository+" access verified; write permission is checked when opening a draft PR":"Connected · "+(result.workspace||result.name||"Notion integration verified");
 }catch(e){status.textContent=e.message;}
}
async function removeIntegration(id){
 if(!confirm("Remove the saved "+id+" token?"))return;
 try{await api("/api/integrations?integration="+encodeURIComponent(id),{method:"DELETE"});$(id+"Token").value="";await loadIntegrations();}catch(e){$(id+"Status").textContent=e.message;}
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
 button.disabled=true;button.textContent="Running five specialist agents…";$("forge3dRunMsg").textContent="Reading selected Forge3D files and preparing a reviewed draft…";
 try{const result=await api("/api/forge3d/improve",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({task,paths,base,provider})});$("forge3dRunMsg").textContent="Draft PR #"+result.pullRequest+" opened · "+result.url+" · Build/tests still pending.";}catch(error){$("forge3dRunMsg").textContent=error.message;}finally{button.disabled=false;button.textContent="Run five-agent model improvement";}
};
function showApp(){ $("login").classList.add("hidden");$("app").classList.remove("hidden"); }
function lock(){token="";localStorage.removeItem("agent_hub_token");$("app").classList.add("hidden");$("login").classList.remove("hidden");$("token").value="";}
async function refresh(){try{const d=await api("/api/providers");$("providers").replaceChildren();for(const p of d.providers){const el=document.createElement("div");el.className="provider";const name=document.createElement("h3");name.textContent=p.label;const state=document.createElement("div");state.className="status "+(p.configured?"ok":"off");state.textContent=p.configured?"Connected · "+p.model:"Not connected";const note=document.createElement("div");note.className="status";note.style.marginTop="8px";note.textContent=p.freeAccess+" "+p.privacy;const source=document.createElement("a");source.href=p.source;source.target="_blank";source.rel="noopener noreferrer";source.textContent="Free tier / terms";source.className="status";source.style.display="inline-block";source.style.marginTop="8px";el.append(name,state,note,source);$("providers").append(el);}await loadIntegrations();}catch(e){$("keyMsg").textContent=e.message;}}
$("unlock").onclick=async()=>{token=$("token").value.trim();try{await api("/api/providers");localStorage.setItem("agent_hub_token",token);showApp();$("loginMsg").textContent="Workspace unlocked.";await refresh();await loadJobs();}catch(e){token="";$("loginMsg").textContent=e.message;}};
$("refresh").onclick=refresh;
$("lock").onclick=lock;
$("testProvider").onclick=async()=>{
 const provider=$("provider").value;const b=$("testProvider");b.disabled=true;b.textContent="Testing...";
 try{const d=await api("/api/providers/test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider})});$("keyMsg").textContent="Connection successful · "+d.provider+" · "+d.model+" · "+d.latencyMs+" ms";}
 catch(e){$("keyMsg").textContent="Connection test failed: "+e.message;}
 finally{b.disabled=false;b.textContent="Test selected provider";}
};
$("pasteKey").onclick=async()=>{const b=$("pasteKey");let clipboardText="";b.disabled=true;b.textContent="Pasting...";try{if(!navigator.clipboard||typeof navigator.clipboard.readText!=="function")throw new Error("Clipboard read is unavailable in this browser.");clipboardText=await navigator.clipboard.readText();if(typeof clipboardText!=="string"||!clipboardText.trim())throw new Error("Clipboard is empty. Copy the API key first.");clipboardText=clipboardText.trim();if(clipboardText.length<8||clipboardText.length>4096)throw new Error("Clipboard content does not look like a supported API key.");$("apiKey").value=clipboardText;$("apiKey").focus();$("keyMsg").textContent="Key pasted into the field. Review it, then tap Encrypt and save key.";}catch(e){$("keyMsg").textContent="Automatic paste unavailable: "+e.message+" Tap the API key field, long-press, and choose Paste, or use your keyboard clipboard button.";}finally{clipboardText="";b.disabled=false;b.textContent="Paste into field";}};
$("toggleApiKey").onclick=()=>{const field=$("apiKey"),button=$("toggleApiKey"),shown=field.classList.toggle("revealed");button.textContent=shown?"Hide key":"Show key";button.setAttribute("aria-pressed",String(shown));};
$("saveKey").onclick=async()=>{const provider=$("provider").value;const apiKey=$("apiKey").value.trim();if(!apiKey){$("keyMsg").textContent="Enter a key first.";return;}try{await api("/api/credentials",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider,apiKey})});$("apiKey").value="";$("apiKey").classList.remove("revealed");$("toggleApiKey").textContent="Show key";$("toggleApiKey").setAttribute("aria-pressed","false");$("keyMsg").textContent="Key encrypted and saved. The field has been cleared.";await refresh();}catch(e){$("keyMsg").textContent=e.message;}};
$("importClipboard").onclick=async()=>{
 const provider=$("provider").value;const b=$("importClipboard");let clipboardSecret="";let clipboardTimeout;
 b.disabled=true;b.textContent="Importing...";
 try{
  if(!navigator.clipboard||typeof navigator.clipboard.readText!=="function")throw new Error("Secure clipboard access is unavailable in this browser. Use the password field instead.");
  clipboardSecret=await Promise.race([navigator.clipboard.readText(),new Promise((_,reject)=>{clipboardTimeout=setTimeout(()=>reject(new Error("Clipboard permission timed out. Allow clipboard access or use the password field.")),8000);})]);
  clearTimeout(clipboardTimeout);clipboardTimeout=null;
  if(typeof clipboardSecret!=="string"||!clipboardSecret.trim())throw new Error("Clipboard is empty. Copy the provider API key first.");
  if(clipboardSecret.trim().length<8||clipboardSecret.trim().length>4096)throw new Error("Clipboard content does not look like a supported API key.");
  await api("/api/credentials",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider,apiKey:clipboardSecret.trim()})});
  clipboardSecret="";
  $("keyMsg").textContent="Key imported from clipboard and encrypted in the vault. Temporary input cleared.";
  await refresh();
 }catch(e){$("keyMsg").textContent="Clipboard import failed: "+e.message;}
 finally{if(clipboardTimeout)clearTimeout(clipboardTimeout);clipboardSecret="";b.disabled=false;b.textContent="Import copied key securely";}
};
$("removeKey").onclick=async()=>{const provider=$("provider").value;try{await api("/api/credentials?provider="+encodeURIComponent(provider),{method:"DELETE"});$("keyMsg").textContent="Saved key removed.";await refresh();}catch(e){$("keyMsg").textContent=e.message;}};
$("run").onclick=async()=>{const task=$("task").value.trim();if(!task){$("runMsg").textContent="Enter a task first.";return;}const b=$("run");b.disabled=true;b.textContent="Running agents...";$("results").replaceChildren();$("runMsg").textContent="Five specialist passes are running. This can take a little while.";try{const d=await api("/api/agents/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider:$("modelProvider").value,task})});$("runMsg").textContent="Completed · "+d.providersUsed.join(", ")+" · "+d.model;for(const item of d.outputs){const section=document.createElement("section");section.className="agent";const h=document.createElement("h3");h.textContent=item.agent+" · "+item.provider+" · "+item.model;const pre=document.createElement("pre");pre.textContent=item.output;section.append(h,pre);$("results").append(section);}}catch(e){$("runMsg").textContent=e.message;}finally{b.disabled=false;b.textContent="Run five agents";}};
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
  catch(e){$("tokenFallback").type="text";$("tokenFallback").value=connectorToken;$("tokenFallback").classList.remove("hidden");$("tokenFallback").focus();$("tokenFallback").select();$("tokenMsg").textContent="Clipboard access is unavailable. Copy the selected token field into the connector settings.";}
};

if(token){$("token").value=token;$("unlock").click();}
</script></body></html>`;

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromB64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const equal = (a,b) => { if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a[i]^b[i];return d===0; };

async function readKey(env, provider) {
  const saved = await env.VAULT.get("provider:" + provider);
  if (!saved) return null;
  const item = JSON.parse(saved);
  const raw = fromB64(env.MASTER_KEY);
  const key = await crypto.subtle.importKey("raw", raw, {name:"AES-GCM"}, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(item.iv)}, key, fromB64(item.data));
  return new TextDecoder().decode(plain);
}
async function saveKey(env, provider, value) {
  const raw = fromB64(env.MASTER_KEY);
  const key = await crypto.subtle.importKey("raw", raw, {name:"AES-GCM"}, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({name:"AES-GCM",iv}, key, new TextEncoder().encode(value));
  await env.VAULT.put("provider:" + provider, JSON.stringify({iv:b64(iv),data:b64(new Uint8Array(cipher))}));
}
function providerError(response, label, payload={}) {
  const detail=String(payload?.error?.message||payload?.message||"").replace(/(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,})/g,"[redacted]").slice(0,240);
  const error=new Error(label+" request failed (HTTP "+response.status+")"+(detail?": "+detail:". Check the key, model, quota and account settings."));
  error.status=response.status;
  return error;
}
async function callOpenAI(base, key, model, messages, extra={}) {
  const r=await fetch(base+"/chat/completions",{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+key,...extra},body:JSON.stringify({model,messages,temperature:0.2,max_tokens:1200}),signal:AbortSignal.timeout(60000)});
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw providerError(r,"Provider",d);
  const content=d?.choices?.[0]?.message?.content;
  if(typeof content!=="string"||!content)throw new Error("Provider returned an empty or unsupported chat response.");
  return content;
}
async function callProvider(env, id, messages) {
  const provider=getProvider(id);if(!provider)throw new Error("Unknown provider.");
  if(id==="workers-ai"){
    const result=await env.AI.run(provider.defaultModel,{messages, max_tokens:1200});
    return result?.response||result?.result?.response||JSON.stringify(result);
  }
  const key=await readKey(env,id);if(!key)throw new Error(provider.label+" key is not configured.");
  if(id==="gemini"){
    const prompt=messages.map(m=>m.role.toUpperCase()+": "+m.content).join("\n\n");
    const model=getDefaultModel(id);
    const r=await fetch(provider.endpoint+"/models/"+encodeURIComponent(model)+":generateContent",{method:"POST",headers:{"content-type":"application/json","x-goog-api-key":key},body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:0.2,maxOutputTokens:1200}}),signal:AbortSignal.timeout(60000)});
    const d=await r.json().catch(()=>({}));if(!r.ok)throw providerError(r,"Gemini",d);
    const text=d?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("");
    if(!text)throw new Error("Gemini returned an empty or unsupported response.");
    return text;
  }
  if(id==="cohere"){
    const r=await fetch(provider.endpoint+"/chat",{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+key},body:JSON.stringify({model:getDefaultModel(id),messages,temperature:0.2,max_tokens:1200}),signal:AbortSignal.timeout(60000)});
    const d=await r.json().catch(()=>({}));if(!r.ok)throw providerError(r,"Cohere",d);
    const text=d?.message?.content?.map(p=>p.text||"").join("");
    if(!text)throw new Error("Cohere returned an empty or unsupported response.");
    return text;
  }
  if(["groq","sambanova","nvidia","openrouter"].includes(id)){
    const extra=id==="openrouter"?{"HTTP-Referer":"https://free-ai-agent-hub.blueblazer82.workers.dev","X-Title":"Private Free AI Agent Hub"}:{};
    return callOpenAI(provider.endpoint,key,provider.defaultModel,messages,extra);
  }
  throw new Error("Unsupported provider.");
}
async function handle(request, env) {
  const url=new URL(request.url);
  if(request.method==="GET"&&url.pathname==="/api/health")return json({ok:true,service:"Private AI Agent Hub",version:"1.7.0"});
  if(url.pathname.startsWith("/api/analysis/runner/"))return handleAnalysisRunnerRequest(request,env);
  if(request.method==="GET"&&url.pathname==="/api/cron/status"){
    const [lastTick,lastErrorRaw,jobs]=await Promise.all([
      env.VAULT.get("system:cron:last_tick"),
      env.VAULT.get("system:cron:last_error"),
      getCronIndex(env)
    ]);
    const enabledJobs=jobs.filter(job=>job.enabled).length;
    const budget=getSchedulerBudget(jobs);
    return json({enabled:true,lastTick:lastTick?JSON.parse(lastTick):null,lastError:lastErrorRaw?JSON.parse(lastErrorRaw):null,timezone:"UTC",jobs:{total:jobs.length,enabled:enabledJobs,max:100},budget,note:"Cloudflare Cron Triggers use UTC. Jobs perform AI inference and, only when enabled per job, up to four allowlisted read-only GitHub/Notion API calls. They cannot perform external writes or use interactive browser sessions."});
  }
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
  if(url.pathname==="/api/cron/jobs"&&request.method==="GET"){
    const storedJobs=await getCronJobs(env);
    const jobs=storedJobs.map(job=>({...job,nextRunAt:job.enabled?cronNext(job.cron,new Date() )?.toISOString()||null:null}));
    jobs.sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
    return json({jobs,timezone:"UTC",maxJobs:100,budget:getSchedulerBudget(storedJobs)});
  }
  if(url.pathname==="/api/cron/jobs"&&request.method==="POST"){
    const body=await request.json().catch(()=>null);
    const name=String(body?.name||"").trim(),prompt=String(body?.prompt||"").trim(),cron=String(body?.cron||"").trim(),provider=String(body?.provider||"workers-ai");
    if(!name||name.length>80||!prompt||prompt.length>12000)return json({error:"Provide a name (1–80 characters) and prompt (1–12,000 characters)."},400);
    if(provider!=="auto"&&!getProvider(provider))return json({error:"Unsupported provider."},400);
    try{parseCron(cron);}catch(e){return json({error:e.message},400);}
    const currentJobs=await getCronJobs(env);
    if(currentJobs.length>=100)return json({error:"The scheduler supports up to 100 jobs."},409);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const job={id,name,prompt,cron,provider,useIntegrations:body?.useIntegrations===true,enabled:true,createdAt:now,updatedAt:now,lastRunAt:null,lastStatus:null};
    const candidate=[...currentJobs,job];
    const budget=getSchedulerBudget(candidate);
    if(budget.exceeded)return json({error:schedulerBudgetError(budget),budget},409);
    await markCronIndexDirty(env);
    await env.VAULT.put("cron:job:"+id,JSON.stringify(job));
    await writeCronIndex(env,candidate);
    return json({job:{...job,nextRunAt:cronNext(cron,new Date())?.toISOString()||null},timezone:"UTC",budget},201);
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
      const currentJobs=await getCronJobs(env);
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
      const currentJobs=await getCronJobs(env);
      const remainingJobs=currentJobs.filter(item=>item.id!==job.id);
      await markCronIndexDirty(env);
      await env.VAULT.delete(key);
      await writeCronIndex(env,remainingJobs);
      return json({deleted:true,id});
    }
    return json({error:"Method not allowed."},405);
  }
  if(request.method==="GET"&&url.pathname==="/api/integrations")return json(await integrationStatus(env));
  if(request.method==="POST"&&url.pathname==="/api/integrations"){
    const body=await request.json().catch(()=>null);
    const integration=String(body?.integration||"");
    try{
      const result=await saveIntegrationToken(env,integration,body?.token);
      return json(result);
    }catch(error){return json({error:error?.message||"Could not save integration."},400);}
  }
  if(request.method==="DELETE"&&url.pathname==="/api/integrations"){
    const integration=url.searchParams.get("integration")||"";
    try{return json(await deleteIntegrationToken(env,integration));}
    catch(error){return json({error:error?.message||"Could not remove integration."},400);}
  }
  if(request.method==="POST"&&url.pathname==="/api/integrations/test"){
    const body=await request.json().catch(()=>null);
    try{return json(await testIntegration(env,String(body?.integration||"")));}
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
    const providers=[];
    for(const p of PROVIDERS) providers.push({...p,configured:!p.requiresKey||Boolean(await env.VAULT.get("provider:"+p.id))});
    return json({providers,agents:["Coordinator","Researcher","Coder","Reviewer","Verifier"],routing:["explicit","auto-fallback"]});
  }
  if(request.method==="POST"&&url.pathname==="/api/providers/test"){
    const body=await request.json().catch(()=>null);const provider=getProvider(String(body?.provider||""));
    if(!provider)return json({error:"Unsupported provider."},400);
    const start=Date.now();
    try{await callProvider(env,provider.id,[{role:"user",content:"Reply with exactly: OK"}]);return json({ok:true,provider:provider.label,model:provider.defaultModel,latencyMs:Date.now()-start});}
    catch(e){return json({error:e?.message||"Provider connection test failed."},Number(e?.status)>=400&&Number(e?.status)<500?Number(e.status):502);}
  }
  if(request.method==="POST"&&url.pathname==="/api/credentials"){
    const body=await request.json().catch(()=>null);
    if(!body||!getCredentialProviders().some(p=>p.id===body.provider)||typeof body.apiKey!=="string"||body.apiKey.trim().length<8||body.apiKey.length>4096)return json({error:"Provide a supported provider and a valid API key."},400);
    await saveKey(env,body.provider,body.apiKey.trim());
    return json({saved:true,provider:body.provider});
  }
  if(request.method==="DELETE"&&url.pathname==="/api/credentials"){
    const provider=url.searchParams.get("provider");
    if(!getCredentialProviders().some(p=>p.id===provider))return json({error:"Unsupported provider."},400);
    await env.VAULT.delete("provider:"+provider);
    return json({deleted:true,provider});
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
    const system="You are a specialist agent in a coordinated AI workflow. Be factual, concise, state assumptions, distinguish evidence from inference, and never claim to have used tools or verified facts unless actually done.";
    const roles=[
      {role:"Coordinator",instruction:"Break the user's task into a practical plan and identify what needs evidence."},
      {role:"Researcher",instruction:"Analyze the task. Identify facts to verify, uncertainties, and reliable source types. Do not invent citations."},
      {role:"Coder",instruction:"Propose concrete implementation steps or code where relevant. Do not claim code was executed."},
      {role:"Reviewer",instruction:"Critique the plan and implementation for correctness, security, privacy, and failure cases."},
      {role:"Verifier",instruction:"Produce a final checklist of claims that are verified, unverified, and still require user action."}
    ];
    const configuredIds=[];
    for(const p of getCredentialProviders())if(await env.VAULT.get("provider:"+p.id))configuredIds.push(p.id);
    const order=getProviderOrder(provider,configuredIds);
    if(!order.length)return json({error:"No configured providers are available."},400);
    const outputs=[];
    for(const agent of roles){
      const notes=outputs.length?"\n\nPrior agent notes:\n"+outputs.map(x=>x.agent+" ("+x.provider+"): "+x.output).join("\n\n"):"";
      const messages=[{role:"system",content:system+" Your role: "+agent.instruction},{role:"user",content:task+notes}];
      const executed=await runWithFallback(order, id=>callProvider(env,id,messages));
      outputs.push({agent:agent.role,provider:executed.provider,model:getDefaultModel(executed.provider),output:executed.result});
    }
    const providersUsed=[...new Set(outputs.map(x=>x.provider))];
    return json({provider:provider==="auto"?"auto":provider,providersUsed,model:providersUsed.length===1?getDefaultModel(providersUsed[0]):"multiple free providers",outputs,note:"Five sequential specialist passes; Auto may use different configured providers for different passes. Fallback occurs only for rate-limit, network or server failures; it does not switch after authentication/validation errors. This is not independent-model consensus."});
  }
  return json({error:"Not found."},404);
}
async function callJobModel(env,provider,messages){
  if(provider==="auto"){
    const configuredIds=[];for(const p of getCredentialProviders())if(await env.VAULT.get("provider:"+p.id))configuredIds.push(p.id);
    const order=getProviderOrder("auto",configuredIds);
    if(!order.length)throw new Error("No configured providers are available.");
    const executed=await runWithFallback(order,id=>callProvider(env,id,messages));
    return {provider:executed.provider,result:executed.result};
  }
  return {provider,result:await callProvider(env,provider,messages)};
}
const forge3dBridge = createForge3DBridge({
  readToken: readIntegrationToken,
  callModel: async (env,provider,messages)=>callJobModel(env,provider,messages)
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

async function executeCronJob(env,job,trigger="scheduled"){
  const startedAt=new Date().toISOString();
  try{
    const executed=job.useIntegrations
      ? await runToolEnabledJob(env,job)
      : await callJobModel(env,job.provider,[{role:"system",content:"You are a scheduled AI agent. Be factual, concise, state assumptions, distinguish evidence from inference, and never claim to have used tools or verified facts unless actually done. You cannot browse the web, use external connectors, change accounts, make purchases, or perform actions. Return a useful result for the task."},{role:"user",content:job.prompt}]);
    const record={id:crypto.randomUUID(),jobId:job.id,trigger,startedAt,finishedAt:new Date().toISOString(),ok:true,provider:executed.provider,providersUsed:executed.providersUsed||[executed.provider],toolsUsed:executed.toolsUsed||[],model:getDefaultModel(executed.provider),output:String(executed.result).slice(0,12000)};
    await env.VAULT.put("cron:history:"+job.id+":"+Date.now()+":"+record.id,JSON.stringify(record),{expirationTtl:2592000});
    job.lastRunAt=record.finishedAt;job.lastStatus="success";job.updatedAt=record.finishedAt;
    await env.VAULT.put("cron:job:"+job.id,JSON.stringify(job));
    return {ok:true,record};
  }catch(e){
    const message=String(e?.message||"Scheduled job failed.").replace(/(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,})/g,"[redacted]").slice(0,300);
    const record={id:crypto.randomUUID(),jobId:job.id,trigger,startedAt,finishedAt:new Date().toISOString(),ok:false,error:message};
    await env.VAULT.put("cron:history:"+job.id+":"+Date.now()+":"+record.id,JSON.stringify(record),{expirationTtl:2592000});
    job.lastRunAt=record.finishedAt;job.lastStatus="failed";job.updatedAt=record.finishedAt;
    await env.VAULT.put("cron:job:"+job.id,JSON.stringify(job));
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
  return {workflow,kv,exceeded:workflow.exceeded||kv.exceeded};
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
  const tick={cron:String(controller.cron||""),scheduledTime:Number(controller.scheduledTime||Date.now()),executedAt:Date.now(),version:"1.7.0"};
  if(new Date(tick.scheduledTime).getUTCMinutes()%10!==0)return;
  await env.VAULT.put("system:cron:last_tick",JSON.stringify(tick),{expirationTtl:604800});
  const lastError=await env.VAULT.get("system:cron:last_error");
  if(lastError)await env.VAULT.delete("system:cron:last_error");
}
export default {
  async fetch(request,env){try{return await handle(request,env);}catch(e){return json({error:e?.message||"Request failed."},502);}},
  async scheduled(controller,env,ctx){const previousRaw=await env.VAULT.get("system:cron:last_tick");const previous=previousRaw?JSON.parse(previousRaw).scheduledTime:null;try{await runDueCronJobs(controller,env,ctx,previous);await recordCronTick(controller,env);}catch(error){const message=String(error?.message||"Cron scheduler failed.").slice(0,300);try{const raw=await env.VAULT.get("system:cron:last_error");let existing=null;try{existing=raw?JSON.parse(raw):null;}catch{}if(existing?.message!==message)await env.VAULT.put("system:cron:last_error",JSON.stringify({at:Date.now(),message}),{expirationTtl:604800});}catch{}throw error;}}
};