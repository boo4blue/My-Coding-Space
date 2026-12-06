# Free AI Agent Hub

A private-first AI API and control panel with a provider registry, encrypted key vault, automatic free-provider fallback, and five sequential specialist passes.

## Live Cloudflare Worker

- App: https://free-ai-agent-hub.blueblazer82.workers.dev/
- Health: https://free-ai-agent-hub.blueblazer82.workers.dev/api/health
- Worker source: [cloudflare-worker.js](./cloudflare-worker.js)
- Worker name: free-ai-agent-hub
- Bindings: Workers AI (AI) and dedicated KV namespace (VAULT)

The app requires a private bearer token. The Worker access token and AES-GCM master key are Cloudflare Worker secrets. Provider credentials are submitted through the HTTPS app UI, encrypted with AES-GCM before storage in private KV, and never returned by the API. Do not store real keys in GitHub, chat, issue comments or logs.

## Supported providers

| Provider | Default model | Free access type | Key required |
|---|---|---|---|
| Cloudflare Workers AI | @cf/meta/llama-3.1-8b-instruct-fast | Workers Free daily Neurons allowance | No |
| Google Gemini | gemini-3.8-flash | Recurring free tier for selected models; quotas vary | Yes |
| Groq | openai/gpt-oss-120b | Recurring Free plan; model-specific limits | Yes |
| Cohere | command-a-03-2025 | Trial key; 1,000 chat calls/month, listed models 20 RPM | Yes |
| SambaNova Cloud | GLM-5.3 | Free allowance for eligible models when no payment method is linked; preview terms may change | Yes |
| NVIDIA NIM | nvidia/nemotron-3.5-lightning-30b-a3b | Selected Free Endpoint models for development; per-endpoint limits vary | Yes |
| OpenRouter | openrouter/free | Free-model routing; Free plan currently 20 RPM and 50 RPD | Yes |

The provider registry includes free model IDs, key-creation links, source links and provider-specific privacy notes. Model availability and quotas can change; verify the linked official terms before use. Gemini free-tier content may be used to improve Google products. OpenRouter privacy depends on the routed upstream provider. Do not send confidential data unless the provider's current terms allow it.

## Scheduled execution

- The Worker exports a Cloudflare `scheduled()` handler and stores a seven-day scheduler heartbeat in the private KV vault.
- The deployed Cron Trigger runs every minute (UTC). It checks enabled jobs and starts a deterministic Cloudflare Workflow instance for each matching job/minute. Workflow instance IDs prevent duplicate starts for the same slot, and the scheduler catches up a bounded five-minute window after a missed tick. Each inference step retries up to three times with exponential backoff. Deployment metadata is captured in [wrangler.jsonc](./wrangler.jsonc): it registers `ScheduledJobWorkflow` as `agent-hub-scheduled-job`, adds the Browser Run binding, enables `ctx.exports`, and preserves the existing AI/KV bindings and one-minute Cron Trigger. The Workflow is limited to 10 concurrent instances to leave account capacity for other workloads.
- The authenticated dashboard includes Scheduled AI jobs. The API supports `GET/POST /api/cron/jobs`, `PATCH/DELETE /api/cron/jobs/:id`, `POST /api/cron/jobs/:id/run`, and `GET /api/cron/jobs/:id/history`. Jobs are private, limited to 100, and prompts are limited to 12,000 characters. Execution history expires after 30 days.
- Cron expressions use five fields and UTC. Supported syntax includes `*`, lists, ranges, and `/step`. Day-of-month and day-of-week use standard cron OR semantics when both are restricted.
- Cloudflare Workers Free allows 1,024 steps per Workflow instance, 100,000 Workflow executions per day, and 100 concurrent instances per account. This Workflow is configured for 10 concurrent instances and three-day Workflow-state retention (the separate KV execution history is retained for 30 days). Each scheduled job uses one durable Workflow step per attempt (retries repeat that step). The Free plan also applies a 10 ms active-CPU limit per step; network wait time does not count as CPU. When a job's read-only integration option is enabled and GitHub/Notion tokens are connected, the agent can make up to four read-only API calls. It cannot write to external accounts or use the interactive browser session from a scheduled job.
- The public read-only `GET /api/cron/status` endpoint reports scheduler heartbeat plus aggregate job counts (total, enabled, and maximum); it does not expose job definitions, prompts, credentials, or execution history. Scheduled jobs do not have general web browsing or arbitrary connector access; optional GitHub and Notion reads are strictly allowlisted, limited to four calls per run, and per-job opt-in. Interactive Browser Run tools are available only through authenticated MCP calls, not scheduled jobs. The scheduler currently enforces a 100-job cap and 12,000-character prompt cap.

