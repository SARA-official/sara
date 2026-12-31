import { lockProjectionHeads } from '../../db/repositories/atomicUnitProjectionSelection'
import { readProjectionSelectionPage } from '../../db/repositories/atomicUnitProjectionSelection'
import { type Transaction } from 'kysely'

import type { AtomicUnitProjectionRequest } from './AtomicUnitProjectionService'
import { parseProjectionSelection } from './AtomicUnitProjectionStoreRows'

export type AtomicUnitProjectionDatabase = Record<
  | 'atomic_unit_projection_writer_control'
  | 'atomic_unit_head'
  | 'atomic_unit'
  | 'atomic_unit_assessment'
  | 'atomic_unit_evidence'
  | 'atomic_unit_transition'
  | 'object_ref'
  | 'object_projection'
  | 'object_projection_unit'
  | 'object_projection_transition'
  | 'object_projection_head',
  Record<string, unknown>
>

export async function lockCurrentProjectionSelection(
  db: Transaction<AtomicUnitProjectionDatabase>,
  request: AtomicUnitProjectionRequest
) {
  const heads = await lockProjectionHeads(db, request)

  const units = await collectRepositoryPages(after => readProjectionSelectionPage(db, request, after))

  return parseProjectionSelection(heads.rows, units.rows)
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
