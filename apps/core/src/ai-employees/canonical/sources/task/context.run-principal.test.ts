import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { getDatabase } from '../../../../config/database'
import { searchService } from '../../../../services/SearchService'

vi.mock('../../runtime/schemaReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/schemaReadiness')>()),
  resolveAgentRuntimeSchemaReadiness: vi.fn().mockResolvedValue({
    activationEnabled: false,
    schemaReady: false,
    ready: false,
    reason: 'activation_disabled',
    missingRequirements: [],
  }),
}))
vi.mock('../../../../toolbroker/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../toolbroker/runtime')>()),
  getMemoryFirewallReadiness: vi
    .fn()
    .mockResolvedValue({ ready: true, probe_status: 'determined' }),
}))
vi.mock('../../../../services/SearchService', () => ({
  searchService: {
    getProviderReadiness: vi.fn().mockResolvedValue({
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'determined',
      providers: [],
    }),
  },
}))
vi.mock('../../../../services/atomic-units/AtomicUnitProductionRollout', () => ({
  createAtomicUnitProductionRollout: () => ({}),
}))
vi.mock('../../tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tools')>()),
  loadCanonicalAgentAtomicContextReadGates: vi.fn().mockResolvedValue([]),
}))
vi.mock('../../../../coreengine/registry/teamRegistry', () => ({
  getEffectivePolicyForPrincipal: vi.fn().mockResolvedValue(null),
}))

import { createTaskMailAccessChecker, loadCanonicalAgentContext } from './context'
import { identified, keysetCandidates, rawStatements, subqueryOf } from '../../../../tests/repository-double'
import { canonicalAgentTaskAdapter } from './adapter'
import { getEffectivePolicyForPrincipal } from '../../../../coreengine/registry/teamRegistry'

const exposesCalendar = (context: Awaited<ReturnType<typeof loadCanonicalAgentContext>>) =>
  canonicalAgentTaskAdapter
    .getToolDefinitions(context)
    .some((tool) => tool.name === 'calendar_event_lookup_many')

const tenantId = '10000000-0000-4000-8000-000000000001'
const PROFILE_ID = '40000000-0000-4000-8000-000000000001'
const AUTH_ID = '50000000-0000-4000-8000-000000000001'
const REQUESTER_AUTH_ID = '60000000-0000-4000-8000-000000000001'
const PARENT_TASK_ID = '70000000-0000-4000-8000-000000000001'
const ASSIGNEE_PROFILE_ID = '80000000-0000-4000-8000-000000000001'
const GRACE_AGENT_ID = '30000000-0000-4000-8000-000000000001'
const ASSIGNED_AI_POLICY_ID = '90000000-0000-4000-8000-000000000001'
const TASK_HAT_ID = '90000000-0000-4000-8000-000000000002'
const AGENT_HAT_ID = '90000000-0000-4000-8000-000000000003'
const now = new Date('2026-09-25T12:00:00Z')
const profileRow = {
  id: PROFILE_ID,
  user_id: AUTH_ID,
  display_name: 'Owner',
  full_name: 'Owner',
  email: 'owner@example.test',
}

function taskRow(humans: {
  created_by_user_profile_id?: string | null
  assignee_user_profile_id?: string | null
  created_by_agent_id?: string | null
  parent_task_id?: string | null
}) {
  return {
    id: '20000000-0000-4000-8000-000000000001',
    tenant_id: tenantId,
    agent_id: '30000000-0000-4000-8000-000000000001',
    parent_task_id: humans.parent_task_id ?? null,
    // A task records its humans as profiles; the principal has to be resolved from them.
    created_by_user_profile_id: humans.created_by_user_profile_id ?? null,
    // What the creator lookup joins in: the creator profile's auth id.
    creator_user_id: humans.created_by_user_profile_id === PROFILE_ID ? AUTH_ID : null,
    assignee_user_profile_id: humans.assignee_user_profile_id ?? null,
    created_by_agent_id: humans.created_by_agent_id ?? null,
    title: 'Summarise my mail',
    description: null,
    status: 'pending',
    agent_loop_version: 'canonical',
    created_at: now,
    updated_at: now,
  }
}

