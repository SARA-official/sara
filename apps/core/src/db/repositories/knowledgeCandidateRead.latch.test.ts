import { describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'

const views = vi.hoisted(() => ({ current: undefined as Record<string, unknown> | undefined }))
vi.mock('../../services/read-adapters/KnowledgeReadProjection', () => ({
  readReadyKnowledgeEpoch: async () => views.current,
  knowledgePostingDigest: (digest: string, channel: string, value: string) => [digest, channel, value.length].join(':'),
  readKnowledgeSymbol: () => '',
}))

import { readRankedKnowledgePage, readKnowledgeRemainders, reportKnowledgeEpochMismatch } from './knowledgeCandidateRead'
import type { KnowledgeReadScope } from '../../services/read-adapters/KnowledgeReadProjection'

// Every statement answers one complete order row. The bindings query then has
// no row in the window, which is exactly a KNOWLEDGE_ORDER_INCOMPLETE mismatch.
const counts = { primary: 3, other: 0, inactive: 0, searched: 3, withoutVector: 0 }
const epochsRead: unknown[] = []
const db = new Kysely<never>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createIntrospector: kysely => new PostgresIntrospector(kysely),
  createQueryCompiler: () => new PostgresQueryCompiler(),
  createDriver: () => ({
    init: async () => {},
    acquireConnection: async () => ({
      executeQuery: async (query: { parameters: readonly unknown[] }) => {
        epochsRead.push(...query.parameters.filter(value => typeof value === 'string' && value.startsWith('epoch-')))
        return { rows: [{ counts, mode: 'auto' }] }
      },
      streamQuery: async function* () { /* unused */ },
    }),
    beginTransaction: async () => {}, commitTransaction: async () => {}, rollbackTransaction: async () => {},
    releaseConnection: async () => {}, destroy: async () => {},
  }),
} })
const trx = db as never

function view(epoch: string, tracked: string) {
  return { epoch, digest: 'scope', tracked_revision: tracked, source_revision: '7', policy_revision: '1', format_version: 1,
    next_boundary: null, tenant_role: 'owner', changed_ids: [], built_at: '', content_revision: '0' }
}
function hookScope(): KnowledgeReadScope {
  return { tenantId: 't', userId: 'u', mode: 'hook', role: 'planner', sourceState: 'active',
    model: { provider: 'p', model: 'm', dimensions: 0 } }
}
const selectors = { question: 'door' }

describe('1.119 epoch-scoped mismatch latch', () => {
  it('blocks only the mismatching epoch state; a later ready epoch is read again', async () => {
    views.current = view('epoch-1', '10')
    const first = hookScope()
    await expect(readRankedKnowledgePage(trx, first, selectors, undefined, { size: 1 }))
      .rejects.toThrow('KNOWLEDGE_ORDER_INCOMPLETE')
    expect(reportKnowledgeEpochMismatch(first)).toBe('epoch-1')

    // The same epoch at the same tracked revision is never read again, for any read of that epoch.
    epochsRead.length = 0
    await expect(readRankedKnowledgePage(trx, hookScope(), selectors, undefined, { size: 0 }))
      .rejects.toThrow('KNOWLEDGE_EPOCH_MISMATCH')
    await expect(readKnowledgeRemainders(trx, hookScope(), selectors,
      { epoch: 'epoch-1', digest: 'scope:request:0', branch: 'hook', group: 'primary', after: 0 }))
      .rejects.toThrow('KNOWLEDGE_POSITION_STALE')
    expect(epochsRead).toEqual([])

    // A later ready epoch is read.
    views.current = view('epoch-2', '10')
    const page = await readRankedKnowledgePage(trx, hookScope(), selectors, undefined, { size: 0 })
    expect(page.position.epoch).toBe('epoch-2')
    expect(epochsRead).toContain('epoch-2')

    // The same epoch after it tracked a newer revision is read too.
    views.current = view('epoch-1', '11')
    const tracked = await readRankedKnowledgePage(trx, hookScope(), selectors, undefined, { size: 0 })
    expect(tracked.position.epoch).toBe('epoch-1')
  })

  it('reports nothing for a scope that never bound an epoch', () => {
    expect(reportKnowledgeEpochMismatch(hookScope())).toBeUndefined()
  })
})
