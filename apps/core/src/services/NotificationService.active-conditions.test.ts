import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

import { NotificationService, type PipelineFinding } from './NotificationService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ID = '33333333-3333-4333-8333-333333333333'

function recorder(rowsFor: (index: number) => readonly unknown[] = () => []) {
  return createRecordingKysely(rowsFor)
}

const finding: PipelineFinding = {
  code: 'early_warning',
  key: 'early-warning:swap',
  title: 'Systemwarnung',
  body: 'Ein Wert ist zu hoch.',
}

describe('notification active conditions', () => {
  it('excludes finished audio results from issue counts and resolved integration issues immediately', async () => {
    const fixture = recorder((index) => fixture.queries[index].sql.startsWith('with "bell_recipient_notifications"')
      ? [{ active_issue_count: '1' }]
      : [])
    const summary = await new NotificationService(fixture.db).getSummary({ tenantId: TENANT_ID, userId: OWNER_ID })
    const counts = fixture.queries.find(query => query.sql.startsWith('with "bell_recipient_notifications"'))!
    const issueFilter = counts.sql.split('count(*) filter(where ').find(filter => filter.includes('as "active_issue_count"'))!
    const issueParameters = [...issueFilter.matchAll(/\$(\d+)/g)].map(([, index]) => counts.parameters[Number(index) - 1])

    expect(summary.active_issue_count).toBe(1)
    expect(issueFilter).toContain('"type" not in')
    expect(issueParameters).toContain('audio_presentation.finished')
    expect(issueParameters).toContain('result.ready')
    expect(issueFilter).toContain('"resolved_at" is null')
    expect(issueFilter).not.toContain('"read_at" is null')
  })

  it('keeps recent unread results active and toastable, removes read or seven-day-old results, and leaves All unfiltered', async () => {
    const cases = [
      { state: 'active' as const, expected: ['"read_at" is null', '"created_at" > now() - interval \'7 days\''] },
      { state: 'unread' as const, expected: ['"read_at" is null', '"created_at" > now() - interval \'7 days\''] },
      { state: 'toast_pending' as const, expected: ['"toast_shown_at" is null', '"created_at" > now() - interval \'7 days\''] },
      { state: 'all' as const, expected: [] },
    ]

    for (const { state, expected } of cases) {
      const fixture = recorder()
      await new NotificationService(fixture.db).listForUser({ tenantId: TENANT_ID, userId: OWNER_ID, state })
      const list = fixture.queries.find((query) => query.sql.includes('from "user_notification"'))!
      for (const predicate of expected) expect(list.sql).toContain(predicate)
      if (state === 'all') {
        expect(list.sql).not.toContain('"created_at" > now() - interval \'7 days\'')
        expect(list.sql).not.toContain('"resolved_at" is null')
        expect(list.sql).not.toContain('"read_at" is null')
      }
    }
  })

  it('closes only same-tenant finished conditions and changes no notification copy, link, or history', async () => {
    const fixture = recorder()
    await new NotificationService(fixture.db).resolveFinishedConditions(TENANT_ID, OWNER_ID)
    const update = fixture.queries.find((query) => /update\s+user_notification\s+as\s+n/i.test(query.sql))!
    const statement = update.sql.toLowerCase()

    expect(update.parameters).toContain(TENANT_ID)
    expect(update.parameters).toContain(OWNER_ID)
    expect(update.sql).toContain('n.tenant_id =')
    expect(update.sql).toContain('n.user_id =')
    expect(update.sql).toContain('job.tenant_id = n.tenant_id')
    expect(update.sql).toContain("job.id::text = n.metadata->>'job_id'")
    expect(update.sql).toContain('linked_task.tenant_id = n.tenant_id')
    expect(update.sql).toContain("linked_task.id::text = n.metadata->>'task_id'")
    expect(statement).toContain("linked_task.status in ('done', 'cancelled')")
    expect(statement).toContain('set resolved_at = now(), updated_at = now()')
    expect(statement).not.toMatch(/\b(title|body|href)\s*=/)
    expect(statement).not.toMatch(/\bdelete\s+from\b/)
  })

  it('archives dated infos through exact owner-scoped sources or C past history, without an age cutoff',async()=>{
    const fixture=recorder()
    await new NotificationService(fixture.db).resolveFinishedConditions(TENANT_ID,OWNER_ID)
    const statement=fixture.queries.find(query=>/update\s+user_notification\s+as\s+n/i.test(query.sql))!.sql
    expect(statement).toContain("n.type = 'sara.info'")
    for(const scope of ['info_event.tenant_id=n.tenant_id AND info_event.user_id=n.user_id',
      'info_task.tenant_id=n.tenant_id AND info_task.deleted_at IS NULL',
      'info_assessment.tenant_id=n.tenant_id AND info_assessment.user_id=n.user_id',
      'info_today.tenant_id=n.tenant_id AND info_today.user_id=n.user_id'])expect(statement).toContain(scope)
    expect(statement).toContain('info_assessment.info_notification_id=n.id')
    expect(statement).toContain("info_history->>'reason_code'='past'")
    expect(statement).toContain("info_history->'primary_refs' @> jsonb_build_array('notification:'||n.id::text)")
    expect(statement).toContain("info_matter->'primary_refs'")
    expect(statement).not.toMatch(/n\.body|n\.title|delete from/i)
  })

  it('a successful retry closes only prior error or warning results, not a successful result', async () => {
    const fixture = recorder()
    await new NotificationService(fixture.db).notifyAudioPresentationFinished({
      tenantId: TENANT_ID, userId: OWNER_ID,
      jobId: '44444444-4444-4444-8444-444444444444', outcome: 'done',
      href: '/dam', revisionId: null, metadata: { origin: 'api' },
      text: () => ({ title: 'Präsentation fertig', body: null }),
    })
    const update = fixture.queries.find((query) => query.sql.startsWith('update "user_notification"'))!

    expect(update.sql).toContain('"severity" in')
    expect(update.parameters).toContain('audio_presentation.finished')
    expect(update.parameters).toContain('error')
    expect(update.parameters).toContain('warning')
    expect(update.parameters).not.toContain('success')
  })

  it('restricts platform finding inserts and recovery to the requested owner, while default calls retain all admins', async () => {
    const recipients = [
      { id: 'owner-profile', tenant_id: TENANT_ID, user_id: OWNER_ID },
      { id: 'other-profile', tenant_id: TENANT_ID, user_id: OTHER_ID },
    ]
    const make = () => recorder((index) => index === 0 ? recipients : [])
    const input = {
      scope: 'platform' as const,
      environment: 'demo',
      findings: [finding],
      measuredCodes: [],
      measuredKeys: [finding.key],
    }

    const restricted = make()
    await new NotificationService(restricted.db).syncPipelineFindings({ ...input, recipientUserId: OWNER_ID })
    const restrictedInserts = restricted.queries.filter((query) => query.sql.startsWith('insert into "user_notification"'))
    const restrictedUpdate = restricted.queries.find((query) => query.sql.startsWith('update "user_notification"'))!
    expect(restrictedInserts).toHaveLength(1)
    expect(restrictedInserts[0].parameters).toContain(OWNER_ID)
    expect(restrictedInserts[0].parameters).not.toContain(OTHER_ID)
    expect(restrictedUpdate.sql).toContain('"user_id" =')
    expect(restrictedUpdate.parameters).toContain(OWNER_ID)

    const unrestricted = make()
    await new NotificationService(unrestricted.db).syncPipelineFindings(input)
    const defaultInserts = unrestricted.queries.filter((query) => query.sql.startsWith('insert into "user_notification"'))
    const defaultUpdate = unrestricted.queries.find((query) => query.sql.startsWith('update "user_notification"'))!
    expect(defaultInserts).toHaveLength(2)
    expect(defaultInserts[0].parameters).toContain(OWNER_ID)
    expect(defaultInserts[1].parameters).toContain(OTHER_ID)
    expect(defaultUpdate.sql).not.toContain('"user_id" =')
  })
})


