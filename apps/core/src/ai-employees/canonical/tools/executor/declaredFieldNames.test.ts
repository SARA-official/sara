import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { declaredFieldNamesAt, describeArgumentIssue, describeWorkspaceReadIssue, shownArguments } from './index'
import { getCanonicalAgentToolRegistryEntry } from '../registry'
import { dataQueryExecutionSchema, exposedToolSchemas, workspaceReadBatchSchema, workspaceReadModelSingleSchema, workspaceReadSingleSchema } from '../schemas'
import { declaredPlace } from '../../../../ai-runtime/tools/ToolCallNormalizer'

describe('declaredFieldNamesAt', () => {
  it('lists sorted root fields for dataQueryExecutionSchema at the root path', () => {
    const projection = z.toJSONSchema(dataQueryExecutionSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
    const fields = declaredFieldNamesAt(projection, [])
    expect(fields).toEqual(['domain', 'entity', 'filter', 'operation', 'order_by', 'page', 'select'])
  })

  it('returns an empty array for a non-existent path', () => {
    const projection = z.toJSONSchema(dataQueryExecutionSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
    const fields = declaredFieldNamesAt(projection, ['nonexistent'])
    expect(fields).toEqual([])
  })

  it('lists fields for a nested object path', () => {
    const schema = z.object({
      outer: z.object({
        inner: z.object({
          alpha: z.string(),
          beta: z.number(),
        }).strict(),
      }).strict(),
    }).strict()
    const projection = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
    const fields = declaredFieldNamesAt(projection, ['outer', 'inner'])
    expect(fields).toEqual(['alpha', 'beta'])
  })
})

it('names no version the server binds, neither in a contract nor in a refusal', () => {
  const bound = /expected_|record_version/
  for (const tool of ['task_update', 'task_status_move', 'task_comment_create', 'task_result_update', 'crm_contact_update', 'crm_contact_trash'] as const) {
    const schema = exposedToolSchemas[tool]
    expect(Object.keys(getCanonicalAgentToolRegistryEntry(tool).definition.inputSchema.properties as object).join(), tool).not.toMatch(bound)
    const projection = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
    // The schema knows the field, so without the cut a refusal would list it.
    expect(declaredFieldNamesAt(projection, []).join(), tool).toMatch(bound)
    for (const calledByProgram of [false, true]) {
      const text = describeArgumentIssue({ code: 'unrecognized_keys', keys: ['invented'], path: [], message: '' } as never, shownArguments(projection), { payload: { invented: 1 }, toolName: tool, runtime: { calledByProgram } } as never)
      expect(text).toContain('Declared fields here: ')
      expect(text, tool).not.toMatch(bound)
    }
  }
})

it('never returns a field name that a program passed, but keeps the name the model wrote in a direct call', () => {
  const schema = z.strictObject({ statement: z.string(), detail: z.strictObject({ quote: z.string() }).optional(),
    labels: z.record(z.string(), z.number()).optional() })
  const projection = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
  const payload = { 'Secret text': 1, statement: 7, detail: { secret_part: 2, quote: 'x' }, labels: { 'Secret label': 'Secret value' } }
  const describe = (calledByProgram: boolean) => schema.safeParse(payload).error!.issues.map(issue =>
    describeArgumentIssue(issue, projection, { payload, toolName: 'knowledge_remember', runtime: { calledByProgram } } as never)).join('; ')
  const program = describe(true)
  expect(program).toContain('(arguments): received an unknown field; expected a declared field. Declared fields here: statement, detail, labels.')
  expect(program).toContain('detail: received an unknown field; expected a declared field. Declared fields here: quote.')
  expect(program).toContain('statement: received number; expected string.')
  expect(program).toContain('labels: received string; expected number.')
  expect(program).not.toMatch(/secret/i)
  expect(describe(false)).toContain('Secret text: received number; expected a declared field.')
})

it('gives each batch leaf its own declared fields and never echoes program-provided keys', () => {
  const payload = { reads: [
    { domain: 'current_state', answer_contract: 'list', read_mode: 'changes',
      date_range: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, question: 'wrong leaf' },
    { domain: 'knowledge', answer_contract: 'list', read_mode: 'search', question: 'climate policy' },
    { domain: 'current_state', answer_contract: 'list', read_mode: 'changes',
      date_range: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, 'secret source words': 'x' },
  ] }
  const issues = workspaceReadBatchSchema.safeParse(payload).error!.issues
  const direct = describeWorkspaceReadIssue(issues[0]!,
    { payload, toolName: 'workspace_read', runtime: { calledByProgram: false } } as never)
  const program = describeWorkspaceReadIssue(issues[1]!,
    { payload, toolName: 'workspace_read', runtime: { calledByProgram: true } } as never)
  expect(direct).toContain('reads[0].question: received string; expected a declared field')
  expect(direct).toContain('Declared fields here: answer_contract, continuation_token, count, date_range, domain, page, read_mode, status_message, stores.')
  expect(program).not.toMatch(/secret source words|source words/i)
  expect(program).toContain('reads[2].(arguments): received an unknown field')
  expect(payload.reads[1]).toMatchObject({ domain: 'knowledge', question: 'climate policy' })
})

it('does not claim a random domain contract when the selector is unknown', () => {
  const schema = z.strictObject({ read: workspaceReadSingleSchema })
  const input = { read: { domain: 'not_a_domain', question: 'climate policy' } }
  const projection = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })
  const issue = schema.safeParse(input).error!.issues[0]!
  expect(declaredPlace(projection, issue.path, input)).toMatchObject({ place: 'read', allowed: '' })
})

it('uses the selected contract for the direct leaf error without a reads prefix', () => {
  const payload = { domain: 'current_state', answer_contract: 'list', read_mode: 'changes',
    date_range: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, question: 'do not echo this value' }
  const issue = workspaceReadSingleSchema.safeParse(payload).error!.issues[0]!
  const description = describeWorkspaceReadIssue(issue,
    { payload, toolName: 'workspace_read', runtime: { calledByProgram: false } } as never)
  expect(description).toContain('question: received string; expected a declared field')
  expect(description).toContain('Declared fields here: answer_contract, continuation_token, count, date_range, domain, page, read_mode, status_message, stores.')
  expect(description).not.toContain('do not echo')
})

it('uses public knowledge fields for direct and program diagnostics', () => {
  const payload = { domain: 'knowledge', read_mode: 'search', answer_contract: 'list', question: 'climate policy',
    unexpected_test_value: 'do not echo this value' }
  const issue = workspaceReadModelSingleSchema.safeParse(payload).error!.issues[0]!
  const direct = describeWorkspaceReadIssue(issue,
    { payload, toolName: 'workspace_read', runtime: { calledByProgram: false } } as never)
  const program = describeWorkspaceReadIssue(issue,
    { payload, toolName: 'workspace_read', runtime: { calledByProgram: true } } as never)
  expect(direct).toContain('unexpected_test_value: received string; expected a declared field')
  expect(direct).toContain('Declared fields here: answer_contract, category, count, domain, label, name, object_type, page, question, read_mode, record_ref, section, source_state, status_message, subject.')
  expect(direct).not.toContain('rank_question')
  expect(program).not.toContain('unexpected_test_value')
  expect(program).not.toContain('do not echo')
  expect(program).not.toContain('rank_question')
})
