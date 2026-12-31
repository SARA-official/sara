import { describe, expect, it } from 'vitest'
import { getCanonicalAgentToolRegistryEntry } from './registry'
import { getCanonicalAgentChatToolSurface, getTwoRailChatToolDefinitions } from './surfaces/chat'
import { fixedChatToolSchemas, admitChatExecutionCarrier } from '../runtime/toolSchemaProjection'
import { buildCapabilityCatalog } from '../catalog/capabilityCatalog'
import { CHAT_MAIN_EXECUTION } from '../../../services/ProactiveChatBodyFilter'
import { TASK_STATUSES } from '../../../config/workspaceTaskReadLimits'
import { canonicalAgentToolSchemas, compileProviderSafeJsonSchema } from './schemas'

const taskId = '11111111-1111-4111-8111-111111111111'

describe('task_status_move canonical Task status contract', () => {
  it('accepts exactly the six persisted workflow statuses and rejects blocked before the DB write', () => {
    for (const status of TASK_STATUSES) {
      expect(
        canonicalAgentToolSchemas.task_status_move.safeParse({ task_ids: [taskId], status }).success
      ).toBe(true)
    }
    expect(
      canonicalAgentToolSchemas.task_status_move.safeParse({
        task_ids: [taskId],
        status: 'blocked',
      }).success
    ).toBe(false)
  })

  it('does not advertise blocked to the model and names the ask/comment path for blockers', () => {
    const projected = compileProviderSafeJsonSchema(canonicalAgentToolSchemas.task_status_move)
    const status = (
      projected.properties as Record<string, { enum?: string[]; description?: string }>
    ).status
    expect(status.enum).toEqual([...TASK_STATUSES])
    expect(status.description).toContain('person_question_ask')
  })

  it.each([
    ['review.request', 'review'],
    ['review.accept', 'review'],
    ['work.complete', 'done'],
    ['review.reject', 'in_progress'],
    ['review.request_revision', 'in_progress'],
  ])('accepts only the canonical target status for %s', (action, status) => {
    const command =
      action === 'review.request'
        ? {
            action,
            resultRefs: ['result:11111111-1111-4111-8111-111111111111'],
            evidenceRefs: [],
            dodAssessments: [
              {
                criterionRef: 'delegation_dod:11111111-1111-4111-8111-111111111111:0',
                outcome: 'satisfied',
                evidenceRefs: ['result:11111111-1111-4111-8111-111111111111'],
              },
            ],
          }
        : action === 'work.complete'
          ? { action }
          : action === 'review.reject'
            ? {
                action,
                reviewRef: 'review:11111111-1111-4111-8111-111111111111',
                expectedReviewVersion: 1,
                reasonRefs: ['result:11111111-1111-4111-8111-111111111111'],
              }
            : action === 'review.request_revision'
              ? {
                  action,
                  reviewRef: 'review:11111111-1111-4111-8111-111111111111',
                  expectedReviewVersion: 1,
                  deficiencyRefs: ['result:11111111-1111-4111-8111-111111111111'],
                }
              : {
                  action,
                  reviewRef: 'review:11111111-1111-4111-8111-111111111111',
                  expectedReviewVersion: 1,
                }

    expect(
      canonicalAgentToolSchemas.task_status_move.safeParse({
        task_ids: [taskId],
        status,
        work_gate: command,
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.task_status_move.safeParse({
        task_ids: [taskId],
        status: status === 'done' ? 'review' : 'done',
        work_gate: command,
      }).success
    ).toBe(false)
  })

  it('keeps the Review verbs and separate completion action visible in the provider-safe schema', () => {
    const projected = compileProviderSafeJsonSchema(canonicalAgentToolSchemas.task_status_move)
    const workGate = (projected.properties as Record<string, any>).work_gate
    const branch = workGate.anyOf?.[0] ?? workGate
    expect(branch.properties.action.enum).toEqual([
      'review.request',
      'review.accept',
      'work.complete',
      'review.reject',
      'review.request_revision',
    ])
  })

  it('keeps ordinary Task batches valid but refuses to batch an explicit Review action', () => {
    const payload = {
      task_ids: [taskId, '22222222-2222-4222-8222-222222222222'],
      status: 'review',
      expected_task_updated_at_by_task_id: {
        [taskId]: '2026-10-08T12:00:00.123456Z',
        '22222222-2222-4222-8222-222222222222': '2026-10-08T12:00:00.123456Z',
      },
    }
    expect(canonicalAgentToolSchemas.task_status_move.safeParse(payload).success).toBe(true)
    expect(
      canonicalAgentToolSchemas.task_status_move.safeParse({
        ...payload,
        work_gate: {
          action: 'review.request',
          resultRefs: ['result:11111111-1111-4111-8111-111111111111'],
          evidenceRefs: [],
          dodAssessments: [
            {
              criterionRef: 'delegation_dod:11111111-1111-4111-8111-111111111111:0',
              outcome: 'satisfied',
              evidenceRefs: ['result:11111111-1111-4111-8111-111111111111'],
            },
          ],
        },
      }).success
    ).toBe(false)
  })

  it('requires explicit evidence refs for each supplied Review assessment', () => {
    expect(
      canonicalAgentToolSchemas.task_status_move.safeParse({
        task_ids: [taskId],
        status: 'review',
        work_gate: {
          action: 'review.request',
          resultRefs: ['result:11111111-1111-4111-8111-111111111111'],
          evidenceRefs: [],
          dodAssessments: [
            {
              criterionRef: 'delegation_dod:11111111-1111-4111-8111-111111111111:0',
              outcome: 'satisfied',
              evidenceRefs: [],
            },
          ],
        },
      }).success
    ).toBe(false)
    expect(
      canonicalAgentToolSchemas.task_status_move.safeParse({
        task_ids: [taskId],
        status: 'review',
        work_gate: {
          action: 'review.request',
          resultRefs: [],
          evidenceRefs: [],
          dodAssessments: [],
        },
      }).success
    ).toBe(false)
  })
})


describe('7.51 completing a task from Chat', () => {
  it('offers the existing status contract in Chat and in the fixed classic list', () => {
    const entry = getCanonicalAgentToolRegistryEntry('task_status_move')
    expect(entry.scopes).toEqual(expect.arrayContaining(['chat', 'task']))
    const available = getCanonicalAgentChatToolSurface({ hasActiveUser: true }).tools
    expect(available.some(tool => tool.name === entry.name)).toBe(true)
    const classic = fixedChatToolSchemas({ surface: 'classic' }).find(tool => tool.name === entry.name)
    expect(classic?.inputSchema).toEqual(entry.definition.inputSchema)
    expect(entry.metadata.action_class).toBe('H5')
    expect(entry.description).toContain('niemals löschen')
  })

  it('offers the record capability behind execute with internal-write effect and unchanged admission', () => {
    const name = 'task_status_move'
    expect(getTwoRailChatToolDefinitions().some(tool => tool.name === name)).toBe(false)
    const entry = getCanonicalAgentToolRegistryEntry(name)
    const capabilities = buildCapabilityCatalog({ registry: [entry], snapshot: null, authority: null,
      availableTools: [name], loadedTools: [name], writeFlowReady: false })
    const capability = capabilities.find(value => value.source_id === `tool:${name}`)
    expect(capability).toMatchObject({ effect: 'write_internal', state: 'callable' })
    const call = { id: 'TEST-7.51', name: 'execute', arguments: {
      operation: name, arguments: { task_ids: [taskId], status: 'done' },
    } }
    const authority = { authorizedTools: [{ name }], loadedTools: [name], executeOffered: true,
      recordOperationsOnly: true, catalogOperations: new Map() }
    expect(admitChatExecutionCarrier(call, authority)).toMatchObject({ name,
      arguments: { task_ids: [taskId], status: 'done' } })
    for (const denied of [{ ...authority, authorizedTools: [] }, { ...authority, loadedTools: [] }]) {
      expect(admitChatExecutionCarrier(call, denied).validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    }
    expect(canonicalAgentToolSchemas.task_status_move.safeParse({ task_ids: [taskId], status: 'done', deleted_at: 'now' }).success).toBe(false)
  })

  it('keeps the completion rule in tool metadata instead of the common Chat contract', () => {
    expect(getCanonicalAgentToolRegistryEntry('task_status_move').description).toContain('niemals löschen')
    expect(CHAT_MAIN_EXECUTION).not.toContain('task_status_move')
    expect(CHAT_MAIN_EXECUTION).not.toContain('Eine Aufgabe auf erledigt setzen')
  })
})
