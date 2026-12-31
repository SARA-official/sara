import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import ts from 'typescript'

// Execute the real initializer and preparation closure without booting a worker or model.
// The historical source is unavailable until the existing wake transaction claims it.
const source = readFileSync(new URL('./loop.ts', import.meta.url), 'utf8')
const cards = readFileSync(new URL('./loopContextCards.ts', import.meta.url), 'utf8')
const start = source.indexOf('  if (knowledgeContinuation) {', source.indexOf('  const recordHarnessBoundary'))
const end = source.indexOf('  const argumentRepairDetails', start)
const preparation = cards.slice(cards.indexOf('export const prepareKnowledgeContinuation'))
  .replace('export const prepareKnowledgeContinuation', 'const prepareKnowledgeContinuationModule')
const closure = ts.transpileModule(preparation + source.slice(start, end) + '\nreturn prepareKnowledgeContinuation', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

function replay() {
  let claimed = false
  let allowed = true
  const order: string[] = []
  const readChatKnowledgeContinuation = vi.fn(async () => {
    order.push('read_origin')
    return claimed ? { marker: { id: 'pending' }, scope: {
      requested_by_user_id: allowed ? 'owner' : 'another-user', cohort: 'cohort', recovery_refs: ['stored-ref'],
    } } : null
  })
  const recordHarnessBoundary = vi.fn(async () => {
    if (!claimed) throw new Error('HARNESS_INTERVENTION_ORIGIN_TURN_REQUIRED')
    order.push('bound_intervention')
  })
  const recoverClaimCollection = vi.fn(async () => ({ chatInjection: {
    items: [], chat_origins: [], revalidateDisclosure: async () => true, recordDelivery: async () => undefined,
  } }))
  const readChatKnowledgeDisclosure = vi.fn().mockResolvedValue({
    allowed: true, items: [], promptItems: [], chatOrigins: [], coverage: {},
    proof: { items: ['authorized'], origins: [] }, denied: new Set<string>(),
  })
  const containsChatKnowledgeDisclosure = vi.fn().mockReturnValue(true)
  const bindings = { knowledgeContinuation: { pending_id: 'pending' }, appendChatContext: vi.fn(),
    recordHarnessBoundary, readChatKnowledgeContinuation, db: {}, normalizedInput: { tenantId: 'tenant' },
    activeUserId: 'owner', run: { id: 'continuation' }, sourceRuntime: { sourceEntityId: 'thread' },
    state: { session: { id: 'session' } }, readChatKnowledgeDisclosure, containsChatKnowledgeDisclosure,
    chatAssetReadingRefs: () => [], atomicRuntime: { canonicalAgentContextHost: { recoverClaimCollection } } }
  const prepare = new Function('bindings', `const { ${Object.keys(bindings).join(',')} } = bindings;
    const loopExecutionState = { ...bindings, continuationPrepared: false, continuationLoads: [], continuationAssets: null };
    ${closure}`)(bindings) as () => Promise<void>
  return { prepare, recordHarnessBoundary, recoverClaimCollection, containsChatKnowledgeDisclosure, order,
    claim: () => { claimed = true; order.push('claim_origin') }, deny: () => { allowed = false } }
}

describe('knowledge continuation intervention after exact wake claim', () => {
  it('initializes without a bound-origin event, then records it once after the claim', async () => {
    const r = replay() // The stored failed runs threw here before any provider or step existed.
    expect(r.recordHarnessBoundary).not.toHaveBeenCalled()
    r.claim()
    await r.prepare()
    await r.prepare()
    expect(r.recordHarnessBoundary).toHaveBeenCalledTimes(1)
    expect(r.recordHarnessBoundary).toHaveBeenCalledWith({ kind: 'format_restriction',
      reason: 'knowledge_continuation_private_decision', occurrenceKey: 'pending' })
    expect(r.order.slice(0, 3)).toEqual(['claim_origin', 'read_origin', 'bound_intervention'])
    expect(r.recoverClaimCollection).toHaveBeenCalledTimes(1)
    expect(r.recoverClaimCollection).toHaveBeenCalledWith(expect.objectContaining({
      agent_session_id: 'session', agent_session_run_id: 'continuation',
    }))
    r.containsChatKnowledgeDisclosure.mockReturnValue(false)
    await expect(r.prepare()).rejects.toThrow('source_disclosure_unavailable:claim_disclosure_changed')
  })
  it('still fences missing and wrong-owner origins before disclosure or event emission', async () => {
    const r = replay()
    await expect(r.prepare()).rejects.toThrow('KNOWLEDGE_CONTINUATION_SOURCE_FENCED')
    r.claim(); r.deny()
    await expect(r.prepare()).rejects.toThrow('KNOWLEDGE_CONTINUATION_SOURCE_FENCED')
    expect(r.recordHarnessBoundary).not.toHaveBeenCalled()
    expect(r.recoverClaimCollection).not.toHaveBeenCalled()
  })
})
