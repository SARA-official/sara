import { Kysely, PostgresDialect } from 'kysely'
import { describe, it, expect, vi, beforeEach } from 'vitest'
const mocks = vi.hoisted(() => ({ judge: vi.fn() }))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../DatabaseTenantContext', () => ({
  getDatabaseTenantContext: () => ({ tenantId: 'tenant', userId: 'user' }),
  runWithDatabaseTenantContext: vi.fn(),
}))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {} }))
vi.mock('../read-adapters/CanonicalTaskReadGateway', () => ({ CanonicalTaskReadGateway: class {} }))
vi.mock('../atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: class {},
}))
vi.mock('../EmailGateEmailsService', () => ({ EmailGateEmailsService: class {} }))
vi.mock('../MailIdentityService', () => ({
  loadMailSourceIdentities: vi.fn(),
  mailSourceAccountEmails: vi.fn(),
}))
vi.mock('../retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: class {},
}))
vi.mock('../retrieval/ContactReadGatewayService', () => ({ ContactReadGatewayService: class {} }))
vi.mock('./HintContextService', () => ({ HintContextService: class {} }))
vi.mock('./HintCompositionService', () => ({ HintCompositionService: class {} }))
vi.mock('./HintJudgmentService', () => ({
  HintJudgmentService: class {
    judge = mocks.judge
  },
  structuralMeaning: () => null,
}))
import { LagebildService } from './LagebildService'
import { allItems,buildHints } from './hints'
import {collapseTests} from './semantics'
const scope = { tenantId: 'tenant', userId: 'user' }
const row = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Notar',
  start_time: new Date('2026-10-30T09:00:00Z'),
  end_time: new Date('2026-10-30T10:00:00Z'),
  is_all_day: false,
  raw: { showAs: 'busy' },
  status: 'confirmed',
  source_provider: 'microsoft',
  calendar_name: 'Persönlich',
  description: 'Beurkundung des Vertrags',
  location: 'Notariat',
  source_account_id: 'account',
}
function fixture(calendarRow: typeof row & { calendar_owner_settings?: Record<string, unknown> } = row) {
  const pool = {
    on() {},
    async end() {},
    async connect() {
      return {
        release() {},
        async query(text: string) {
          return {
            rows: text.includes('SELECT ce.*,')
              ? [calendarRow]
              : text.includes('lagebild_section')
                ? [{ payload: null }]
                : [],
          }
        },
      }
    },
  }
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: pool as any }) })
  return { db, service: new LagebildService(db) }
}
beforeEach(() => mocks.judge.mockReset())
describe('unresolved calendar titles receive a stored context judgment', () => {
  it('uses schedule/body/location/status to recover a real conflict participant instead of omitting it', async () => {
    mocks.judge
      .mockResolvedValueOnce({ kind: 'calendar', meaning: 'unknown', fingerprint: 'title' })
      .mockResolvedValueOnce({ kind: 'calendar', meaning: 'appointment', fingerprint: 'context' })
    const f = fixture()
    try {
      const result = await (f.service as any).calendar(
        scope,
        '2026-10-24',
        'Europe/Vienna',
        new Date('2026-10-24T22:00:00Z')
      )
      expect(allItems(result)[0].hint_meaning).toBe('appointment')
      result.items.push({...allItems(result)[0],ref:'calendar_event:second',source_refs:['calendar_event:second'],title:'Besprechung'})
      expect(allItems(buildHints(result,collapseTests([]))).filter(item=>item.type==='overlap')).toHaveLength(1)
      expect(mocks.judge).toHaveBeenNthCalledWith(
        2,
        scope,
        expect.objectContaining({
          kind: 'calendar_context',
          title: 'Notar',
          context: expect.objectContaining({
            scheduled: true,
            status: 'confirmed',
            duration_minutes: 60,
            description: 'Beurkundung des Vertrags',
            location: 'Notariat',
          }),
        })
      )
      expect(allItems(result)[0]).not.toHaveProperty('meaning_context')
    } finally {
      await f.db.destroy()
    }
  })
  it('supplies owner calendar context to the existing first judgment and shows the owner name', async () => {
    const description = 'Fortbildung, nur zur Info.\nOriginaltext des Eigners.'
    const providerRow = { ...row, calendar_owner_settings: { display_name: 'Kurs (irrelevant)', description } }
    mocks.judge.mockResolvedValue({ kind: 'calendar', meaning: 'appointment', fingerprint: 'owner-context' })
    const f = fixture(providerRow)
    try {
      const result = await (f.service as any).calendar(scope, '2026-10-24', 'Europe/Vienna', new Date('2026-10-24T22:00:00Z'))
      expect(allItems(result)[0].calendar_name).toBe('Kurs (irrelevant)')
      expect(mocks.judge).toHaveBeenCalledOnce()
      expect(mocks.judge.mock.calls[0]?.[1]).toMatchObject({ kind: 'calendar', title: 'Notar', context: {
        calendar_name: 'Kurs (irrelevant)', calendar_description: description,
        calendar_context: 'Calendar description written by the owner: ' + description,
      } })
      expect(providerRow.calendar_name).toBe('Persönlich')
    } finally { await f.db.destroy() }
  })

  it('keeps the original first-judgment input for calendars without owner overrides', async () => {
    mocks.judge.mockResolvedValue({ kind: 'calendar', meaning: 'appointment', fingerprint: 'default-context' })
    const f = fixture({ ...row, calendar_owner_settings: {} })
    try {
      await (f.service as any).calendar(scope, '2026-10-24', 'Europe/Vienna', new Date('2026-10-24T22:00:00Z'))
      expect(mocks.judge).toHaveBeenCalledOnce()
      expect(mocks.judge.mock.calls[0]?.[1]).toEqual({ kind: 'calendar', title: 'Notar' })
    } finally { await f.db.destroy() }
  })

  it('keeps the source entry and explicitly names any still unresolved meaning', async () => {
    mocks.judge.mockResolvedValue({ kind: 'calendar', meaning: 'unknown', fingerprint: 'unknown' })
    const f = fixture()
    try {
      const result = await (f.service as any).calendar(
        scope,
        '2026-10-24',
        'Europe/Vienna',
        new Date('2026-10-24T22:00:00Z')
      )
      expect(allItems(result)[0].title).toBe('Notar')
      expect(result.limitations.join(' ')).toContain('Terminbedeutung noch zu beurteilen: Notar')
    } finally {
      await f.db.destroy()
    }
  })
})
