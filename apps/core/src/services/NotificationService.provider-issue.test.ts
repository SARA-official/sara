import { describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

import { NotificationService } from './NotificationService'

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const ACTOR_ID = '00000000-0000-4000-8000-000000000002'

function fixture(platformAdmin: boolean, integrationAccount = false, existingNotification: Record<string, unknown> | null = null, recipient = false, integrationProvider = 'microsoft') {
  const queries: CompiledQuery[] = []
  const integrationNotifications = new Set<string>()
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const statement = query.sql.toLowerCase()
      if (statement.includes('from "integration_account"')) {
        return { rows: integrationAccount ? [{ id: 'account', tenant_id: TENANT_ID, user_id: ACTOR_ID, provider: integrationProvider, account_email: 'owner@example.test', heartbeat_sync_enabled: integrationProvider === 'google' }] : [] }
      }
      if (statement.includes('from "platform_admins"')) {
        return { rows: platformAdmin ? [{ user_id: ACTOR_ID }] : [] }
      }
      if (statement.includes('from "tenant"') && !statement.includes('join')) {
        return { rows: [{ id: TENANT_ID }] }
      }
      if (statement.includes('from "user_profiles"') || statement.includes('from "user_roles"')) {
        return { rows: recipient ? [{ id: 'profile', user_id: ACTOR_ID, language: 'de' }] : [] }
      }
      if (statement.includes('from "user_notification"')) return { rows: existingNotification ? [existingNotification] : [] }
      if (statement.startsWith('update "user_notification"')) {
        const key = query.parameters.find(value => typeof value === 'string' && integrationNotifications.has(value))
        return { rows: [{ id: 'reopened' }], ...(key ? { numAffectedRows: 1n } : {}) }
      }
      if (statement.startsWith('insert into "user_notification"')) {
        const key = query.parameters.find(value => typeof value === 'string' && value.startsWith('integration.issue:'))
        if (typeof key === 'string') integrationNotifications.add(key)
        return { rows: [{ id: '00000000-0000-4000-8000-000000000003' }] }
      }
      return { rows: [] }
    },
    streamQuery: async function* () { yield { rows: [] } },
  }) as never
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('NotificationService provider and budget issue recipients', () => {
  it('notifies an exact authorized platform-admin requester without borrowing a foreign profile', async () => {
    const { db, queries } = fixture(true)
    const created = await new NotificationService(db as never).notifyProviderKeyIssue({
      tenantId: TENANT_ID,
      actorUserId: ACTOR_ID,
      credentialId: null,
      dedupeKey: 'ai.budget_issue:budget_unavailable:1',
      severity: 'error',
      metadata: { reason: 'budget_unavailable' },
      presentation: 'tenant_budget_issue',
      text: ({ language }) => ({ title: language, body: 'Budget body' }),
    })

    expect(created).toBe(1)
    const insert = queries.find((query) => query.sql.startsWith('insert into "user_notification"'))!
    expect(insert.parameters).toContain(TENANT_ID)
    expect(insert.parameters).toContain(ACTOR_ID)
    expect(insert.parameters).toContain('ai.budget_issue')
    expect(insert.parameters).toContain('/settings/workspace#ai-budget-policy')
    expect(insert.parameters).toContain(null)
    expect(insert.parameters).not.toContain('tenant_api_key')
    expect(insert.parameters).toContain('de')
    expect(insert.sql).toContain(
      'on conflict ("tenant_id", "user_id", "dedupe_key") do nothing'
    )
    await db.destroy()
  })

  it('creates no row for an actor without tenant access', async () => {
    const { db, queries } = fixture(false)
    const created = await new NotificationService(db as never).notifyProviderKeyIssue({
      tenantId: TENANT_ID,
      actorUserId: ACTOR_ID,
      credentialId: null,
      dedupeKey: 'ai.budget_issue:budget_unavailable:1',
      severity: 'error',
      metadata: { reason: 'budget_unavailable' },
      presentation: 'tenant_budget_issue',
      text: () => ({ title: 'Budget', body: 'Budget body' }),
    })

    expect(created).toBe(0)
    expect(queries.some((query) => query.sql.startsWith('insert into "user_notification"'))).toBe(false)
    await db.destroy()
  })
})

describe('NotificationService stopped integration', () => {
  it('shows generic exhausted sync failures with settings recovery to the exact account owner', async () => {
    const { db, queries } = fixture(false, true)
    await new NotificationService(db as never).upsertIntegrationIssue({
      tenantId: TENANT_ID, accountId: 'account',
      error: { code: 'MAX_ATTEMPTS_EXCEEDED', message: 'last provider failure: no result' },
    })
    const accountQuery = queries.find((query) => query.sql.includes('from "integration_account"'))!
    expect(accountQuery.parameters).toContain(TENANT_ID)
    expect(accountQuery.parameters).toContain('account')
    const insert = queries.find((query) => query.sql.startsWith('insert into "user_notification"'))!
    expect(insert.parameters).toContain(ACTOR_ID)
    expect(insert.parameters).toContain(TENANT_ID)
    expect(insert.parameters).toContain('integration.issue')
    expect(insert.parameters).toContain('/settings/integrations')
    expect(insert.parameters).toContain('integration.issue:account:sync_stopped')
    expect(insert.parameters.some((value) => typeof value === 'string' && value.includes('wieder einschalten'))).toBe(true)
    await db.destroy()
  })
})


