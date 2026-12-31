import { describe, expect, it, vi } from 'vitest'

// That only the user himself opens it is proven in tests/work/guests.integration.spec.ts.
vi.mock('../services/GuestAccessService', () => ({ guestAccessService: { assertOwnDecision: async () => undefined } }))

import {
  UconnectorWriteAuthorizationService,
  type UconnectorWriteAuthorizationStore,
} from './UconnectorWriteAuthorizationService'

function store(state: { enabled: boolean; revision: number; verified: boolean; authMode?: string }) {
  const current = { ...state }
  const result: UconnectorWriteAuthorizationStore & { current: typeof current } = {
    current,
    getState: vi.fn(async () => ({ ...current })),
    compareAndSet: vi.fn(async (input) => {
      if (current.revision !== input.expectedRevision) return null
      if (current.enabled === input.enabled) return current.revision
      current.enabled = input.enabled
      current.revision += 1
      return current.revision
    }),
  }
  return result
}

const input = {
  context: {
    tenant_id: '11111111-1111-4111-8111-111111111111',
    principal: {
      kind: 'human' as const,
      id: '22222222-2222-4222-8222-222222222222',
      on_behalf_of_user_id: null,
    },
    hat_id: null,
    trace_id: 'test-trace',
    server_run_lineage_id: null,
  },
  tenantId: '11111111-1111-4111-8111-111111111111',
  actorId: '22222222-2222-4222-8222-222222222222',
  connectionId: '33333333-3333-4333-8333-333333333333',
  enabled: true,
  expectedRevision: 3,
}

describe('UconnectorWriteAuthorizationService', () => {
  it.each([false, true])('rejects anonymous writes with 400 even when verified=%s', async (verified) => {
    const repository = store({ enabled: false, revision: 3, verified, authMode: 'none' })
    await expect(
      new UconnectorWriteAuthorizationService(repository).compareAndSet(input)
    ).rejects.toMatchObject({ code: 'CONNECTION_KEYLESS_WRITES_DISABLED', statusCode: 400 })
    expect(repository.compareAndSet).not.toHaveBeenCalled()
  })

  it('changes write authorization only at the exact verified revision', async () => {
    const repository = store({ enabled: false, revision: 3, verified: true })

    await expect(
      new UconnectorWriteAuthorizationService(repository).compareAndSet(input)
    ).resolves.toEqual({ changed: true, revision: 4 })
    expect(repository.current).toEqual({ enabled: true, revision: 4, verified: true })
  })

  it('rejects stale state without calling the mutating compare-and-set', async () => {
    const repository = store({ enabled: false, revision: 4, verified: true })

    await expect(
      new UconnectorWriteAuthorizationService(repository).compareAndSet(input)
    ).rejects.toMatchObject({ code: 'WRITE_AUTHORIZATION_REVISION_CONFLICT', statusCode: 409 })
    expect(repository.compareAndSet).not.toHaveBeenCalled()
    expect(repository.current).toEqual({ enabled: false, revision: 4, verified: true })
  })

  it('rejects a concurrent revision change inside the database CAS', async () => {
    const repository = store({ enabled: false, revision: 3, verified: true })
    vi.mocked(repository.compareAndSet).mockImplementationOnce(async () => {
      repository.current.revision = 4
      return null
    })

    await expect(
      new UconnectorWriteAuthorizationService(repository).compareAndSet(input)
    ).rejects.toMatchObject({ code: 'WRITE_AUTHORIZATION_REVISION_CONFLICT', statusCode: 409 })
    expect(repository.current.enabled).toBe(false)
  })

  it('authorizes an idempotent request through the repository before returning unchanged', async () => {
    const repository = store({ enabled: true, revision: 3, verified: false })

    await expect(
      new UconnectorWriteAuthorizationService(repository).compareAndSet(input)
    ).resolves.toEqual({ changed: false, revision: 3 })
    expect(repository.compareAndSet).toHaveBeenCalledOnce()
  })
})
