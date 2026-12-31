/**
 * Naming rules for tenant provider credentials.
 *
 * A credential's name is its identity: the workspace may hold only one key per
 * name, so the suggestion offered here has to be specific enough that a second
 * OpenAI-compatible provider never lands on an existing key's name. Mirrors
 * `detectProviderName` / `deriveProviderNameFromBaseUrl` in apps/core
 * (`src/services/ApiKeyService.ts`); the server validates independently.
 */

export const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/**
 * Names SARA writes on the tenant's behalf, which a user must not take: search
 * settings own `brave`/`serper` and the universal connector owns
 * `uconnector.<id>`. A user key under one of these would be destroyed the next
 * time that flow saves. Mirrors `isReservedProviderName` in apps/core; the
 * server refuses these independently.
 */
const RESERVED_PROVIDER_NAMES = ['brave', 'serper']
const RESERVED_PROVIDER_NAME_PREFIXES = ['uconnector.']

export function isReservedProviderName(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return (
    RESERVED_PROVIDER_NAMES.includes(normalized) ||
    RESERVED_PROVIDER_NAME_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  )
}

const KNOWN_PROVIDER_HOSTS: ReadonlyArray<readonly [string, string]> = [
  ['z.ai', 'zai'],
  ['bigmodel.cn', 'zai'],
  ['deepseek.com', 'deepseek'],
  ['openrouter.ai', 'openrouter'],
  ['groq.com', 'groq'],
  ['jina.ai', 'jina'],
  ['aliyuncs.com', 'qwen'],
  ['moonshot.cn', 'moonshot'],
  ['moonshot.ai', 'moonshot'],
  ['mistral.ai', 'mistral'],
  ['together.xyz', 'together'],
  ['fireworks.ai', 'fireworks'],
  ['perplexity.ai', 'perplexity'],
  ['generativelanguage.googleapis.com', 'google'],
  ['api.openai.com', 'openai'],
  ['anthropic.com', 'anthropic'],
  ['cohere.ai', 'cohere'],
]

const HOST_LABEL_NOISE = new Set([
  'api',
  'www',
  'v1',
  'com',
  'net',
  'org',
  'io',
  'ai',
  'cn',
  'co',
  'dev',
  'app',
  'cloud',
])

/** Makes any user input safe to use as a name, without rejecting it outright. */
export function slugifyProviderName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
}

export function deriveProviderNameFromBaseUrl(baseUrl: string): string | null {
  let host: string
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return null
  }

  const labels = host.split('.').filter((label) => label && !HOST_LABEL_NOISE.has(label))
  const candidate = labels[0]
  if (!candidate) return null

  const slug = slugifyProviderName(candidate)
  return slug.length > 0 ? slug : null
}

/**
 * The name prefilled into the add-key form. Editable — this is a starting
 * point, not a decision.
 */
export function suggestProviderName(baseUrl: string, providerType: string): string {
  if (!baseUrl) return slugifyProviderName(providerType)

  const url = baseUrl.toLowerCase()
  for (const [needle, name] of KNOWN_PROVIDER_HOSTS) {
    if (url.includes(needle)) return name
  }

  return deriveProviderNameFromBaseUrl(baseUrl) ?? slugifyProviderName(providerType)
}

/** Fired on `window` after a provider key was added or removed on the integrations page. */
export const PROVIDER_KEYS_CHANGED_EVENT = 'sara:provider-keys-changed'
