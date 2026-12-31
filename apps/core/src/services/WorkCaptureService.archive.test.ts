/** Archive is an owner-scoped location change, never a note/task/media disposition. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../ai-employees/canonical/promptContext', () => ({ loadCanonicalPromptContext: vi.fn(), renderCanonicalPromptContext: vi.fn() }))
vi.mock('../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class {} }))
vi.mock('../ai-runtime/profiles/RuntimeProfileResolver', () => ({ runtimeProfileResolver: {} }))
vi.mock('./providerEgress', () => ({ providerCompletionTimeoutMs: vi.fn() }))
vi.mock('../ai-employees/canonical/runtime/contextBudget', () => ({ estimateRuntimePromptTokens: vi.fn() }))
vi.mock('./DatabaseTenantContext', () => ({ runWithDatabaseTenantContext: vi.fn() }))
vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: { logMutation: vi.fn() } }))
vi.mock('./NoteService', () => ({ noteService: {} }))
vi.mock('./TaskService', () => ({ taskService: {} }))
vi.mock('./AssetService', () => ({ assetService: {} }))
vi.mock('./KnowledgeJobService', () => ({ getKnowledgeJobService: vi.fn() }))
vi.mock('./prepared-work/WorkCaptureJobCancellation', () => ({ cancelWorkCaptureAssetJobs: vi.fn() }))

import { WorkCaptureService } from './WorkCaptureService'
import { auditLogService } from './logging/AuditLogService'

const identity = { tenantId: 'tenant-a', ownerUserId: 'owner-a' }
const actor = { actorType: 'user' as const, actorId: 'owner-a', tenantId: 'tenant-a', traceId: 'b55', source: 'api' }

function fixture(overrides: Record<string, unknown> = {}) {
  let row: any = {
    id: 'capture-a', tenant_id: 'tenant-a', owner_user_id: 'owner-a',
    archived_at: null, state: 'in_box', deleted_at: null,
    triage_status: 'proposed', triage_result: { summary: 'unchanged' },
    raw_text: 'TEST B55 audio transcript', media_manifest: [{ slot_id: 'voice-a', kind: 'voice' }],
    updated_at: new Date('2026-10-25T12:00:00Z'), ...overrides,
  }
  const patches: any[] = []
  const predicates: any[] = []
  const query: any = {
    where: (...args: any[]) => { predicates.push(args); return query },
    set: (patch: any) => { patches.push(patch); return query },
    returningAll: () => query,
    executeTakeFirst: async () => {
      row = { ...row, ...patches[patches.length - 1] }
      return row
    },
  }
  const trx: any = { updateTable: vi.fn((table: string) => {
    expect(table).toBe('work_capture'); return query
  }) }
  const db: any = { transaction: () => ({ execute: (fn: any) => fn(trx) }) }
  const service: any = new WorkCaptureService(db)
  service.findById = vi.fn(async (_executor: unknown, scope: typeof identity, id: string, lock: boolean) => {
    expect(lock).toBe(true)
    return scope.tenantId === row.tenant_id && scope.ownerUserId === row.owner_user_id && id === row.id ? row : undefined
  })
  service.toCaptureDtos = vi.fn(async (_executor: unknown, _scope: unknown, rows: any[]) => rows)
  return { service, row: () => row, patches, predicates, trx }
}

beforeEach(() => vi.clearAllMocks())

describe('B55 capture archive', () => {
  it('changes only archived_at, preserving proposal, audio manifest and transcript; audits the change', async () => {
    const f = fixture()
    const before = structuredClone(f.row())
    const result = await f.service.setArchived(identity, 'capture-a', true, actor)
    expect(f.patches).toHaveLength(1)
    expect(Object.keys(f.patches[0])).toEqual(['archived_at'])
    expect(result).toEqual({ ...before, archived_at: expect.anything() })
    expect(f.predicates).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant-a'], ['owner_user_id', '=', 'owner-a'], ['deleted_at', 'is', null],
    ]))
    expect(auditLogService.logMutation).toHaveBeenCalledWith(f.trx, expect.objectContaining({ tenantId: 'tenant-a' }), expect.objectContaining({
      entityType: 'work_capture', entityId: 'capture-a', action: 'update',
      revisions: [expect.objectContaining({ before: { id: 'capture-a', archived_at: null } })],
    }))
  })

  it('restores only the archive flag and audits that reversible location change', async () => {
    const f = fixture({ archived_at: new Date() })
    await f.service.setArchived(identity, 'capture-a', false, actor)
    expect(f.patches).toEqual([{ archived_at: null }])
    expect(auditLogService.logMutation).toHaveBeenCalledOnce()
  })

  it.each([false, true])('repeated archive=%s is idempotent without another audit mutation', async (archived) => {
    const f = fixture({ archived_at: archived ? new Date() : null })
    await f.service.setArchived(identity, 'capture-a', archived, actor)
    expect(f.patches).toEqual([])
    expect(auditLogService.logMutation).not.toHaveBeenCalled()
  })

  it.each([{ deleted_at: new Date(), purge_at: new Date() }, { state: 'kept_note' }, { triage_status: 'processing' }])('refuses incompatible state %j before a mutation', async (overrides) => {
    const f = fixture(overrides)
    await expect(f.service.setArchived(identity, 'capture-a', true, actor)).rejects.toThrow()
    expect(f.patches).toEqual([])
  })

  it.each([{ tenantId: 'tenant-b', ownerUserId: 'owner-a' }, { tenantId: 'tenant-a', ownerUserId: 'owner-b' }])('never archives another scope %j', async (scope) => {
    const f = fixture()
    await expect(f.service.setArchived(scope, 'capture-a', true, { ...actor, tenantId: scope.tenantId, actorId: scope.ownerUserId })).rejects.toThrow('Capture')
    expect(f.patches).toEqual([])
  })

  it('refuses an impersonated actor before opening the transaction', async () => {
    const f = fixture()
    await expect(f.service.setArchived(identity, 'capture-a', true, { ...actor, actorId: 'someone-else' })).rejects.toThrow()
    expect(f.service.findById).not.toHaveBeenCalled()
  })
})
