import { describe, expect, it, vi } from 'vitest'

import {
  C0TransactionalPromotionPublisher,
  c0ClosureLockKey,
} from './C0TransactionalPromotionPublisher'

const request = {
  tenantId: 'tenant-1',
  idempotencyKey: 'closure-1',
  mode: 'shadow' as const,
  observations: [],
}

describe('C0TransactionalPromotionPublisher', () => {
  it('acquires one transaction-scoped lock and returns the canonical runner result', async () => {
    const transaction = { id: 'transaction-1' }
    const db = {
      transaction: () => ({ execute: (callback: any) => callback(transaction) }),
    }
    const acquireLock = vi.fn(async () => undefined)
    const successfulResult = {
      scorecard: { passed: true },
      capability_scorecards: [{ capability_id: 'opportunity.research', status: 'passed' }],
    }
    const run = vi.fn(async () => successfulResult)
    const publisher = new C0TransactionalPromotionPublisher(db as any, {
      acquireLock: acquireLock as any,
      createRunner: () => ({ run }) as any,
    })

    const result = await publisher.run(request)

    expect(acquireLock).toHaveBeenCalledWith(transaction, c0ClosureLockKey('tenant-1', 'closure-1'))
    expect(c0ClosureLockKey('tenant-1', 'closure-1')).toMatch(/^[a-f0-9]{64}$/)
    expect(run).toHaveBeenCalledWith(request)
    expect(result).toEqual(successfulResult)
  })

  it('propagates a publication failure through the transaction boundary', async () => {
    const durable: string[] = []
    const db = {
      transaction: () => ({
        execute: async (callback: any) => {
          const staged: string[] = []
          const result = await callback({ staged })
          durable.push(...staged)
          return result
        },
      }),
    }
    const publisher = new C0TransactionalPromotionPublisher(db as any, {
      acquireLock: async () => undefined,
      createRunner: (transaction: any) =>
        ({
          run: async () => {
            transaction.staged.push('eval-row')
            throw new Error('mid-publication failure')
          },
        }) as any,
    })

    await expect(publisher.run(request)).rejects.toThrow('mid-publication failure')
    expect(durable).toEqual([])
  })

  it('rolls back staged publication when a capability scorecard is incomplete', async () => {
    const durable: string[] = []
    const db = {
      transaction: () => ({
        execute: async (callback: any) => {
          const staged: string[] = []
          const result = await callback({ staged })
          durable.push(...staged)
          return result
        },
      }),
    }
    const publisher = new C0TransactionalPromotionPublisher(db as any, {
      acquireLock: async () => undefined,
      createRunner: (transaction: any) =>
        ({
          run: async () => {
            transaction.staged.push('eval-row', 'scorecard-row')
            return {
              scorecard: { passed: true },
              capability_scorecards: [{ capability_id: 'case.research', status: 'incomplete' }],
            }
          },
        }) as any,
    })

    await expect(publisher.run(request)).rejects.toThrow(/every capability scorecard to pass/i)
    expect(durable).toEqual([])
  })
})
