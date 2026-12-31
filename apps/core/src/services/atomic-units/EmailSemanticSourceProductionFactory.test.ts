import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { PREPARATION_LANE_REGISTRY_HASH } from '../prepared-work/PreparationLaneRegistry'
import { createEmailSemanticSourceProductionAdapters } from './EmailSemanticSourceProductionFactory'

const repositoryConstructor = vi.hoisted(() => vi.fn())

vi.mock('../semantic-memory/sources/KyselyEmailSemanticSourceRegistrationRepository', () => ({
  KyselyEmailSemanticSourceRegistrationRepository: class {
    constructor(db: Kysely<Database>, claimFenceIdentity: { readonly laneRegistryHash: string }) {
      repositoryConstructor(db, claimFenceIdentity)
    }
  },
}))

describe('EmailSemanticSourceProductionFactory', () => {
  it('constructs exactly the three registered email adapters without reading the database', () => {
    const db = new Proxy(
      {},
      {
        get(_target, property) {
          throw new Error(`Factory construction must not read the database: ${String(property)}`)
        },
      }
    ) as Kysely<Database>

    const adapters = createEmailSemanticSourceProductionAdapters(db)

    expect(repositoryConstructor).toHaveBeenCalledOnce()
    expect(repositoryConstructor.mock.calls[0]?.[0]).toBe(db)
    expect(repositoryConstructor.mock.calls[0]?.[1]).toEqual({
      laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH,
    })
    expect(adapters.map((adapter) => adapter.sourceFamily)).toEqual([
      'email_message',
      'email_thread',
      'email_attachment',
    ])
    expect(Object.isFrozen(adapters)).toBe(true)
    for (const adapter of adapters) {
      expect(adapter.admissionPolicyRevision).toMatch(/\S/)
      expect(adapter.admissionPolicyHash).toMatch(/^[a-f0-9]{64}$/)
      expect(adapter.backfillHorizonMs).toBeUndefined()
    }
  })
})
