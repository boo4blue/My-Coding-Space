export const PROVIDERS = [
  {
    "id": "workers-ai",
    "label": "Cloudflare Workers AI",
    "requiresKey": false,
    "endpoint": "workers-binding",
    "defaultModel": "@cf/meta/llama-3.1-8b-instruct-fast",
    "timeoutMs": 60000,
    "freeModels": [
      "@cf/meta/llama-3.1-8b-instruct-fast",
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
    ],
    "freeAccess": "Included free allowance: 10,000 Neurons per day on Workers Free; model consumption varies.",
    "privacy": "Cloudflare states Workers AI inputs and outputs are not used to train its models. Check current terms.",
    "source": "https://developers.cloudflare.com/workers-ai/platform/pricing/",
    "quota": {"window": "day", "limit": 10000, "unit": "neurons", "known": "published", "note": "10,000 Neurons/day on Workers Free; neuron use per call is not reported back, so the meter shows request counts only for this lane.", "resetNote": "Daily allowance resets at 00:00 UTC."}
  },
  {
    "id": "gemini",
    "label": "Google Gemini API",
    "requiresKey": true,
    "keyUrl": "https://aistudio.google.com/app/apikey",
    "endpoint": "https://generativelanguage.googleapis.com/v1beta",
    "defaultModel": "gemini-3.5-flash-lite",
    "freeModels": [
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
      "gemini-3.6-flash"
    ],
    "timeoutMs": 90000,
    "freeAccess": "Recurring free tier for selected models; per-project/model quotas are shown in AI Studio and can change.",
    "privacy": "Google may use free-tier prompts and responses to improve its products. Do not send confidential or sensitive data under the free tier.",
    "source": "https://ai.google.dev/gemini-api/docs/pricing",
    "quota": {"window": "day", "limit": null, "unit": "requests", "known": "unknown", "note": "Free-tier quotas are per project/model and only shown in AI Studio — no published number is recorded here.", "resetNote": "Daily quotas reset at midnight Pacific time."}
  },
  {
    "id": "groq",
    "label": "Groq",
    "requiresKey": true,
    "keyUrl": "https://console.groq.com/keys",
    "endpoint": "https://api.groq.com/openai/v1",
    "defaultModel": "openai/gpt-oss-120b",
    "timeoutMs": 60000,
    "freeModels": [
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
      "qwen/qwen3.8-27b"
    ],
    "freeAccess": "Recurring Free plan with per-model request and token caps; account Limits page is authoritative.",
    "privacy": "Review Groq data controls and current terms before sending confidential data.",
    "source": "https://console.groq.com/docs/rate-limits",
    "quota": {"window": "day", "limit": null, "unit": "requests", "known": "unknown", "note": "Free-plan caps are per model; your account Limits page is authoritative — no number is guessed here.", "resetNote": "Daily caps reset at 00:00 UTC."}
  },
  {
    "id": "cohere",
    "label": "Cohere",
    "requiresKey": true,
    "keyUrl": "https://dashboard.cohere.com/api-keys",
    "endpoint": "https://api.cohere.com/v2",
    "defaultModel": "command-a-03-2025",
    "timeoutMs": 60000,
    "freeModels": [
      "command-a-03-2025",
      "command-r7b-12-2024"
    ],
    "freeAccess": "Free trial key; trial chat calls limited to 1,000 per month and 20 requests per minute for listed chat models.",
    "privacy": "Trial API data handling follows Cohere trial and privacy terms; verify account controls before sensitive use.",
    "source": "https://docs.cohere.com/v2/docs/rate-limits",
    "quota": {"window": "month", "limit": 1000, "unit": "requests", "known": "published", "note": "Trial key: 1,000 chat calls/month, 20/minute (Cohere rate-limit docs).", "resetNote": "Monthly window; exact reset day follows your trial start, countdown assumes the 1st (UTC)."}
  },
  {
    "id": "nvidia",
    "label": "NVIDIA NIM",
    "requiresKey": true,
    "keyUrl": "https://build.nvidia.com/",
    "endpoint": "https://integrate.api.nvidia.com/v1",
    "defaultModel": "nvidia/nemotron-3.5-lightning-30b-a3b",
    "timeoutMs": 90000,
    "freeModels": [
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      "nvidia/nemotron-3.5-super-vl-120b-a12b"
    ],
    "freeAccess": "Selected hosted endpoints are marked Free Endpoint for development; individual limits are not uniformly published.",
    "privacy": "NVIDIA API Catalog terms and model publisher data terms apply; check endpoint details before sensitive use.",
    "source": "https://build.nvidia.com/models",
    "quota": {"window": null, "limit": null, "unit": "requests", "known": "unknown", "note": "Free Endpoint limits are not uniformly published.", "resetNote": null}
  },
  {
    "id": "openrouter",
    "label": "OpenRouter · Free Models",
    "requiresKey": true,
    "keyUrl": "https://openrouter.ai/settings/keys",
    "endpoint": "https://openrouter.ai/api/v1",
    "defaultModel": "openrouter/free",
    "timeoutMs": 90000,
    "freeModels": [
      "openrouter/free"
    ],
    "freeAccess": "Free-model routing; current Free plan limit is 20 requests/minute and 50/day. Free model availability changes.",
    "privacy": "Data handling depends on the routed upstream provider and model; the selected provider can change between requests.",
    "source": "https://openrouter.ai/collections/free-models",
    "quota": {"window": "day", "limit": 50, "unit": "requests", "known": "published", "note": "Free plan: 50 free-model requests/day, 20/minute (OpenRouter free-models page).", "resetNote": "Daily limit resets at 00:00 UTC."}
  },
  {
    "id": "pollinations",
    "label": "Pollinations (keyless)",
    "requiresKey": false,
    "endpoint": "https://text.pollinations.ai",
    "defaultModel": "openai",
    "timeoutMs": 60000,
    "freeModels": [
      "openai"
    ],
    "freeAccess": "Genuinely keyless anonymous lane (proven live), but capped at 100 replies/day per IP — and the hub shares Cloudflare egress IPs, so that cap is often already used up by others and calls fail with HTTP 402 until 00:00 UTC. Bonus lane only; the router falls back past it automatically.",
    "privacy": "Prompts go to Pollinations and its upstream model providers under their terms. Do not send confidential or sensitive data.",
    "source": "https://pollinations.ai",
    "quota": {"window": "day", "limit": 100, "unit": "requests", "known": "estimated", "note": "100 replies/day per IP (per Pollinations error message). The hub shares egress IPs, so the real remaining allowance is usually lower than this meter suggests — your counts here are hub calls only.", "resetNote": "Resets 00:00 UTC."}
  },
  {
    "id": "mistral",
    "label": "Mistral AI (not free)",
    "requiresKey": true,
    "keyUrl": "https://console.mistral.ai/api-keys",
    "endpoint": "https://api.mistral.ai/v1",
    "defaultModel": "mistral-small-latest",
    "timeoutMs": 60000,
    "freeModels": [
      "mistral-small-latest"
    ],
    "freeAccess": "NOT a free lane: Mistral ended free API access in Nov 2026 — Free mode keys get HTTP 402 until pay-as-you-go billing is enabled. Added only so a key you already pay for can plug in; the hub will never spend for you.",
    "privacy": "Mistral API terms apply; check your workspace data controls before sensitive use.",
    "source": "https://help.mistral.ai/en/articles/698531-why-am-i-hitting-api-rate-limits-and-how-do-i-increase-them",
    "quota": {"window": null, "limit": null, "unit": "requests", "known": "unknown", "note": "Paid lane — limits depend on your Mistral plan/tier.", "resetNote": null}
  },
  {
    "id": "cerebras",
    "label": "Cerebras (trial only)",
    "requiresKey": true,
    "keyUrl": "https://cloud.cerebras.ai",
    "endpoint": "https://api.cerebras.ai/v1",
    "defaultModel": "gpt-oss-120b",
    "timeoutMs": 60000,
    "freeModels": [
      "gpt-oss-120b"
    ],
    "freeAccess": "No permanent free tier: new accounts get a one-time $5 trial credit (30 days) only after adding a payment method. Added so a trial key can plug in; nothing here charges you by itself.",
    "privacy": "Cerebras API terms apply; check account data controls before sensitive use.",
    "source": "https://inference-docs.cerebras.ai/support/rate-limits",
    "quota": {"window": "day", "limit": null, "unit": "tokens", "known": "estimated", "note": "Trial limits reported as 5 requests/minute and 1M tokens/day on gpt-oss-120b; your dashboard Limits page is authoritative.", "resetNote": "Token buckets refill continuously, no fixed reset."}
  }
];
export function getProvider(id){return PROVIDERS.find(provider=>provider.id===id)??null;}
export function getCredentialProviders(){return PROVIDERS.filter(provider=>provider.requiresKey);}
export function getDefaultModel(id){return getProvider(id)?.defaultModel??null;}
export function getProviderTimeout(id){return getProvider(id)?.timeoutMs??60000;}
