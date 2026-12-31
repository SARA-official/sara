import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { activeUserResponseInstructions, KnowledgePreferenceService } from './KnowledgePreferenceService'

const { authorize, read } = vi.hoisted(() => ({ authorize: vi.fn(), read: vi.fn() }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh = authorize
  resolveTenantContextForRead = authorize
} }))
vi.mock('./AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ contextRead: { execute: read } }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const subjectId = '33333333-3333-4333-8333-333333333333'
const sentence = 'Bitte die bestätigte Bezeichnung verwenden.'
function entry() {
  return {
    head: { exposure_state: 'active', head_version: 2, label_key: 'user.terminology_preference' },
    assertion: {
      unit_id: 'unit-correction', unit_type: 'preference', label_key: 'user.terminology_preference',
      label_schema_version: 1, observed_at: '2026-10-29T01:41:10Z',
      valid_from: undefined as string | undefined, valid_until: undefined as string | undefined,
      value: { type: 'structured', schema_id: 'preference.v1', fields: { preference: sentence } },
      assessment: { assessment_id: 'assessment-correction', authority_class: 'user_explicit',
        confirmation_state: 'user_confirmed', support_state: 'supported',
        confidence_kind: 'deterministic', limitations: ['OWNER_CORRECTION'] },
      authorization_snapshot_hash: 'current-authorized-snapshot',
      lineage: { origin_kind: 'user', sources: [{ object_type: 'chat_message' }],
        evidence_refs: [] as { object_type: string; trust_tier: string }[] },
    },
  }
}
function context(unit = entry()) {
  return { context: { schema: 'sara.atomic-context-result.v2', status: 'partial',
    prepared_generation: { state: 'missing', requirements: [], omitted_count: 0 },
    omitted_count: 0, limitations: ['PREPARED_GENERATION_MISSING'],
    coverage: { scanned_head_count: 1, returned_head_count: 1, contradiction_count: 0,
      scan_bound_reached: false, continuation_available: false,
      limitations: ['PREPARED_GENERATION_MISSING'] }, current: { units: [unit] } } }
}
function service(options: { requirement?: boolean; headVersion?: number; noAi?: boolean; units?: ReturnType<typeof entry>[] } = {}) {
  return new KnowledgePreferenceService({ selectFrom: (table: string) => {
    const query = { select: () => query, where: () => query,
      executeTakeFirst: async () => table === 'object_ref'
        ? { id: subjectId, deleted_at: null, no_ai_usage: options.noAi ?? false }
        : options.requirement ? { id: 'own-prepared-requirement' } : undefined,
      execute: async () => (options.units ?? [entry()]).map(unit => ({ current_unit_id: unit.assertion.unit_id,
        current_assessment_id: unit.assertion.assessment.assessment_id, head_version: options.headVersion ?? unit.head.head_version,
        label_key: unit.head.label_key, exposure_state: unit.head.exposure_state })) }
    return query
  } } as never)
}

describe('own-user preference completeness without document preparation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-08T12:00:00Z'))
    authorize.mockResolvedValue({ tenantId, tenantRole: 'admin',
      memberships: [{ tenant_id: tenantId, role: 'admin' }] })
  })
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['expired', '2026-10-26T00:00:00Z', '2026-11-01T22:59:59.999Z', false],
    ['future', '2026-11-09T00:00:00Z', '2026-11-16T00:00:00Z', false],
    ['valid', '2026-11-02T00:00:00Z', '2026-11-09T00:00:00Z', true],
  ] as const)('reads a %s weekly head completely but applies only currently valid content', async (kind, from, until, applied) => {
    const unit = entry()
    unit.head.label_key = unit.assertion.label_key = 'user.weekly_priority'
    unit.assertion.valid_from = from
    unit.assertion.valid_until = until
    read.mockResolvedValue(context(unit))
    const result = await service({units: [unit]}).readCurrent({tenantId, userId}, {includeExpiredWeeklyPriority: true})
    expect(result.complete).toBe(true)
    expect(result.preferences).toEqual([])
    expect(result.weekly_priorities).toHaveLength(applied ? 1 : 0)
    expect(result.last_expired_weekly_priority).toEqual(kind === 'expired'
      ? expect.objectContaining({unit_id: unit.assertion.unit_id, sentence, valid_until: until}) : null)
    const instructions = activeUserResponseInstructions(result)
    expect(instructions.weekly_priorities.items).toHaveLength(applied ? 1 : 0)
    if (!applied) expect(JSON.stringify(instructions)).not.toContain(sentence)
    if (kind === 'expired') {
      const ordinary = await service({units: [unit]}).readCurrent({tenantId, userId})
      expect(ordinary).not.toHaveProperty('last_expired_weekly_priority')
      expect(JSON.stringify(ordinary)).not.toContain(sentence)
    }
  })

  it('retains all readable expired weekly facts and the latest compatibility field across the full authorized head set', async () => {
    const older = entry(), newer = entry()
    for (const unit of [older, newer]) unit.head.label_key = unit.assertion.label_key = 'user.weekly_priority'
    older.assertion.valid_until = '2026-10-25T23:00:00Z'
    newer.assertion.valid_until = '2026-11-01T22:59:59.999Z'
    newer.assertion.unit_id = 'newer'
    newer.assertion.assessment.assessment_id = 'newer-assessment'
    const page = context(older)
    page.context.current.units.push(newer)
    page.context.coverage.scanned_head_count = page.context.coverage.returned_head_count = 2
    read.mockResolvedValue(page)
    const result = await service({units: [older, newer]}).readCurrent({tenantId, userId}, {includeExpiredWeeklyPriority: true})
    expect(result).toMatchObject({complete: true, weekly_priorities: [], last_expired_weekly_priority: {unit_id: 'newer'}})
    expect(result.expired_weekly_priorities?.map(item=>item.unit_id)).toEqual(['unit-correction','newer'])
  })

  it('does not recover a withheld source title through an ungoverned history read', async () => {
    const page = context()
    page.context.current.units = []
    page.context.omitted_count = 1
    page.context.coverage.returned_head_count = 0
    page.context.limitations.push('SOURCE_UNAVAILABLE')
    read.mockResolvedValue(page)
    expect(await service().readCurrent({tenantId, userId}, {includeExpiredWeeklyPriority: true}))
      .toMatchObject({complete: false, last_expired_weekly_priority: null,expired_weekly_priorities:[]})
  })

  it('accepts the confirmed owner correction without pretending it has source evidence', async () => {
    read.mockResolvedValue(context())
    const result = await service().readCurrent({ tenantId, userId })
    expect(result).toMatchObject({ complete: true, omitted_count: 0, weekly_priorities: [],
      preferences: [{ unit_id: 'unit-correction', sentence,
        lineage: { origin_kind: 'user', evidence_refs: [] } }] })
    expect(read.mock.calls[0][0]).toMatchObject({ tenant_id: tenantId, user_id: userId,
      object_ref_id: subjectId, profile: 'current' })
  })

  it('retains the existing deterministic first-party literal exception', async () => {
    const unit = entry()
    unit.assertion.assessment.limitations = []
    unit.assertion.lineage.origin_kind = 'deterministic'
    unit.assertion.lineage.evidence_refs = [{ object_type: 'chat_message', trust_tier: 'first_party' }]
    read.mockResolvedValue(context(unit))
    expect(await service().readCurrent({ tenantId, userId })).toMatchObject({ complete: true })
  })

  it.each<[string, (unit: ReturnType<typeof entry>) => void]>([
    ['unconfirmed correction', (u: ReturnType<typeof entry>) => { u.assertion.assessment.confirmation_state = 'unconfirmed' }],
    ['inferred authority', (u: ReturnType<typeof entry>) => { u.assertion.assessment.authority_class = 'model_inferred' }],
    ['unsupported correction', (u: ReturnType<typeof entry>) => { u.assertion.assessment.support_state = 'unsupported' }],
    ['model origin with correction marker', (u: ReturnType<typeof entry>) => { u.assertion.lineage.origin_kind = 'model' }],
    ['user origin without correction marker', (u: ReturnType<typeof entry>) => { u.assertion.assessment.limitations = [] }],
    ['additional unresolved limitation', (u: ReturnType<typeof entry>) => { u.assertion.assessment.limitations.push('SOURCE_UNAVAILABLE') }],
    ['missing authorization snapshot', (u: ReturnType<typeof entry>) => { u.assertion.authorization_snapshot_hash = '' }],
    ['deterministic literal without evidence', (u: ReturnType<typeof entry>) => { u.assertion.lineage.origin_kind = 'deterministic'; u.assertion.assessment.limitations = [] }],
    ['non-chat source', (u: ReturnType<typeof entry>) => { u.assertion.lineage.sources = [{object_type: 'email_message'}] }],
  ])('does not accept %s', async (_name, change) => {
    const unit = entry()
    unit.head.label_key = unit.assertion.label_key = 'user.weekly_priority'
    unit.assertion.valid_until = '2026-11-01T22:59:59.999Z'
    change(unit)
    read.mockResolvedValue(context(unit))
    expect(await service({units: [unit]}).readCurrent({ tenantId, userId }, {includeExpiredWeeklyPriority: true}))
      .toMatchObject({ complete: false, last_expired_weekly_priority: null })
  })

  it.each([{ requirement: true }, { headVersion: 3 }])('retains fresh head and prepared-requirement fencing: %j', async options => {
    const unit = entry()
    unit.head.label_key = unit.assertion.label_key = 'user.weekly_priority'
    unit.assertion.valid_until = '2026-11-01T22:59:59.999Z'
    read.mockResolvedValue(context(unit))
    expect(await service({...options, units: [unit]}).readCurrent({ tenantId, userId }, {includeExpiredWeeklyPriority: true}))
      .toMatchObject({ complete: false, last_expired_weekly_priority: null })
  })

  it('cannot prove a weekly priority complete when its head disappears before the owner lookup', async () => {
    const unit = entry()
    unit.head.label_key = unit.assertion.label_key = 'user.weekly_priority'
    read.mockResolvedValue(context(unit))
    const result = await service({ units: [] }).readCurrent({ tenantId, userId })
    expect(result.complete).toBe(false)
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: tenantId, user_id: userId,
      object_ref_id: subjectId }), expect.anything())
  })

  it('still denies a no_ai_usage subject before reading preferences', async () => {
    await expect(service({ noAi: true }).readCurrent({ tenantId, userId }, {includeExpiredWeeklyPriority: true})).rejects.toMatchObject({
      code: 'PREFERENCE_SUBJECT_UNAVAILABLE', statusCode: 403,
    })
    expect(read).not.toHaveBeenCalled()
  })
})
