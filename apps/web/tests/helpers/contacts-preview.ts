/**
 * A browser-level `/contacts` preview against a local Web server with no Core behind it.
 *
 * The route is authenticated and data-backed. This helper supplies an inert Supabase-shaped
 * session and deterministic browser interceptions for every API read the shell and route perform.
 * No request is allowed to fall through to Core: the final API handler records and fulfils every
 * otherwise-unmatched request.
 */

import type { BrowserContext, Page, Route } from '@playwright/test'

import { MODULE_CATALOG, getDefaultModuleStates } from '../../src/lib/modules/catalog'

export const CONTACTS_PREVIEW_TIME = '2026-08-08T10:00:00.000Z'
export const CONTACTS_PREVIEW_TENANT_ID = 'tenant-1'
export const CONTACTS_PREVIEW_USER_ID = 'user-1'

const SESSION_USER = {
  id: CONTACTS_PREVIEW_USER_ID,
  aud: 'authenticated',
  role: 'authenticated',
  email: 'contacts-preview@example.com',
  app_metadata: { provider: 'email', tenant_id: CONTACTS_PREVIEW_TENANT_ID },
  user_metadata: { full_name: 'Contacts Preview', tenant_id: CONTACTS_PREVIEW_TENANT_ID },
  created_at: '2026-01-01T00:00:00.000Z',
} as const

function previewSession() {
  const issuedAt = Math.floor(Date.parse(CONTACTS_PREVIEW_TIME) / 1000)
  return {
    access_token: 'contacts-preview-not-a-real-token',
    token_type: 'bearer',
    expires_in: 86_400,
    expires_at: issuedAt + 86_400,
    refresh_token: 'contacts-preview-not-a-real-refresh',
    user: SESSION_USER,
  }
}

function assertLocalPreviewUrl(baseUrl: string): URL {
  const parsed = new URL(baseUrl)
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (!isLoopback) {
    throw new Error('The contacts preview may only run against localhost or a loopback address.')
  }
  if (parsed.port === '3000' || parsed.port === '3001') {
    throw new Error('The contacts preview may not use the reserved production ports 3000 or 3001.')
  }
  return parsed
}

/** Seeds an inert session cookie, while refusing non-local and live production targets. */
export async function seedPreviewSession(context: BrowserContext, baseUrl: string): Promise<void> {
  const { hostname } = assertLocalPreviewUrl(baseUrl)
  const value = `base64-${Buffer.from(JSON.stringify(previewSession())).toString('base64')}`
  const label = hostname.split('.')[0]

  await context.addCookies(
    [`sb-${label}-auth-token`, 'sb-localhost-auth-token'].map((name) => ({
      name,
      value,
      domain: hostname,
      path: '/',
      httpOnly: false,
      secure: false,
      sameSite: 'Lax' as const,
    }))
  )
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  })
}

function moduleSettings() {
  return {
    version: 'v1',
    modules: getDefaultModuleStates(),
    order: MODULE_CATALOG.map((module) => module.key),
    catalog: MODULE_CATALOG.map((module) => ({
      key: module.key,
      label: module.label,
      href: module.href,
      description: module.description,
    })),
  }
}

const CONTACT_FILTER_OPTIONS = {
  contacts: [{ id: '1', first_name: 'Ada', last_name: 'Lovelace', email: null }],
  contactTotal: 1,
  tags: [{ value: 'vip', count: 1 }],
  tagTotal: 1,
  limit: 50,
}

const ENRICHED_CONTACTS = {
  people: [
    {
      id: '1',
      first_name: 'Ada',
      last_name: 'Lovelace',
      tenant_id: CONTACTS_PREVIEW_TENANT_ID,
      created_at: CONTACTS_PREVIEW_TIME,
      updated_at: CONTACTS_PREVIEW_TIME,
    },
  ],
  total: 1,
  page: 1,
  pageSize: 50,
}

const WORKSPACE_STUBS: readonly [RegExp, unknown][] = [
  [/\/api\/settings\/modules/, moduleSettings],
  [/\/api\/user\/preferences/, { data: {}, preferences: {} }],
  [/\/api\/user\/notifications\/summary/, { unread: 0, total: 0 }],
  [/\/api\/user\/notifications/, { notifications: [], total: 0 }],
  [
    /\/api\/user\/profile/,
    { data: { id: CONTACTS_PREVIEW_USER_ID, full_name: 'Contacts Preview' } },
  ],
  [/\/api\/tenants/, [{ id: CONTACTS_PREVIEW_TENANT_ID, name: 'Preview' }]],
  [
    /\/api\/me\b/,
    {
      id: CONTACTS_PREVIEW_USER_ID,
      tenant_id: CONTACTS_PREVIEW_TENANT_ID,
      current_tenant: { id: CONTACTS_PREVIEW_TENANT_ID, name: 'Preview' },
    },
  ],
  [/\/api\/employees/, []],
  [/\/api\/hats/, []],
  [/\/api\/tasks\/events/, { events: [] }],
  [/\/api\/activity-events/, { accepted: 0 }],
]

export interface ContactsPreview {
  /** Every intercepted API call, as `METHOD /path`, in order. */
  requests: string[]
}

/**
 * Answers everything `/contacts` asks for on the way in.
 *
 * Register scenario-specific routes after calling this function. Playwright gives the most
 * recently registered route precedence, and this helper deliberately installs a catch-all first.
 */
export async function installContactsPreview(page: Page): Promise<ContactsPreview> {
  const requests: string[] = []

  await page.clock.setFixedTime(new Date(CONTACTS_PREVIEW_TIME))

  await page.route('**/auth/v1/**', (route) =>
    json(route, { user: SESSION_USER, session: previewSession() })
  )

  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    requests.push(`${method} ${url.pathname}${url.search}`)

    if (url.pathname === '/api/tenant/current') {
      return json(route, { id: CONTACTS_PREVIEW_TENANT_ID, name: 'Preview' })
    }
    if (url.pathname === '/api/contacts-enhanced/filter-options') {
      return json(route, CONTACT_FILTER_OPTIONS)
    }
    if (url.pathname === '/api/contacts-enhanced/enriched') {
      return json(route, ENRICHED_CONTACTS)
    }
    if (url.pathname === '/api/companies') return json(route, [])
    if (url.pathname === '/api/projects') return json(route, [])

    for (const [pattern, body] of WORKSPACE_STUBS) {
      if (pattern.test(url.pathname)) return json(route, typeof body === 'function' ? body() : body)
    }

    return json(route, { data: [], items: [], results: [], total: 0 })
  })

  return { requests }
}
