/**
 * API/Supabase URL resolution helpers.
 *
 * Best-practice behavior:
 * - Prefer explicit environment configuration.
 * - Fallback to host-aware defaults in the browser.
 * - Avoid hardcoded infrastructure addresses in source.
 */

function isIpv4Host(hostname: string): boolean {
  return /^(\d+\.){3}\d+$/.test(hostname)
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

function isInsecureEnvUrlForSecurePage(url: string): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  if (window.location.protocol !== 'https:') {
    return false
  }

  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function resolveBrowserApiBaseUrl(): string {
  const { hostname, port, origin, protocol } = window.location

  // Local/dev setup commonly serves web on :3000 and API on :3001.
  if (port === '3000') {
    return `${protocol}//${hostname}:3001`
  }

  // Hosted setup should use same-origin app proxies to avoid browser CORS
  // and keep auth/session handling consistent.
  if (hostname.startsWith('app.')) {
    return origin
  }

  // Reverse-proxy setup (Caddy/Nginx): API is available on same origin via /api.
  return origin
}

function resolveBrowserSupabaseUrl(): string {
  const { protocol, hostname, port, origin } = window.location

  // Local/dev setup commonly serves Supabase API on :54321.
  if (port === '3000') {
    return `${protocol}//${hostname}:54321`
  }

  // Reverse-proxy setup routes Supabase paths on same origin.
  return origin
}

export function getApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    return resolveBrowserApiBaseUrl()
  }

  const envUrl = process.env.NEXT_PUBLIC_API_URL
  if (envUrl && envUrl.trim()) {
    const normalized = trimTrailingSlash(envUrl.trim())
    if (isInsecureEnvUrlForSecurePage(normalized)) {
      return resolveBrowserApiBaseUrl()
    }
    return normalized
  }

  if (typeof window === 'undefined') {
    return 'http://localhost:3001'
  }

  return resolveBrowserApiBaseUrl()
}

/**
 * The plugin gateway's public origin, e.g. `https://plugins.example`. Read from
 * `NEXT_PUBLIC_PLUGIN_GATEWAY_ORIGIN` (the browser-exposed counterpart of Core's
 * `SARA_PLUGIN_GATEWAY_ORIGIN`, `apps/core/src/plugins/gateway/config.ts`). `null` when unset or
 * malformed: absent gateway configuration is a fact the caller renders, not a value to guess at.
 */
export function getPluginGatewayOrigin(): string | null {
  const raw = process.env.NEXT_PUBLIC_PLUGIN_GATEWAY_ORIGIN?.trim()
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null
    return url.origin === raw ? raw : null
  } catch {
    return null
  }
}

export function getSupabaseUrl(): string {
  if (typeof window !== 'undefined' && window.location.port === '3000') {
    return resolveBrowserSupabaseUrl()
  }

  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (envUrl && envUrl.trim()) {
    const normalized = trimTrailingSlash(envUrl.trim())
    if (isInsecureEnvUrlForSecurePage(normalized)) {
      return resolveBrowserSupabaseUrl()
    }
    return normalized
  }

  if (typeof window === 'undefined') {
    return 'http://localhost:54321'
  }

  return resolveBrowserSupabaseUrl()
}

/**
 * Rewrites storage URLs to the current access path where needed.
 *
 * - Domain/proxy access: route /storage/* through current origin.
 * - Standard local dev on :3000: route storage to the Supabase local port.
 * - Preview/direct app ports: route /storage/* through the current origin.
 */
export function rewriteStorageUrl(url: string | null): string | null {
  if (!url) return null
  if (typeof window === 'undefined') return url

  let parsed: URL
  try {
    parsed = new URL(url, window.location.origin)
  } catch {
    return url
  }

  if (!parsed.pathname.startsWith('/storage/')) {
    return url
  }

  const { origin, protocol, hostname, port } = window.location

  if (!isIpv4Host(hostname)) {
    return `${origin}${parsed.pathname}${parsed.search}${parsed.hash}`
  }

  if (port !== '3000') {
    return `${origin}${parsed.pathname}${parsed.search}${parsed.hash}`
  }

  const storagePort = parsed.port || '54321'
  return `${protocol}//${hostname}:${storagePort}${parsed.pathname}${parsed.search}${parsed.hash}`
}
