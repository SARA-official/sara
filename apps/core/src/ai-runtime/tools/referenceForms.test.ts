import { expect, it } from 'vitest'
import { z } from 'zod'
import { canonicalAgentToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import { coerceSchemaArguments, toolArgumentExpectedForm } from './ToolCallNormalizer'

const id = '11111111-1111-4111-8111-111111111111'

it('takes the identity out of a printed reference where a field wants only the identity', () => {
  const email = { domain: 'email', read_mode: 'list', answer_contract: 'list' }
  expect(coerceSchemaArguments({ ...email, source_account_ids: [`integration_account:${id}`] }, canonicalAgentToolSchemas.workspace_read))
    .toEqual({ ...email, source_account_ids: [id] })
  expect(coerceSchemaArguments({ unit_id: `atomic_unit:${id}`, statement: 'x' }, canonicalAgentToolSchemas.knowledge_correct))
    .toEqual({ unit_id: id, statement: 'x' })
})

it('refuses a reference of another kind and says which kind the field wants', () => {
  const schema = z.object({ task_id: z.string().uuid() }), wrong = { task_id: `person:${id}` }
  expect(coerceSchemaArguments(wrong, schema)).toBe(wrong)
  expect(toolArgumentExpectedForm(schema.safeParse(wrong).error!.issues[0]!, wrong)).toBe('the reference of the task, not of a person')
  expect(coerceSchemaArguments({ task_id: `task:${id}` }, schema)).toEqual({ task_id: id })
  const subject = z.object({ subject: z.object({ type: z.string(), id: z.string().uuid() }) })
  expect(coerceSchemaArguments({ subject: { type: 'contact', id: `person:${id}` } }, subject)).toEqual({ subject: { type: 'contact', id } })
  const other = { subject: { type: 'company', id: `person:${id}` } }
  expect(coerceSchemaArguments(other, subject)).toBe(other)
  const project = { project_id: `initiative:${id}` }
  expect(coerceSchemaArguments(project, z.object({ project_id: z.string().uuid() }))).toBe(project)
  const tenant = { tenant_id: `tenant:${id}` }
  expect(coerceSchemaArguments(tenant, z.object({ tenant_id: z.string().uuid() }))).toBe(tenant)
})

it('changes nothing where the type is part of the value or no identity is in it', () => {
  const typed = { ref: `task:${id}` }
  expect(coerceSchemaArguments(typed, z.object({ ref: z.string() }))).toBe(typed)
  for (const unit_id of ['atomic_unit:abc', `see atomic_unit:${id}`, '[99]'])
    expect(coerceSchemaArguments({ unit_id }, z.object({ unit_id: z.string().uuid() }))).toEqual({ unit_id })
})

it('says what a pattern allows instead of "valid regex"', () => {
  const said = (schema: z.ZodType) => toolArgumentExpectedForm(schema.safeParse('56').error!.issues[0]!)
  expect(said(z.string().regex(/^person:/, 'the sign of a listed person'))).toBe('the sign of a listed person')
  expect(said(z.string().regex(/^T\d+$/))).toBe('text matching /^T\\d+$/')
})
