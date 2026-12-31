import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import {
  ActiveWorkProjectionService,
  aggregateActiveWorkCosts,
  decodeActiveWorkCursor,
  encodeActiveWorkCursor,
  projectActiveWorkRow,
  resolveActiveWorkAccess,
} from './ActiveWorkProjectionService'

describe('active work projection helpers', () => {
  it('keeps scope anchored to the authenticated tenant and actor', () => {
    expect(
      resolveActiveWorkAccess({
        tenantId: 'tenant-a',
        userId: 'user-a',
        tenantRole: 'member',
        isPlatformAdmin: false,
      })
    ).toEqual({ tenantId: 'tenant-a', userId: 'user-a', wideAccess: false })

    expect(
      resolveActiveWorkAccess({
        tenantId: 'tenant-a',
        userId: 'user-a',
        tenantRole: 'admin',
        isPlatformAdmin: false,
      })
    ).toEqual({ tenantId: 'tenant-a', userId: 'user-a', wideAccess: true })
    expect(() =>
      resolveActiveWorkAccess({
        tenantId: '',
        userId: 'user-a',
        tenantRole: 'admin',
        isPlatformAdmin: false,
      })
    ).toThrow(/authenticated tenant and actor/u)
  })

  it('round-trips the stable global cursor and rejects malformed or unknown sources', () => {
    const cursor = { since_at: '2026-10-03T12:00:00.000Z', source: 'task' as const, id: 'task-1' }
    expect(decodeActiveWorkCursor(encodeActiveWorkCursor(cursor))).toEqual(cursor)
    expect(decodeActiveWorkCursor('invalid')).toBeNull()
    const unknown = `aw1.${Buffer.from(JSON.stringify({ ...cursor, source: 'other' })).toString('base64url')}`
    expect(decodeActiveWorkCursor(unknown)).toBeNull()
  })

  it('aggregates only projected known cost and leaves missing cost unknown', () => {
    const costs = aggregateActiveWorkCosts([
      { run_id: 'run-1', currency: 'USD', quality: 'estimated', amount_micros: '12' },
      { run_id: 'run-1', currency: 'USD', quality: 'estimated', amount_micros: '8' },
      { run_id: 'run-2', currency: 'USD', quality: 'unknown', amount_micros: null },
    ])
    expect(costs.get('run-1')).toEqual([
      { currency: 'USD', amount_micros: '20', quality: 'estimated' },
    ])
    expect(costs.has('run-2')).toBe(false)
    expect(aggregateActiveWorkCosts([]).size).toBe(0)
  })

  it('redacts foreign content, keeps member attribution, and preserves owner-wait reasons', () => {
    const privateThread = projectActiveWorkRow({
      id: 'turn-1',
      source: 'chat_turn',
      status: 'running',
      who_label: 'Chatbot',
      what_label: 'Confidential conversation subject',
      href: '/chat?conversation=thread-1',
      since_at: '2026-10-03T12:00:00.000Z',
      run_id: 'run-1',
      stop_path: null,
      reason: 'Confidential reason',
      member_label: 'Mara Owner',
      is_owner: false,
    })
    expect(privateThread.stop).toBeNull()
    expect(privateThread.cost).toEqual({ status: 'unknown', amounts: [] })
    expect(privateThread.who_label).toBe('Mara Owner')
    expect(privateThread.what_label).toBe('Chat turn')
    expect(privateThread.href).toBe('/chat')
    expect(privateThread.reason).toBeNull()

    const adminStop = projectActiveWorkRow({
      id: 'turn-2',
      source: 'chat_turn',
      status: 'running',
      who_label: 'Chatbot',
      what_label: 'Another confidential subject',
      href: '/chat?conversation=thread-2',
      since_at: '2026-10-03T12:00:00.000Z',
      run_id: 'run-2',
      stop_path: '/api/chat/threads/thread-2/cancel-active',
      reason: 'Another confidential reason',
      member_label: 'Mara Owner',
      is_owner: false,
    })
    expect(adminStop.stop).toEqual({
      method: 'POST',
      path: '/api/chat/threads/thread-2/cancel-active',
      label: 'Cancel',
    })
    expect(adminStop.what_label).toBe('Chat turn')
    expect(adminStop.href).toBe('/chat')

    const blockedSession = projectActiveWorkRow({
      id: 'session-1',
      source: 'agent_session',
      status: 'waiting',
      who_label: 'Mara',
      what_label: 'Send the update',
      href: '/tasks?task=task-1',
      since_at: '2026-10-03T12:00:00.000Z',
      run_id: null,
      stop_path: '/api/system/agent-runtime/sessions/session-1/cancel',
      reason: 'Principal mail output is blocked; waiting for owner action.',
      member_label: 'Mara Owner',
      is_owner: true,
    })
    expect(blockedSession.status).toBe('waiting')
    expect(blockedSession.reason).toContain('Principal mail output is blocked')
    expect(blockedSession.stop).toEqual({
      method: 'POST',
      path: '/api/system/agent-runtime/sessions/session-1/cancel',
      label: 'Cancel',
    })

    const pendingSubprocessStop = projectActiveWorkRow({
      id: 'child-session-1',
      source: 'agent_session',
      status: 'running',
      who_label: 'Research employee',
      what_label: 'Private research topic',
      href: '/private-detail/child-session-1',
      since_at: '2026-10-03T12:00:00.000Z',
      run_id: 'run-child-1',
      stop_path: '/api/system/agent-runtime/subprocesses/dispatch-1/cancel',
      reason: 'Private wait reason',
      member_label: 'Mara Owner',
      is_owner: false,
    })
    expect(pendingSubprocessStop.stop).toEqual({
      method: 'POST',
      path: '/api/system/agent-runtime/subprocesses/dispatch-1/cancel',
      label: 'Cancel',
    })
    expect(pendingSubprocessStop.reason).toBeNull()
    expect(pendingSubprocessStop.what_label).toBe('Agent session')
    expect(pendingSubprocessStop.href).toBe('/tasks')
  })

  it('maps source-owned stops and compiles tenant/actor-scoped ledger SQL', async () => {
    const sources = [
      ['agent_session', '/api/system/agent-runtime/sessions/session-1/cancel', 'Cancel'],
      ['task', '/api/tasks/task-1/stop', 'Stop'],
      ['evidence_research_run', '/api/evidence-research/runs/research-1/cancel', 'Cancel'],
      ['communication_rebuild_job', '/api/communication/rebuild/jobs/rebuild-1/cancel', 'Cancel'],
      ['asset_processing_jobs', '/api/assets/processing-jobs/asset-job-1/cancel', 'Cancel'],
      ['artifact_render_operation', '/api/artifact-operations/render-1/cancel', 'Cancel'],
      ['chat_turn', '/api/chat/threads/thread-1/cancel-active', 'Cancel'],
    ] as const
    for (const [source, path, label] of sources) {
      const item = projectActiveWorkRow({
        id: `${source}-1`,
        source,
        status: 'running',
        who_label: 'Mara',
        what_label: 'Work item',
        href: '/tasks',
        since_at: '2026-10-03T12:00:00.000Z',
        run_id: null,
        stop_path: path,
        reason: null,
        member_label: null,
        is_owner: true,
      })
      expect(item.stop).toEqual({ method: 'POST', path, label })

      const foreignItem = projectActiveWorkRow({
        id: `${source}-foreign`,
        source,
        status: 'running',
        who_label: 'Private agent name',
        what_label: 'Private task title or subject',
        href: '/private-detail/secret-id',
        since_at: '2026-10-03T12:00:00.000Z',
        run_id: null,
        stop_path: path,
        reason: 'Private execution detail',
        member_label: 'Mara Owner',
        is_owner: false,
      })
      expect(foreignItem.who_label).toBe('Mara Owner')
      expect(foreignItem.what_label).not.toContain('Private')
      expect(foreignItem.href).not.toContain('secret-id')
      expect(foreignItem.reason).toBeNull()
      expect(foreignItem.stop).toEqual({ method: 'POST', path, label })
    }

    const { db, queries } = createRecordingKysely(() => [
      {
        id: 'turn-tenant-visible',
        source: 'chat_turn',
        status: 'running',
        who_label: 'Mara',
        what_label: 'Workspace conversation',
        href: '/chat?conversation=thread-tenant',
        since_at: new Date('2026-10-03T12:00:00.000Z'),
        run_id: null,
        stop_path: '/api/chat/threads/thread-tenant/cancel-active',
        reason: null,
        member_label: 'Mara Owner',
        is_owner: true,
      },
    ])
    const page = await db.transaction().execute(trx =>
      new ActiveWorkProjectionService(() => trx).getPage({
        tenantId: 'tenant-a',
        userId: 'user-a',
        tenantRole: 'member',
        isPlatformAdmin: false,
        limit: 1,
        cursor: null,
      })
    )

    expect(queries).toHaveLength(1)
    expect(queries[0]?.sql).not.toContain('/settings/sara/proactive')
    expect(queries[0]?.parameters).toContain(null)
    expect(queries[0]?.sql).toContain('r.thread_id IS NULL OR NOT EXISTS')
    expect(queries[0]?.sql).toContain("binding.key='sara.proactive'")
    expect(queries[0]?.sql).toContain('private_binding.user_id IS DISTINCT FROM')
    expect(queries[0]?.sql).toMatch(/WHERE t\.tenant_id = \$\d+/u)
    expect(queries[0]?.sql).toContain('th.owner_user_id =')
    expect(queries[0]?.sql).toContain("th.visibility = 'tenant'")
    expect(queries[0]?.sql).toMatch(
      /CASE WHEN th\.owner_user_id = \$\d+ OR \$\d+ THEN \('\/api\/chat\/threads\//u
    )
    expect(queries[0]?.sql).toMatch(
      /CASE WHEN session_thread\.id IS NOT NULL AND \(session_thread\.owner_user_id=\$\d+ OR \$\d+\) THEN \('\/api\/chat\/threads\//u
    )
    expect(queries[0]?.sql).toContain('t.requested_by_user_id =')
    expect(queries[0]?.sql).toContain('COALESCE(t.requested_by_user_id,th.owner_user_id)')
    expect(queries[0]?.sql).toContain("s.status IN ('failed','blocked')")
    expect(queries[0]?.sql).toContain('principal_mail_output_blocked')
    expect(queries[0]?.sql).toContain('COALESCE(t.waiting_since,t.paused_at')
    expect(queries[0]?.sql).toContain('/api/system/agent-runtime/sessions/')
    expect(queries[0]?.sql).toContain(
      "s.source_entity_type='agent_subprocess_dispatch' THEN ('/api/system/agent-runtime/subprocesses/'"
    )
    expect(queries[0]?.sql).toContain('/api/communication/rebuild/jobs/')
    expect(queries[0]?.sql).toContain('/api/assets/processing-jobs/')
    expect(queries[0]?.sql).toContain('CASE WHEN j.user_id=')
    expect(queries[0]?.sql).toContain('CASE WHEN a.owner_id=')
    expect(queries[0]?.sql).toMatch(/CASE WHEN j\.user_id=\$\d+ OR \$\d+ THEN/u)
    expect(queries[0]?.sql).toMatch(/CASE WHEN a\.owner_id=\$\d+ OR \$\d+ THEN/u)
    expect(queries[0]?.sql).toContain('AS is_owner')
    expect(queries[0]?.parameters).toContain('tenant-a')
    expect(queries[0]?.parameters).toContain('user-a')
    expect(page.items[0]?.stop).toEqual({
      method: 'POST',
      path: '/api/chat/threads/thread-tenant/cancel-active',
      label: 'Cancel',
    })
  })
})
