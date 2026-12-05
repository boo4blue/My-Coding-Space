export const PROVIDERS = [
  {
    "id": "workers-ai",
    "label": "Cloudflare Workers AI",
    "requiresKey": false,
    "endpoint": "workers-binding",
    "defaultModel": "@cf/meta/llama-3.1-8b-instruct-fast",
    "freeModels": [
      "@cf/meta/llama-3.1-8b-instruct-fast"
    ],
    "freeAccess": "Included free allowance: 10,000 Neurons per day on Workers Free; model consumption varies.",
    "privacy": "Cloudflare states Workers AI inputs and outputs are not used to train its models. Check current terms.",
    "source": "https://developers.cloudflare.com/workers-ai/platform/pricing/"
  },
  {
    "id": "gemini",
    "label": "Google Gemini API",
    "requiresKey": true,
    "keyUrl": "https://aistudio.google.com/app/apikey",
    "endpoint": "https://generativelanguage.googleapis.com/v1beta",
    "defaultModel": "gemini-3.8-flash",
    "freeModels": [
      "gemini-3.8-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash-lite"
    ],
    "freeAccess": "Recurring free tier for selected models; per-project/model quotas are shown in AI Studio and can change.",
    "privacy": "Google may use free-tier prompts and responses to improve its products. Do not send confidential or sensitive data under the free tier.",
    "source": "https://ai.google.dev/gemini-api/docs/pricing"
  },
  {
    "id": "groq",
    "label": "Groq",
    "requiresKey": true,
    "keyUrl": "https://console.groq.com/keys",
    "endpoint": "https://api.groq.com/openai/v1",
    "defaultModel": "openai/gpt-oss-120b",
    "freeModels": [
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
      "qwen/qwen3.8-27b"
    ],
    "freeAccess": "Recurring Free plan with per-model request and token caps; account Limits page is authoritative.",
    "privacy": "Review Groq data controls and current terms before sending confidential data.",
    "source": "https://console.groq.com/docs/rate-limits"
  },
  {
    "id": "cohere",
    "label": "Cohere",
    "requiresKey": true,
    "keyUrl": "https://dashboard.cohere.com/api-keys",
    "endpoint": "https://api.cohere.com/v2",
    "defaultModel": "command-a-03-2025",
    "freeModels": [
      "command-a-03-2025",
      "command-r7b-12-2024"
    ],
    "freeAccess": "Free trial key; trial chat calls limited to 1,000 per month and 20 requests per minute for listed chat models.",
    "privacy": "Trial API data handling follows Cohere trial and privacy terms; verify account controls before sensitive use.",
    "source": "https://docs.cohere.com/v2/docs/rate-limits"
  },
  {
    "id": "sambanova",
    "label": "SambaNova Cloud",
    "requiresKey": true,
    "keyUrl": "https://cloud.sambanova.ai/dashboard",
    "endpoint": "https://api.sambanova.ai/v1",
    "defaultModel": "GLM-5.3",
    "freeModels": [
      "GLM-5.3",
      "gpt-oss-120b"
    ],
    "freeAccess": "Free developer allowance for eligible models when no payment method is linked; preview terms and availability can change.",
    "privacy": "Check SambaNova developer terms and retention controls for your account before sending confidential data.",
    "source": "https://cloud.sambanova.ai/dashboard"
  },
  {
    "id": "nvidia",
    "label": "NVIDIA NIM",
    "requiresKey": true,
    "keyUrl": "https://build.nvidia.com/",
    "endpoint": "https://integrate.api.nvidia.com/v1",
    "defaultModel": "nvidia/nemotron-3.5-lightning-30b-a3b",
    "freeModels": [
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      "nvidia/nemotron-3.5-super-vl-120b-a12b"
    ],
    "freeAccess": "Selected hosted endpoints are marked Free Endpoint for development; individual limits are not uniformly published.",
    "privacy": "NVIDIA API Catalog terms and model publisher data terms apply; check endpoint details before sensitive use.",
    "source": "https://build.nvidia.com/models"
  },
  {
    "id": "openrouter",
    "label": "OpenRouter · Free Models",
    "requiresKey": true,
    "keyUrl": "https://openrouter.ai/settings/keys",
    "endpoint": "https://openrouter.ai/api/v1",
    "defaultModel": "openrouter/free",
    "freeModels": [
      "openrouter/free"
    ],
    "freeAccess": "Free-model routing; current Free plan limit is 20 requests/minute and 50/day. Free model availability changes.",
    "privacy": "Data handling depends on the routed upstream provider and model; the selected provider can change between requests.",
    "source": "https://openrouter.ai/collections/free-models"
  }
];
export function getProvider(id){return PROVIDERS.find(provider=>provider.id===id)??null;}
export function getCredentialProviders(){return PROVIDERS.filter(provider=>provider.requiresKey);}
export function getDefaultModel(id){return getProvider(id)?.defaultModel??null;}