describe('NotificationService calendar-only integration failures', () => {
  it('keeps one actionable calendar issue scoped to the exact tenant and account owner', async () => {
    const { db, queries } = fixture(false, true, null, false, 'google')
    const service = new NotificationService(db as never)
    for (let attempt = 0; attempt < 2; attempt++) {
      await service.upsertIntegrationIssue({
        tenantId: TENANT_ID, accountId: 'account',
        error: { code: 'GOOGLE_CALENDAR_SYNC_FAILED', message: 'Calendar read failed' },
      })
    }
    const accountQueries = queries.filter(query => query.sql.includes('from "integration_account"'))
    expect(accountQueries).toHaveLength(2)
    for (const query of accountQueries) {
      expect(query.sql).toContain('"tenant_id" =')
      expect(query.sql).toContain('"id" =')
      expect(query.parameters).toEqual(['account', TENANT_ID])
    }
    const inserts = queries.filter(query => query.sql.startsWith('insert into "user_notification"'))
    expect(inserts).toHaveLength(1)
    expect(inserts[0].parameters).toEqual(expect.arrayContaining([
      TENANT_ID, ACTOR_ID, 'integration.issue', 'error', '/settings/integrations',
      'integration_account', 'account', 'integration.issue:account:calendar_sync',
      'Calendar sync needs attention',
      'Calendar synchronization did not complete. Mail and contacts remain enabled.',
      expect.objectContaining({ account_id: 'account', provider: 'google', error_class: 'calendar_sync' }),
    ]))
    const updates = queries.filter(query => query.sql.startsWith('update "user_notification"'))
    for (const query of updates) {
      expect(query.sql).toContain('"tenant_id" =')
      expect(query.sql).toContain('"user_id" =')
      expect(query.sql).toContain('"dedupe_key" =')
      expect(query.parameters).toEqual(expect.arrayContaining([
        TENANT_ID, ACTOR_ID, 'integration.issue:account:calendar_sync',
      ]))
    }
    const refresh = updates.find(query => query.sql.includes('"title" ='))!
    expect(refresh.sql).not.toContain('"dismissed_at" =')
    expect(refresh.sql).not.toContain('"resolved_at" =')
    expect(inserts[0].parameters).not.toContain('Reconnect the account to resume syncing.')
    await db.destroy()
  })

  it('ignores generic nonactionable sync failures before any account or notification query', async () => {
    const { db, queries } = fixture(false, true)
    await new NotificationService(db as never).upsertIntegrationIssue({
      tenantId: TENANT_ID, accountId: 'account',
      error: { code: 'PROVIDER_TEMPORARILY_UNAVAILABLE', message: 'Temporary upstream failure' },
    })
    expect(queries).toHaveLength(0)
    await db.destroy()
  })

  it('preserves the existing shared authentication issue and reconnect guidance', async () => {
    const { db, queries } = fixture(false, true, null, false, 'google')
    await new NotificationService(db as never).upsertIntegrationIssue({
      tenantId: TENANT_ID, accountId: 'account',
      error: { code: 'invalid_grant', message: 'Shared credentials rejected' },
    })
    const insert = queries.find(query => query.sql.startsWith('insert into "user_notification"'))!
    expect(insert.parameters).toEqual(expect.arrayContaining([
      TENANT_ID, ACTOR_ID, 'integration.issue:account:invalid_grant',
      'Google sync needs attention', 'owner@example.test: Reconnect the account to resume syncing.',
      expect.objectContaining({ error_class: 'invalid_grant' }),
    ]))
    expect(insert.parameters).not.toContain('integration.issue:account:calendar_sync')
    await db.destroy()
  })
})


