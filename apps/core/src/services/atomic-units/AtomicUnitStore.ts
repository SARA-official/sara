import { AtomicUnitRepository } from '../../db/repositories/atomicUnitPersistence'
import type { AtomicUnitPersistenceAdapter, CurrentContextQuery } from './AtomicUnitStoreDomain'

export * from './AtomicUnitStoreDomain'
export { copyAtomicUnitLineage } from '../../db/repositories/atomicUnitPersistence'
export type { KyselyAtomicUnitRuntimeReaders } from '../../db/repositories/atomicUnitPersistence'

/** Preserve the established feature port while repository lists expose pages. */
export class KyselyAtomicUnitPersistenceAdapter
  extends AtomicUnitRepository
  implements AtomicUnitPersistenceAdapter
{
  async readCurrentContext(query: CurrentContextQuery) {
    const page = await this.readCurrentContextPage(query)
    return page.entries.flatMap((entry) => (entry.row ? [entry.row] : []))
  }

  async listDependentUnitIds(
    input: Parameters<AtomicUnitPersistenceAdapter['listDependentUnitIds']>[0]
  ) {
    const rows: string[] = []
    let after: string | null = null
    do {
      const page = await this.listDependentUnitIdsPage({
        ...input,
        after,
        limit: input.limit - rows.length,
      })
      rows.push(...page.rows)
      after = page.next
    } while (after && rows.length < input.limit)
    return rows
  }
}