const OTHER_MEMBER_AUTH_ID = 'a0000000-0000-4000-8000-000000000001'
const SESSION_ID = 'b0000000-0000-4000-8000-000000000001'

interface SessionFixture {
  agent?: Record<string, unknown>
  runs?: Array<{ finished_at: Date | null; started_at?: Date }>
  asks?: Array<{ status: string; resolved_at: Date | null; resume_payload: unknown }>
  /** Human comments on the task (auth id of the author) and user changes in its audit trail. */
  comments?: Array<{ at: Date; authorUserId: string | null }>
  changes?: Array<{ at: Date; actorId: string }>
  /** Raw rows for any other aliased table the content rule reads. */
  rows?: Record<string, Array<Record<string, unknown>>>
}

// Read-only fixture: `user_profiles` answers with the tenant row for the profile, or nothing; a
// parent task (when asked for) carries the same profile as its creator; a session, when given,
// carries its runs and asks.
function database(
  task: Record<string, unknown>,
  profile: Record<string, unknown> | undefined,
  session?: SessionFixture
) {
  const selects: Record<string, unknown[]> = {}
  const orderBys: Record<string, unknown[]> = {}
  const runs = (session?.runs ?? []) as Array<Record<string, unknown>>
  const db = {
    isTransaction: true,
    // The principal's language and time zone preferences: none recorded.
    ...rawStatements(({ sql }) => (sql.includes('FROM user_profiles AS profile') ? [] : null), unanswered),
    selectFrom(table: any) {
      // Only the session runs of this fixture are read page by page.
      if (typeof table !== 'string')
        return keysetCandidates(table.subqueryOf === 'agent_session_run as run' ? runs : [])
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'select')
              return (columns: unknown) => {
                selects[table] = Array.isArray(columns) ? columns : [columns]
                return query
              }
            if (key === 'orderBy')
              return (expression: unknown) => {
                ;(orderBys[table] ??= []).push(expression)
                return query
              }
            if (key === 'executeTakeFirst')
              return async () => {
                if (table === 'task as task') return task
                if (table === 'agent') return session?.agent
                if (table === 'task as parent_task')
                  return { created_by_user_profile_id: PROFILE_ID, assignee_user_profile_id: null }
                if (table === 'user_profiles') return profile
                if (table === 'agent_session as session' && (session?.runs || session?.asks))
                  return { id: SESSION_ID, tenant_id: tenantId }
                return undefined
              }
            if (key === 'execute')
              return async () => {
                if (session?.rows?.[table]) return session.rows[table]
                if (table === 'agent_session_run as run') return identified(runs)
                if (table === 'agent_session_ask as ask') return session?.asks ?? []
                if (table === 'task_comment as comment')
                  return (session?.comments ?? []).map((comment) => ({
                    author_user_id: comment.authorUserId,
                    created_at: comment.at,
                  }))
                if (table === 'audit_revisions as revision')
                  return (session?.changes ?? []).map((change) => ({
                    actor_id: change.actorId,
                    created_at: change.at,
                  }))
                return []
              }
            if (key === 'as') return () => subqueryOf(table)
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
  } as unknown as ReturnType<typeof getDatabase>
  return { db, selects, orderBys }
}

async function load(
  task: Record<string, unknown>,
  profile: Record<string, unknown> | undefined,
  requestedByUserId: string | null = null,
  options: { triggerActorUserId?: string | null; session?: SessionFixture; agentId?: string } = {}
) {
  const { db, selects, orderBys } = database(task, profile, options.session)
  const context = await loadCanonicalAgentContext(
    {
      tenantId,
      taskId: String(task.id),
      agentId: options.agentId,
      requestedByUserId,
      // Tri-state: an absent option means the dispatcher recorded nothing.
      triggerActorUserId: options.triggerActorUserId,
    },
    db
  )
  return { context, selects, orderBys }
}

const ownedTask = () => taskRow({ created_by_user_profile_id: PROFILE_ID })
const taskCreatedBeforeResume = () => ({
  ...ownedTask(),
  created_at: new Date('2026-09-25T09:00:00Z'),
})
const renderedPrompt = (context: Awaited<ReturnType<typeof loadCanonicalAgentContext>>) =>
  canonicalAgentTaskAdapter.renderPrompt({ context, requestedByUserId: null })

