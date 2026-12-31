/**
 * A browser-level `/chat` preview against a Web dev server with no Core behind it.
 *
 * `/chat` is authenticated and data-backed, so a real browser cannot reach it without a session and
 * without answers to the workspace reads the shell performs on the way in. Both are supplied here,
 * in the browser, and nowhere else: no server is started, no environment is mutated, and nothing is
 * written anywhere. That is deliberate — what these suites test is the *client runtime* (the stream
 * session, the query cache, the composer's own state machine), and a fixed set of interceptions is
 * the only way to script the exact sequence a run has to survive.
 *
 * Three rules hold for every caller:
 *
 * - **Every request is answered here.** An unrouted request would reach the dev server, which would
 *   proxy it to a Core that is not running, and the resulting failure would be attributed to the
 *   thing under test. `installChatPreview` therefore ends with a catch-all.
 * - **The session is synthetic and inert.** It is a cookie shaped like a Supabase session with an
 *   obviously fake token; `auth/v1` is intercepted, so it authenticates against nothing.
 * - **Time is fixed.** The shell prints a clock, so anything captured from this preview would
 *   otherwise differ every minute.
 */

import type { BrowserContext, Page, Route } from '@playwright/test'

import { MODULE_CATALOG, getDefaultModuleStates } from '../../src/lib/modules/catalog'

/** The instant every preview renders at. Matches the visual harness's fixed time. */
export const CHAT_PREVIEW_TIME = '2026-08-08T10:00:00.000Z'

export const CHAT_PREVIEW_TENANT_ID = '00000000-0000-4000-8000-0000000000ff'
export const CHAT_PREVIEW_USER_ID = '00000000-0000-4000-8000-000000000001'
export const CHAT_PREVIEW_THREAD_ID = '00000000-0000-4000-8000-00000000a001'

/**
 * The synthetic session.
 *
 * `@supabase/ssr` keeps the session in a cookie whose name is derived from the Supabase URL's first
 * hostname label. In this preview the browser resolves that URL to the page's own origin, so for a
 * `127.0.0.1` preview the name is `sb-127-auth-token`. Both spellings are set, so the harness does
 * not silently stop authenticating if the preview moves to `localhost`.
 */
const SESSION_USER = {
  id: CHAT_PREVIEW_USER_ID,
  aud: 'authenticated',
  role: 'authenticated',
  email: 'chat-preview@example.com',
  app_metadata: { provider: 'email', tenant_id: CHAT_PREVIEW_TENANT_ID },
  user_metadata: { full_name: 'Chat Preview', tenant_id: CHAT_PREVIEW_TENANT_ID },
  created_at: '2026-01-01T00:00:00.000Z',
} as const

function previewSession() {
  const issuedAt = Math.floor(Date.parse(CHAT_PREVIEW_TIME) / 1000)
  return {
    access_token: 'chat-preview-not-a-real-token',
    token_type: 'bearer',
    expires_in: 86_400,
    expires_at: issuedAt + 86_400,
    refresh_token: 'chat-preview-not-a-real-refresh',
    user: SESSION_USER,
  }
}

