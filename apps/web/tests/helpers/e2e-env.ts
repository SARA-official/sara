import { test } from '@playwright/test'

function normalizeBaseUrl(name: 'PLAYWRIGHT_BASE_URL' | 'PLAYWRIGHT_CORE_BASE_URL', value: string) {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${name} must be an absolute HTTP(S) URL.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must use HTTP or HTTPS.`)
  }
  return value.replace(/\/+$/, '')
}

function requireWebBaseUrl() {
  const configured = process.env.PLAYWRIGHT_BASE_URL?.trim()
  if (!configured) {
    throw new Error(
      'PLAYWRIGHT_BASE_URL is required. Start an explicit non-production preview; Playwright will not start a server or use reserved production ports.'
    )
  }
  return normalizeBaseUrl('PLAYWRIGHT_BASE_URL', configured)
}

function readCoreBaseUrl(webBaseUrl: string) {
  const configured = process.env.PLAYWRIGHT_CORE_BASE_URL?.trim()
  if (!configured) return webBaseUrl
  return normalizeBaseUrl('PLAYWRIGHT_CORE_BASE_URL', configured)
}

export const WEB_BASE_URL = requireWebBaseUrl()
export const CORE_BASE_URL = readCoreBaseUrl(WEB_BASE_URL)

export function readConfiguredBaseUrl(name: 'PLAYWRIGHT_BASE_URL' | 'PLAYWRIGHT_CORE_BASE_URL') {
  const configured = process.env[name]?.trim()
  return configured ? normalizeBaseUrl(name, configured) : null
}

export const E2E_AUTH_SKIP_REASON =
  'Set SARA_E2E_EMAIL and SARA_E2E_PASSWORD to run tests that require an existing account.'

export type E2EAuth = Readonly<{
  email: string
  password: string
}>

export function requireE2EAuth(): E2EAuth {
  const email = process.env.SARA_E2E_EMAIL?.trim()
  const password = process.env.SARA_E2E_PASSWORD

  if (!email || !password) {
    test.skip(true, E2E_AUTH_SKIP_REASON)
    throw new Error(E2E_AUTH_SKIP_REASON)
  }

  return { email, password }
}

export const E2E_AUTH: E2EAuth = {
  get email() {
    return requireE2EAuth().email
  },
  get password() {
    return requireE2EAuth().password
  },
}

export function hasE2EAuth(): boolean {
  return Boolean(process.env.SARA_E2E_EMAIL?.trim() && process.env.SARA_E2E_PASSWORD)
}
