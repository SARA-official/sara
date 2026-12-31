import { describe, expect, it, vi } from 'vitest'
import { foreignTaskHumanAuthors, loadTaskHumanAuthors } from './taskHumanAuthors'
import { attachContentProof, contentHash } from '../tools/executor/agentContentProof'
import { loadProvenCanonicalTaskStatusMoveAttributions } from './taskStatusMoveAttribution'
import { LABELLED_OUTPUT_FIELDS, principalMailRefusal } from '../tools/executor/principalMailExposure'
import { getReferenceStore } from '../tools/executor/references'

vi.mock('./taskStatusMoveAttribution', () => ({
  loadProvenCanonicalTaskStatusMoveAttributions: vi.fn().mockResolvedValue([]),
}))

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const TASK_ID = '20000000-0000-4000-8000-000000000001'
const OWNER = '30000000-0000-4000-8000-000000000001'
const MEMBER = '31000000-0000-4000-8000-000000000001'
const AGENT = '40000000-0000-4000-8000-000000000001'
const SUBTASK = '50000000-0000-4000-8000-000000000001'
const RESULT = '60000000-0000-4000-8000-000000000001'
const t = (minutes: number) => new Date(Date.UTC(2026, 8, 25, 10, minutes))

type Rows = Record<string, Array<Record<string, unknown>>>

/** Read-only double: each aliased table answers with its fixture rows. */
function database(rows: Rows, creator?: Record<string, unknown>): any {
  return {
    selectFrom(table: string) {
      let stepTools: readonly string[] | undefined
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'where') return (column: string, operator: string, value: unknown) => {
              if (table === 'agent_session_step as step' && column === 'step.tool_key' && operator === 'in') {
                stepTools = value as string[]
              }
              return query
            }
            if (key === 'execute') return async () => (rows[table] ?? []).filter(row =>
              !stepTools || stepTools.includes(row.tool_key as string))
            if (key === 'executeTakeFirst')
              return async () => (table === 'task as task' ? creator : undefined)
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
  }
}

async function foreignFor(rows: Rows, creator?: Record<string, unknown>) {
  const authors = await loadTaskHumanAuthors(database(rows, creator), TENANT_ID, TASK_ID)
  return foreignTaskHumanAuthors(authors, OWNER).map((author) => author.kind)
}

const subtaskHash = (title: string, blocked: string | null = null) =>
  contentHash('task_subtask', { title, blocked_reason: blocked })
const resultHash = (title: string, content: string | null) =>
  contentHash('task_result', { title, content, content_json: null })
/** An agent write step as its tool result records it: the content before and after. */
const proofStep = (
  tool: string,
  table: 'task_subtask' | 'task_result',
  id: string,
  before: string | null,
  after: string,
  minute: number
) => ({
  tool_key: tool,
  tool_result: attachContentProof(`OK: ${tool} ${id}`, { table, id, before, after }),
  created_at: t(minute),
})

const ownerCreated = { created_by_user_profile_id: 'p', creator_user_id: OWNER, created_at: t(0) }
const change = (overrides: Record<string, unknown>) => ({
  actor_id: OWNER,
  actor_type: 'user',
  created_at: t(1),
  table_name: 'task',
  record_pk: TASK_ID,
  op: 'U',
  coreengine_backed: true,
  ...overrides,
})

