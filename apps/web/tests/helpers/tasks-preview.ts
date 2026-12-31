/**
 * A browser-level `/tasks` preview against a Web dev server with no Core behind it.
 *
 * `/tasks` is authenticated and data-backed, so a real browser cannot reach it without a session
 * and without answers to the reads the shell and the route perform on the way in. Both are supplied
 * here, in the browser, and nowhere else: no server is started, no environment is mutated, and
 * nothing is written anywhere. The rules are the chat preview's, for the same reasons:
 *
 * - **Every request is answered here.** An unrouted request would reach the dev server, which would
 *   proxy it to a Core that is not running, and the failure would be attributed to the thing under
 *   test. `installTasksPreview` therefore ends with a catch-all.
 * - **The session is synthetic and inert.** `seedPreviewSession` is reused verbatim: one cookie
 *   shaped like a Supabase session with an obviously fake token, authenticating against nothing.
 * - **Time is fixed.** The shell prints a clock, and the board prints due dates — both would
 *   otherwise differ between two runs of the same capture.
 *
 * The fixture is a board rather than an empty screen on purpose. `/tasks` with nothing in it is a
 * state notice, and a picture of a notice proves the notice; what the baseline has to hold still is
 * the five lanes, the card measures, and the toolbar above them.
 */

import type { BrowserContext, Page, Route } from '@playwright/test'

import type { TaskReadModelItem, TaskReadModelPage } from '@sara/contracts'

import { MODULE_CATALOG, getDefaultModuleStates } from '../../src/lib/modules/catalog'

/** The instant every preview renders at. The same fixed time the chat preview uses. */
export const TASKS_PREVIEW_TIME = '2026-08-08T10:00:00.000Z'

export const TASKS_PREVIEW_TENANT_ID = '00000000-0000-4000-8000-0000000000ff'
export const TASKS_PREVIEW_USER_ID = '00000000-0000-4000-8000-000000000001'
export const TASKS_PREVIEW_BOARD_ID = '00000000-0000-4000-8000-00000000c001'

/**
 * The synthetic session.
 *
 * Its own rather than the chat preview's, because the shell prints the signed-in name in the
 * sidebar: borrowing that session would put "Chat Preview" at the bottom of every tasks baseline.
 *
 * `@supabase/ssr` keeps the session in a cookie whose name is derived from the Supabase URL's first
 * hostname label. In this preview the browser resolves that URL to the page's own origin, so for a
 * `127.0.0.1` preview the name is `sb-127-auth-token`. Both spellings are set, so the harness does
 * not silently stop authenticating if the preview moves to `localhost`.
 */
const SESSION_USER = {
  id: TASKS_PREVIEW_USER_ID,
  aud: 'authenticated',
  role: 'authenticated',
  email: 'tasks-preview@example.com',
  app_metadata: { provider: 'email', tenant_id: TASKS_PREVIEW_TENANT_ID },
  user_metadata: { full_name: 'Tasks Preview', tenant_id: TASKS_PREVIEW_TENANT_ID },
  created_at: '2026-01-01T00:00:00.000Z',
} as const

