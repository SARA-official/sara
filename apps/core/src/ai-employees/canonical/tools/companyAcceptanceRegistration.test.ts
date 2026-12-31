import { describe, expect, it } from 'vitest'
import { resolveCanonicalAgentToolSurface } from './scopes'
import { getCanonicalAgentToolRegistryEntry } from './registry'
import { canonicalAgentToolSchemas, compileProviderSafeJsonSchema } from './schemas'

const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const TASK_ID = '66666666-6666-4666-8666-666666666666'
const DECISION_ID = '77777777-7777-4777-8777-777777777777'
const EVIDENCE_ID = '88888888-8888-4888-8888-888888888888'
const SOURCE_ID = '99999999-9999-4999-8999-999999999999'

const acceptanceToolNames = [
  'company_acceptance_list',
  'company_acceptance_decide',
  'company_acceptance_revoke_decision',
  'company_acceptance_add_evidence',
  'company_acceptance_revoke_evidence',
] as const

describe('Company delivery acceptance tool registration', () => {
  it('exposes the five tools on the resolved Chat and Task surfaces only', () => {
    const names = (sourceType: 'chat' | 'task' | 'chore') =>
      resolveCanonicalAgentToolSurface({ sourceType }).tools.map((tool) => tool.name)

    for (const toolName of acceptanceToolNames) {
      expect(names('chat')).toContain(toolName)
      expect(names('task')).toContain(toolName)
      expect(names('chore')).not.toContain(toolName)
    }
  })

  it('registers only the list as read-only and leaves write outcomes non-idempotent', () => {
    const list = getCanonicalAgentToolRegistryEntry('company_acceptance_list')
    expect(list.scopes).toEqual(['chat', 'task'])
    expect(list.handlerKind).toBe('read_handler')
    expect(list.metadata).toMatchObject({ idempotent: true, side_effects: false })

    for (const toolName of acceptanceToolNames.slice(1)) {
      const entry = getCanonicalAgentToolRegistryEntry(toolName)
      expect(entry.scopes).toEqual(['chat', 'task'])
      expect(entry.handlerKind).toBe('canonical_agent_native')
      expect(entry.metadata).toMatchObject({ idempotent: false, side_effects: true })
      expect(entry.aliases).toEqual([])
    }
  })

  it('keeps exact pagination defaults and prevents authority fields in the list schema', () => {
    const parsed = canonicalAgentToolSchemas.company_acceptance_list.parse({
      company_id: COMPANY_ID,
    })
    expect(parsed).toEqual({ company_id: COMPANY_ID, page: 1, page_size: 25 })
    expect(
      canonicalAgentToolSchemas.company_acceptance_list.safeParse({
        company_id: COMPANY_ID,
        page_size: 101,
      }).success
    ).toBe(false)
    expect(
      canonicalAgentToolSchemas.company_acceptance_list.safeParse({
        company_id: COMPANY_ID,
        tenant_id: COMPANY_ID,
      }).success
    ).toBe(false)
  })

  it('accepts the declared decision and revocation selectors without authority fields', () => {
    expect(
      canonicalAgentToolSchemas.company_acceptance_decide.safeParse({
        company_id: COMPANY_ID,
        subject_type: 'task',
        subject_id: TASK_ID,
        decision: 'accepted',
        accepted_contact_id: SOURCE_ID,
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.company_acceptance_decide.safeParse({
        company_id: COMPANY_ID,
        subject_type: 'task',
        subject_id: TASK_ID,
        decision: 'accepted',
        actor_id: TASK_ID,
      }).success
    ).toBe(false)
    expect(
      canonicalAgentToolSchemas.company_acceptance_revoke_decision.safeParse({
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        reason: 'Decision superseded by new information.',
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.company_acceptance_revoke_evidence.safeParse({
        company_id: COMPANY_ID,
        evidence_id: EVIDENCE_ID,
      }).success
    ).toBe(true)
  })

  it('requires the right evidence source shape and rejects authority injection', () => {
    const schema = canonicalAgentToolSchemas.company_acceptance_add_evidence
    expect(
      schema.safeParse({
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'text',
        text_value: 'Customer confirmed the delivery.',
      }).success
    ).toBe(true)
    expect(
      schema.safeParse({
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'text',
        source_id: SOURCE_ID,
      }).success
    ).toBe(false)
    expect(
      schema.safeParse({
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'email',
        source_id: SOURCE_ID,
      }).success
    ).toBe(true)
    expect(
      schema.safeParse({
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'email',
        text_value: 'Do not accept text for linked evidence.',
      }).success
    ).toBe(false)
    expect(
      schema.safeParse({
        company_id: COMPANY_ID,
        decision_id: DECISION_ID,
        evidence_type: 'note',
        source_id: SOURCE_ID,
        agent_id: TASK_ID,
      }).success
    ).toBe(false)
  })

  it('compiles strict provider-safe input schemas for all five tools', () => {
    for (const toolName of acceptanceToolNames) {
      const providerSchema = compileProviderSafeJsonSchema(canonicalAgentToolSchemas[toolName])
      expect(providerSchema.additionalProperties).toBe(false)
      expect(providerSchema.properties).toHaveProperty('company_id')
      expect(providerSchema.properties).not.toHaveProperty('tenant_id')
      expect(providerSchema.properties).not.toHaveProperty('user_id')
      expect(providerSchema.properties).not.toHaveProperty('agent_id')
    }
  })
})