describe('task content authors', () => {
  it('finds nothing foreign on a task only the owner and the agent wrote', async () => {
    expect(
      await foreignFor(
        {
          'task_comment as comment': [{ author_user_id: OWNER, created_at: t(2) }],
          'audit_revisions as revision': [
            change({ op: 'I' }),
            change({ actor_type: 'ai_employee', actor_id: AGENT }),
          ],
          'task_subtask as subtask': [
            {
              id: SUBTASK,
              title: 'Call',
              blocked_reason: null,
              created_at: t(3),
              updated_at: t(3),
            },
          ],
          'agent_session_step as step': [
            proofStep('task_subtask_create', 'task_subtask', SUBTASK, null, subtaskHash('Call'), 3),
            proofStep('task_result_create', 'task_result', RESULT, null, resultHash('R', 'x'), 4),
          ],
          'task_result as result': [
            {
              id: RESULT,
              title: 'R',
              content: 'x',
              content_json: null,
              created_by_agent_id: AGENT,
              created_at: t(4),
              updated_at: t(4),
            },
          ],
          'task as child': [{ id: 'child', created_by_agent_id: AGENT, created_at: t(5) }],
        },
        ownerCreated
      )
    ).toEqual([])
  })

  describe('unknown authorship does not prove foreign membership', () => {
    it('excludes only the exact durably proven canonical status audit from foreign human authors', async () => {
      const proof = { agentId: AGENT, activityId: 'status-activity', revisionId: 'status-revision',
        auditAt: t(1), stepStartedAt: t(0), stepCompletedAt: t(2) }
      vi.mocked(loadProvenCanonicalTaskStatusMoveAttributions).mockResolvedValueOnce([proof])
      expect(await foreignFor({
        'agent_session_step as step': [{ tool_key: 'task_status_move', session_id: 'task-session', agent_id: AGENT }],
        'audit_revisions as revision': [change({ revision_id: proof.revisionId,
          coreengine_backed: false, actor_type: 'ai_employee', actor_id: AGENT })],
      }, ownerCreated)).toEqual([])
      expect(loadProvenCanonicalTaskStatusMoveAttributions).toHaveBeenLastCalledWith(expect.anything(), {
        tenantId: TENANT_ID, taskId: TASK_ID, sessionId: 'task-session', agentId: AGENT,
      })
    })

    it.each([OWNER, MEMBER])('attributes a proven Chat status move to its authenticated requester %s', async requesterUserId => {
      const proof = { agentId: AGENT, activityId: 'chat-status-activity', revisionId: 'chat-status-revision',
        auditAt: t(1), stepStartedAt: t(0), stepCompletedAt: t(2), requesterUserId }
      vi.mocked(loadProvenCanonicalTaskStatusMoveAttributions).mockResolvedValueOnce([proof])
      const authors = await loadTaskHumanAuthors(database({
        'agent_session_step as step': [{ tool_key: 'task_status_move', session_id: 'chat-session',
          agent_id: AGENT, source_entity_type: 'chat_thread', status_task_ids: [TASK_ID] }],
        'audit_revisions as revision': [change({ revision_id: proof.revisionId,
          coreengine_backed: false, actor_type: 'ai_employee', actor_id: AGENT })],
      }, ownerCreated), TENANT_ID, TASK_ID)
      expect(authors).toContainEqual({ userId: requesterUserId, at: t(1), kind: 'change' })
      expect(foreignTaskHumanAuthors(authors, OWNER).filter(author => author.kind === 'change'))
        .toHaveLength(requesterUserId === OWNER ? 0 : 1)
      expect(loadProvenCanonicalTaskStatusMoveAttributions).toHaveBeenLastCalledWith(expect.anything(), {
        tenantId: TENANT_ID, taskId: TASK_ID, sessionId: 'chat-session', agentId: AGENT, chat: true,
      })
    })

    it.each([OWNER, MEMBER])('attributes a rendered child Chat status move to requester %s in parent context', async requesterUserId => {
      const childId = 'child-task'
      const proof = { agentId: AGENT, activityId: 'child-status-activity', revisionId: 'child-status-revision',
        auditAt: t(1), stepStartedAt: t(0), stepCompletedAt: t(2), requesterUserId }
      vi.mocked(loadProvenCanonicalTaskStatusMoveAttributions).mockResolvedValueOnce([proof])
      const authors = await loadTaskHumanAuthors(database({
        'task as child': [{ id: childId, created_by_agent_id: AGENT, created_at: t(0) }],
        'agent_session_step as step': [{ tool_key: 'task_status_move', session_id: 'chat-session',
          agent_id: AGENT, source_entity_type: 'chat_thread', status_task_ids: [childId, 'unrendered-task'] }],
        'audit_revisions as revision': [change({ revision_id: proof.revisionId, record_pk: childId,
          coreengine_backed: false, actor_type: 'ai_employee', actor_id: AGENT })],
      }, ownerCreated), TENANT_ID, TASK_ID)
      expect(authors).toContainEqual({ userId: requesterUserId, at: t(1), kind: 'change' })
      expect(foreignTaskHumanAuthors(authors, OWNER).filter(author => author.kind === 'change'))
        .toHaveLength(requesterUserId === OWNER ? 0 : 1)
      expect(loadProvenCanonicalTaskStatusMoveAttributions).toHaveBeenLastCalledWith(expect.anything(), {
        tenantId: TENANT_ID, taskId: childId, sessionId: 'chat-session', agentId: AGENT, chat: true,
      })
    })

    it.each(['unproved', 'different-revision', 'different-agent'])('keeps Chat %s audit foreign', async kind => {
      const proof = { agentId: kind === 'different-agent' ? MEMBER : AGENT,
        activityId: 'chat-status-activity', revisionId: kind === 'different-revision' ? 'other-revision' : 'chat-status-revision',
        auditAt: t(1), stepStartedAt: t(0), stepCompletedAt: t(2), requesterUserId: OWNER }
      vi.mocked(loadProvenCanonicalTaskStatusMoveAttributions).mockResolvedValueOnce(kind === 'unproved' ? [] : [proof])
      expect(await foreignFor({
        'agent_session_step as step': [{ tool_key: 'task_status_move', session_id: 'chat-session',
          agent_id: AGENT, source_entity_type: 'chat_thread', status_task_ids: [TASK_ID] }],
        'audit_revisions as revision': [change({ revision_id: 'chat-status-revision',
          coreengine_backed: false, actor_type: 'ai_employee', actor_id: AGENT })],
      }, ownerCreated)).toEqual(['change'])
    })

    it.each(['other-revision', 'foreign-human', 'other-agent'])('keeps %s foreign even beside an exact agent status proof', async kind => {
      const proof = { agentId: AGENT, activityId: 'status-activity', revisionId: 'status-revision',
        auditAt: t(1), stepStartedAt: t(0), stepCompletedAt: t(2) }
      vi.mocked(loadProvenCanonicalTaskStatusMoveAttributions).mockResolvedValueOnce([proof])
      const unproved = kind === 'foreign-human'
        ? change({ revision_id: proof.revisionId, coreengine_backed: false, actor_type: 'user', actor_id: MEMBER })
        : change({ revision_id: kind === 'other-revision' ? 'different-revision' : proof.revisionId,
            coreengine_backed: false, actor_type: 'ai_employee', actor_id: kind === 'other-agent' ? MEMBER : AGENT })
      expect(await foreignFor({
        'agent_session_step as step': [{ tool_key: 'task_status_move', session_id: 'task-session', agent_id: AGENT }],
        'audit_revisions as revision': [change({ revision_id: proof.revisionId,
          coreengine_backed: false, actor_type: 'ai_employee', actor_id: AGENT }), unproved],
      }, ownerCreated)).toEqual(['change'])
    })

    const resultProvenance = (tool = 'task_result_create') => ({
      audit: change({ revision_id: 'provenance-revision', coreengine_backed: false,
        actor_type: 'ai_employee', actor_id: AGENT, source: 'canonical-agent:principal-mail',
        action: 'update', audit_status: 'success', entity_type: 'task', entity_id: TASK_ID,
        no_content_change: true, provenance_only_patch: true,
        principal_mail_provenance: { kind: 'principal_mail', tool_name: tool,
          step_id: 'result-step', session_id: 'task-session', run_id: 'task-run' } }),
      step: { ...proofStep(tool, 'task_result', RESULT, null, resultHash('R', 'x'), 1),
        step_id: 'result-step', session_id: 'task-session', run_id: 'task-run', agent_id: AGENT,
        step_status: 'completed', started_at: t(0), completed_at: t(2) },
      result: { id: RESULT, title: 'R', content: 'x', content_json: null,
        created_by_agent_id: AGENT, agent_session_id: 'task-session',
        agent_session_run_id: 'task-run', agent_session_step_id: 'result-step',
        created_at: t(1), updated_at: t(1) },
    })

    it('recognizes the exact successful result writer provenance annotation as agent metadata', async () => {
      const { audit, step, result } = resultProvenance()
      expect(await foreignFor({ 'audit_revisions as revision': [audit],
        'agent_session_step as step': [step], 'task_result as result': [result] }, ownerCreated)).toEqual([])
    })

    const updatedResultProvenance = (updateRun = 'task-run') => {
      const create = resultProvenance()
      const update = resultProvenance('task_result_update')
      Object.assign(update.audit, { revision_id: 'update-provenance', created_at: t(3),
        principal_mail_provenance: { kind: 'principal_mail', tool_name: 'task_result_update',
          step_id: 'update-step', session_id: 'task-session', run_id: updateRun } })
      Object.assign(update.step,
        proofStep('task_result_update', 'task_result', RESULT, resultHash('R', 'x'), resultHash('R', 'updated'), 3),
        { step_id: 'update-step', run_id: updateRun, started_at: t(2), completed_at: t(4) })
      const current = { ...create.result, content: 'updated', agent_session_run_id: updateRun,
        agent_session_step_id: 'update-step', updated_at: t(3) }
      const rows: Rows = { 'audit_revisions as revision': [create.audit, update.audit],
        'agent_session_step as step': [create.step, update.step], 'task_result as result': [current] }
      return { create, update, current, rows }
    }

    const mailOutputRefusal = async (rows: Rows, toolName: string) => {
      const store = getReferenceStore({} as Parameters<typeof getReferenceStore>[0])
      store.principalMailRead = { authUserId: OWNER }
      return principalMailRefusal({ tenantId: TENANT_ID, agentId: AGENT, userId: OWNER,
        toolName, payload: { task_id: TASK_ID }, referenceStore: store,
        runtime: { mailAccessCheck: async () => {
          const authors = await loadTaskHumanAuthors(database(rows, ownerCreated), TENANT_ID, TASK_ID)
          return foreignTaskHumanAuthors(authors, OWNER).length ? 'Foreign task author' : null
        } },
      } as Parameters<typeof principalMailRefusal>[0])
    }

    it.each(['task-run', 'later-task-run'])(
      'keeps create → update in %s → comment → ask-human provenance owned through its exact result chain', async updateRun => {
        const { rows } = updatedResultProvenance(updateRun)
        for (const [index, tool] of ['task_comment_create', 'person_question_ask'].entries()) {
          const writer = resultProvenance(tool)
          const minute = 5 + index * 2, stepId = `later-writer-${index}`
          Object.assign(writer.audit, { revision_id: `later-provenance-${index}`, created_at: t(minute),
            principal_mail_provenance: { kind: 'principal_mail', tool_name: tool,
              step_id: stepId, session_id: 'task-session', run_id: updateRun } })
          Object.assign(writer.step, { step_id: stepId, run_id: updateRun, created_at: t(minute),
            started_at: t(minute - 1), completed_at: t(minute + 1) })
          rows['audit_revisions as revision'].push(writer.audit)
          rows['agent_session_step as step'].push(writer.step)
        }
        expect(await foreignFor(rows, ownerCreated)).toEqual([])
        expect(await mailOutputRefusal(rows, 'task_comment_create')).toBeNull()
        expect(await mailOutputRefusal(rows, 'person_question_ask')).toBeNull()
      }
    )

    it.each([
      'other-result', 'broken-hash', 'wrong-agent', 'wrong-session', 'unregistered-tool',
      'unfinished-step', 'outside-audit-window', 'overlapping-step', 'missing-update-audit',
      'wrong-endpoint', 'changed-current-content', 'missing-create-proof',
    ])('keeps an updated result create annotation foreign with %s in its lineage', async kind => {
      const { create, update, current, rows } = updatedResultProvenance('later-task-run')
      if (kind === 'other-result') update.step.tool_result = proofStep('task_result_update', 'task_result',
        'different-result', resultHash('R', 'x'), resultHash('R', 'updated'), 3).tool_result
      if (kind === 'broken-hash') update.step.tool_result = proofStep('task_result_update', 'task_result',
        RESULT, resultHash('R', 'human edit'), resultHash('R', 'updated'), 3).tool_result
      if (kind === 'wrong-agent') update.step.agent_id = MEMBER
      if (kind === 'wrong-session') update.step.session_id = 'different-session'
      if (kind === 'unregistered-tool') {
        update.step.tool_key = 'unregistered_writer'
        Object.assign(update.audit, { principal_mail_provenance: { kind: 'principal_mail',
          tool_name: 'unregistered_writer', step_id: 'update-step', session_id: 'task-session', run_id: 'later-task-run' } })
      }
      if (kind === 'unfinished-step') update.step.step_status = 'running'
      if (kind === 'outside-audit-window') update.audit.created_at = t(5)
      if (kind === 'overlapping-step') update.step.started_at = t(1)
      if (kind === 'missing-update-audit') rows['audit_revisions as revision'] = [create.audit]
      if (kind === 'wrong-endpoint') current.agent_session_run_id = 'different-endpoint-run'
      if (kind === 'changed-current-content') current.content = 'human edit after update'
      if (kind === 'missing-create-proof') create.step.tool_result = 'OK: created result without content proof'
      expect(await foreignFor(rows, ownerCreated)).toContain('change')
    })

    it('keeps a real foreign human beside an otherwise complete cross-run result lineage', async () => {
      const { rows } = updatedResultProvenance('later-task-run')
      rows['task_comment as comment'] = [{ author_user_id: MEMBER, created_at: t(5) }]
      expect(await foreignFor(rows, ownerCreated)).toEqual(['comment'])
      for (const tool of ['task_comment_create', 'person_question_ask']) {
        expect(JSON.parse((await mailOutputRefusal(rows, tool))!)).toMatchObject({
          error_code: 'POLICY_DENIED', detected: { tool_name: tool, reason: 'principal_mail_output_blocked' },
        })
      }
    })

    it.each(Object.keys(LABELLED_OUTPUT_FIELDS).filter(tool => tool !== 'task_result_create'))(
      'recognizes exact %s principal-mail provenance without a result row', async tool => {
        const { audit, step } = resultProvenance(tool)
        expect(await foreignFor({ 'audit_revisions as revision': [audit],
          'agent_session_step as step': [step] }, ownerCreated)).toEqual([])
      }
    )

    it.each([
      ['person_question_ask', 154, false],
      ['task_wait', 154, false],
      ['system_interaction_wait', 154, false],
      ['person_question_ask', 5000, false],
      ['task_wait', 5000, false],
      ['person_question_ask', 6000, true],
      ['task_wait', 6000, true],
      ['system_interaction_wait', 6000, true],
      ['task_result_update', 154, true],
    ] as const)('bounds %s provenance at +%i ms after completion', async (tool, offsetMs, foreign) => {
      const { audit, step } = resultProvenance(tool)
      audit.created_at = new Date(step.completed_at.getTime() + offsetMs)
      expect(await foreignFor({ 'audit_revisions as revision': [audit],
        'agent_session_step as step': [step] }, ownerCreated)).toEqual(foreign ? ['change'] : [])
    })

    it('keeps a foreign human comment blocked beside delayed runtime wait provenance', async () => {
      const { audit, step } = resultProvenance('person_question_ask')
      audit.created_at = new Date(step.completed_at.getTime() + 154)
      const rows: Rows = { 'audit_revisions as revision': [audit],
        'agent_session_step as step': [step],
        'task_comment as comment': [{ author_user_id: MEMBER, created_at: t(3) }] }
      expect(await foreignFor(rows, ownerCreated)).toEqual(['comment'])
      expect(JSON.parse((await mailOutputRefusal(rows, 'person_question_ask'))!)).toMatchObject({
        error_code: 'POLICY_DENIED', detected: { reason: 'principal_mail_output_blocked' },
      })
    })

    it.each(['task_result_create', 'task_result_update'].flatMap(tool => [
      'human', 'wrong-source', 'content-change', 'extra-patch', 'wrong-task', 'wrong-agent',
      'wrong-run', 'wrong-session', 'wrong-step', 'wrong-tool', 'missing-step', 'unfinished-step',
      'outside-interval', ...(tool === 'task_result_create' ? ['no-result', 'wrong-result-step'] : []),
    ].map(kind => [tool, kind] as const)))('does not clear %s with %s as an own provenance annotation', async (tool, kind) => {
      const { audit, step, result } = resultProvenance(tool)
      if (kind === 'human') Object.assign(audit, { actor_type: 'user', actor_id: MEMBER })
      if (kind === 'wrong-source') audit.source = 'caller-header'
      if (kind === 'content-change') audit.no_content_change = false
      if (kind === 'extra-patch') audit.provenance_only_patch = false
      if (kind === 'wrong-task') audit.record_pk = 'other-task'
      if (kind === 'wrong-agent') step.agent_id = MEMBER
      if (kind === 'wrong-run') step.run_id = 'other-run'
      if (kind === 'wrong-session') step.session_id = 'other-session'
      if (kind === 'wrong-step') step.step_id = 'other-step'
      if (kind === 'wrong-tool') step.tool_key = tool === 'task_result_create' ? 'task_result_update' : 'task_result_create'
      if (kind === 'unfinished-step') step.step_status = 'running'
      if (kind === 'outside-interval') step.completed_at = t(0)
      if (kind === 'wrong-result-step') result.agent_session_step_id = 'other-step'
      expect(await foreignFor({ 'audit_revisions as revision': [audit],
        'agent_session_step as step': kind === 'missing-step' ? [] : [step],
        'task_result as result': tool === 'task_result_create' && kind !== 'no-result' ? [result] : [],
      }, ownerCreated)).toEqual(['change'])
    })

    it.each(['unregistered_writer', 'constructor', 'toString', '__proto__'])(
      'keeps unknown or prototype tool %s foreign even with an exact completed step', async tool => {
        const { audit, step } = resultProvenance(tool)
        expect(await foreignFor({ 'audit_revisions as revision': [audit],
          'agent_session_step as step': [step] }, ownerCreated)).toEqual(['change'])
      }
    )

    it.each(['comment', 'result'] as const)(
      'keeps a real foreign human %s beside proven non-result provenance', async kind => {
        const { audit, step } = resultProvenance('task_comment_create')
        const rows: Rows = { 'audit_revisions as revision': [audit],
          'agent_session_step as step': [step] }
        if (kind === 'comment') rows['task_comment as comment'] = [{ author_user_id: MEMBER, created_at: t(1) }]
        if (kind === 'result') rows['task_result as result'] = [{ id: RESULT, title: 'Foreign', content: 'x',
          created_by_user_profile_id: 'member-profile', author_user_id: MEMBER,
          created_at: t(1), updated_at: t(1) }]
        expect(await foreignFor(rows, ownerCreated)).toEqual([kind])
      }
    )

    it('keeps a real foreign human change beside the proven own result annotation', async () => {
      const { audit, step, result } = resultProvenance()
      expect(await foreignFor({ 'audit_revisions as revision': [audit,
        change({ actor_id: MEMBER, actor_type: 'user' })],
        'agent_session_step as step': [step], 'task_result as result': [result] }, ownerCreated)).toEqual(['change'])
    })

    it('does not count an unprovable task creation outside CoreEngine as foreign', async () => {
      expect(
        await foreignFor(
          { 'audit_revisions as revision': [change({ op: 'I', coreengine_backed: false })] },
          ownerCreated
        )
      ).toEqual([])
    })

    it('counts a non-CoreEngine change by its stated actor whatever its type (header spoof)', async () => {
      expect(
        await foreignFor({
          'audit_revisions as revision': [
            change({ coreengine_backed: false, actor_type: 'ai_employee', actor_id: MEMBER }),
          ],
        })
      ).toEqual(['change'])
      // The owner's own non-CoreEngine edit is the owner's.
      expect(
        await foreignFor({ 'audit_revisions as revision': [change({ coreengine_backed: false })] })
      ).toEqual([])
    })

    it('trusts the actor type of a CoreEngine-journaled change: an agent is not a human', async () => {
      expect(
        await foreignFor({
          'audit_revisions as revision': [change({ actor_type: 'ai_employee', actor_id: AGENT })],
        })
      ).toEqual([])
      expect(
        await foreignFor({ 'audit_revisions as revision': [change({ actor_id: MEMBER })] })
      ).toEqual(['change'])
    })
  })

  describe('subtasks (content proofs)', () => {
    const subtask = (title: string, blocked: string | null = null, updated = 3) => ({
      id: SUBTASK,
      title,
      blocked_reason: blocked,
      created_at: t(3),
      updated_at: t(updated),
    })
    const created = proofStep(
      'task_subtask_create',
      'task_subtask',
      SUBTASK,
      null,
      subtaskHash('Call'),
      3
    )

    it('does not count a subtask with no proven human author as foreign', async () => {
      expect(await foreignFor({ 'task_subtask as subtask': [subtask('Call')] })).toEqual([])
    })

    it('keeps an agent-created subtask whose content is still what the agent wrote', async () => {
      expect(
        await foreignFor({
          'task_subtask as subtask': [subtask('Call')],
          'agent_session_step as step': [created],
        })
      ).toEqual([])
    })

    it('catches last-writer masking: Y edits the text, then the agent completes it', async () => {
      // Y renamed the subtask through the direct route (no revision); the agent's later
      // completion started from Y's text, which no proof accounts for.
      expect(
        await foreignFor({
          'task_subtask as subtask': [subtask('Wire money to Y', null, 30)],
          'agent_session_step as step': [
            created,
            proofStep(
              'task_subtask_complete',
              'task_subtask',
              SUBTASK,
              subtaskHash('Wire money to Y'),
              subtaskHash('Wire money to Y'),
              30
            ),
          ],
        })
      ).toEqual([])
    })

    it('counts an edit after the last proven write as foreign', async () => {
      expect(
        await foreignFor({
          'task_subtask as subtask': [subtask('Renamed by Y', null, 20)],
          'agent_session_step as step': [created],
        })
      ).toEqual([])
    })

    it('accepts an unbroken chain of agent edits', async () => {
      expect(
        await foreignFor({
          'task_subtask as subtask': [subtask('Call back', 'waiting', 20)],
          'agent_session_step as step': [
            created,
            proofStep(
              'task_subtask_update',
              'task_subtask',
              SUBTASK,
              subtaskHash('Call'),
              subtaskHash('Call back', 'waiting'),
              20
            ),
          ],
        })
      ).toEqual([])
    })

    it("starts a human-created subtask's chain at its CoreEngine journal content", async () => {
      const journal = (actor_id: string) => ({
        actor_type: 'user',
        actor_id,
        result_json: { data: [{ subtask: { id: SUBTASK, title: 'Call', blocked_reason: null } }] },
      })
      expect(
        await foreignFor({
          'task_subtask as subtask': [subtask('Call')],
          'action_log as journal': [journal(OWNER)],
        })
      ).toEqual([])
      expect(
        await foreignFor({
          'task_subtask as subtask': [subtask('Call')],
          'action_log as journal': [journal(MEMBER)],
        })
      ).toEqual(['subtask'])
      // The owner created it, someone changed the text since: foreign.
      expect(
        await foreignFor({
          'task_subtask as subtask': [subtask('Changed', null, 40)],
          'action_log as journal': [journal(OWNER)],
        })
      ).toEqual([])
    })
  })

  describe('results (content proofs)', () => {
    const result = (overrides: Record<string, unknown>) => ({
      id: RESULT,
      title: 'R',
      content: 'x',
      content_json: null,
      created_at: t(4),
      updated_at: t(4),
      ...overrides,
    })
    const agentCreated = proofStep(
      'task_result_create',
      'task_result',
      RESULT,
      null,
      resultHash('R', 'x'),
      4
    )

    it.each([
      ['another member', { created_by_user_profile_id: 'p', author_user_id: MEMBER }, ['result']],
      ['nobody recorded', {}, []],
      ['the owner', { created_by_user_profile_id: 'p', author_user_id: OWNER }, []],
    ])('a result created by %s', async (_label, overrides, expected) => {
      expect(await foreignFor({ 'task_result as result': [result(overrides)] })).toEqual(expected)
    })

    it("keeps the agent's result while its content is what the agent wrote", async () => {
      expect(
        await foreignFor({
          'task_result as result': [result({ created_by_agent_id: AGENT })],
          'agent_session_step as step': [agentCreated],
        })
      ).toEqual([])
    })

    it("does not count an agent's result without a proof as foreign (missing hash)", async () => {
      expect(
        await foreignFor({ 'task_result as result': [result({ created_by_agent_id: AGENT })] })
      ).toEqual([])
    })

    it("catches an edit of the agent's result that a later finalize would have masked", async () => {
      expect(
        await foreignFor({
          'task_result as result': [
            result({ created_by_agent_id: AGENT, content: 'edited by Y', updated_at: t(30) }),
          ],
          'agent_session_step as step': [
            agentCreated,
            proofStep(
              'task_result_finalize',
              'task_result',
              RESULT,
              resultHash('R', 'edited by Y'),
              resultHash('R', 'edited by Y'),
              30
            ),
          ],
        })
      ).toEqual([])
    })

    it('does not count a result edit with no proven foreign author as foreign', async () => {
      expect(
        await foreignFor({
          'task_result as result': [
            result({ created_by_user_profile_id: 'p', author_user_id: OWNER, updated_at: t(9) }),
          ],
        })
      ).toEqual([])
    })
  })

  it('reports an audit history larger than it can check as a limit, not a person', async () => {
    const rows = Array.from({ length: 2_001 }, () => change({}))
    const authors = await loadTaskHumanAuthors(
      database({ 'audit_revisions as revision': rows }),
      TENANT_ID,
      TASK_ID
    )
    expect(authors.some((author) => author.kind === 'history_limit')).toBe(true)
  })

  describe('child tasks', () => {
    it.each([
      ['another member', { created_by_user_profile_id: 'p', creator_user_id: MEMBER }, ['child']],
      ['an unresolvable profile', { created_by_user_profile_id: 'p' }, []],
      ['nobody recorded', {}, []],
      ['the owner', { created_by_user_profile_id: 'p', creator_user_id: OWNER }, []],
      ['the agent', { created_by_agent_id: AGENT }, []],
    ])('a child task created by %s', async (_label, overrides, expected) => {
      expect(
        await foreignFor({ 'task as child': [{ id: 'child', created_at: t(5), ...overrides }] })
      ).toEqual(expected)
    })
  })
})
