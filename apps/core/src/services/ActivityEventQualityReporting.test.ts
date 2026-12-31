import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const serviceSource = readFileSync(resolve(__dirname, 'ActivityEventService.ts'), 'utf8')
const routeSource = readFileSync(resolve(__dirname, '../routes/activity-events.ts'), 'utf8')

describe('activity event quality reporting contract', () => {
  it('counts durable invalid and duplicate attempts instead of inferring them from the ledger', () => {
    expect(serviceSource).toContain('activity_event_quality_attempt')
    expect(serviceSource).toContain("attemptKind: 'duplicate'")
    expect(serviceSource).toContain("attemptKind: 'invalid'")
    expect(serviceSource).toContain("WHERE attempt_kind = 'duplicate'")
    expect(serviceSource).toContain("WHERE attempt_kind = 'invalid'")
    expect(serviceSource).toContain('attempted_at >=')
    expect(serviceSource).toContain('attempted_at <=')
    expect(serviceSource).toContain('workspace_id = ${query.workspaceId ?? query.tenantId}')
    expect(serviceSource).toContain("attempt.attempt_kind = 'invalid'")
    expect(serviceSource).toContain('attempt.workspace_id =')
    expect(serviceSource).toContain('attempt.user_id =')
    expect(serviceSource).toContain('attempt.event_type =')
    expect(serviceSource).toContain('attempt.object_type =')
    expect(serviceSource).toContain('attempt.object_id =')
    expect(serviceSource).toContain('attempt.session_id =')
    expect(serviceSource).toContain('attempt.surface =')
    expect(serviceSource).toContain("attempt.attempt_kind = 'duplicate'")
    expect(serviceSource).toContain('AND EXISTS (')
    expect(serviceSource).not.toContain('duplicate_rows')
    expect(serviceSource).not.toContain('0::bigint AS invalid_event_count')
  })

  it('records only authenticated-tenant invalid attempts without persisting request content', () => {
    expect(routeSource).toContain('recordInvalidEventAttempt')
    expect(routeSource).toContain('readClientEventId')
    const helperStart = routeSource.indexOf('async function recordInvalidAttempt')
    const helperEnd = routeSource.indexOf('export async function activityEventRoutes', helperStart)
    const helperSource = routeSource.slice(helperStart, helperEnd)
    expect(helperSource).not.toContain('JSON.stringify')
    expect(helperSource).not.toContain('body')
  })
})
