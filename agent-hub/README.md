# Free AI Agent Hub

A private-first AI API and control panel that runs five specialist passes: Coordinator, Researcher, Coder, Reviewer and Verifier.

## Live Cloudflare Worker

- App: https://free-ai-agent-hub.blueblazer82.workers.dev/
- Health: https://free-ai-agent-hub.blueblazer82.workers.dev/api/health
- Worker source: [cloudflare-worker.js](./cloudflare-worker.js)
- Worker name: `free-ai-agent-hub`
- Default inference: Cloudflare Workers AI, `@cf/meta/llama-3.1-8b-instruct-fast`
- Bindings: Workers AI (`AI`) and dedicated KV namespace (`VAULT`)

The app requires a private bearer token. The access token and AES-GCM master key are stored as Cloudflare Worker secrets. Users enter optional Gemini, Groq or OpenRouter keys directly into the HTTPS app UI; the Worker encrypts them with AES-GCM before storing ciphertext in KV. The API returns configured/not-configured status only and never returns credential values. Do not store real keys in GitHub, chat, issue comments or logs.

The app uses five sequential specialist passes on one selected provider. This is role-based orchestration, not five independent models or independent multi-model consensus.

## Provider options

- Cloudflare Workers AI: built-in binding; no separate provider key required.
- Gemini: optional API key entered through the app UI.
- Groq: optional API key entered through the app UI.
- OpenRouter: optional API key entered through the app UI.

Free tiers have quotas and different data terms. Gemini free-tier content may be used by Google to improve products. OpenRouter data handling depends on the routed upstream provider. Review current terms before sending sensitive content. Cloudflare Workers AI usage is subject to Cloudflare's current limits and pricing; do not assume unlimited free inference.

## API

Health check (public, contains no secret/configuration values):

```http
GET /api/health
```

List configured providers (requires Bearer token):

```http
GET /api/providers
Authorization: Bearer <APP_ACCESS_TOKEN>
```

Run the five specialist passes (requires Bearer token):

```http
POST /api/agents/run
Authorization: Bearer <APP_ACCESS_TOKEN>
Content-Type: application/json

{"provider":"workers-ai","task":"Plan a small mobile game prototype."}
```

Save an optional provider credential through the app UI. The app encrypts it before storing it in the private KV namespace. Credential values cannot be read back through the API.

## Railway alternative (not deployed)

A separate Node.js service implementation is also in this folder. The Railway deployment attempt was blocked by the workspace's Free-plan resource-provision limit. The existing `cloud-pc` service was not modified. If deploying the Node.js variant later, use `server.js`, set the service root to `/agent-hub`, and configure secrets in Railway's Variables tab. Do not assume that the Railway variant is deployed.

## Local development

1. Use Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Set `APP_ACCESS_TOKEN` and any provider credentials in the local environment.
4. Run `npm start`.
5. Check `http://127.0.0.1:8787/api/health`.

Never commit `.env`.