## Credential import

- Copy an API key from the provider's official key console.
- In the Hub, choose the matching provider and select **Import copied key securely**.
- The browser reads the clipboard only after that explicit click, sends the key directly to the Hub over HTTPS, and clears the temporary JavaScript variable. The Hub encrypts the key with AES-GCM before storing it in private KV.
- Clipboard permission is browser-controlled and may require approval. If unavailable, use the password field. Clipboard contents are not cleared automatically.
- The key is never returned by the API or rendered in the UI. Browser extensions and compromised devices are outside the Hub's security boundary.

## Routing

- Explicit provider selection uses only that provider.
- Auto uses Cloudflare Workers AI and all optional providers whose credentials are configured.
- Auto can switch providers between specialist passes only after rate-limit, network or server errors. It does not switch after authentication or validation failures.
- Auto never selects paid model IDs. OpenRouter uses its free-model router.
- The five roles remain sequential passes, not independent-model consensus.

## Telegram Cloud Vault

The authenticated Telegram integration uses a BotFather bot and a private channel. The bot token is validated with Telegram and encrypted with AES-GCM in the existing private KV vault. The token is never returned by the API or saved in browser storage.

- Setup UI: `/telegram-setup` (open it after unlocking the Hub in the same browser).
- Configure bot: `POST /api/telegram/configure` with the token entered directly in the private setup page.
- Verify channel: `POST /api/telegram/discover`; it checks the exact `Blaze Cloud Vault` test post and confirms the bot is an administrator with Post Messages permission. It does not replace or remove an existing webhook.
- Status: `GET /api/telegram/status`.
- Upload: `POST /api/telegram/files` as multipart form data with a `file` field and optional `caption`.
- List/search: `GET /api/telegram/files?q=...`.
- Download: `GET /api/telegram/files/:id/download`.
- MCP tools: `telegram_storage_status`, `telegram_search_files`, and `telegram_read_text_file`. The reader supports common text/source formats, caps output at 50,000 characters, and blocks common secret-like filenames.

**Limits and caveats:** the standard Telegram Bot API currently allows uploads up to 50 MB and bot downloads up to 20 MB. Files larger than 20 MB can be stored but cannot be downloaded through this Bot API path. The file index is metadata stored in KV; Telegram holds the document itself. This is not a guaranteed backup or unlimited bot-storage service. The AI Agent Hub exposes metadata search and bounded text/source-code reading to agents. Binary and unsupported document formats still require browser-side download; automatic PDF/Office extraction is not implemented. Onion Browser still needs its client-side API integration.

## API

- GET /api/health — public health check.
- GET /api/providers — authenticated provider metadata and configured status; never returns secrets.
- POST /api/providers/test — authenticated minimal inference test for one provider.
- POST /api/credentials — authenticated encrypted credential storage.
- DELETE /api/credentials?provider=... — authenticated credential removal.
- POST /api/agents/run — authenticated specialist workflow with provider or auto selection.
- GET/POST /api/cron/jobs — list or create private scheduled jobs.
- PATCH/DELETE /api/cron/jobs/:id — pause/resume or delete a job.
- POST /api/cron/jobs/:id/run — run a job immediately.
- GET /api/cron/jobs/:id/history — inspect recent execution records.
- POST /mcp — authenticated Streamable HTTP MCP endpoint.