describe('central notification provenance', () => {
  it.each(['result.ready', 'audio_presentation.finished', 'task.review_ready', 'company.setup_finished', 'contacts.merge.finished', 'calendar.prep_ready'])(
    '%s applies the same all-writer origin rule', async (type) => {
      for (const origin of ['lane_test', 'acceptance', undefined] as const) {
        const f = recorder()
        await (new NotificationService(f.db) as any).upsert({
          tenantId: TENANT_ID, userId: OWNER_ID, userProfileId: null,
          type, severity: 'success', title: 'Ergebnis', body: null, href: '/work',
          entityType: null, entityId: null, dedupeKey: `${type}:same-result`,
          metadata: origin ? { origin } : {},
        })
        const insert = f.queries.find(q => q.sql.startsWith('insert into "user_notification"'))
        if (origin === 'lane_test') expect(f.queries).toEqual([])
        else {
          expect(insert).toBeDefined()
          // toast_shown_at is quiet only for acceptance; normal Owner delivery is untouched.
          expect(insert!.parameters[16] instanceof Date).toBe(origin === 'acceptance')
          expect(insert!.parameters).toContainEqual(origin ? { origin } : {})
        }
      }
    }
  )

  it('lane-test presentation and contact completion do not resolve or write any notification', async () => {
    const f = recorder()
    const service = new NotificationService(f.db)
    await service.notifyAudioPresentationFinished({
      tenantId: TENANT_ID, userId: OWNER_ID, jobId: OTHER_ID, outcome: 'done',
      revisionId: null, href: '/work', metadata: { origin: 'lane_test' },
      text: () => ({ title: 'Fertig', body: null }),
    })
    await service.recordContactsJobActivity({
      tenantId: TENANT_ID, userId: OWNER_ID, jobId: OTHER_ID, job: 'merge', phase: 'finished',
      severity: 'success', title: 'Fertig', body: null, href: null, origin: 'lane_test',
    })
    expect(await service.notifyProviderKeyIssue({
      tenantId: TENANT_ID, actorUserId: OWNER_ID, credentialId: null,
      dedupeKey: 'provider.key_issue:test', severity: 'error', metadata: { origin: 'lane_test' },
      text: () => ({ title: 'Fehler', body: 'Nicht zustellen' }),
    })).toBe(0)
    expect(f.queries).toEqual([])
  })

  it('lists acceptance history separately while normal lists and summary exclude it with tenant/user scope', async () => {
    for (const state of ['active', 'unread', 'issues', 'toast_pending', 'test', 'all'] as const) {
      const f = recorder()
      await new NotificationService(f.db).listForUser({ tenantId: TENANT_ID, userId: OWNER_ID, state })
      const query = f.queries.find(q => q.sql.includes('from "user_notification"'))!
      expect(query.parameters).toEqual(expect.arrayContaining([TENANT_ID, OWNER_ID]))
      if (state === 'all') expect(query.sql).not.toContain("metadata->>'origin'")
      else {
        const ordinaryOrigin = "metadata->>'origin' IS DISTINCT FROM 'acceptance'"
        expect(query.sql).toContain(ordinaryOrigin)
        if (state === 'test') expect(query.sql).toContain(`not (${ordinaryOrigin}`)
        else expect(query.sql).not.toContain(`not (${ordinaryOrigin}`)
      }
      if (state === 'unread') expect(query.parameters).toEqual(expect.arrayContaining(['integration.issue', 'provider.fallback']))
    }
  })
})


