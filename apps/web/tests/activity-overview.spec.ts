import { expect, test, type Page, type Route } from '@playwright/test'

import { WEB_BASE_URL } from './helpers/e2e-env'

test.setTimeout(90_000)

const TASK_ID = '00000000-0000-4000-8000-000000000003'
const TASK_HREF = `/tasks?task=${TASK_ID}`

const dailyMetric = {
  id: '00000000-0000-4000-8000-000000000010',
  tenant_id: '00000000-0000-4000-8000-000000000001',
  workspace_id: '00000000-0000-4000-8000-000000000001',
  user_id: '00000000-0000-4000-8000-000000000002',
  hat_id: null,
  metric_date: '2026-09-20',
  timezone: 'Europe/Vienna',
  first_active_at: '2026-09-20T09:00:00.000Z',
  last_active_at: '2026-09-20T11:00:00.000Z',
  session_count: 2,
  total_duration_ms: '7200000',
  total_active_ms: '3600000',
  total_idle_ms: '3600000',
  surfaces_opened_count: 5,
  unique_surfaces_count: 3,
  unique_objects_touched_count: 2,
  todo_captured_count: 0,
  todo_converted_count: 0,
  todo_ignored_count: 0,
  task_created_count: 1,
  task_started_count: 1,
  task_completed_count: 1,
  task_postponed_count: 0,
  task_blocked_count: 0,
  task_unblocked_count: 0,
  task_reopened_count: 0,
  sprint_started_count: 0,
  sprint_completed_count: 0,
  sprint_abandoned_count: 0,
  sprint_total_planned_minutes: 60,
  sprint_total_actual_ms: '3600000',
  sara_suggestion_generated_count: 1,
  sara_suggestion_accepted_count: 1,
  sara_suggestion_rejected_count: 0,
  sara_suggestion_ignored_count: 0,
  permission_requested_count: 1,
  permission_approved_count: 1,
  permission_denied_count: 0,
  tool_execution_started_count: 1,
  tool_execution_completed_count: 1,
  tool_execution_failed_count: 0,
  open_task_count: 4,
  overdue_task_count: 1,
  blocked_task_count: 1,
  stale_task_count: 0,
  metadata: {},
  calculated_at: '2026-09-20T12:00:00.000Z',
  created_at: '2026-09-20T12:00:00.000Z',
  updated_at: '2026-09-20T12:00:00.000Z',
}

// This is an intercepted browser preview, not a producer-to-API integration fixture.
const pulse = {
  schema: 'sara.activity-intelligence.company-pulse.v1',
  scope: {
    kind: 'workspace',
    tenant_id: '00000000-0000-4000-8000-000000000001',
    workspace_id: '00000000-0000-4000-8000-000000000001',
    user_id: '00000000-0000-4000-8000-000000000002',
  },
  as_of: '2026-09-20T12:00:00.000Z',
  window: {
    basis: 'activity_events.occurred_at',
    days: 30,
    from: '2026-08-21T12:00:00.000Z',
    to: '2026-09-20T12:00:00.000Z',
  },
  freshness: {
    state: 'current',
    measured_at: '2026-09-20T12:00:00.000Z',
    current_within_seconds: 86400,
    lag_seconds: 60,
    latest_event_occurred_at: '2026-09-20T11:59:00.000Z',
    latest_event_received_at: '2026-09-20T11:59:30.000Z',
    latest_projection_calculated_at: null,
  },
  coverage: {
    state: 'partial',
    sources: {
      activity_events: 'complete',
      current_tasks: 'complete',
      friction_support: 'complete',
      authorized_links: 'complete',
      daily_projection: 'available',
    },
    limitations: ['Daily projection is authenticated-user scoped'],
  },
  activity: {
    state: 'available',
    event_count: 12,
    active_user_count: 2,
    active_day_count: 4,
    unique_object_count: 3,
    task_created_count: 2,
    task_completed_count: 1,
    task_blocked_count: 1,
    sprint_started_count: 1,
    sprint_completed_count: 1,
    suggestion_generated_count: 3,
    suggestion_accepted_count: 2,
    approval_requested_count: 1,
    approval_approved_count: 1,
    approval_denied_count: 0,
  },
  backlog: {
    state: 'available',
    basis: 'current_task_rows',
    measured_at: '2026-09-20T12:00:00.000Z',
    open_count: 4,
    overdue_count: 1,
    blocked_count: 1,
    stale: { state: 'unavailable', count: null, reason: 'CANONICAL_STALE_PREDICATE_UNAVAILABLE' },
  },
  friction_support: {
    state: 'available',
    measured_at: '2026-09-20T12:00:00.000Z',
    tasks_needing_support: 2,
    elevated_support_count: 1,
    most_common_friction_reason: 'waiting_for_input',
  },
  links: [
    {
      object_type: 'task',
      object_id: TASK_ID,
      title: 'Prepare launch brief',
      href: TASK_HREF,
      last_activity_at: '2026-09-20T11:58:00.000Z',
    },
  ],
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
}

