import { describe, expect, it } from 'vitest'
import { correctedContactAgentMetadata, createdContactReceiptMatches, readContactAgentCreationMetadata } from './agent-origin'

const contact = '44444444-4444-4444-8444-444444444444'
const correction = { source_run_id: 'run', source_step_id: 'step' }
const receipt = { tool_result: JSON.stringify({ status: 'created', contact_id: contact,
  record_ref: `contact:${contact}`, state_after: { contact: { id: contact } } }) }
function database(rows: unknown[]) {
  const predicates: unknown[][] = []
  let index = 0
  const db: any = { selectFrom: () => {
    const result = rows[index++]
    const q: any = {}
    for (const method of ['innerJoin', 'select', 'whereRef', 'orderBy', 'limit']) q[method] = () => q
    q.where = (...args: unknown[]) => { predicates.push(args); return q }
    q.executeTakeFirst = async () => result
    q.execute = async () => result
    return q
  } }
  return { db, predicates }
}
describe('1.78 exact stored contact agent provenance', () => {
  it('requires an exact created contact receipt, never arbitrary matching prose', () => {
    expect(createdContactReceiptMatches(receipt, contact)).toBe(true)
    expect(createdContactReceiptMatches(receipt, 'foreign')).toBe(false)
    expect(createdContactReceiptMatches({ text: JSON.stringify(receipt) }, contact)).toBe(false)
    expect(createdContactReceiptMatches({ tool_result: { status: 'existing_contact', contact_id: contact,
      record_ref: `contact:${contact}`, state_after: { contact: { id: contact } } } }, contact)).toBe(false)
  })
  it('corrects only a proven historical manual-default error and preserves unrelated metadata', async () => {
    const { db, predicates } = database([{ result_json: receipt, created_at: new Date(), agent_id: 'agent', turn_id: 'turn', thread_id: 'thread' },
      [{ id: 'source-step', result_json: { tool_result: { capability: { id: 'sara.web.research' }, result: {
        intent: { mode: 'search' }, records: [{ ref: 'source', url: 'https://example.test/profile' }] } } } }]])
    const result = await correctedContactAgentMetadata(db, { tenantId: 'tenant', principalId: 'owner', contactId: contact,
      metadata: { source: 'manual', avatar_source: 'preserve' }, correction })
    expect(result).toMatchObject({ source: 'canonical-agent', agent_id: 'agent', run_id: 'run', step_id: 'step', avatar_source: 'preserve',
      source_evidence: [{ source_url: 'https://example.test/profile', source_ref: 'source', run_id: 'run', step_id: 'source-step', evidence_level: 'discovery' }] })
    expect(predicates).toContainEqual(['step.tenant_id', '=', 'tenant'])
    expect(predicates).toContainEqual(['run.id', '=', 'run'])
    expect(predicates).toContainEqual(['turn.requested_by_user_id', '=', 'owner'])
    expect(predicates).toContainEqual(['thread.owner_user_id', '=', 'owner'])
    expect(predicates).toContainEqual(['step.tool_key', '=', 'crm_contact_create'])
  })
  it.each([undefined, { result_json: receipt, agent_id: null }, { result_json: { tool_result: { status: 'created', contact_id: 'foreign' } }, agent_id: 'agent' }])(
    'refuses unavailable, foreign or wrong-contact historical origin', async row => {
      const { db } = database([row])
      await expect(correctedContactAgentMetadata(db, { tenantId: 'tenant', principalId: 'owner', contactId: contact,
        metadata: { source: 'manual' }, correction })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    })
  it('does not relabel an unrelated existing origin', async () => {
    const { db } = database([])
    await expect(correctedContactAgentMetadata(db, { tenantId: 'tenant', principalId: 'owner', contactId: contact,
      metadata: { source: 'provider' }, correction })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
  it('keeps non-chat producers supported without inventing a chat turn', async () => {
    const { db } = database([{ agent_id: 'agent', chat_turn_id: null }])
    const result = await readContactAgentCreationMetadata(db, { tenantId: 'tenant', principalId: 'owner',
      origin: { agentId: 'agent', runId: 'run', stepId: 'step', sessionId: 'session' } })
    expect(result).toEqual({ source: 'canonical-agent', agent_id: 'agent', run_id: 'run', step_id: 'step' })
  })
})