it('fallback recovery requires the same provider and a real successful primary model, never the fallback success', async () => {
  const f = recorder()
  await new NotificationService(f.db).resolveRecoveredProviderIssues(TENANT_ID)
  const query = f.queries[0]
  expect(query.parameters).toContain(TENANT_ID)
  expect(query.sql).toContain("n.type = 'provider.fallback'")
  expect(query.sql).toContain("a.requested_model = n.metadata->>'model'")
  expect(query.sql).toContain('a.resolved_model = a.requested_model')
  expect(query.sql).toContain("o.terminal_status = 'succeeded'")
  expect(query.sql).toContain('a.tenant_id = n.tenant_id')
})


describe('producing-run provenance for task, company and contacts', () => {
  it.each(['task', 'company', 'contacts'] as const)('%s uses the exact tenant-bound run snapshot through its real writer', async kind => {
    const runId = '44444444-4444-4444-8444-444444444444'
    for (const origin of ['acceptance', 'lane_test', undefined] as const) {
      const f = recorder(index => {
        const statement = f.queries[index].sql
        if (statement.includes('from "agent_session_run"')) return [{ tool_scope_snapshot_json: { origin } }]
        if (statement.includes('from "user_profiles"')) return [{ id: OTHER_ID, user_id: OWNER_ID, language: 'de' }]
        return []
      })
      const service = new NotificationService(f.db)
      if (kind === 'task') await service.notifyTaskReviewReady({ tenantId: TENANT_ID, sourceRunId: runId,
        task: { id: OTHER_ID, title: 'Prüfen', created_by_user_profile_id: OTHER_ID, assignee_user_profile_id: null } })
      if (kind === 'company') await service.notifyCompanySetupFinished({ tenantId: TENANT_ID, userId: OWNER_ID,
        sourceRunId: runId, taskId: OTHER_ID, companyId: OTHER_ID, outcome: 'completed', metadata: {},
        text: () => ({ title: 'Fertig', body: null }) })
      if (kind === 'contacts') await service.recordContactsJobActivity({ tenantId: TENANT_ID, userId: OWNER_ID,
        sourceRunId: runId, job: 'merge', jobId: OTHER_ID, phase: 'finished', severity: 'success', title: 'Fertig', body: null, href: null })
      const lookup = f.queries.find(q => q.sql.includes('from "agent_session_run"'))!
      expect(lookup.parameters).toEqual([TENANT_ID, runId])
      const insert = f.queries.find(q => q.sql.startsWith('insert into "user_notification"'))
      if (origin === 'lane_test') {
        expect(insert).toBeUndefined()
        expect(f.queries.filter(q => /^(update|insert into) "user_notification"/.test(q.sql))).toEqual([])
      } else {
        expect(insert).toBeDefined()
        expect(insert!.parameters[16] instanceof Date).toBe(origin === 'acceptance')
        const metadata = insert!.parameters[11] as Record<string, unknown>
        expect(metadata.origin).toBe(origin)
      }
    }
  })

  it('a failed source lookup never creates an unmarked Owner notification', async () => {
    const f = recorder(() => { throw new Error('lookup unavailable') })
    await expect(new NotificationService(f.db).notifyTaskReviewReady({ tenantId: TENANT_ID, sourceRunId: OTHER_ID,
      task: { id: OTHER_ID, title: 'Prüfen', created_by_user_profile_id: OTHER_ID, assignee_user_profile_id: null } })).rejects.toThrow('lookup unavailable')
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0].sql).toContain('from "agent_session_run"')
  })
})


it('does not turn an unreadable or foreign explicit producing run into an Owner notification', async () => {
  const f = recorder()
  await expect(new NotificationService(f.db).recordContactsJobActivity({ tenantId: TENANT_ID, userId: OWNER_ID,
    sourceRunId: OTHER_ID, job: 'merge', jobId: OTHER_ID, phase: 'finished', severity: 'success',
    title: 'Fertig', body: null, href: null })).rejects.toThrow('NOTIFICATION_SOURCE_RUN_UNAVAILABLE')
  expect(f.queries).toHaveLength(1)
  expect(f.queries[0].parameters).toEqual([TENANT_ID, OTHER_ID])
})
