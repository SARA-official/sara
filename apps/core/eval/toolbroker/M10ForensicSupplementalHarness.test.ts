import { describe, expect, it } from 'vitest'

import { M10ForensicSupplementalHarness } from './M10ForensicSupplementalHarness'

describe('M10ForensicSupplementalHarness', () => {
  it('cleans its temporary tenant after a persistence failure', async () => {
    const deleted: string[] = []
    const db = {
      insertInto: () => ({
        values: () => ({ execute: async () => undefined }),
      }),
      transaction: () => ({
        execute: async () => {
          throw new Error('synthetic persistence failure')
        },
      }),
      deleteFrom: () => ({
        where: (_column: string, _operator: string, tenantId: string) => ({
          execute: async () => deleted.push(tenantId),
        }),
      }),
    }

    await expect(new M10ForensicSupplementalHarness(db as never).run()).rejects.toThrow(
      'synthetic persistence failure'
    )
    expect(deleted).toHaveLength(1)
  })
})
