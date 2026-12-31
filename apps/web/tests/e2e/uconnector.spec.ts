import { expect, test, type APIResponse, type Page } from '@playwright/test'
import { E2E_AUTH, E2E_AUTH_SKIP_REASON, hasE2EAuth, WEB_BASE_URL } from '../helpers/e2e-env'

const BASE_URL = WEB_BASE_URL
const FIXTURE_TOKEN = process.env.SARA_UCONNECTOR_E2E_FIXTURE_TOKEN
const E2E_PREFIX = 'E2E uConnector fixture'

type BrowserAuthContext = {
  accessToken: string
}

type UconnectorConnection = {
  id: string
  display_name: string
}

async function login(page: Page): Promise<void> {
  await page.goto('/login')
  await page.fill('input[name="email"], input[type="email"], #email', E2E_AUTH.email)
  await page.fill('input[name="password"], input[type="password"], #password', E2E_AUTH.password)
  await page.click('button[type="submit"]')
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 })
}

async function getBrowserAuthContext(page: Page): Promise<BrowserAuthContext> {
  await page.waitForFunction(() => Boolean((window as any).__supabaseClient), null, {
    timeout: 15_000,
  })

  const authContext = await page.evaluate(async () => {
    const client = (window as any).__supabaseClient
    if (!client) return null

    const {
      data: { session },
    } = await client.auth.getSession()

    if (!session?.access_token) return null

    return {
      accessToken: session.access_token,
    }
  })

  expect(authContext, 'Expected a Supabase session after login').toBeTruthy()
  return authContext as BrowserAuthContext
}

function authHeaders(authContext: BrowserAuthContext): Record<string, string> {
  return {
    Authorization: `Bearer ${authContext.accessToken}`,
  }
}

async function expectOk(response: APIResponse, label: string): Promise<void> {
  const text = response.ok() ? '' : await response.text().catch(() => '')
  expect(response.ok(), `${label} failed with ${response.status()} ${text}`).toBeTruthy()
}

