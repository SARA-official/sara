import { AsyncLocalStorage } from 'node:async_hooks'

type DemoOrigin = 'https://demo.hosted-sara.example' | 'https://dev.hosted-sara.example'
const demoOrigin = new AsyncLocalStorage<DemoOrigin>()

/** Only the Demo API ingress selects the public site. Never mutate the process URL between requests. */
export function withDemoPublicOrigin(origin: DemoOrigin, next: () => void): void {
  demoOrigin.run(origin, next)
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

function configuredPublicUrl(env: NodeJS.ProcessEnv) {
  return demoOrigin.getStore() ?? (env.PUBLIC_URL || env.APP_PUBLIC_URL || env.NEXT_PUBLIC_APP_URL)?.trim()
}

export function getPublicAppUrl(): string {
  return trimTrailingSlash(configuredPublicUrl(process.env) || 'http://localhost:3000')
}

export function getAllowedAppRedirectOrigins(): Set<string> {
  const site = demoOrigin.getStore()
  if (site) return new Set([site])
  const publicUrl = getPublicAppUrl()
  const origins = new Set<string>([
    publicUrl,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ])

  try {
    origins.add(new URL(publicUrl).origin)
  } catch {
    // Keep the raw configured value only.
  }

  return origins
}

export function safeAppRedirect(candidate: string | undefined, fallback: string): string {
  if (!candidate) return fallback

  try {
    const parsed = new URL(candidate)
    return getAllowedAppRedirectOrigins().has(parsed.origin) ? candidate : fallback
  } catch {
    return fallback
  }
}

export function rewriteSupabasePublicUrl(url: string): string {
  const publicUrl = getPublicAppUrl()

  return url
    .replace(/^http:\/\/127\.0\.0\.1:54321/, publicUrl)
    .replace(/^http:\/\/localhost:54321/, publicUrl)
}

/**
 * The OAuth flow is environment-blind.
 *
 * Measured on the running host 2026-08-18: `sara-core-dev-preview` starts with
 * `SARA_RUNTIME_ENVIRONMENT=dev` AND `PUBLIC_URL=https://app.hosted-sara.example`. Every OAuth callback
 * builds its redirect from `getPublicAppUrl()` above, so a user who connects an account on
 * dev.hosted-sara.example is handed back to production - which is deliberately frozen on the 2026-07-22
 * build. The connection did happen; the user is looking at a different system, so it reads as
 * though nothing occurred.
 *
 * The process has both facts and never compared them. This compares them.
 *
 * It reports rather than refuses: failing startup on a mismatch would take an environment down
 * over a value an owner may have set deliberately.
 *
 * Deliberately placed in this existing module rather than a new file: adding any file under
 * apps/core/src moves the TypeScript root-manifest pin, which the affected-typecheck gate refuses
 * until the baseline is deliberately refreshed. This change does not need a root-set change.
 */

export type PublicUrlEnvironmentVerdict =
  | { state: 'ok' }
  | { state: 'unknown'; message: string }
  | { state: 'mismatch'; message: string }

/** Hosts whose environment is known, so a mismatch can be asserted rather than guessed. */
const KNOWN_HOSTS: Readonly<Record<string, 'production' | 'dev' | 'demo'>> = Object.freeze({
  'app.hosted-sara.example': 'production',
  'dev.hosted-sara.example': 'dev',
  'demo.hosted-sara.example': 'demo',
})

/**
 * Compares the declared runtime environment against the host redirects are built from.
 *
 * `unknown` is a deliberate third verdict and is never folded into `ok`. An unset
 * `SARA_RUNTIME_ENVIRONMENT` or an unrecognised host means the check could not look — reporting
 * that as "fine" is the failure this repository has hit repeatedly this week, where something that
 * never ran was indistinguishable from something that passed.
 */
export function describePublicUrlEnvironment(input: {
  runtimeEnvironment?: string | null
  publicUrl?: string | null
}): PublicUrlEnvironmentVerdict {
  const declared = input.runtimeEnvironment?.trim().toLowerCase() || ''
  const rawUrl = input.publicUrl?.trim() || ''

  if (!rawUrl) {
    return {
      state: 'unknown',
      message: 'PUBLIC_URL is not set; redirect targets cannot be checked',
    }
  }

  let host: string
  try {
    host = new URL(rawUrl).host.toLowerCase()
  } catch {
    return {
      state: 'unknown',
      message: `PUBLIC_URL is not a valid URL (${rawUrl}); redirect targets cannot be checked`,
    }
  }

  if (!declared) {
    return {
      state: 'unknown',
      message: `SARA_RUNTIME_ENVIRONMENT is not set; cannot tell whether ${host} is the right redirect target`,
    }
  }

  const hostEnvironment = KNOWN_HOSTS[host]
  if (!hostEnvironment) {
    return {
      state: 'unknown',
      message: `PUBLIC_URL host ${host} is not a known environment host; cannot verify it matches SARA_RUNTIME_ENVIRONMENT=${declared}`,
    }
  }

  const declaredEnvironment =
    declared === 'production' || declared === 'prod'
      ? 'production'
      : declared === 'demo'
        ? 'demo'
        : 'dev'
  if (declaredEnvironment === hostEnvironment) {
    return { state: 'ok' }
  }

  return {
    state: 'mismatch',
    message:
      `SARA_RUNTIME_ENVIRONMENT=${declared} but PUBLIC_URL points at ${host} (${hostEnvironment}). ` +
      'OAuth callbacks and other redirects will send users to the other environment, where the ' +
      'action they just took will appear not to have happened.',
  }
}

/**
 * OAuth redirect URI for the environment this Core serves.
 *
 * The redirect URI is stored per tenant (`integration_oauth_client_config.redirect_uri`), but App
 * and Dev share one database and therefore one tenant row: a URI stored as
 * https://app.hosted-sara.example/... sent a reconnect started on dev.hosted-sara.example back to App. The stored
 * value keeps its PATH and query; the ORIGIN becomes this Core's own public origin, but only when
 * that origin is configured explicitly and is one of ours (https on hosted-sara.example / *.hosted-sara.example,
 * or localhost). Anything else returns the stored URI unchanged.
 *
 * The authorize request and the code exchange must both call this, so they send the identical
 * value - the provider rejects a token request whose redirect_uri differs from the authorize one.
 */
export function isOwnPublicOrigin(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1') {
    return url.protocol === 'https:' || url.protocol === 'http:'
  }
  return url.protocol === 'https:' && (host === 'hosted-sara.example' || host.endsWith('.hosted-sara.example'))
}

export function resolveOAuthRedirectUri(
  storedRedirectUri: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const configured = configuredPublicUrl(env)
  if (!configured) return storedRedirectUri

  let origin: URL
  let stored: URL
  try {
    origin = new URL(configured)
    stored = new URL(storedRedirectUri)
  } catch {
    return storedRedirectUri
  }
  if (!isOwnPublicOrigin(origin) || !isOwnPublicOrigin(stored)) return storedRedirectUri

  return `${origin.origin}${stored.pathname}${stored.search}`
}
