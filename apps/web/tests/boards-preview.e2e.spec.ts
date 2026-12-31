import { expect, test, type Page, type Route } from '@playwright/test'
import { resolve } from 'node:path'

import {
  entityField,
  entityType,
  loadedSchema,
} from '../src/components/boards/__tests__/entity-schema-fixture'
import {
  CARD_A,
  KANBAN_BOARD_ID,
  STATUS,
  STATUS_FIELD,
  TITLE,
  TITLE_FIELD,
  kanbanResult,
  loadedRead,
  row,
} from '../src/components/boards/__tests__/kanban-fixture'

test.setTimeout(60_000)

const BOARD_ID = KANBAN_BOARD_ID
const BOARD_NAME = 'Delivery roadmap'
const TASK_TITLE = 'Prepare the launch checklist'
const axePath = resolve(process.cwd(), 'node_modules/axe-core/axe.min.js')

async function fulfillJson(route: Route, body: unknown) {
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  })
}

async function installAuthStub(page: Page) {
  await page.addInitScript(() => {
    const user = {
      id: 'test-user',
      email: 'boards-preview@example.com',
      user_metadata: { tenant_id: 'tenant-test' },
      app_metadata: { tenant_id: 'tenant-test' },
    }
    const session = {
      access_token: 'test-token',
      refresh_token: 'test-refresh-token',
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
          return {
            data: {
              subscription: {
                unsubscribe() {},
              },
            },
          }
        },
      },
    }
  })
}

function boardQueryEnvelope(requestBody: unknown) {
  const query =
    requestBody !== null && typeof requestBody === 'object' && 'query' in requestBody
      ? (requestBody as { query?: { grouping?: unknown } }).query
      : undefined

  if (query?.grouping) {
    return loadedRead(
      kanbanResult({
        fields: [TITLE, STATUS],
        rows: [row(CARD_A, TASK_TITLE, 'todo')],
      })
    )
  }

  const rows = [
    {
      id: CARD_A,
      title: TASK_TITLE,
      status: 'todo',
      priority: 'high',
      due_date: '2026-10-15',
    },
  ]
  return {
    read_state: 'loaded',
    subject: 'board_query',
    storage_state: 'present',
    content_state: 'populated',
    mode: 'read_only',
    item_count: rows.length,
    unavailable: null,
    disclosure_lines: ['Board query result loaded 1 entry.'],
    data: {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: BOARD_ID,
      rows,
      has_more: false,
      next_cursor: null,
      page_size: 50,
    },
  }
}

async function checkA11y(page: Page, surface: 'directory' | 'board') {
  await page.addScriptTag({ path: axePath })
  const results = await page.evaluate(async () => {
    const axe = (
      window as typeof window & {
        axe: {
          run: (
            context: Document,
            options: Record<string, unknown>
          ) => Promise<{ violations: Array<{ id: string; impact: string | null; help: string }> }>
        }
      }
    ).axe
    return axe.run(document, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
      },
    })
  })

  expect(results.violations, `${surface} accessibility violations`).toEqual([])
}

