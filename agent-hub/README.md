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
- The deployed Cron Trigger runs every minute, providing minute-level wakeups for future scheduled jobs. The authenticated `GET /api/cron/status` endpoint reports the last tick and confirms UTC scheduling. No recurring user task is enabled by this heartbeat alone.
- Cloudflare Cron Triggers use UTC. Use the separate ChatGPT Automations scheduler for agent-driven research and reports; its supported recurring cadences are daily, weekly and monthly with flexible timing.
- Scheduled handler execution is infrastructure only at this stage; a task prompt and recurrence must be deliberately configured before an agent job is run.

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

## API

- GET /api/health — public health check.
- GET /api/providers — authenticated provider metadata and configured status; never returns secrets.
- POST /api/providers/test — authenticated minimal inference test for one provider.
- POST /api/credentials — authenticated encrypted credential storage.
- DELETE /api/credentials?provider=... — authenticated credential removal.
- POST /api/agents/run — authenticated specialist workflow with provider or auto selection.
- POST /mcp — authenticated Streamable HTTP MCP endpoint.

### Example

```json
{"provider":"auto","task":"Plan a small mobile game prototype."}
```

## Local development

Node.js 20+ is required. Run `npm test` for the registry, routing, MCP and access-token tests. Never commit .env or real API keys.
