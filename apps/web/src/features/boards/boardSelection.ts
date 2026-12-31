import type { RowSelectionState } from '@tanstack/react-table'

/** Explicit selection state for a loaded board page.
 *
 * The selected ids are always the caller's exact object references. Page controls only add or
 * remove ids currently rendered; ids from another page remain untouched.
 */
export interface BoardSelectionLabels {
  readonly clearPage: string
  readonly selectPage: string
  readonly row: (objectRefId: string) => string
}

export interface BoardSelectionConfig {
  readonly labels: BoardSelectionLabels
  readonly onChange: (selectedIds: readonly string[]) => void
  readonly selectedIds: readonly string[]
}

export type BoardPageSelectionState = 'none' | 'partial' | 'all'

export function assertBoardObjectRefIds(objectRefIds: readonly string[]): void {
  const seen = new Set<string>()
  for (const objectRefId of objectRefIds) {
    if (objectRefId.length === 0) throw new Error('Board rows require a non-empty object_ref_id.')
    if (seen.has(objectRefId)) {
      throw new Error(`Board rows require unique object_ref_id values: ${objectRefId}.`)
    }
    seen.add(objectRefId)
  }
}

export function explicitIdsFromRowSelection(
  selectedIds: readonly string[],
  visibleObjectRefIds: readonly string[],
  rowSelection: RowSelectionState
): string[] {
  const nextIds = selectedIds.filter((id) => rowSelection[id] === true)
  for (const objectRefId of visibleObjectRefIds) {
    if (rowSelection[objectRefId] === true && !nextIds.includes(objectRefId)) {
      nextIds.push(objectRefId)
    }
  }
  return nextIds
}

export function getBoardPageSelectionState(
  selectedIds: readonly string[],
  visibleObjectRefIds: readonly string[]
): BoardPageSelectionState {
  if (visibleObjectRefIds.length === 0) return 'none'

  const selectedVisibleCount = visibleObjectRefIds.filter((id) => selectedIds.includes(id)).length
  if (selectedVisibleCount === 0) return 'none'
  if (selectedVisibleCount === visibleObjectRefIds.length) return 'all'
  return 'partial'
}
