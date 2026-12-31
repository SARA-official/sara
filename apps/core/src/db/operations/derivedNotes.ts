// Own candidate selection and exclusion for already scoped Atomic Unit pages.
// Reuse the caller's DB scope. Source semantics live in atomicUnitDerivedSourceVisibility.ts.
// A surviving row still needs ordinary authorization, evidence and version checks.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readWithheldDerivedChatNoteIds } from '../repositories/atomicUnitDerivedSourceVisibility'

type Candidate = Readonly<Record<string, unknown>>
type Page = {
  readonly tenantId: string
  readonly candidates: Iterable<Candidate>
  readonly selectedIds?: ReadonlySet<string>
}

/** Never share an exclusion across snapshots, pages or actors. No fallback on read failure. */
export function readDerivedNoteExclusions(db: Kysely<Database>, page: Page): Promise<ReadonlySet<string>> {
  const ids: string[] = []
  for (const row of page.candidates) {
    if (row.label_key !== 'sara.chat_note') continue
    const id = String(row.id)
    if (!page.selectedIds || page.selectedIds.has(id)) ids.push(id)
  }
  return readWithheldDerivedChatNoteIds(db, page.tenantId, ids)
}

/** The local candidate page belongs to its reader. Preserve its order and cursor semantics. */
export async function excludeWithheldNotes<T extends Candidate>(
  db: Kysely<Database>, tenantId: string, rows: T[], selectedIds?: ReadonlySet<string>,
): Promise<void> {
  const denied = await readDerivedNoteExclusions(db, { tenantId, candidates: rows, selectedIds })
  if (!denied.size) return
  let next = 0
  for (const row of rows) {
    if (!denied.has(String(row.id))) rows[next++] = row
  }
  rows.length = next
}