async function setupBoardsPage(page: Page, tasksModuleActive = true) {
  const boardRequests: Array<{ method: string; url: string }> = []
  const boardApiResponses: Array<{ status: number; url: string }> = []
  const boardRequestFailures: string[] = []
  const routeNavigations: string[] = []
  const pageErrors: string[] = []
  const requestCount = { total: 0 }
  const httpErrors: Array<{ status: number; url: string }> = []

  await installAuthStub(page)

  page.on('request', (request) => {
    requestCount.total += 1
    const pathname = new URL(request.url()).pathname
    if (pathname.includes('/api/boards')) {
      boardRequests.push({ method: request.method(), url: request.url() })
    }
    if (pathname.startsWith('/boards/'))
      routeNavigations.push(`${request.method()} ${request.url()}`)
  })
  page.on('requestfailed', (request) => {
    if (new URL(request.url()).pathname.includes('/api/boards')) {
      boardRequestFailures.push(
        `${request.method()} ${request.url()}: ${request.failure()?.errorText}`
      )
    }
  })
  page.on('response', (response) => {
    const pathname = new URL(response.url()).pathname
    if (pathname === '/api/boards' || pathname.startsWith('/api/boards/')) {
      boardApiResponses.push({ status: response.status(), url: response.url() })
    }
    if (response.status() >= 400) {
      httpErrors.push({ status: response.status(), url: response.url() })
    }
  })
  page.on('pageerror', (error) => pageErrors.push(error.message))

  await page.route('**/api/settings/modules**', async (route) => {
    await fulfillJson(route, {
      version: 'v1',
      modules: {
        tasks: { active: tasksModuleActive, show: tasksModuleActive },
      },
      order: ['tasks'],
      catalog: [],
    })
  })

  await page.route('**/api/boards', async (route) => {
    if (route.request().method() === 'GET') {
      await fulfillJson(route, [
        { id: BOARD_ID, name: BOARD_NAME, task_count: 3, archived_at: null },
      ])
      return
    }
    await route.fallback()
  })

  await page.route(`**/api/boards/${BOARD_ID}`, async (route) => {
    await fulfillJson(route, { id: BOARD_ID, name: BOARD_NAME, system_view: null })
  })

  await page.route(`**/api/boards/${BOARD_ID}/entity-schema`, async (route) => {
    await fulfillJson(
      route,
      loadedSchema([
        {
          type: entityType({ title_field_id: TITLE_FIELD }),
          fields: [
            entityField(TITLE_FIELD, 'Title', 'text', {
              is_system: true,
              native_column: 'title',
            }),
            entityField(STATUS_FIELD, 'Status', 'status', {
              is_system: true,
              native_column: 'status',
            }),
          ],
        },
      ])
    )
  })

  await page.route(`**/api/boards/${BOARD_ID}/query`, async (route) => {
    if (route.request().method() === 'POST') {
      await fulfillJson(route, boardQueryEnvelope(route.request().postDataJSON()))
      return
    }
    await route.fallback()
  })

  return {
    boardRequests,
    boardApiResponses,
    boardRequestFailures,
    routeNavigations,
    pageErrors,
    requestCount,
    httpErrors,
  }
}

async function expectNoHorizontalOverflow(page: Page) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
    'page should fit inside the viewport'
  ).toBeLessThanOrEqual(390)
}

