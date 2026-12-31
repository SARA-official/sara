import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ access: vi.fn(), correct: vi.fn(),
  correctCurrent: vi.fn(), materialize: vi.fn() }))
vi.mock('../TenantAccessService', () => ({
  TenantAccessService: class {
    resolveTenantContextFresh = state.access
  },
}))
vi.mock('./KnowledgeRetractionService', () => ({
  KnowledgeRetractionService: class {
    correct = state.correct
    correctCurrent = state.correctCurrent
  },
}))
vi.mock('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  GovernedChatAtomicUnitMaterializer: class { materializeExplicitStatement = state.materialize },
}))

import { KnowledgeRememberService } from './KnowledgeRememberService'

const input = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  unitId: '33333333-3333-4333-8333-333333333333',
  requestId: 'request',
  correctionText: 'Lea Probst T1024 nutzt jetzt sevDesk.',
}

describe('KnowledgeRememberService.correct', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.access.mockResolvedValue({ tenantId: input.tenantId,
      memberships: [{ tenant_id: input.tenantId, role: 'user' }] })
    state.correctCurrent.mockResolvedValue({ state: 'completed' })
  })

  it('authorizes then resolves the current fence when the caller supplies no CAS fields', async () => {
    await expect(new KnowledgeRememberService({} as never).correct(input))
      .resolves.toMatchObject({ state: 'completed' })
    expect(state.correctCurrent).toHaveBeenCalledWith(input)
    expect(state.correct).not.toHaveBeenCalled()
  })

  it('denies before resolving a fence when current membership is unavailable', async () => {
    state.access.mockResolvedValue({ tenantId: input.tenantId, memberships: [] })
    await expect(new KnowledgeRememberService({} as never).correct(input))
      .rejects.toMatchObject({ code: 'KNOWLEDGE_REMEMBER_WORKSPACE_ACCESS_DENIED', statusCode: 403 })
    expect(state.correctCurrent).not.toHaveBeenCalled()
  })
})

describe('KnowledgeRememberService.remember', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.access.mockResolvedValue({ tenantId: input.tenantId,
      memberships: [{ tenant_id: input.tenantId, role: 'user' }] })
  })
  const rememberInput = { tenantId: input.tenantId, userId: input.userId,
    threadId: '44444444-4444-4444-8444-444444444444',
    turnId: '55555555-5555-4555-8555-555555555555',
    runId: '66666666-6666-4666-8666-666666666666',
    sourceMessageId: '77777777-7777-4777-8777-777777777777',
    proposal: { assertionId: 'a1', category: 'source_fact', labelKey: 'chat.source_fact',
      summary: 'Lea Probst nutzt sevDesk.', sourceQuote: 'Lea Probst nutzt sevDesk.',
      sourceStart: 0, sourceEnd: 25 },
    classifierRuntime: { provider: 'test', model: 'test', promptVersion: 'test' } } as const

  it('confirms the exact sentence only when it became current knowledge', async () => {
    state.materialize.mockResolvedValue({ status: 'activated', unitId: input.unitId })
    await expect(new KnowledgeRememberService({} as never).remember(rememberInput))
      .resolves.toMatchObject({ status: 'activated',
        remembered_sentence: rememberInput.proposal.sourceQuote })
  })

  it.each(['activated', 'confirmed'])('returns the persisted statement instead of the remember frame for %s', async status => {
    const original = 'Merk dir: Lea Probst nutzt sevDesk.'
    const statement = 'Lea Probst verwendet sevDesk für Rechnungen.'
    state.materialize.mockResolvedValue({ status, unitId: input.unitId, statement })
    const result = await new KnowledgeRememberService({} as never).remember({ ...rememberInput,
      proposal: { ...rememberInput.proposal, sourceQuote: original } })
    expect(result).toMatchObject({ status, remembered_sentence: statement })
    expect(result.remembered_sentence).not.toBe(original)
  })

  it('does not confirm a headless historical write as remembered', async () => {
    state.materialize.mockResolvedValue({ status: 'stored', unitId: input.unitId })
    const result = await new KnowledgeRememberService({} as never).remember(rememberInput)
    expect(result).toMatchObject({ status: 'stored', unitId: input.unitId, activated: false })
    expect(result).not.toHaveProperty('remembered_sentence')
  })

  it('hands a headless correction-shaped write back to the canonical current unit', async () => {
    const currentUnitId = '88888888-8888-4888-8888-888888888888'
    state.materialize.mockResolvedValue({ status: 'stored', unitId: input.unitId,
      correctionContext: { coverage: 'complete', omittedCount: 0, limitations: [], candidates: [{
        unitId: currentUnitId, labelKey: 'person.style_note',
        currentSentence: 'Lea Probst T1024 nutzt Moco.' }] } })
    const result = await new KnowledgeRememberService({} as never).remember(rememberInput)
    expect(result).toMatchObject({ status: 'correction_required', activated: false,
      stored_unit_id: input.unitId,
      correction_candidates: [{ unit_id: currentUnitId, label_key: 'person.style_note',
        current_sentence: 'Lea Probst T1024 nutzt Moco.' }],
      correction_candidates_coverage: { status: 'complete', omitted_count: 0 },
      next_action: { tool: 'knowledge_correct', server_resolves_current_fence: true } })
    expect(result).not.toHaveProperty('remembered_sentence')
    expect(result.correction_candidates[0]?.unit_id).not.toBe(input.unitId)
  })
})
