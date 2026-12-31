import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  class MockTenantAccessError extends Error {
    constructor(message: string) {
      super(message)
      this.name = 'TenantAccessError'
    }
  }
  return {
    MockTenantAccessError,
    getById: vi.fn(),
    updateAsset: vi.fn(),
    resolveTenantContext: vi.fn(),
    resolveMailbox: vi.fn(),
  }
})

vi.mock('../../../../services/AssetService', () => ({
  assetService: {
    getById: state.getById,
    updateAsset: state.updateAsset,
  },
}))

vi.mock('../../../../services/TenantAccessService', () => ({
  TenantAccessError: state.MockTenantAccessError,
  tenantAccessService: { resolveTenantContext: state.resolveTenantContext },
}))

vi.mock('../../../../services/prepared-metadata/PreparedObjectReadService', () => ({
  resolvePreparedObjectMailboxAccess: state.resolveMailbox,
}))

import { executeCanonicalAgentDamFileTool } from './damFileTools'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const ASSET_ID = '44444444-4444-4444-8444-444444444444'
const FOLDER_A = '55555555-5555-4555-8555-555555555555'
const FOLDER_B = '66666666-6666-4666-8666-666666666666'
const FOLDER_C = '77777777-7777-4777-8777-777777777777'
const FOLDER_D = '88888888-8888-4888-8888-888888888888'
const FOLDER_E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const CONTACT_ID = '99999999-9999-4999-8999-999999999999'
const INITIATIVE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MAILBOX_ACCESS = {
  tenantId: TENANT_ID,
  mailboxOwnerUserId: USER_ID,
  hasActiveMailbox: true,
} as const

function asset(
  folderIds: string[] = [FOLDER_A, FOLDER_B, FOLDER_C],
  entityLinks: Array<{ entity_type: string; entity_id: string }> = [
    { entity_type: 'contact', entity_id: CONTACT_ID },
  ]
) {
  return {
    id: ASSET_ID,
    folders: folderIds.map((id) => ({ id })),
    entity_links: entityLinks,
  }
}

function dbWithTargets(targets: string[] = []) {
  const reads: Array<{ table: string; conditions: unknown[][] }> = []
  const db = {
    selectFrom(table: string) {
      const conditions: unknown[][] = []
      const row = {
        select: vi.fn(() => row),
        where: vi.fn((...condition: unknown[]) => {
          conditions.push(condition)
          return row
        }),
        executeTakeFirst: vi.fn(async () => {
          const id = conditions.find(([field]) => field === 'id')?.[2]
          const tenant = conditions.find(([field]) => field === 'tenant_id')?.[2]
          return targets.includes(`${table}:${tenant}:${id}`) ? { id } : undefined
        }),
      }
      reads.push({ table, conditions })
      return row
    },
  }
  return { db: db as unknown as CanonicalAgentExecutorContext['db'], reads }
}

function context(
  payload: Record<string, unknown>,
  db: CanonicalAgentExecutorContext['db'],
  overrides: Partial<CanonicalAgentExecutorInput> = {}
): CanonicalAgentExecutorContext {
  return {
    input: {
      tenantId: TENANT_ID,
      agentId: AGENT_ID,
      userId: USER_ID,
      toolName: 'document_place' as CanonicalAgentExecutorInput['toolName'],
      payload,
      runtime: { sessionId: 'session-1', runId: 'run-1', stepId: 'step-1' },
      ...overrides,
    },
    db,
    parsed: { data: payload },
  }
}

function parsedError(result: string) {
  return JSON.parse(result) as { error_code: string; message: string }
}