describe('provider recovery lifecycle', () => {
  it('uses successful later canonical responses with exact tenant/provider/key and completed streams; never elapsed quota time', async () => {
    const { db, queries } = fixture(false)
    await new NotificationService(db as never).resolveRecoveredProviderIssues(TENANT_ID)
    const q = queries[0]
    expect(q.parameters).toEqual([TENANT_ID])
    expect(q.sql).toContain("n.type = 'provider.key_issue'")
    expect(q.sql).toContain('a.tenant_id = n.tenant_id')
    expect(q.sql).toContain('o.tenant_id = a.tenant_id AND o.attempt_id = a.id')
    expect(q.sql).toContain("lower(trim(a.provider)) = lower(trim(n.metadata->>'provider'))")
    expect(q.sql).toContain('a.credential_id::text = n.entity_id::text')
    expect(q.sql).toContain("GREATEST(n.created_at, (n.metadata->>'observed_at')::timestamptz)")
    expect(q.sql).toContain("o.terminal_status = 'succeeded'")
    expect(q.sql).toContain('NOT a.stream_requested OR o.stream_completed IS TRUE')
    expect(q.sql).toContain('o.http_status BETWEEN 200 AND 299')
    expect(q.sql).not.toContain('available_again_at')
    expect(q.sql).toContain('wieder erreichbar')
    expect(q.sql).toContain("'previous_title', n.title")
    await db.destroy()
  })
  it('reopens a recovered same-window failure, but respects an explicit dismissal', async () => {
    for (const dismissed of [null, new Date()]) {
      const { db, queries } = fixture(true, false, { id: 'existing', resolved_at: new Date(), dismissed_at: dismissed })
      const count = await new NotificationService(db as never).notifyProviderKeyIssue({
        tenantId: TENANT_ID, actorUserId: ACTOR_ID, credentialId: null,
        dedupeKey: 'provider.outage:openai:1', severity: 'error',
        metadata: { provider: 'openai', observed_at: new Date().toISOString() },
        text: () => ({ title: 'OpenAI: Anbieterproblem', body: 'Neuer Fehler' }),
      })
      expect(count).toBe(dismissed ? 0 : 1)
      const updates = queries.filter(q => q.sql.startsWith('update "user_notification"'))
      expect(updates).toHaveLength(dismissed ? 0 : 1)
      if (!dismissed) {
        expect(updates[0].sql).toContain('"resolved_at" =')
        expect(updates[0].sql).toContain('"resolved_at" is not null')
        expect(updates[0].parameters).toContain(TENANT_ID)
        expect(updates[0].parameters).toContain(ACTOR_ID)
        expect(updates[0].parameters).toContain('Neuer Fehler')
      }
      expect(queries.some(q => q.sql.startsWith('insert into'))).toBe(false)
      await db.destroy()
    }
  })
  it('excludes recovered provider problems from unread and issue counts while keeping complete history reachable', async () => {
    const { db, queries } = fixture(false)
    const service = new NotificationService(db as never)
    await service.getSummary({ tenantId: TENANT_ID, userId: ACTOR_ID })
    for (const q of queries.filter(q => q.sql.includes('count(')).slice(0,2)) {
      expect(q.sql).toContain('"type" not in')
      expect(q.parameters).toContain('provider.key_issue')
      expect(q.sql).toContain('"resolved_at" is null')
    }
    queries.length = 0
    await service.listForUser({ tenantId: TENANT_ID, userId: ACTOR_ID, state: 'all' })
    expect(queries[0].sql).not.toContain('"resolved_at" is null')
    await db.destroy()
  })
})


describe('explicit lane test presentation notifications', () => {
  it('suppresses only new lane test outcomes, without title heuristics or historical mutation', async () => {
    const { db, queries } = fixture(false, false, null, true)
    const service = new NotificationService(db as never)
    const base = { tenantId: TENANT_ID, userId: ACTOR_ID, jobId: 'job', href: '/dam', revisionId: null,
      text: () => ({ title: 'QA Praesentation Test', body: 'real result' }) }
    for (const outcome of ['done', 'partial', 'failed'] as const) {
      await service.notifyAudioPresentationFinished({ ...base, outcome, metadata: { origin: 'lane_test' } })
    }
    expect(queries).toHaveLength(0)
    await service.notifyAudioPresentationFinished({ ...base, outcome: 'failed', metadata: { origin: 'api' } })
    expect(queries.some(q => q.sql.startsWith('insert into "user_notification"'))).toBe(true)
    expect(queries.some(q => /^delete/i.test(q.sql))).toBe(false)
    await db.destroy()
  })
})


it('notifies the rejected OAuth account owner in German through the existing authentication issue', async () => {
  const { db, queries } = fixture(false, true, null, false, 'google')
  try {
    await new NotificationService(db as never).upsertIntegrationIssue({
      tenantId: TENANT_ID, accountId: 'account', error: { code: 'OAUTH_RECONNECT_REQUIRED', message: 'Neu verbinden nötig' },
    })
    const insert = queries.find(q => q.sql.startsWith('insert into "user_notification"'))!
    expect(insert.parameters).toEqual(expect.arrayContaining([
      TENANT_ID, ACTOR_ID, 'integration.issue:account:invalid_grant',
      'Neu verbinden nötig: owner@example.test',
      'owner@example.test: Neu verbinden nötig. Verbinde das Konto neu, um den Abgleich fortzusetzen.',
    ]))
  } finally { await db.destroy() }
})
