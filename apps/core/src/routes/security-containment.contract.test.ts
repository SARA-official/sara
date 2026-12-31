import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function source(file: string): string {
  return readFileSync(join(__dirname, file), 'utf8')
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function expectGuardedRoute(
  routeSource: string,
  path: string,
  guard: 'requireWorkspaceIntegrationCredentials' | 'requireWorkspaceEmailGateAdmin'
): void {
  expect(routeSource).toMatch(
    new RegExp(`${escapeRegex(`'${path}'`)}[\\s\\S]{0,260}preHandler: \\[requireAuth, ${guard}\\]`)
  )
}

describe('REL-M01 route authorization contracts', () => {
  it('guards every tenant-wide uConnector control-plane mutation', () => {
    const routes = source('uconnector.ts')
    for (const path of [
      '/api/uconnector/import',
      '/api/uconnector/recipes/import',
      '/api/uconnector/setup-runs',
      '/api/uconnector/setup-runs/:setupRunId/run',
      '/api/uconnector/setup-runs/:setupRunId/apply',
      '/api/uconnector/connections',
      '/api/uconnector/connections/:id',
      '/api/uconnector/connections/:id/test',
      '/api/uconnector/connections/:id/discover',
      '/api/uconnector/connections/:id/resources/:resourceKey/activate',
      '/api/uconnector/connections/:id/resources/:resourceKey/sync',
      '/api/uconnector/sync-runs/:syncRunId/cancel',
    ]) {
      expectGuardedRoute(routes, path, 'requireWorkspaceIntegrationCredentials')
    }
  })

  it('does not blanket-admin-guard governed uConnector data-plane proposals and requests', () => {
    const routes = source('uconnector.ts')
    for (const path of [
      '/api/uconnector/connections/:id/resources/:resourceKey/write-proposal',
      '/api/uconnector/connections/:id/resources/:resourceKey/operations/:operationRole/preview',
      '/api/uconnector/connections/:id/resources/:resourceKey/write-requests',
      '/api/uconnector/write-requests/:writeRequestId/cancel',
      '/api/uconnector/write-requests/:writeRequestId/approve',
      '/api/uconnector/write-requests/:writeRequestId/execute',
    ]) {
      expect(routes).toMatch(
        new RegExp(`${escapeRegex(`'${path}'`)}[\\s\\S]{0,180}preHandler: \\[requireAuth\\]`)
      )
    }
  })

  it('guards tenant-wide email-gate runs, batch replays, and model lifecycle', () => {
    const routes = source('settings-email-gate.ts')
    for (const path of [
      '/api/users/settings/email-gate/run-start',
      '/api/users/settings/email-gate/lane-a/replay/:emailId',
      '/api/users/settings/email-gate/lane-a/replay-batch',
      '/api/users/settings/email-gate/lane-b/replay/:emailId',
      '/api/users/settings/email-gate/lane-b/replay-batch',
      '/api/users/settings/email-gate/full-run',
      '/api/users/settings/email-gate/lane-c/train',
      '/api/users/settings/email-gate/lane-c/replay-batch',
      '/api/users/settings/email-gate/lane-c/models/:modelId/validate',
      '/api/users/settings/email-gate/lane-c/models/:modelId/publish',
      '/api/users/settings/email-gate/lane-c/models/:modelId/archive',
      '/api/users/settings/email-gate/lane-d/replay/:emailId',
      '/api/users/settings/email-gate/lane-d/replay-batch',
    ]) {
      expectGuardedRoute(routes, path, 'requireWorkspaceEmailGateAdmin')
    }
  })

  it('keeps personal settings, scoped reads, and previews user-scoped', () => {
    const routes = source('settings-email-gate.ts')
    for (const path of [
      '/api/users/settings/email-gate/scope',
      '/api/users/settings/email-gate/lane-a/items',
      '/api/users/settings/email-gate/lane-a/preview/:emailId',
      '/api/users/settings/email-gate/lane-b/preview/:emailId',
      '/api/users/settings/email-gate/lane-c/corpus-preview',
      '/api/users/settings/email-gate/lane-d/preview/:emailId',
    ]) {
      expect(routes).toMatch(
        new RegExp(`${escapeRegex(`'${path}'`)}[\\s\\S]{0,180}preHandler: \\[requireAuth\\]`)
      )
    }

    expect(routes).not.toContain('request.user?.tenant_id || request.tenantId')
    expect(routes).toContain('request.tenantId || request.user?.tenant_id')
  })

  it('keeps the canonical inbound email surface owner-scoped and free of operator powers', () => {
    const routes = source('settings-inbound-email.ts')
    for (const path of [
      '/api/users/settings/inbound-email/summary',
      '/api/users/settings/inbound-email/messages',
      '/api/users/settings/inbound-email/messages/:emailId',
      '/api/users/settings/inbound-email/rules',
      '/api/users/settings/inbound-email/rules/simulate',
    ]) {
      expect(routes).toMatch(
        new RegExp(`${escapeRegex(`'${path}'`)}[\\s\\S]{0,180}preHandler: \\[requireAuth\\]`)
      )
    }

    // This surface is a presentation layer for the mailbox owner. An admin capability here would
    // mean one person could read or change how another person's mail is judged.
    expect(routes).not.toContain('requireWorkspaceEmailGateAdmin')
    // Replay writes lane rows. The operator routes own that; nothing here may.
    expect(routes).not.toContain('replay')
    expect(routes).not.toContain('request.user?.tenant_id || request.tenantId')
    expect(routes).toContain('request.tenantId || request.user?.tenant_id')
  })
})

describe('SET-M12 AI budget denial contract', () => {
  it('preserves pre-egress connection-test denials as the stable HTTP 429 response', () => {
    const routes = source('chat/stream.ts')
    const route = routes.slice(routes.indexOf("'/api/chat/ai/test'"))

    expect(route).toContain('const budgetDenial = findAIBudgetExceededError(error)')
    expect(route).toContain('reply.status(budgetDenial.statusCode).send({')
    expect(route).toContain('code: budgetDenial.code')
    expect(route.indexOf('const budgetDenial')).toBeLessThan(route.indexOf('reply.status(500)'))
  })
})