### Example

```json
{"provider":"auto","task":"Plan a small mobile game prototype."}
```

## Local development

Node.js 20+ is required. Run `npm test` for the registry, routing, MCP and access-token tests. Never commit .env or real API keys.


## Browser Run (MCP)
- The MCP endpoint exposes `browser_status`, `browser_open`, `browser_navigate`, `browser_inspect`, `browser_click_link`, `browser_fill`, and `browser_close`.
- Add a Browser Run binding to the existing Worker upload metadata: `{"type":"browser_rendering","name":"BROWSER"}`. This is an additive binding; retain existing AI, KV, and secret bindings.
- Add `compatibility_flags: ["enable_ctx_exports", "nodejs_compat"]` to the existing Worker metadata. `enable_ctx_exports` is required for `ctx.exports`; `nodejs_compat` is required by the Browser Run binding. Register the Workflow in the same upload metadata under `exports`:
```json
{
  "ScheduledJobWorkflow": {
    "type": "workflow",
    "name": "agent-hub-scheduled-job",
    "concurrency": { "limit": 100 },
    "default_retention": {
      "success_retention": "3 days",
      "error_retention": "3 days"
    }
  }
}
```

- Browser tools use a single private session stored in the existing KV vault. Sessions enforce a hostname allowlist: the initial host and its subdomains are allowed by default; pass up to 20 additional hostnames (for example, `accounts.google.com` and `*.google.com`) when opening a site that needs an external sign-in provider. The Live View URL is short-lived and acts as a credential; do not post or log it.
- The tool can inspect pages, follow links, and fill fields. It deliberately does not submit forms or click buttons, so the user must review and submit actions in Live View.
- Workers Free Browser Run includes 10 minutes of browser time per day, 3 concurrent browsers, and one new session every 20 seconds. It is a small interactive browser allowance, not an always-on browser.


## GitHub and Notion read-only integrations
1. Open the Agent Hub dashboard and use **Connect GitHub and Notion**.
2. Create a GitHub fine-grained token with repository-only read access for Metadata, Contents, Issues, and Pull requests. Do not grant write permissions.
3. Create a Notion internal integration with Read content capability, then share only the pages/databases it should read with that integration.
4. Paste each token directly into its password field in the Hub. The Worker encrypts it with AES-GCM using the existing `MASTER_KEY` before storing it in the private KV vault. The API never returns token values.
5. Test each connection. Scheduled jobs can use the integrations only when their **Allow read-only GitHub and Notion lookups** option is checked.

The scheduled agent can call at most four read-only tools per run. Available operations are GitHub repository/issue/PR reads and Notion page search/read. Tool output is treated as untrusted data. It cannot create, update, delete, merge, deploy, submit forms, or change permissions. This is separate authorization from ChatGPT's own GitHub and Notion connections; those ChatGPT credentials are not exported to Cloudflare.


## Browser Run

- The authenticated MCP tools provide `browser_status`, `browser_open`, `browser_navigate`, `browser_inspect`, `browser_click_link`, `browser_fill`, and `browser_close`.
- Browser sessions are cloud-hosted, not the user's local Chrome/Android browser. Sign-in cookies are isolated to the Browser Run session; the user must complete sign-in through Live View when required.
- Each session has a hostname allowlist. The initial page and its subdomains are allowed by default; extra hostnames must be supplied explicitly when opening the session.
- `browser_fill` never submits a form. `browser_click_link` only clicks links, not buttons or submit controls. This avoids silently sending forms or making account changes.
- Workers Free Browser Run is limited to 10 browser minutes per day, three concurrent browser sessions, and one new session every 20 seconds. Close sessions when finished to conserve the daily allowance.
- Live View URLs are short-lived credentials. Do not share or log them.