test.describe('Boards reachability', () => {
  test('creates a custom-type Board in the Directory at desktop and 390px', async ({ page }) => {
    await setupBoardsPage(page)
    const customTypeId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const posted: unknown[] = []
    await page.route('**/api/boards/entity-schema', async (route) => {
      await fulfillJson(route, loadedSchema([
        { type: entityType(), fields: [] },
        {
          type: entityType({
            id: customTypeId,
            key: 'invoice',
            name_singular: 'Invoice',
            name_plural: 'Invoices',
            entity_kind: 'custom',
            backing_type: 'generic_record',
            backing_object_type: 'custom_entity_record',
            backing_table: null,
          }),
          fields: [],
        },
      ]))
    })
    await page.route('**/api/boards', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      posted.push(route.request().postDataJSON())
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Invoices' }),
      })
    })

    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport)
      await page.goto('/boards')
      await page.getByRole('button', { name: 'Create Board' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox', { name: 'Board name' }).fill('Invoices')
      await dialog.getByRole('combobox', { name: 'Primary record type' }).selectOption(customTypeId)
      await dialog.getByRole('button', { name: 'Create Board' }).click()
      await expect(page.getByRole('link', { name: 'Invoices' })).toHaveAttribute(
        'href',
        '/boards/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      )
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
    }
    expect(posted).toEqual([
      { name: 'Invoices', description: null, primary_entity_type_id: customTypeId },
      { name: 'Invoices', description: null, primary_entity_type_id: customTypeId },
    ])
  })

  test('opens the directory board and its Table, List, and Kanban views on desktop and mobile', async ({
    page,
  }, testInfo) => {
    const {
      boardRequests,
      boardApiResponses,
      boardRequestFailures,
      routeNavigations,
      pageErrors,
      requestCount,
      httpErrors,
    } = await setupBoardsPage(page)

    await page.goto('/boards')
    await expect(page.getByRole('heading', { name: 'Boards', exact: true })).toBeVisible()
    const boardLink = page.getByRole('link', { name: new RegExp(BOARD_NAME, 'i') })
    await expect(boardLink).toContainText('3 items')
    await checkA11y(page, 'directory')

    await Promise.all([
      page.waitForURL((url) => url.pathname === `/boards/${BOARD_ID}`),
      boardLink.click(),
    ])
    await expect(page.getByRole('heading', { name: BOARD_ID })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Table', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await expect(page.getByRole('table')).toContainText(TASK_TITLE)
    await checkA11y(page, 'board')

    await page.getByRole('button', { name: 'List', exact: true }).click()
    await expect(page.getByRole('button', { name: 'List', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await expect(page.getByRole('list').filter({ hasText: TASK_TITLE })).toBeVisible()

    await page.getByRole('button', { name: 'Kanban', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Kanban', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await expect(page.getByText(TASK_TITLE)).toBeVisible()

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/boards')
    await expect(page.getByRole('heading', { name: 'Boards', exact: true })).toBeVisible()
    await checkA11y(page, 'directory')
    const mobileBoardLink = page.getByRole('link', { name: new RegExp(BOARD_NAME, 'i') })
    await Promise.all([
      page.waitForURL((url) => url.pathname === `/boards/${BOARD_ID}`),
      mobileBoardLink.click(),
    ])
    await expect(page.getByRole('heading', { name: BOARD_ID })).toBeVisible()
    await checkA11y(page, 'board')
    await expectNoHorizontalOverflow(page)
    await expect(page.getByRole('heading', { name: BOARD_ID })).toBeVisible()
    await expect(page.getByText(TASK_TITLE)).toBeVisible()

    for (const view of ['Table', 'List', 'Kanban'] as const) {
      const button = page.getByRole('button', { name: view, exact: true })
      await expect(button).toBeVisible()
      await button.click()
      await expect(button).toHaveAttribute('aria-pressed', 'true')
      await expectNoHorizontalOverflow(page)
      await expect(page.getByText(TASK_TITLE)).toBeVisible()
    }

    expect(boardRequests.some(({ method }) => method !== 'GET' && method !== 'POST')).toBe(false)
    expect(
      boardRequests.some(({ url }) => url.includes('/api/boards') && url.endsWith('/query'))
    ).toBe(true)
    expect(boardApiResponses.length).toBeGreaterThan(0)
    for (const response of boardApiResponses) {
      expect(response.status, `Board API response failed: ${response.url}`).toBeGreaterThanOrEqual(
        200
      )
      expect(response.status, `Board API response failed: ${response.url}`).toBeLessThan(300)
    }
    expect(boardRequestFailures).toEqual([])
    expect(pageErrors).toEqual([])
    await testInfo.attach('boards-network-summary.json', {
      body: Buffer.from(
        JSON.stringify(
          {
            totalRequestCount: requestCount.total,
            boardApiRequestCount: boardRequests.length,
            boardApiResponseCount: boardApiResponses.length,
            boardApiFailureCount: boardRequestFailures.length,
            routeNavigationRequestCount: routeNavigations.length,
            pageErrorCount: pageErrors.length,
            httpErrorCount: httpErrors.length,
            httpErrors,
          },
          null,
          2
        )
      ),
      contentType: 'application/json',
    })
    console.log(
      'Boards browser proof network summary',
      JSON.stringify({
        totalRequestCount: requestCount.total,
        boardApiRequestCount: boardRequests.length,
        boardApiResponseCount: boardApiResponses.length,
        boardApiFailureCount: boardRequestFailures.length,
        routeNavigationRequestCount: routeNavigations.length,
        pageErrorCount: pageErrors.length,
        httpErrorCount: httpErrors.length,
      })
    )
  })

  test('uses the Tasks module setting to gate the Boards route', async ({ page }) => {
    await setupBoardsPage(page, false)

    await page.goto('/boards')

    await expect(page).toHaveURL(/\/settings\/modules\?blocked=tasks$/, { timeout: 20_000 })
  })

  test('keeps the existing Tasks workspace unchanged', async ({ page }) => {
    await setupBoardsPage(page)

    await page.route('**/api/task-boards**', async (route) => fulfillJson(route, []))
    await page.route('**/api/contacts**', async (route) => fulfillJson(route, []))
    await page.route('**/api/projects**', async (route) => fulfillJson(route, []))
    await page.route('**/api/tasks/assignees**', async (route) =>
      fulfillJson(route, { users: [], agents: [] })
    )
    await page.route('**/api/tasks/events**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: ': connected\n\n',
      })
    })
    await page.route('**/api/tasks/kanban**', async (route) =>
      fulfillJson(route, {
        backlog: [],
        todo: [],
        in_progress: [],
        review: [],
        done: [],
      })
    )

    await page.goto('/tasks')

    await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible()
    await expect(page.getByRole('heading', { name: BOARD_NAME })).toHaveCount(0)
  })
})