describe('executeCanonicalAgentDamFileTool', () => {
  beforeEach(() => {
    state.getById.mockReset().mockResolvedValue(asset())
    state.updateAsset.mockReset().mockResolvedValue({ id: ASSET_ID })
    state.resolveTenantContext
      .mockReset()
      .mockResolvedValue({ tenantId: TENANT_ID, tenantRole: 'user' })
    state.resolveMailbox.mockReset().mockResolvedValue(MAILBOX_ACCESS)
  })

  it('does not turn a human recipient attachment grant into a DAM tool write', async () => {
    state.getById.mockImplementation(async (_tenant, _asset, scope) => {
      if (scope?.allow_human_attachment_read === true) return asset()
      throw Object.assign(new Error('Asset not found'), { name: 'AssetNotFoundError' })
    })
    const { db, reads } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_D}`])
    const result = await executeCanonicalAgentDamFileTool(
      context({ action: 'place', asset_id: ASSET_ID, folder_id: FOLDER_D }, db)
    )
    expect(parsedError(result!).error_code).toBe('NOT_FOUND')
    expect(state.updateAsset).not.toHaveBeenCalled()
    expect(reads).toEqual([])
  })

  it('places an asset while retaining existing folders and entity links under server mailbox scope', async () => {
    const { db } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_D}`])
    const result = await executeCanonicalAgentDamFileTool(
      context({ action: 'place', asset_id: ASSET_ID, folder_id: FOLDER_D }, db)
    )

    expect(JSON.parse(result!)).toEqual({
      status: 'updated',
      action: 'place',
      asset_id: ASSET_ID,
      folder_id: FOLDER_D,
    })
    expect(state.resolveTenantContext).toHaveBeenCalledWith({
      userId: USER_ID,
      requestedTenantId: TENANT_ID,
    })
    expect(state.resolveMailbox).toHaveBeenCalledWith(db, {
      tenantId: TENANT_ID,
      userId: USER_ID,
      allowReadGrants: false,
    })
    expect(state.getById).toHaveBeenCalledWith(TENANT_ID, ASSET_ID, {
      mailbox_access: MAILBOX_ACCESS,
    })
    expect(state.updateAsset).toHaveBeenCalledWith({
      tenant_id: TENANT_ID,
      actor_id: USER_ID,
      asset_id: ASSET_ID,
      folder_ids: [FOLDER_A, FOLDER_B, FOLDER_C, FOLDER_D],
      entity_links: [{ entity_type: 'contact', entity_id: CONTACT_ID }],
      mailbox_access: MAILBOX_ACCESS,
    })
  })

  it.each(['place', 'move', 'link'] as const)(
    'refuses a mailbox grantee %s at the owner-only asset lookup before any target read or mutation',
    async (action) => {
      state.resolveMailbox.mockImplementation(async (_db, input) => ({
        ...MAILBOX_ACCESS,
        allowReadGrants: input.allowReadGrants,
      }))
      // A read-enabled scope would admit this owner's attachment; mutation scope must refuse it.
      state.getById.mockImplementation(async (_tenant, _asset, scope) => {
        if (scope.mailbox_access.allowReadGrants !== false) return asset()
        throw Object.assign(new Error('Asset not found'), { name: 'AssetNotFoundError' })
      })
      const { db, reads } = dbWithTargets([
        `asset_folders:${TENANT_ID}:${FOLDER_D}`,
        `contact:${TENANT_ID}:${CONTACT_ID}`,
      ])
      const result = await executeCanonicalAgentDamFileTool(
        context(
          {
            action,
            asset_id: ASSET_ID,
            folder_id: FOLDER_D,
            from_folder_id: FOLDER_A,
            entity_type: 'contact',
            entity_id: CONTACT_ID,
          },
          db
        )
      )
      expect(parsedError(result!).error_code).toBe('NOT_FOUND')
      expect(state.resolveMailbox).toHaveBeenCalledWith(db, {
        tenantId: TENANT_ID,
        userId: USER_ID,
        allowReadGrants: false,
      })
      expect(state.getById).toHaveBeenCalledWith(TENANT_ID, ASSET_ID, {
        mailbox_access: { ...MAILBOX_ACCESS, allowReadGrants: false },
      })
      expect(reads).toEqual([])
      expect(state.updateAsset).not.toHaveBeenCalled()
    }
  )

  it('moves only the selected folder membership and preserves unrelated folders and links', async () => {
    const { db } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_D}`])
    const result = await executeCanonicalAgentDamFileTool(
      context(
        {
          action: 'move',
          asset_id: ASSET_ID,
          from_folder_id: FOLDER_A,
          folder_id: FOLDER_D,
        },
        db
      )
    )

    expect(JSON.parse(result!)).toMatchObject({ status: 'updated', action: 'move' })
    expect(state.updateAsset).toHaveBeenCalledWith(
      expect.objectContaining({
        folder_ids: [FOLDER_B, FOLDER_C, FOLDER_D],
        entity_links: [{ entity_type: 'contact', entity_id: CONTACT_ID }],
      })
    )
  })

  it('treats a completed move retry as unchanged when the destination is already present', async () => {
    state.getById.mockResolvedValue(asset([FOLDER_B, FOLDER_C, FOLDER_D]))
    const { db } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_D}`])
    const result = await executeCanonicalAgentDamFileTool(
      context(
        {
          action: 'move',
          asset_id: ASSET_ID,
          from_folder_id: FOLDER_A,
          folder_id: FOLDER_D,
        },
        db
      )
    )

    expect(JSON.parse(result!)).toMatchObject({ status: 'unchanged', action: 'move' })
    expect(state.updateAsset).not.toHaveBeenCalled()
  })

  it('rejects a move when neither the source nor destination membership is present', async () => {
    const { db } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_E}`])
    const result = await executeCanonicalAgentDamFileTool(
      context(
        {
          action: 'move',
          asset_id: ASSET_ID,
          from_folder_id: FOLDER_D,
          folder_id: FOLDER_E,
        },
        db
      )
    )

    expect(parsedError(result!).message).toContain(
      'not currently in the folder selected to move from'
    )
    expect(state.updateAsset).not.toHaveBeenCalled()
  })

  it('links a same-tenant initiative without replacing existing memberships', async () => {
    const { db, reads } = dbWithTargets([`initiative:${TENANT_ID}:${INITIATIVE_ID}`])
    const result = await executeCanonicalAgentDamFileTool(
      context(
        {
          action: 'link',
          asset_id: ASSET_ID,
          entity_type: 'initiative',
          entity_id: INITIATIVE_ID,
        },
        db
      )
    )

    expect(JSON.parse(result!)).toEqual({
      status: 'updated',
      action: 'link',
      asset_id: ASSET_ID,
      entity_type: 'initiative',
      entity_id: INITIATIVE_ID,
    })
    expect(reads[0]?.conditions).toContainEqual(['tenant_id', '=', TENANT_ID])
    expect(state.updateAsset).toHaveBeenCalledWith(
      expect.objectContaining({
        folder_ids: [FOLDER_A, FOLDER_B, FOLDER_C],
        entity_links: [
          { entity_type: 'contact', entity_id: CONTACT_ID },
          { entity_type: 'initiative', entity_id: INITIATIVE_ID },
        ],
      })
    )
  })

  it('treats an already-present entity link as unchanged', async () => {
    const { db } = dbWithTargets([`contact:${TENANT_ID}:${CONTACT_ID}`])
    const result = await executeCanonicalAgentDamFileTool(
      context(
        {
          action: 'link',
          asset_id: ASSET_ID,
          entity_type: 'contact',
          entity_id: CONTACT_ID,
        },
        db
      )
    )

    expect(JSON.parse(result!)).toMatchObject({ status: 'unchanged', action: 'link' })
    expect(state.updateAsset).not.toHaveBeenCalled()
  })

  it.each([
    ['contact', CONTACT_ID],
    ['initiative', INITIATIVE_ID],
  ] as const)(
    'denies a %s target that is not in the active tenant',
    async (entityType, entityId) => {
      const { db, reads } = dbWithTargets([`${entityType}:${OTHER_TENANT_ID}:${entityId}`])
      const result = await executeCanonicalAgentDamFileTool(
        context(
          { action: 'link', asset_id: ASSET_ID, entity_type: entityType, entity_id: entityId },
          db
        )
      )

      expect(parsedError(result!).error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(parsedError(result!).message).toContain('unavailable in this workspace')
      expect(reads[0]?.conditions).toContainEqual(['tenant_id', '=', TENANT_ID])
      expect(state.updateAsset).not.toHaveBeenCalled()
    }
  )

  it('denies a folder outside the active tenant', async () => {
    const { db } = dbWithTargets([`asset_folders:${OTHER_TENANT_ID}:${FOLDER_D}`])
    const result = await executeCanonicalAgentDamFileTool(
      context({ action: 'place', asset_id: ASSET_ID, folder_id: FOLDER_D }, db)
    )

    expect(parsedError(result!).message).toContain('destination folder is unavailable')
    expect(state.updateAsset).not.toHaveBeenCalled()
  })

  it('denies an asset hidden by mailbox scope before attempting a write', async () => {
    state.getById.mockRejectedValue(
      Object.assign(new Error('hidden'), { name: 'AssetNotFoundError' })
    )
    const { db } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_D}`])
    const result = await executeCanonicalAgentDamFileTool(
      context({ action: 'place', asset_id: ASSET_ID, folder_id: FOLDER_D }, db)
    )

    expect(parsedError(result!).error_code).toBe('NOT_FOUND')
    expect(state.getById).toHaveBeenCalledWith(TENANT_ID, ASSET_ID, {
      mailbox_access: MAILBOX_ACCESS,
    })
    expect(state.updateAsset).not.toHaveBeenCalled()
  })

  it('denies an actor whose verified tenant differs from the server workspace', async () => {
    state.resolveTenantContext.mockResolvedValue({
      tenantId: OTHER_TENANT_ID,
      tenantRole: 'user',
    })
    const { db } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_D}`])
    const result = await executeCanonicalAgentDamFileTool(
      context({ action: 'place', asset_id: ASSET_ID, folder_id: FOLDER_D }, db)
    )

    expect(parsedError(result!).error_code).toBe('POLICY_DENIED')
    expect(state.getById).not.toHaveBeenCalled()
    expect(state.updateAsset).not.toHaveBeenCalled()
  })

  it('treats an already-present folder as an unchanged, idempotent placement', async () => {
    const { db } = dbWithTargets([`asset_folders:${TENANT_ID}:${FOLDER_A}`])
    const result = await executeCanonicalAgentDamFileTool(
      context({ action: 'place', asset_id: ASSET_ID, folder_id: FOLDER_A }, db)
    )

    expect(JSON.parse(result!)).toMatchObject({ status: 'unchanged', action: 'place' })
    expect(state.updateAsset).not.toHaveBeenCalled()
  })
})