async function apiJson<T>(
  page: Page,
  authContext: BrowserAuthContext,
  path: string,
  init: Parameters<Page['request']['fetch']>[1] = {}
): Promise<T> {
  const response = await page.request.fetch(`${BASE_URL}/api/uconnector${path}`, {
    ...init,
    headers: {
      ...authHeaders(authContext),
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
  })
  await expectOk(response, `${init.method ?? 'GET'} ${path}`)
  return (await response.json()) as T
}

async function cleanupFixtureConnections(
  page: Page,
  authContext: BrowserAuthContext
): Promise<void> {
  const { connections } = await apiJson<{ connections: UconnectorConnection[] }>(
    page,
    authContext,
    '/connections'
  )

  for (const connection of connections) {
    if (!connection.display_name.startsWith(E2E_PREFIX)) continue
    const response = await page.request.delete(
      `${BASE_URL}/api/uconnector/connections/${connection.id}`,
      {
        headers: authHeaders(authContext),
      }
    )
    await expectOk(response, `DELETE fixture connection ${connection.id}`)
  }
}

async function expectConnectionStatus(page: Page, name: string, status: string): Promise<void> {
  const item = page
    .getByTestId('uconnector-connection-item')
    .filter({ has: page.getByText(name, { exact: true }) })
  await expect(item.getByText(status, { exact: true })).toBeVisible({ timeout: 15_000 })
}

test.describe('uConnector E2E', () => {
  test.skip(!hasE2EAuth(), E2E_AUTH_SKIP_REASON)
  test.skip(!FIXTURE_TOKEN, 'Set SARA_UCONNECTOR_E2E_FIXTURE_TOKEN to run uConnector E2E.')

  test('configures, discovers, syncs, queries, and previews writeback against the fixture', async ({
    page,
  }) => {
    test.slow()
    test.setTimeout(180_000)

    const fixtureBaseUrl = `${BASE_URL}/uconnector-fixture`
    const connectionName = `${E2E_PREFIX} ${Date.now()}`

    await login(page)
    const authContext = await getBrowserAuthContext(page)
    await cleanupFixtureConnections(page, authContext)

    try {
      await page.goto('/settings/uconnector')
      await expect(page.getByTestId('uconnector-page')).toBeVisible({ timeout: 20_000 })
      await expect(page.getByTestId('uconnector-recipe-import-json')).toBeVisible()

      await page.getByTestId('uconnector-new-connection').click()
      await page.getByTestId('uconnector-name').fill(connectionName)
      await page.getByTestId('uconnector-base-url').fill(fixtureBaseUrl)
      await page.getByTestId('uconnector-auth-mode').selectOption('api_key_header')
      await page.getByTestId('uconnector-auth-header').fill('x-api-token')
      await page.getByTestId('uconnector-api-key').fill(FIXTURE_TOKEN!)
      await page.getByTestId('uconnector-openapi').fill(`${fixtureBaseUrl}/openapi.json`)
      await page.getByTestId('uconnector-save').click()

      await expect(
        page.getByTestId('uconnector-connection-item').filter({ hasText: connectionName })
      ).toBeVisible({ timeout: 20_000 })
      await expect(page.getByTestId('uconnector-api-key')).toHaveValue('', { timeout: 10_000 })
      await expectConnectionStatus(page, connectionName, 'Verification required')
      await expect(
        page.getByTestId('uconnector-connection-item').filter({ hasText: connectionName })
      ).toContainText('Credential stored')

      await page.getByTestId('uconnector-test').click()
      await expectConnectionStatus(page, connectionName, 'Connected')

      await page.getByTestId('uconnector-discover').click()
      const dealsResource = page.locator(
        '[data-testid="uconnector-resource-item"][data-resource-key="deals"]'
      )
      await expect(dealsResource).toBeVisible({ timeout: 30_000 })
      await dealsResource.click()

      await page.getByTestId('uconnector-preview').scrollIntoViewIfNeeded()
      await page.getByTestId('uconnector-preview').click()
      await expect(page.getByTestId('uconnector-preview-output')).toContainText(
        'E2E Fixture Alpha',
        { timeout: 20_000 }
      )

      await page.getByTestId('uconnector-external-id-path').fill('id')
      await page.getByTestId('uconnector-display-path').fill('title')
      await page.getByTestId('uconnector-object-type').fill('uconnector.e2e.deal')
      await page.getByTestId('uconnector-list-path').fill('/deals')
      await page.getByTestId('uconnector-response-root').fill('data')
      await page.getByTestId('uconnector-create-path').fill('/deals')
      await page.getByTestId('uconnector-update-path').fill('/deals/{id}')
      await page.getByTestId('uconnector-comment-path').fill('')
      await page.getByTestId('uconnector-field-maps').fill(
        JSON.stringify(
          [
            {
              field_key: 'title',
              external_path: 'title',
              display_name: 'Title',
              value_type: 'string',
              direction: 'read',
            },
            {
              field_key: 'status',
              external_path: 'status',
              display_name: 'Status',
              value_type: 'string',
              direction: 'read',
            },
            {
              field_key: 'value',
              external_path: 'value',
              display_name: 'Value',
              value_type: 'number',
              direction: 'read',
            },
            {
              field_key: 'updated_at',
              external_path: 'updated_at',
              display_name: 'Updated at',
              value_type: 'datetime',
              direction: 'read',
            },
          ],
          null,
          2
        )
      )

      await page.getByTestId('uconnector-save-activation').click()
      await expect(page.getByText('activated', { exact: true })).toBeVisible({ timeout: 20_000 })

      await page.getByTestId('uconnector-run-sync').click()
      await expect(page.getByTestId('uconnector-record-item')).toHaveCount(3, {
        timeout: 30_000,
      })

      await page.getByTestId('uconnector-record-search').fill('Alpha')
      await page.getByTestId('uconnector-refresh-records').click()
      const alphaRecord = page
        .getByTestId('uconnector-record-item')
        .filter({ hasText: 'E2E Fixture Alpha' })
      await expect(alphaRecord).toBeVisible({ timeout: 20_000 })
      await alphaRecord.click()
      await expect(page.getByText('Raw payload')).toBeVisible({ timeout: 15_000 })

      await page.getByTestId('uconnector-write-operation').click()
      await page.getByRole('option', { name: 'Update' }).click()
      await expect(page.getByTestId('uconnector-write-intent')).toBeVisible()
      await page.getByTestId('uconnector-write-payload').fill(
        JSON.stringify(
          {
            id: 'deal-1001',
            title: 'E2E Fixture Alpha Updated',
            status: 'won',
            value: 1500,
            updated_at: '2026-07-04T10:00:00.000Z',
          },
          null,
          2
        )
      )

      await page.getByTestId('uconnector-validate-write').click()
      await expect(page.getByTestId('uconnector-write-preview-output')).toContainText(
        'preview_only',
        { timeout: 20_000 }
      )

      await page.getByTestId('uconnector-create-write-request').click()
      await expect(page.getByText('previewed', { exact: true })).toBeVisible({
        timeout: 20_000,
      })

      await page.getByTestId('uconnector-write-cancel').first().click()
      await expect(page.getByText('cancelled', { exact: true })).toBeVisible({
        timeout: 20_000,
      })
    } finally {
      await cleanupFixtureConnections(page, authContext)
    }
  })
})
