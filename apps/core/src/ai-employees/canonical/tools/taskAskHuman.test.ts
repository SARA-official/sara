import { beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalAgentToolRegistryEntries } from './registry'
import { canonicalAgentToolExecutionSchemas, canonicalAgentToolSchemas, canonicalToolDispatchSchema } from './schemas'
import { normalizeTaskAskHumanRecommendedNextStep } from './taskAskHumanRecommendation'
import { executeCanonicalAgentTaskTool } from './executor/taskTools'
import { computeStepInputHash } from '../runtime/StepRecoveryService'
import type { CoreEngineRuntimeAuthorityIntent } from '../../../coreengine/runtimeAuthority'

const authority = vi.hoisted(() => ({ execute: vi.fn(async (_db: unknown, _intent: CoreEngineRuntimeAuthorityIntent) =>
  ({ actionLogId: 'authority-journal' })) }))
vi.mock('../../../coreengine/runtimeAuthority', () => ({ coreEngineRuntimeAuthority: authority }))

const taskId = '11111111-1111-4111-8111-111111111111'

describe('runtime wait write-ahead payload identity', () => {
  beforeEach(() => authority.execute.mockClear())

  it.each(['person_question_ask', 'task_wait'] as const)(
    'passes the exact enriched %s input to the fence while using parsed business fields', async toolName => {
      const execution = { task_id: taskId, status_message: 'Server display text.',
        expected_task_updated_at: '2026-10-24T05:00:00.000Z',
        ...(toolName === 'person_question_ask'
          ? { question: '  Which supplier?  ' }
          : { dependency_task_id: '22222222-2222-4222-8222-222222222222', reason: '  Wait for supplier.  ' }),
      }
      const parsed = canonicalToolDispatchSchema(toolName, canonicalAgentToolExecutionSchemas[toolName]!).parse(execution)
      expect(parsed).not.toHaveProperty('status_message')
      expect(computeStepInputHash(parsed)).not.toBe(computeStepInputHash(execution))
      await executeCanonicalAgentTaskTool({ db: {} as any, parsed: { data: parsed }, input: {
        tenantId: taskId, agentId: taskId, toolName, payload: execution,
        runtime: { sessionId: taskId, runId: taskId, stepId: taskId, toolCallId: 'exact-call',
          expectedSessionVersion: 1, runLeaseOwner: 'exact-lease', runLeaseGeneration: 2 },
      } })
      expect(authority.execute).toHaveBeenCalledOnce()
      const command = authority.execute.mock.calls[0][1].command
      expect(command.normalizedInput).toBe(execution)
      expect(computeStepInputHash(command.normalizedInput)).toBe(computeStepInputHash(execution))
      expect(command).toMatchObject({ expectedTaskUpdatedAt: execution.expected_task_updated_at,
        toolCallId: 'exact-call', runLeaseOwner: 'exact-lease', runLeaseGeneration: 2 })
      expect(command.intent).toMatchObject(toolName === 'person_question_ask'
        ? { kind: 'human_question', question: 'Which supplier?', recommendedNextStep: null }
        : { kind: 'dependency', reason: 'Wait for supplier.' })
    }
  )

  it('keeps missing run authority refused before the wait owner is called', async () => {
    const payload = { task_id: taskId, question: 'Which supplier?' }
    await expect(executeCanonicalAgentTaskTool({ db: {} as any,
      parsed: { data: canonicalAgentToolSchemas.person_question_ask.parse(payload) },
      input: { tenantId: taskId, agentId: taskId, toolName: 'person_question_ask', payload },
    })).rejects.toThrow('requires exact session')
    expect(authority.execute).not.toHaveBeenCalled()
  })
})

describe('person_question_ask input contract', () => {
  const base = {
    task_id: taskId,
    question: 'Which option should I choose?',
  }

  it('rejects a report in question explicitly while retaining complete context in reasons', () => {
    const schema = canonicalAgentToolSchemas.person_question_ask
    const report = 'x'.repeat(301)
    const rejected = schema.safeParse({ ...base, question: report })
    expect(rejected.success).toBe(false)
    if (!rejected.success) expect(rejected.error.issues[0].message).toContain('reasons or the task')
    expect(schema.parse({ ...base, question: 'x'.repeat(300), reasons: [report] }).reasons).toEqual([report])
  })

  it('accepts and deterministically preserves both fields of the bounded recommendation', () => {
    const parsed = canonicalAgentToolSchemas.person_question_ask.parse({
      ...base,
      recommended_next_step: {
        action: '  Compare the offers  ',
        detail: '  Ask the human to select one  ',
      },
    })

    expect(parsed.recommended_next_step).toEqual({
      action: 'Compare the offers',
      detail: 'Ask the human to select one',
    })
    expect(normalizeTaskAskHumanRecommendedNextStep(parsed.recommended_next_step)).toBe(
      'Compare the offers. Ask the human to select one'
    )
  })

  it('keeps the existing string, null, and omitted recommendation behavior', () => {
    const schema = canonicalAgentToolSchemas.person_question_ask
    expect(
      schema.parse({ ...base, recommended_next_step: '  Check the file  ' }).recommended_next_step
    ).toBe('Check the file')
    expect(schema.parse({ ...base, recommended_next_step: null }).recommended_next_step).toBeNull()
    expect(schema.parse(base).recommended_next_step).toBeUndefined()
    expect(normalizeTaskAskHumanRecommendedNextStep('  Check the file  ')).toBe('Check the file')
    for (const empty of [null, undefined, '', '   ']) {
      expect(normalizeTaskAskHumanRecommendedNextStep(empty)).toBeNull()
    }
  })

  it('denies empty objects, missing or extra recommendation keys, and the measured empty call', () => {
    const schema = canonicalAgentToolSchemas.person_question_ask
    for (const recommended_next_step of [
      {},
      { action: 'Compare' },
      { action: 'Compare', detail: 'Choose', extra: 'not allowed' },
      { action: '  ', detail: 'Choose' },
      { action: 'Compare', detail: '  ' },
    ]) {
      expect(schema.safeParse({ ...base, recommended_next_step }).success).toBe(false)
    }
    expect(schema.safeParse({}).success).toBe(false)
  })

  it('exposes string/null plus only the exact bounded object shape to providers', () => {
    const inputSchema = canonicalAgentToolRegistryEntries.find(
      (entry) => entry.name === 'person_question_ask'
    )?.inputSchema
    expect(inputSchema).toBeDefined()
    const properties = inputSchema?.properties as Record<string, any>
    expect(properties.recommended_next_step.type).toEqual(['string', 'null', 'object'])
    expect(properties.recommended_next_step.properties).toEqual({
      action: { type: 'string', minLength: 1 },
      detail: { type: 'string', minLength: 1 },
    })
    expect(properties.recommended_next_step.required).toEqual(['action', 'detail'])
    expect(properties.recommended_next_step.additionalProperties).toBe(false)
    expect(String(properties.recommended_next_step.description)).toContain('action and detail')
  })
})