/** Raw statements the fixture had no answer for (reset and checked per test). */
const unanswered: string[] = []
afterEach(() => expect(unanswered).toEqual([]))

beforeEach(() => {
  unanswered.length = 0
  vi.mocked(searchService.getProviderReadiness).mockClear()
  vi.mocked(getEffectivePolicyForPrincipal).mockReset().mockResolvedValue(null)
})

describe('task context run principal', () => {
  it('records the resolved principal, including an absent principal, in the run snapshot', async () => {
    const { context } = await load(ownedTask(), profileRow, null, { triggerActorUserId: AUTH_ID })
    expect(canonicalAgentTaskAdapter.getRunSnapshotFields!(context)).toEqual({
      run_principal: { user_id: AUTH_ID, basis: 'task_principal' },
    })
    expect(canonicalAgentTaskAdapter.getRunSnapshotFields!({ ...context, principal: null })).toEqual({
      run_principal: { user_id: null, basis: 'task_principal' },
    })
  })

  it.each([
    ['the agent active hat', AGENT_HAT_ID, AGENT_HAT_ID],
    ['the Task hat when the agent hat is null', null, TASK_HAT_ID],
  ])(
    'resolves the assigned ai_policy for %s when agent.policy_id is null, separately from Taskslab policy',
    async (_label, agentHatId, expectedHatId) => {
      vi.mocked(getEffectivePolicyForPrincipal).mockResolvedValueOnce({
        id: ASSIGNED_AI_POLICY_ID,
        source: 'assignment',
      })
      const task = { ...ownedTask(), hat_id: TASK_HAT_ID }
      const agent = {
        id: GRACE_AGENT_ID,
        tenant_id: tenantId,
        name: 'Grace',
        agent_key: 'grace',
        display_name: 'Grace',
        role: null,
        role_name: null,
        department: null,
        prompt_fragment: null,
        policy_id: null,
        hat_id: agentHatId,
        status: 'active',
        avatar_url: null,
        created_at: now,
        updated_at: now,
      }

      const { context } = await load(task, profileRow, null, {
        triggerActorUserId: AUTH_ID,
        agentId: GRACE_AGENT_ID,
        session: { agent },
      })

      expect(getEffectivePolicyForPrincipal).toHaveBeenCalledWith({
        tenantId,
        principalType: 'agent',
        principalId: GRACE_AGENT_ID,
        hatId: expectedHatId,
      })
      expect(context.policy).toBeNull()
      expect(context.effectiveAiPolicy).toEqual({ id: ASSIGNED_AI_POLICY_ID, source: 'assignment' })
    }
  )

  it('acts for the human creator, through its auth id, on a run the creator started', async () => {
    const { context, selects } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: AUTH_ID,
    })

    expect(selects.user_profiles).toContain('user_id')
    expect(context.currentInteraction).toMatchObject({ id: PROFILE_ID, user_id: AUTH_ID })
    expect(context.principal).toEqual({ authUserId: AUTH_ID, profileId: PROFILE_ID })
    // Readiness is asked as the acting user, never as the profile.
    expect(searchService.getProviderReadiness).toHaveBeenCalledWith({ tenantId, userId: AUTH_ID })
    expect(exposesCalendar(context)).toBe(true)
    expect(context.principalRefusal).toBeNull()
    // The prompt names the principal as the active user.
    expect(renderedPrompt(context)).toContain('Owner')
    expect(renderedPrompt(context)).not.toContain('acting_user')
  })

  it('gives a run another member started (their comment) no principal and says why', async () => {
    const { context } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: OTHER_MEMBER_AUTH_ID,
    })

    expect(context.principal).toBeNull()
    expect(context.principalRefusal).toBe('Mail access only on runs started by the task owner.')
    expect(exposesCalendar(context)).toBe(false)
    const prompt = renderedPrompt(context)
    expect(prompt).toContain('acting_user')
    expect(prompt).toContain('Mail access only on runs started by the task owner.')
  })

  it('keeps the proven task creator as principal on a technical wake', async () => {
    const { context } = await load(ownedTask(), profileRow, null, {
      session: { runs: [{ finished_at: new Date('2026-09-25T10:00:00Z') }], asks: [] },
    })

    expect(context.principal).toEqual({ authUserId: AUTH_ID, profileId: PROFILE_ID })
    expect(context.principalRefusal).toBeNull()
  })

  it.each([
    ['the owner', AUTH_ID, true],
    ['another member', OTHER_MEMBER_AUTH_ID, false],
  ])(
    'acts for the owner on a resume after a reply by %s only if the owner replied',
    async (_label, replier, acts) => {
      const { context } = await load(taskCreatedBeforeResume(), profileRow, null, {
        session: {
          runs: [{ finished_at: new Date('2026-09-25T10:00:00Z') }],
          asks: [
            {
              status: 'resolved',
              resolved_at: new Date('2026-09-25T10:05:00Z'),
              resume_payload: { replied_by_user_id: replier },
            },
          ],
        },
      })

      expect(context.principal?.authUserId ?? null).toBe(acts ? AUTH_ID : null)
    }
  )

  it('does not reuse a reply the session already ran on', async () => {
    const { context } = await load(taskCreatedBeforeResume(), profileRow, null, {
      session: {
        runs: [{ finished_at: new Date('2026-09-25T10:10:00Z') }],
        asks: [
          {
            status: 'resolved',
            resolved_at: new Date('2026-09-25T10:05:00Z'),
            resume_payload: { replied_by_user_id: AUTH_ID },
          },
        ],
      },
    })

    expect(context.principal?.authUserId).toBe(AUTH_ID)
  })

  const FOREIGN = 'Mail access only on tasks whose content comes only from the task owner.'
  const monthsAgo = new Date('2026-05-01T09:00:00Z')
  const now2 = new Date('2026-09-25T11:00:00Z')

  it('allows mail while every human-written piece of the task is the owner', async () => {
    const { context } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: AUTH_ID,
      session: {
        comments: [{ at: now2, authorUserId: AUTH_ID }],
        changes: [{ at: monthsAgo, actorId: AUTH_ID }],
      },
    })
    expect(context.principal?.authUserId).toBe(AUTH_ID)
    expect(context.mailAccessRefusal).toBeNull()
  })

  it('keeps mail available and discloses when the audit authorship scan is bounded', async () => {
    const rows = Array.from({ length: 2_001 }, (_, index) => ({
      actor_id: AUTH_ID,
      actor_type: 'user',
      created_at: new Date(monthsAgo.getTime() + index),
      id: `revision-${index}`,
      activity_id: `activity-${index}`,
      table_name: 'task',
      record_pk: taskRow({}).id,
      op: 'U',
      action: 'task.updated',
      patch: {},
      before: {},
      after: {},
      coreengine_backed: true,
    }))
    const { context } = await load(taskCreatedBeforeResume(), profileRow, null, {
      triggerActorUserId: AUTH_ID,
      session: { rows: { 'audit_revisions as revision': rows } },
    })

    expect(context.mailAccessRefusal).toBeNull()
    expect(context.historyAuthorshipBounded).toBe(true)
    expect(renderedPrompt(context)).toContain(
      '<authorship_history_notice>The task authorship check is bounded to the 2000 most recent audit entries; older entries were omitted. This limit does not itself indicate foreign authorship.</authorship_history_notice>'
    )
  })

  it('refuses mail when another member wrote the description months ago and X comments now', async () => {
    const { context } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: AUTH_ID,
      session: {
        comments: [{ at: now2, authorUserId: AUTH_ID }],
        changes: [{ at: monthsAgo, actorId: OTHER_MEMBER_AUTH_ID }],
      },
    })
    // X still started the run and is the principal, but the task carries Y's words.
    expect(context.principal?.authUserId).toBe(AUTH_ID)
    expect(context.mailAccessRefusal).toBe(FOREIGN)
  })

  it('refuses mail when another member commented after the run was enqueued', async () => {
    // The dispatcher recorded X; Y's comment landed between enqueue and start.
    const { context } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: AUTH_ID,
      session: { comments: [{ at: now2, authorUserId: OTHER_MEMBER_AUTH_ID }] },
    })
    expect(context.mailAccessRefusal).toBe(FOREIGN)
  })

  it('refuses mail when X replied and Y commented afterwards', async () => {
    const repliedAt = new Date('2026-09-25T10:05:00Z')
    const { context } = await load(ownedTask(), profileRow, null, {
      session: {
        runs: [{ finished_at: new Date('2026-09-25T10:00:00Z') }],
        asks: [
          {
            status: 'resolved',
            resolved_at: repliedAt,
            resume_payload: { replied_by_user_id: AUTH_ID },
          },
        ],
        comments: [
          { at: repliedAt, authorUserId: AUTH_ID },
          { at: new Date('2026-09-25T10:06:00Z'), authorUserId: OTHER_MEMBER_AUTH_ID },
        ],
      },
    })
    // Y's post-reply content still blocks mail even though the creator remains principal on the
    // resulting technical wake.
    expect(context.principal?.authUserId).toBe(AUTH_ID)
    expect(context.mailAccessRefusal).toBe(FOREIGN)
  })

  it('keeps the task creator principal when a null technical trigger overrides an earlier reply', async () => {
    const { context } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: null,
      session: {
        runs: [{ finished_at: new Date('2026-09-25T10:00:00Z') }],
        asks: [
          {
            status: 'resolved',
            resolved_at: new Date('2026-09-25T10:05:00Z'),
            resume_payload: { replied_by_user_id: AUTH_ID },
          },
        ],
      },
    })
    expect(context.principal?.authUserId).toBe(AUTH_ID)
  })

  it('does not refuse mail solely for unproven clone authorship', async () => {
    const { context } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: AUTH_ID,
      session: {
        rows: {
          'audit_revisions as revision': [
            {
              actor_id: AUTH_ID,
              actor_type: 'user',
              created_at: monthsAgo,
              table_name: 'task',
              record_pk: taskRow({}).id,
              op: 'I',
              coreengine_backed: false,
            },
          ],
        },
      },
    })
    expect(context.principal?.authUserId).toBe(AUTH_ID)
    expect(context.mailAccessRefusal).toBeNull()
  })

  it('does not refuse mail when subtask authorship is unknown', async () => {
    const { context } = await load(ownedTask(), profileRow, null, {
      triggerActorUserId: AUTH_ID,
      session: {
        rows: {
          'task_subtask as subtask': [
            { id: 'sub-1', created_at: monthsAgo, updated_at: monthsAgo },
          ],
        },
      },
    })
    expect(context.mailAccessRefusal).toBeNull()
  })

  it('refuses mail on a requester run over a task another member created', async () => {
    const { context } = await load(
      taskRow({ created_by_user_profile_id: '80000000-0000-4000-8000-000000000001' }),
      { ...profileRow, id: '80000000-0000-4000-8000-000000000002', user_id: REQUESTER_AUTH_ID },
      REQUESTER_AUTH_ID
    )
    expect(context.principal?.authUserId).toBe(REQUESTER_AUTH_ID)
    // The creator profile has no resolvable auth id: its authorship is unknown, not proven foreign.
    expect(context.mailAccessRefusal).toBeNull()
  })

  it('prefers the spelling that matches the id: user_id for a requester, id for a profile', async () => {
    const requester = await load(ownedTask(), profileRow, AUTH_ID)
    const owner = await load(ownedTask(), profileRow, null, { triggerActorUserId: AUTH_ID })
    const compiled = (orderBys: Record<string, unknown[]>) =>
      JSON.stringify((orderBys.user_profiles ?? []).map((node: any) => node.toOperationNode()))

    expect(compiled(requester.orderBys)).toContain('user_id = ')
    expect(compiled(owner.orderBys)).toContain('(id = ')
  })

  it('keeps the requester as the principal over the creator', async () => {
    const { context } = await load(
      taskRow({ created_by_user_profile_id: PROFILE_ID }),
      { ...profileRow, id: '80000000-0000-4000-8000-000000000001', user_id: REQUESTER_AUTH_ID },
      REQUESTER_AUTH_ID
    )

    expect(context.principal?.authUserId).toBe(REQUESTER_AUTH_ID)
  })

  it.each([
    ['an assignee-only task', taskRow({ assignee_user_profile_id: PROFILE_ID })],
    ['a task that inherits its parent requester', taskRow({ parent_task_id: PARENT_TASK_ID })],
    [
      'an agent-created task',
      taskRow({
        created_by_agent_id: '90000000-0000-4000-8000-000000000001',
        assignee_user_profile_id: PROFILE_ID,
      }),
    ],
  ])('gives %s no principal, although its profile is shown', async (_label, task) => {
    // Even when the displayed profile's user started the run.
    const { context } = await load(task, profileRow, null, { triggerActorUserId: AUTH_ID })

    // The profile is still loaded for the prompt ...
    expect(context.currentInteraction).toMatchObject({ id: PROFILE_ID })
    // ... but nobody is acted for, and the principal-scoped calendar tools are withheld.
    expect(context.principal).toBeNull()
    expect(exposesCalendar(context)).toBe(false)
    expect(searchService.getProviderReadiness).toHaveBeenCalledWith({ tenantId, userId: undefined })
  })

  it('inherits only a parent creator, never a parent assignee', async () => {
    const { context, selects, orderBys } = await load(
      {
        ...taskRow({
          parent_task_id: PARENT_TASK_ID,
          assignee_user_profile_id: ASSIGNEE_PROFILE_ID,
        }),
        assignee_profile_display_name: 'Child Assignee',
        assignee_profile_full_name: 'Child Assignee',
        assignee_profile_email: 'assignee@example.test',
      },
      { ...profileRow, display_name: 'Parent Creator', full_name: 'Parent Creator' },
      null,
      { triggerActorUserId: AUTH_ID }
    )

    expect(selects['task as parent_task']).toEqual(['parent_task.created_by_user_profile_id'])
    const profileOrdering = JSON.stringify(
      (orderBys.user_profiles ?? []).map((node: any) => node.toOperationNode())
    )
    expect(profileOrdering).toContain(PROFILE_ID)
    expect(profileOrdering).not.toContain(ASSIGNEE_PROFILE_ID)
    expect(context.currentInteraction).toMatchObject({
      id: PROFILE_ID,
      full_name: 'Parent Creator',
    })
    expect(context.task).toMatchObject({
      created_by_user_profile_id: PROFILE_ID,
      created_by_profile_full_name: 'Parent Creator',
      assignee_user_profile_id: ASSIGNEE_PROFILE_ID,
      assignee_profile_full_name: 'Child Assignee',
    })
    expect(renderedPrompt(context)).toContain(
      `<requester_user_profile_id>${PROFILE_ID}</requester_user_profile_id>`
    )
    expect(renderedPrompt(context)).toContain(
      '<created_by_profile_full_name>Parent Creator</created_by_profile_full_name>'
    )
    expect(renderedPrompt(context)).not.toContain(
      '<created_by_profile_full_name>Child Assignee</created_by_profile_full_name>'
    )
  })

  it('has no principal when the creator profile does not resolve in the tenant', async () => {
    const { context } = await load(ownedTask(), undefined, null, { triggerActorUserId: AUTH_ID })

    expect(context.currentInteraction).toBeNull()
    expect(context.principal).toBeNull()
    expect(searchService.getProviderReadiness).not.toHaveBeenCalledWith(
      expect.objectContaining({ userId: PROFILE_ID })
    )
  })
})

describe('per-run content rule cache', () => {
  it('recomputes the author set only when the fingerprint changes', async () => {
    let fingerprint = 'v1'
    let computed = 0
    let verdict: string | null = null
    const check = createTaskMailAccessChecker({
      fingerprint: async () => fingerprint,
      compute: async () => {
        computed += 1
        return verdict
      },
    })

    expect(await check()).toBeNull()
    expect(await check()).toBeNull()
    expect(computed).toBe(1)

    // A new comment moves the fingerprint: the set is recomputed and the verdict changes.
    fingerprint = 'v2'
    verdict = 'Mail access only on tasks whose content comes only from the task owner.'
    expect(await check()).toBe(verdict)
    expect(computed).toBe(2)
  })

  it('recomputes every time when the fingerprint cannot be read', async () => {
    let computed = 0
    const check = createTaskMailAccessChecker({
      fingerprint: async () => {
        throw new Error('down')
      },
      compute: async () => {
        computed += 1
        return null
      },
    })
    await check()
    await check()
    expect(computed).toBe(2)
  })
})