export async function seedPreviewSession(context: BrowserContext, baseUrl: string): Promise<void> {
  const { hostname } = new URL(baseUrl)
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

/**
 * Module visibility, answered with the product's own defaults.
 *
 * This is not decoration. The module route boundary blocks — and then *redirects away from* — any
 * route whose module is not active, so an empty map would bounce the preview to
 * `/settings/modules` and every assertion after that would be about the wrong page.
 */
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

/** The workspace reads the shell performs before `/chat` renders, answered as an empty workspace. */
const WORKSPACE_STUBS: readonly [RegExp, unknown][] = [
  [/\/api\/settings\/modules/, moduleSettings],
  [/\/api\/user\/preferences/, { data: {}, preferences: {} }],
  [/\/api\/user\/notifications\/summary/, { unread: 0, total: 0 }],
  [/\/api\/user\/notifications/, { notifications: [], total: 0 }],
  [/\/api\/user\/profile/, { data: { id: CHAT_PREVIEW_USER_ID, full_name: 'Chat Preview' } }],
  [/\/api\/tenants/, { data: [{ id: CHAT_PREVIEW_TENANT_ID, name: 'Preview' }] }],
  [/\/api\/me\b/, { data: { id: CHAT_PREVIEW_USER_ID, tenant_id: CHAT_PREVIEW_TENANT_ID } }],
  [/\/api\/employees/, []],
  [/\/api\/hats/, []],
  [/\/api\/tasks\/events/, { events: [] }],
  [/\/api\/activity-events/, { accepted: 0 }],
  [/\/api\/chat\/engine-presets/, []],
]

/** The thread a first message creates. Always the same id, so a scenario can address it. */
function createdThread() {
  return {
    id: CHAT_PREVIEW_THREAD_ID,
    tenant_id: CHAT_PREVIEW_TENANT_ID,
    title: 'Preview conversation',
    created_at: CHAT_PREVIEW_TIME,
    updated_at: CHAT_PREVIEW_TIME,
    archived: false,
  }
}

/** The persisted row a message write answers with, echoing what was sent. */
function createdMessage(body: unknown) {
  const sent = (body ?? {}) as { content?: unknown; role?: unknown }
  return {
    id: '00000000-0000-4000-8000-00000000b001',
    thread_id: CHAT_PREVIEW_THREAD_ID,
    role: typeof sent.role === 'string' ? sent.role : 'user',
    content: typeof sent.content === 'string' ? sent.content : '',
    created_at: CHAT_PREVIEW_TIME,
    semantic_type: 'plain',
    message_key: null,
    message_params: {},
    sources: [],
  }
}

export interface ChatPreviewOptions {
  /** Threads the sidebar lists. Empty by default: the entry screen is the default preview. */
  threads?: readonly unknown[]
  /** Rows the thread starts with. */
  messages?: readonly unknown[]
}

export interface ChatPreview {
  /** Every intercepted API call, as `METHOD /path`, in order. */
  requests: string[]
  /**
   * The thread's rows, live.
   *
   * The product reads an answer back from the thread rather than painting the stream's own draft
   * into the transcript: when a `persisted_message` frame arrives, the screen invalidates the
   * messages query. A scenario that streams an answer must therefore put that answer in here, or the
   * refetch will correctly find nothing.
   */
  messages: unknown[]
  /** Registers a persisted assistant answer, so the refetch after `persisted_message` finds it. */
  answer: (content: string, id?: string) => Record<string, unknown>
}

/**
 * Answers everything `/chat` asks for on the way in.
 *
 * Register scenario-specific routes (the stream) *before* calling this: Playwright matches the most
 * recently added handler first, and this installs a catch-all.
 */
export async function installChatPreview(
  page: Page,
  options: ChatPreviewOptions = {}
): Promise<ChatPreview> {
  const requests: string[] = []
  const threads = options.threads ?? []
  const messages: unknown[] = [...(options.messages ?? [])]

  await page.clock.setFixedTime(new Date(CHAT_PREVIEW_TIME))

  // The auth endpoint never validates anything: the session lives in the cookie.
  await page.route('**/auth/v1/**', (route) =>
    json(route, { user: SESSION_USER, session: previewSession() })
  )

  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    const path = `${url.pathname}${url.search}`
    requests.push(`${method} ${path}`)

    // Writes answer with the created row and keep it; reads answer with the thread so far.
    if (/\/api\/chat\/threads\/[^/]+\/messages/.test(url.pathname)) {
      if (method === 'POST') {
        const row = createdMessage(route.request().postDataJSON())
        messages.push(row)
        return json(route, row)
      }
      return json(route, messages)
    }
    if (/\/api\/chat\/threads/.test(url.pathname)) {
      if (method === 'POST') return json(route, createdThread())
      // The list endpoint answers with an envelope; the sidebar pages through `total`.
      return json(route, { threads, total: threads.length })
    }

    for (const [pattern, body] of WORKSPACE_STUBS) {
      if (pattern.test(url.pathname)) return json(route, typeof body === 'function' ? body() : body)
    }

    // Anything unnamed still gets a shaped, empty answer rather than reaching a Core that is down.
    return json(route, { data: [], items: [], results: [], total: 0 })
  })

  return {
    requests,
    messages,
    answer(content, id = '00000000-0000-4000-8000-00000000b002') {
      const row = {
        id,
        thread_id: CHAT_PREVIEW_THREAD_ID,
        role: 'assistant',
        content,
        created_at: CHAT_PREVIEW_TIME,
        semantic_type: 'plain',
        message_key: null,
        message_params: {},
        sources: [],
      }
      const existing = messages.findIndex((row_) => (row_ as { id?: string }).id === id)
      if (existing >= 0) messages[existing] = row
      else messages.push(row)
      return row
    },
  }
}

/** One SSE frame, in the transport's wire format. */
export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** Fulfils a stream request with a scripted body. */
export function fulfillStream(route: Route, body: string) {
  return route.fulfill({
    status: 200,
    contentType: 'text/event-stream',
    headers: { 'cache-control': 'no-cache', connection: 'keep-alive' },
    body,
  })
}