async function installPreview(page: Page) {
  await page.addInitScript(() => {
    const user = {
      id: '00000000-0000-4000-8000-000000000002',
      email: 'activity-preview@example.com',
      user_metadata: { tenant_id: '00000000-0000-4000-8000-000000000001' },
      app_metadata: { tenant_id: '00000000-0000-4000-8000-000000000001' },
    }
    const session = {
      access_token: 'activity-preview-not-a-real-token',
      refresh_token: 'activity-preview-not-a-real-refresh',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user,
    }
    ;(window as Window & { __supabaseClient?: unknown }).__supabaseClient = {
      auth: {
        getSession: async () => ({ data: { session } }),
        onAuthStateChange: (callback: (event: string, session: unknown) => void) => {
          window.setTimeout(() => callback('INITIAL_SESSION', session), 0)
          return { data: { subscription: { unsubscribe() {} } } }
        },
      },
    }
  })

  const requests: string[] = []
  await page.route('**/auth/v1/**', (route) => json(route, { user: null }))
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url())
    requests.push(`${route.request().method()} ${url.pathname}`)
    if (url.pathname === '/api/activity-intelligence/company-pulse') return json(route, pulse)
    if (url.pathname === '/api/activity-intelligence/recents') {
      return json(route, {
        items: [
          {
            object_type: 'task',
            object_id: TASK_ID,
            title: 'Prepare launch brief',
            href: TASK_HREF,
            last_opened_at: '2026-09-20T11:58:00.000Z',
          },
        ],
      })
    }
    if (url.pathname === '/api/activity-intelligence/daily-metrics')
      return json(route, { metrics: [dailyMetric] })
    if (url.pathname === '/api/settings/modules') {
      return json(route, {
        version: 'v1',
        modules: { operations: { active: true, show: true } },
        order: ['operations'],
        catalog: [],
      })
    }
    if (url.pathname === '/api/me') {
      return json(route, {
        id: pulse.scope.user_id,
        tenant_id: pulse.scope.tenant_id,
        current_tenant: { id: pulse.scope.tenant_id, name: 'Preview' },
      })
    }
    if (url.pathname === '/api/tenants')
      return json(route, [{ id: pulse.scope.tenant_id, name: 'Preview' }])
    if (url.pathname === '/api/user/preferences') return json(route, { data: {}, preferences: {} })
    if (url.pathname === '/api/user/notifications/summary')
      return json(route, { unread: 0, total: 0 })
    if (url.pathname === '/api/user/notifications')
      return json(route, { notifications: [], total: 0 })
    if (url.pathname === '/api/user/profile')
      return json(route, { data: { id: pulse.scope.user_id, full_name: 'Preview' } })
    if (url.pathname === '/api/activity-intelligence/support-level') {
      return json(route, { summary: { state: 'unavailable' }, items: [] }, 503)
    }
    if (url.pathname.startsWith('/api/activity-intelligence/'))
      return json(route, { error: 'unavailable' }, 503)
    return json(route, { data: [], items: [], results: [], total: 0 })
  })
  return requests
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test(`Activity Overview layout and API values at ${viewport.width}px`, async ({ page }) => {
    const base = new URL(WEB_BASE_URL)
    expect(['127.0.0.1', 'localhost']).toContain(base.hostname)
    expect(['3000', '3001', '3010', '3011', '3040', '3041']).not.toContain(base.port)
    await page.setViewportSize(viewport)
    const requests = await installPreview(page)

    await page.goto('/operations/activity-overview', { waitUntil: 'load' })
    await expect(page.getByRole('heading', { name: 'Activity Overview' })).toBeVisible()
    await expect
      .poll(() => requests.includes('GET /api/activity-intelligence/company-pulse'))
      .toBe(true)

    const activityWindow = page
      .getByText('Activity window', { exact: true })
      .locator('..')
      .locator('..')
    await expect(activityWindow.getByText('12', { exact: true })).toBeVisible()
    const backlog = page.getByText('Current backlog', { exact: true }).locator('..').locator('..')
    await expect(backlog.getByText('n/a', { exact: true })).toBeVisible()

    const destination = page.getByRole('link', { name: /Prepare launch brief/ }).first()
    await expect(destination).toHaveAttribute('href', TASK_HREF)
    await expect(destination).toBeVisible()

    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(1)
    await page.getByRole('tab', { name: 'Navigation' }).click()
    const table = page.getByRole('table', { name: 'Route usage' })
    await expect(table).toBeVisible()
    if (viewport.width === 390) {
      const scroller = table.locator('..')
      const widths = await scroller.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return {
          client: element.clientWidth,
          scroll: element.scrollWidth,
          left: rect.left,
          right: rect.right,
        }
      })
      expect(widths.left).toBeGreaterThanOrEqual(0)
      expect(widths.right).toBeLessThanOrEqual(viewport.width)
      expect(widths.scroll).toBeGreaterThan(widths.client)
      await scroller.evaluate((element) => {
        element.scrollLeft = element.scrollWidth
      })
      await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
    }
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(1)

    await page.getByRole('tab', { name: 'Time' }).click()
    const dailyTable = page
      .getByText('Daily timeline', { exact: true })
      .locator('..')
      .locator('..')
      .getByRole('table')
    await expect(dailyTable.getByText(dailyMetric.metric_date)).toBeVisible()
    if (viewport.width === 390) {
      const scroller = dailyTable.locator('..')
      const bounds = await scroller.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return {
          client: element.clientWidth,
          scroll: element.scrollWidth,
          left: rect.left,
          right: rect.right,
        }
      })
      expect(bounds.left).toBeGreaterThanOrEqual(0)
      expect(bounds.right).toBeLessThanOrEqual(viewport.width)
      expect(bounds.scroll).toBeGreaterThan(bounds.client)
      await scroller.evaluate((element) => {
        element.scrollLeft = element.scrollWidth
      })
      await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
    }
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(1)

    await page.getByRole('tab', { name: 'Overview' }).click()
    await destination.evaluate((element) => {
      element.addEventListener(
        'click',
        (event) => {
          event.preventDefault()
          if (event.isTrusted) element.setAttribute('data-preview-tapped', 'true')
        },
        { capture: true, once: true }
      )
    })
    await destination.click()
    await expect(destination).toHaveAttribute('data-preview-tapped', 'true')
  })
}
