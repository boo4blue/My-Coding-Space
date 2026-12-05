# Free AI Agent Hub

A small private-first Node.js service that coordinates five specialist passes: Coordinator, Researcher, Coder, Reviewer and Verifier.

## Current state
- Supports Gemini, Groq, OpenRouter and Cloudflare Workers AI adapters.
- API keys are read only from server-side environment variables.
- Missing credentials are reported; the service never invents successful provider calls.
- No paid provider is configured by default.
- One provider is selected per run; five specialist passes are sequential on that provider. This is role-based orchestration, not independent multi-model consensus.
- Local request throttling and payload-size limits are enabled.

## Run locally
1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Add one or more provider credentials from the official dashboards.
4. Run `node server.js` from this folder.
5. Open `http://127.0.0.1:8787/api/providers`.

Do not commit `.env`. Do not expose this service to the public internet without adding authentication, HTTPS, durable rate limiting, and deployment-specific secret management.

## Free API credential pages
- Gemini: https://aistudio.google.com/app/apikey
- Groq: https://console.groq.com/keys
- OpenRouter: https://openrouter.ai/keys
- Cloudflare: https://dash.cloudflare.com/

Free tiers have quotas and provider-specific data terms. Gemini free-tier content may be used to improve Google's products; OpenRouter data handling depends on the upstream provider. Do not submit secrets or sensitive content to a provider unless its current terms and settings are acceptable.

## API
- `GET /api/health`
- `GET /api/providers`
- `POST /api/agents/run` with JSON `{"provider":"gemini","task":"..."}`

This initial scaffold is not deployed and has not yet been run against real provider keys.
