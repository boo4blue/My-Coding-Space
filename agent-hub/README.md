# Free AI Agent Hub

A private-first Node.js API that runs five specialist passes: Coordinator, Researcher, Coder, Reviewer and Verifier.

## Security model

- Provider credentials are read only from Railway environment variables. No endpoint returns secret values.
- Every endpoint except the minimal health check requires an `Authorization: Bearer <APP_ACCESS_TOKEN>` header.
- `APP_ACCESS_TOKEN` must be a random secret of at least 32 characters. Generate it in a password manager and enter it directly in Railway's Variables UI. Do not paste it into chat or commit it.
- API keys must be entered directly in Railway's Variables UI. Never put real keys in GitHub, source files, issue comments, logs or chat.
- The service binds to `0.0.0.0` for Railway, uses HTTPS through Railway's generated domain, and applies request-size and per-IP rate limits.
- The in-memory rate limit is per running instance; it is not a substitute for a durable API gateway or multi-instance rate limiter.

## Providers

Supported adapters:
- Gemini: `GEMINI_API_KEY`
- Groq: `GROQ_API_KEY`
- OpenRouter: `OPENROUTER_API_KEY`
- Cloudflare Workers AI: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`

Provider free tiers have quotas and different data terms. Gemini free-tier content may be used by Google to improve products. OpenRouter data handling depends on the routed upstream provider. Review current terms before sending sensitive content.

## Railway deployment

The service root directory must be `/agent-hub`.

Set these variables in Railway's Variables tab before using the API:

| Variable | Required | Purpose |
| --- | --- | --- |
| `APP_ACCESS_TOKEN` | Yes | Private access token, 32+ random characters |
| `GEMINI_API_KEY` | Optional | Gemini provider key |
| `GROQ_API_KEY` | Optional | Groq provider key |
| `OPENROUTER_API_KEY` | Optional | OpenRouter provider key |
| `CLOUDFLARE_ACCOUNT_ID` | Optional | Cloudflare account ID |
| `CLOUDFLARE_API_TOKEN` | Optional | Cloudflare API token |
| `*_MODEL` | Optional | Override the provider's default model |

Do not set provider variables to placeholder strings. Leave unused providers unset.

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

{"provider":"gemini","task":"Plan a small mobile game prototype."}
```

One provider is selected per run; the five specialist passes are sequential calls to that same provider. This is role-based orchestration, not independent multi-model consensus or autonomous tool execution.

## Local development

1. Use Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Set `APP_ACCESS_TOKEN` and any provider credentials in the local environment.
4. Run `npm start`.
5. Check `http://127.0.0.1:8787/api/health`.

Never commit `.env`.
