import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import {
  WaitRequestService,
  generateResumeToken,
  type OpenedWaitRequest,
} from './WaitRequestService'

const tenantId = id()
const agentId = id()

describe('WaitRequestService', () => {
  let db: Kysely<Database>
  let service: WaitRequestService
  let sessionId: string
  let durabilityActivationBefore: string | undefined

  async function currentSessionVersion(): Promise<number> {
    const row = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    return row.session_version
  }

  /** Simulate the session being re-locked for another run, which is what bumps session_version. */
  async function bumpSessionVersion(): Promise<void> {
    await db
      .updateTable('agent_session')
      .set((eb) => ({ session_version: eb('session_version', '+', 1) }))
      .where('id', '=', sessionId)
      .execute()
  }

  async function createSession(): Promise<string> {
    const newSessionId = id()
    await db
      .insertInto('agent_session')
      .values({
        id: newSessionId,
        tenant_id: tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: id(),
        agent_id: agentId,
        agent_loop_version: 'canonical_agent',
        status: 'active',
        awaiting_input: false,
        lock_status: 'idle',
        session_version: 1,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        compaction_generation: 0,
        consecutive_failures: 0,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    return newSessionId
  }

  beforeAll(async () => {
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    db = createTestDb()
    service = new WaitRequestService(db)
    await ensureTenant(db, tenantId)
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'P07 Wait Fixture',
        display_name: 'P07 Wait Fixture',
        agent_key: `p07-wait-${agentId.slice(0, 8)}`,
        role: 'project',
        capabilities: {},
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .onConflict((oc) => oc.column('id').doNothing())
      .execute()
  })

  beforeEach(async () => {
    await db.deleteFrom('agent_session_wait').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    sessionId = await createSession()
  })

  afterAll(async () => {
    try {
      if (db) {
        await db.deleteFrom('agent_session_wait').where('tenant_id', '=', tenantId).execute()
        await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
        await db.deleteFrom('agent').where('id', '=', agentId).execute()
        await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
        await db.destroy()
      }
    } finally {
      if (durabilityActivationBefore === undefined) {
        delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
      } else {
        process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
      }
    }
  })

  async function openWait(overrides: Record<string, unknown> = {}): Promise<OpenedWaitRequest> {
    const result = await service.openWait({
      kind: 'dependency',
      refs: { tenantId, sessionId },
      ...overrides,
    } as any)
    expect(result.outcome).toBe('opened')
    if (result.outcome !== 'opened') throw new Error('open failed')
    return result.wait
  }

  // ---------------------------------------------------------------------------------------------
  // Park / resume, one case per kind that gets a producer at wiring time.
  // ---------------------------------------------------------------------------------------------

  describe('park and resume per implemented kind', () => {
    it('parks and resumes a human_question wait that references its ask row', async () => {
      // The wait row is the park/resume record only; agent_session_ask stays the question store.
      const askId = id()
      const wait = await openWait({ kind: 'human_question', payload: { ask_id: askId } })

      expect(wait.status).toBe('open')
      expect(wait.kind).toBe('human_question')
      expect(wait.payload).toEqual({ ask_id: askId })
      expect(wait.escalation).toBe('notify')
      expect(wait.expectedSessionVersion).toBe(1)

      const resolved = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
        resolution: { answer_comment_id: id() },
      })

      expect(resolved.outcome).toBe('resolved')
      if (resolved.outcome !== 'resolved') return
      expect(resolved.wait.status).toBe('resolved')
      expect(resolved.wait.resolvedAt).toBeInstanceOf(Date)
      expect(resolved.wait.resolution).toMatchObject({})
    })

    it('parks and resumes a dependency wait', async () => {
      const dependencyTaskId = id()
      const wait = await openWait({
        kind: 'dependency',
        payload: { dependency_task_id: dependencyTaskId, reason: 'blocked on upstream task' },
      })

      expect(wait.escalation).toBe('none')
      expect(wait.deadlineAt).toBeNull()
      expect(wait.wakeAt).toBeNull()

      const resolved = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
        resolution: { dependency_status: 'done' },
      })
      expect(resolved.outcome).toBe('resolved')
    })

    it('parks a timer wait that the due-wake sweep can find once it comes due', async () => {
      const past = new Date(Date.now() - 60_000)
      const future = new Date(Date.now() + 3_600_000)

      const due = await openWait({ kind: 'timer', wakeAt: past, payload: { reason: 'retry' } })
      const notDue = await openWait({ kind: 'timer', wakeAt: future, payload: { reason: 'later' } })

      const found = await service.listDueWakes({ tenantId, kinds: ['timer'] })
      const foundIds = found.map((entry) => entry.requestId)
      expect(foundIds).toContain(due.requestId)
      expect(foundIds).not.toContain(notDue.requestId)

      const resolved = await service.resolveWait({
        requestId: due.requestId,
        tenantId,
        resumeToken: due.resumeToken,
        resolution: { fired_by: 'heartbeat' },
      })
      expect(resolved.outcome).toBe('resolved')

      // A fired timer leaves the due set immediately.
      const after = await service.listDueWakes({ tenantId, kinds: ['timer'] })
      expect(after.map((entry) => entry.requestId)).not.toContain(due.requestId)
    })

    it('refuses a timer with no wake time instead of parking the session forever', async () => {
      const result = await service.openWait({ kind: 'timer', refs: { tenantId, sessionId } })
      expect(result).toEqual({ outcome: 'invalid', reason: 'timer_requires_wake_at' })
    })

    it('rejects a wait for a session that does not exist', async () => {
      const missing = id()
      const result = await service.openWait({
        kind: 'dependency',
        refs: { tenantId, sessionId: missing },
      })
      expect(result).toEqual({ outcome: 'session_not_found', sessionId: missing })
    })
  })

  describe('Evidence Research sibling input wait version advancement', () => {
    it('advances only current same-operation siblings, allowing each to resolve once', async () => {
      const agentSessionRunId = id()
      const threadId = id()
      const researchRunId = id()
      const workPlannerRunId = id()
      const brokerRunId = id()
      const scopeRevision = 6
      const siblings = [
        { nodeId: id(), leaseGeneration: 3, scopeRevision },
        { nodeId: id(), leaseGeneration: 8, scopeRevision },
      ]
      const staleSibling = { nodeId: id(), leaseGeneration: 5, scopeRevision }
      const unrelated = {
        agentRunId: id(),
        threadId: id(),
        researchId: id(),
        plannerId: id(),
        brokerId: id(),
        nodeId: id(),
        leaseGeneration: 2,
        scopeRevision,
      }
      const now = new Date()
      for (const runId of [agentSessionRunId, unrelated.agentRunId]) {
        await db
          .insertInto('agent_session_run')
          .values({
            id: runId,
            session_id: sessionId,
            tenant_id: tenantId,
            run_type: 'chat',
            execution_mode: 'native',
            agent_loop_version: 'canonical',
            decision_state_before: null,
            decision_state_after: null,
            stop_reason: null,
            prompt_hash: null,
            policy_id: null,
            model_id: null,
            tool_scope_hash: null,
            tool_scope_snapshot_json: {},
            action_log_id: null,
            ingress_environment: null,
            ingress_release_sha: null,
            last_worker_environment: null,
            last_worker_release_sha: null,
            cumulative_prompt_tokens: 0,
            cumulative_completion_tokens: 0,
            executed_action_count: 0,
            error_json: null,
            lease_owner: null,
            lease_expires_at: null,
            chat_turn_id: null,
            started_at: now,
            finished_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute()
      }

      const insertAskAndWait = async (input: {
        agentRunId: string
        threadId: string
        researchId: string
        plannerId: string
        brokerId: string
        nodeId: string
        leaseGeneration: number
        askGeneration?: number
      }) => {
        const askId = id()
        const askGeneration = input.askGeneration ?? input.leaseGeneration
        const callId = `workplanner-input:${input.nodeId}:${askGeneration}`
        await db
          .insertInto('agent_session_ask')
          .values({
            id: askId,
            tenant_id: tenantId,
            session_id: sessionId,
            tool_call_id: callId,
            resume_token: id(),
            resume_payload: {
              schema: 'sara.workplanner.input-request.v1',
              question: 'Add a clarification without changing the research scope.',
            },
            surface_type: 'workplanner_input',
            surface_ref: {
              schema: 'sara.workplanner.input-request.v1',
              thread_id: input.threadId,
              research_run_id: input.researchId,
              workplanner_run_id: input.plannerId,
              broker_run_id: input.brokerId,
              node_id: input.nodeId,
              lease_generation: askGeneration,
              scope_revision: scopeRevision,
            },
            status: 'open',
            created_at: new Date(),
            resolved_at: null,
          } as any)
          .execute()
        const wait = await openWait({
          kind: 'human_question',
          refs: { tenantId, sessionId, runId: input.agentRunId, callId },
          payload: { ask_id: askId },
        })
        return { askId, wait }
      }

      const currentA = await insertAskAndWait({
        agentRunId: agentSessionRunId,
        threadId,
        researchId: researchRunId,
        plannerId: workPlannerRunId,
        brokerId: brokerRunId,
        ...siblings[0],
      })
      const currentB = await insertAskAndWait({
        agentRunId: agentSessionRunId,
        threadId,
        researchId: researchRunId,
        plannerId: workPlannerRunId,
        brokerId: brokerRunId,
        ...siblings[1],
      })
      const stale = await insertAskAndWait({
        agentRunId: agentSessionRunId,
        threadId,
        researchId: researchRunId,
        plannerId: workPlannerRunId,
        brokerId: brokerRunId,
        ...staleSibling,
        askGeneration: staleSibling.leaseGeneration - 1,
      })
      const otherOperation = await insertAskAndWait(unrelated)

      await db.transaction().execute(async (trx) => {
        const transactionService = new WaitRequestService(trx as any)
        const advanced = await transactionService.advanceWorkPlannerInputSiblingWaits(
          {
            tenantId,
            sessionId,
            agentSessionRunId,
            threadId,
            researchRunId,
            workPlannerRunId,
            brokerRunId,
            expectedSessionVersion: 1,
            acceptedSessionVersion: 2,
            siblingNodes: siblings,
          },
          trx
        )
        expect(advanced).toBe(2)
        await trx
          .updateTable('agent_session')
          .set({ session_version: 2 })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', sessionId)
          .where('session_version', '=', 1)
          .execute()
      })

      const waitsAfterAdvance = await db
        .selectFrom('agent_session_wait')
        .select(['request_id', 'expected_session_version'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .execute()
      const versionByRequest = new Map(
        waitsAfterAdvance.map((wait) => [wait.request_id, wait.expected_session_version])
      )
      expect(versionByRequest.get(currentA.wait.requestId)).toBe(2)
      expect(versionByRequest.get(currentB.wait.requestId)).toBe(2)
      expect(versionByRequest.get(stale.wait.requestId)).toBe(1)
      expect(versionByRequest.get(otherOperation.wait.requestId)).toBe(1)

      const beforeReplay = waitsAfterAdvance.map((wait) => [
        wait.request_id,
        wait.expected_session_version,
      ])
      await expect(
        db.transaction().execute(async (trx) => {
          const transactionService = new WaitRequestService(trx as any)
          return transactionService.advanceWorkPlannerInputSiblingWaits(
            {
              tenantId,
              sessionId,
              agentSessionRunId,
              threadId,
              researchRunId,
              workPlannerRunId,
              brokerRunId,
              expectedSessionVersion: 1,
              acceptedSessionVersion: 2,
              siblingNodes: siblings,
            },
            trx
          )
        })
      ).rejects.toThrow('WORKPLANNER_INPUT_WAIT_REBASE_STALE_SESSION')
      const afterReplay = await db
        .selectFrom('agent_session_wait')
        .select(['request_id', 'expected_session_version'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .execute()
      expect(afterReplay.map((wait) => [wait.request_id, wait.expected_session_version])).toEqual(
        beforeReplay
      )

      expect(
        (
          await service.resolveWait({
            requestId: currentA.wait.requestId,
            tenantId,
            resumeToken: currentA.wait.resumeToken,
          })
        ).outcome
      ).toBe('resolved')
      expect(
        (
          await service.resolveWait({
            requestId: currentB.wait.requestId,
            tenantId,
            resumeToken: currentB.wait.resumeToken,
          })
        ).outcome
      ).toBe('resolved')
      expect(await currentSessionVersion()).toBe(2)
    })
  })

  // ---------------------------------------------------------------------------------------------
  // OCC fence.
  // ---------------------------------------------------------------------------------------------

  describe('OCC fence', () => {
    it('rejects a resume after the session has moved on', async () => {
      const wait = await openWait()
      expect(await currentSessionVersion()).toBe(1)

      await bumpSessionVersion()

      const result = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
      })

      expect(result.outcome).toBe('stale_session_version')
      if (result.outcome !== 'stale_session_version') return
      expect(result.expected).toBe(1)
      expect(result.actual).toBe(2)
      // The wait is left open — a stale resume must not consume it.
      expect(result.wait.status).toBe('open')

      const stored = await service.listOpenWaits({ tenantId, sessionId })
      expect(stored.map((entry) => entry.requestId)).toContain(wait.requestId)
    })

    it('accepts a resume while the session version still matches', async () => {
      const wait = await openWait()
      const result = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
        expectedSessionVersion: 1,
      })
      expect(result.outcome).toBe('resolved')
    })

    it('rejects a caller fence that disagrees with the parked fence', async () => {
      const wait = await openWait()
      const result = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
        expectedSessionVersion: 7,
      })
      expect(result.outcome).toBe('stale_session_version')
      if (result.outcome !== 'stale_session_version') return
      expect(result.expected).toBe(7)
      expect(result.actual).toBe(1)
    })
  })

  // ---------------------------------------------------------------------------------------------
  // Resume token: single use, and idempotent on repeat delivery.
  // ---------------------------------------------------------------------------------------------

  describe('resume token', () => {
    it('stores only a one-way resume-token verifier', async () => {
      const wait = await openWait()
      const stored = await db
        .selectFrom('agent_session_wait')
        .select('resume_token_hash')
        .where('request_id', '=', wait.requestId)
        .executeTakeFirstOrThrow()

      expect(stored.resume_token_hash).toMatch(/^[a-f0-9]{64}$/u)
      expect(stored.resume_token_hash).not.toBe(wait.resumeToken)
      const columns = await sql<{ column_name: string }>`
        select column_name
        from information_schema.columns
        where table_schema = 'public'
          and table_name = 'agent_session_wait'
          and column_name = 'resume_token'
      `.execute(db)
      expect(columns.rows).toEqual([])
    })

    it('is single-use: only the first resume authorizes re-entry', async () => {
      const wait = await openWait()

      const first = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
        resolution: { attempt: 1 },
      })
      expect(first.outcome).toBe('resolved')

      const second = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
        resolution: { attempt: 2 },
      })
      // Idempotent, and distinguishable from the first: the caller must not re-enter again.
      expect(second.outcome).toBe('already_resolved')
      if (second.outcome !== 'already_resolved') return
      expect(second.wait.status).toBe('resolved')
      expect(second.wait.resolution).toEqual({ attempt: 1 })
      expect(second.wait.resolvedAt).toEqual(
        first.outcome === 'resolved' ? first.wait.resolvedAt : null
      )
    })

    it('survives concurrent delivery: exactly one caller is told to re-enter', async () => {
      const wait = await openWait()

      const results = await Promise.all(
        [1, 2, 3, 4, 5].map((attempt) =>
          service.resolveWait({
            requestId: wait.requestId,
            tenantId,
            resumeToken: wait.resumeToken,
            resolution: { attempt },
          })
        )
      )

      expect(results.filter((entry) => entry.outcome === 'resolved')).toHaveLength(1)
      expect(
        results.every((entry) => ['resolved', 'already_resolved'].includes(entry.outcome))
      ).toBe(true)
    })

    it('rejects a wrong token without touching the wait', async () => {
      const wait = await openWait()
      const result = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: generateResumeToken(),
      })
      expect(result).toEqual({ outcome: 'token_mismatch' })

      const stored = await service.listOpenWaits({ tenantId, sessionId })
      expect(stored.map((entry) => entry.requestId)).toContain(wait.requestId)
    })

    it('reports an unknown request as not_found', async () => {
      const result = await service.resolveWait({
        requestId: id(),
        tenantId,
        resumeToken: generateResumeToken(),
      })
      expect(result).toEqual({ outcome: 'not_found' })
    })

    it('is tenant-scoped: another tenant cannot resolve the wait even with the token', async () => {
      const wait = await openWait()
      const result = await service.resolveWait({
        requestId: wait.requestId,
        tenantId: id(),
        resumeToken: wait.resumeToken,
      })
      expect(result).toEqual({ outcome: 'not_found' })
    })

    it('mints globally unique tokens', async () => {
      const first = await openWait()
      const second = await openWait()
      expect(first.resumeToken).not.toBe(second.resumeToken)
    })
  })

  describe('tenant security boundary', () => {
    it('enforces forced RLS and denies direct roles any plaintext-capability access', async () => {
      await openWait()
      const relation = await sql<{
        relrowsecurity: boolean
        relforcerowsecurity: boolean
        anon_select: boolean
        authenticated_select: boolean
        sara_app_select: boolean
        owner_name: string
      }>`
        select
          c.relrowsecurity,
          c.relforcerowsecurity,
          owner_role.rolname as owner_name,
          has_table_privilege('anon', 'public.agent_session_wait', 'select') as anon_select,
          has_table_privilege(
            'authenticated',
            'public.agent_session_wait',
            'select'
          ) as authenticated_select,
          has_table_privilege('sara_app', 'public.agent_session_wait', 'select') as sara_app_select
        from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        join pg_catalog.pg_roles owner_role on owner_role.oid = c.relowner
        where n.nspname = 'public' and c.relname = 'agent_session_wait'
      `.execute(db)
      expect(relation.rows).toEqual([
        {
          relrowsecurity: true,
          relforcerowsecurity: true,
          anon_select: false,
          authenticated_select: false,
          sara_app_select: true,
          owner_name: 'sara_migration_admin',
        },
      ])

      const policy = await sql<{
        roles: string
        qual: string
        with_check: string
      }>`
        select roles, qual, with_check
        from pg_catalog.pg_policies
        where schemaname = 'public'
          and tablename = 'agent_session_wait'
          and policyname = 'sara_app_tenant_isolation'
      `.execute(db)
      expect(policy.rows).toHaveLength(1)
      expect(policy.rows[0]?.roles).toBe('{sara_app}')
      // The shipped policy is the tenant-context generation that
      // V20261204141603__tenant_policy_context_once_per_statement_batch_04.sql installed. The
      // baseline-era app_can_access_tenant() form only appeared here while the removed draft
      // re-created the policy inside this fixture, which hid the shipped expression.
      for (const expression of [policy.rows[0]?.qual, policy.rows[0]?.with_check]) {
        expect(expression).toContain('tenant_id IS NOT NULL')
        expect(expression).toContain('app_is_platform_admin()')
        expect(expression).toContain('app_current_tenant_id()')
      }

      const visibleWaitCount = async (contextTenantId: string): Promise<number> =>
        db.transaction().execute(async (trx) => {
          await sql`select set_config('app.tenant_id', ${contextTenantId}, true)`.execute(trx)
          await sql`set local role sara_app`.execute(trx)
          const count = await trx
            .selectFrom('agent_session_wait')
            .select(({ fn }) => fn.countAll<string>().as('count'))
            .executeTakeFirstOrThrow()
          return Number(count.count)
        })

      expect(await visibleWaitCount(tenantId)).toBe(1)
      expect(await visibleWaitCount(id())).toBe(0)
    })
  })

  // ---------------------------------------------------------------------------------------------
  // Expiry.
  // ---------------------------------------------------------------------------------------------

  describe('expireDueWaits', () => {
    it('marks a wait past its deadline as expired and leaves the rest alone', async () => {
      const overdue = await openWait({ deadlineAt: new Date(Date.now() - 60_000) })
      const stillValid = await openWait({ deadlineAt: new Date(Date.now() + 3_600_000) })
      const noDeadline = await openWait({ deadlineAt: null })

      const result = await service.expireDueWaits({ tenantId })
      const expiredIds = result.expired.map((entry) => entry.requestId)

      expect(expiredIds).toEqual([overdue.requestId])
      expect(result.expired[0].status).toBe('expired')
      expect(result.expired[0].resolution).toEqual({ reason: 'deadline_exceeded' })

      const open = (await service.listOpenWaits({ tenantId, sessionId })).map(
        (entry) => entry.requestId
      )
      expect(open.sort()).toEqual([stillValid.requestId, noDeadline.requestId].sort())
    })

    it('is idempotent — a second sweep finds nothing left to expire', async () => {
      await openWait({ deadlineAt: new Date(Date.now() - 60_000) })
      expect((await service.expireDueWaits({ tenantId })).expired).toHaveLength(1)
      expect((await service.expireDueWaits({ tenantId })).expired).toHaveLength(0)
    })

    it('never expires a wait that was already resolved', async () => {
      const wait = await openWait({ deadlineAt: new Date(Date.now() - 60_000) })
      await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
      })

      expect((await service.expireDueWaits({ tenantId })).expired).toHaveLength(0)
    })

    it('refuses to resume an expired wait', async () => {
      const wait = await openWait({ deadlineAt: new Date(Date.now() - 60_000) })
      await service.expireDueWaits({ tenantId })

      const result = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
      })
      expect(result.outcome).toBe('not_open')
      if (result.outcome !== 'not_open') return
      expect(result.status).toBe('expired')
    })

    it('respects the sweep limit', async () => {
      const past = new Date(Date.now() - 60_000)
      await openWait({ deadlineAt: past })
      await openWait({ deadlineAt: past })
      await openWait({ deadlineAt: past })

      expect((await service.expireDueWaits({ tenantId, limit: 2 })).expired).toHaveLength(2)
      expect((await service.expireDueWaits({ tenantId, limit: 2 })).expired).toHaveLength(1)
    })
  })

  // ---------------------------------------------------------------------------------------------
  // Cancellation.
  // ---------------------------------------------------------------------------------------------

  describe('cancelWaits', () => {
    it('cancels every open wait of a session', async () => {
      const first = await openWait()
      const second = await openWait({ kind: 'human_question', payload: { ask_id: id() } })

      const result = await service.cancelWaits({
        tenantId,
        sessionId,
        reason: 'session_aborted',
      })

      expect(result.cancelled.map((entry) => entry.requestId).sort()).toEqual(
        [first.requestId, second.requestId].sort()
      )
      expect(result.cancelled.every((entry) => entry.status === 'cancelled')).toBe(true)
      expect(result.cancelled[0].resolution).toEqual({ reason: 'session_aborted' })
      expect(await service.listOpenWaits({ tenantId, sessionId })).toHaveLength(0)
    })

    it('can cancel a named subset only', async () => {
      const target = await openWait()
      const survivor = await openWait()

      const result = await service.cancelWaits({
        tenantId,
        sessionId,
        reason: 'superseded',
        requestIds: [target.requestId],
      })

      expect(result.cancelled.map((entry) => entry.requestId)).toEqual([target.requestId])
      expect(
        (await service.listOpenWaits({ tenantId, sessionId })).map((e) => e.requestId)
      ).toEqual([survivor.requestId])
    })

    it('never rewrites a wait that already reached a terminal state', async () => {
      const resolvedWait = await openWait()
      await service.resolveWait({
        requestId: resolvedWait.requestId,
        tenantId,
        resumeToken: resolvedWait.resumeToken,
        resolution: { answer: 'yes' },
      })

      const result = await service.cancelWaits({ tenantId, sessionId, reason: 'session_aborted' })
      expect(result.cancelled).toHaveLength(0)

      const stored = await db
        .selectFrom('agent_session_wait')
        .selectAll()
        .where('request_id', '=', resolvedWait.requestId)
        .executeTakeFirstOrThrow()
      expect(stored.status).toBe('resolved')
      expect(stored.resolution_json).toEqual({ answer: 'yes' })
    })

    it('is idempotent and does not touch another session', async () => {
      const otherSessionId = await createSession()
      const mine = await openWait()
      const theirs = await service.openWait({
        kind: 'dependency',
        refs: { tenantId, sessionId: otherSessionId },
      })
      expect(theirs.outcome).toBe('opened')

      expect(
        (await service.cancelWaits({ tenantId, sessionId, reason: 'first' })).cancelled
      ).toHaveLength(1)
      expect(
        (await service.cancelWaits({ tenantId, sessionId, reason: 'second' })).cancelled
      ).toHaveLength(0)

      expect(await service.listOpenWaits({ tenantId, sessionId: otherSessionId })).toHaveLength(1)
      expect(mine.status).toBe('open')
    })

    it('refuses to resume a cancelled wait', async () => {
      const wait = await openWait()
      await service.cancelWaits({ tenantId, sessionId, reason: 'session_aborted' })

      const result = await service.resolveWait({
        requestId: wait.requestId,
        tenantId,
        resumeToken: wait.resumeToken,
      })
      expect(result.outcome).toBe('not_open')
      if (result.outcome !== 'not_open') return
      expect(result.status).toBe('cancelled')
    })
  })

  // ---------------------------------------------------------------------------------------------
  // Cascade — a parked session that is deleted must not leave orphan waits.
  // ---------------------------------------------------------------------------------------------

  it('drops wait rows when the owning session is deleted', async () => {
    const wait = await openWait()
    await db.deleteFrom('agent_session').where('id', '=', sessionId).execute()

    const remaining = await db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('request_id', '=', wait.requestId)
      .executeTakeFirst()
    expect(remaining).toBeUndefined()
  })
})