function previewSession() {
  const issuedAt = Math.floor(Date.parse(TASKS_PREVIEW_TIME) / 1000)
  return {
    access_token: 'tasks-preview-not-a-real-token',
    token_type: 'bearer',
    expires_in: 86_400,
    expires_at: issuedAt + 86_400,
    refresh_token: 'tasks-preview-not-a-real-refresh',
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

/** Module visibility, answered with the product's own defaults — see the chat preview's note. */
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

const PREVIEW_BOARD = { id: TASKS_PREVIEW_BOARD_ID, label: 'Delivery' }

/** One task, with every field the read model publishes filled in exactly once. */
function task(
  id: string,
  fields: Partial<TaskReadModelItem> & Pick<TaskReadModelItem, 'title' | 'status'>
): TaskReadModelItem {
  const completed = fields.progress?.completed ?? 0
  const total = fields.progress?.total ?? 0
  const percent = total === 0 ? 0 : Math.round((completed / total) * 100)

  return {
    id,
    parent_task_id: null,
    description: null,
    priority: 'medium',
    // Never rendered and never branched on: the no-text-inference guard asserts it.
    control_state: 'active',
    due_date: null,
    completed_at: null,
    created_at: TASKS_PREVIEW_TIME,
    updated_at: TASKS_PREVIEW_TIME,
    assignee: null,
    user: null,
    agent: null,
    project: null,
    board: PREVIEW_BOARD,
    initiative: null,
    label_keys: [],
    ...fields,
    progress: fields.progress ?? {
      completed,
      total,
      percent,
      label_key: 'tasks.progress.completed',
      label_params: { completed, total, percent },
    },
  }
}

const PREVIEW_USER = {
  kind: 'user' as const,
  id: TASKS_PREVIEW_USER_ID,
  label: 'Mara Feldman',
  avatar_url: null,
}

const PREVIEW_AGENT = {
  kind: 'agent' as const,
  id: '00000000-0000-4000-8000-00000000d001',
  label: 'Nova',
  avatar_url: null,
}

/**
 * The board the baselines are taken of.
 *
 * Chosen to exercise what the picture is for: every lane occupied, both assignee kinds, all four
 * priorities, a progress count, a due date on each side of the fixed time, and one label. The
 * cancelled task is there because it must *not* be a lane (OD-4) — the board says how many loaded
 * tasks it is not showing, and that sentence is part of the image.
 */
export const TASKS_PREVIEW_ITEMS: TaskReadModelItem[] = [
  task('00000000-0000-4000-8000-00000000e001', {
    title: 'Draft the quarterly delivery plan',
    status: 'backlog',
    priority: 'low',
  }),
  task('00000000-0000-4000-8000-00000000e002', {
    title: 'Collect the outstanding supplier quotes',
    status: 'backlog',
    priority: 'medium',
    assignee: PREVIEW_USER,
    user: {
      id: PREVIEW_USER.id,
      label: PREVIEW_USER.label,
      email: 'mara@example.com',
      avatar_url: null,
    },
  }),
  task('00000000-0000-4000-8000-00000000e003', {
    title: 'Confirm the warehouse handover date',
    status: 'todo',
    priority: 'high',
    due_date: '2026-08-06T10:00:00.000Z',
    label_keys: ['tasks.labels.overdue'],
  }),
  task('00000000-0000-4000-8000-00000000e004', {
    title: 'Reconcile the August invoices',
    status: 'todo',
    priority: 'urgent',
    due_date: '2026-08-08T16:00:00.000Z',
    assignee: PREVIEW_AGENT,
    agent: {
      id: PREVIEW_AGENT.id,
      label: PREVIEW_AGENT.label,
      role: null,
      avatar_url: null,
    },
  }),
  task('00000000-0000-4000-8000-00000000e005', {
    title: 'Rewrite the onboarding checklist',
    status: 'in_progress',
    priority: 'medium',
    progress: {
      completed: 3,
      total: 7,
      percent: 43,
      label_key: 'tasks.progress.completed',
      label_params: { completed: 3, total: 7, percent: 43 },
    },
  }),
  task('00000000-0000-4000-8000-00000000e006', {
    title: 'Prepare the partner review deck',
    status: 'review',
    priority: 'high',
    due_date: '2026-08-12T10:00:00.000Z',
  }),
  task('00000000-0000-4000-8000-00000000e007', {
    title: 'Archive the closed procurement thread',
    status: 'done',
    priority: 'low',
    completed_at: '2026-08-07T09:00:00.000Z',
    label_keys: ['tasks.labels.completed'],
  }),
  task('00000000-0000-4000-8000-00000000e008', {
    title: 'Retire the duplicate vendor record',
    status: 'cancelled',
    priority: 'low',
  }),
]

function readModelPage(items: readonly TaskReadModelItem[]): TaskReadModelPage {
  return {
    items: [...items],
    page_info: {
      page: 1,
      page_size: 50,
      total: items.length,
      total_pages: 1,
      has_next_page: false,
      has_previous_page: false,
    },
  }
}

/** The reads the shell performs before `/tasks` renders, answered as a quiet workspace. */
const WORKSPACE_STUBS: readonly [RegExp, unknown][] = [
  [/\/api\/settings\/modules/, moduleSettings],
  [/\/api\/user\/preferences/, { data: {}, preferences: {} }],
  [/\/api\/user\/notifications\/summary/, { unread: 0, total: 0 }],
  [/\/api\/user\/notifications/, { notifications: [], total: 0 }],
  [/\/api\/user\/profile/, { data: { id: TASKS_PREVIEW_USER_ID, full_name: 'Tasks Preview' } }],
  [/\/api\/tenants/, { data: [{ id: TASKS_PREVIEW_TENANT_ID, name: 'Preview' }] }],
  [/\/api\/me\b/, { data: { id: TASKS_PREVIEW_USER_ID, tenant_id: TASKS_PREVIEW_TENANT_ID } }],
  [/\/api\/employees/, []],
  [/\/api\/hats/, []],
  [/\/api\/tasks\/events/, { events: [] }],
  [/\/api\/activity-events/, { accepted: 0 }],
]

export interface TasksPreviewOptions {
  /** The page the read model answers with. The fixture board by default. */
  items?: readonly TaskReadModelItem[]
}

export interface TasksPreview {
  /** Every intercepted API call, as `METHOD /path`, in order. */
  requests: string[]
}

/**
 * Answers everything `/tasks` asks for on the way in.
 *
 * Register scenario-specific routes *before* calling this: Playwright matches the most recently
 * added handler first, and this installs a catch-all.
 */
export async function installTasksPreview(
  page: Page,
  options: TasksPreviewOptions = {}
): Promise<TasksPreview> {
  const requests: string[] = []
  const items = options.items ?? TASKS_PREVIEW_ITEMS

  await page.clock.setFixedTime(new Date(TASKS_PREVIEW_TIME))

  // The auth endpoint never validates anything: the session lives in the cookie.
  await page.route('**/auth/v1/**', (route) =>
    json(route, { user: SESSION_USER, session: previewSession() })
  )

  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    requests.push(`${method} ${url.pathname}${url.search}`)

    if (/\/api\/tasks\/read-model/.test(url.pathname)) return json(route, readModelPage(items))
    if (/\/api\/tasks\/assignees/.test(url.pathname)) return json(route, { users: [], agents: [] })
    if (/\/api\/task-boards/.test(url.pathname)) {
      return json(route, [
        {
          id: TASKS_PREVIEW_BOARD_ID,
          tenant_id: TASKS_PREVIEW_TENANT_ID,
          name: 'Delivery',
          description: null,
          owner_type: 'none',
          initiative_id: null,
          initiative_name: null,
          goal_id: null,
          goal_title: null,
          hat_id: null,
          task_count: items.length,
          archived_at: null,
          created_at: TASKS_PREVIEW_TIME,
          updated_at: TASKS_PREVIEW_TIME,
        },
      ])
    }

    for (const [pattern, body] of WORKSPACE_STUBS) {
      if (pattern.test(url.pathname)) return json(route, typeof body === 'function' ? body() : body)
    }

    // Anything unnamed still gets a shaped, empty answer rather than reaching a Core that is down.
    return json(route, { data: [], items: [], results: [], total: 0 })
  })

  return { requests }
}
