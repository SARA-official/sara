/**
 * Selection, scoped to the loaded page — and saying so.
 *
 * 6B.3 allows two honest answers to selection across pages and forbids the third. Either the
 * surface supports it with a truthful count, or it scopes selection to the loaded page and says so.
 * This is the second answer, made structural rather than documented: `retainLoaded` drops every id
 * that is not on the page in front of the reader, so a selection cannot silently survive a page
 * change and be acted on later. `selectAllOnPage` selects the page, and the copy that goes with it
 * says "on this page" rather than "all".
 *
 * The alternative — an ambiguous "select all" that might mean 40 tasks or 4 000 — is a data-loss
 * hazard when the next click is Delete.
 */

/** The largest number of ids one bulk command accepts. The backend's own `bulkIdsSchema.max(200)`. */
export const TASK_BULK_MAX_IDS = 200

export interface TaskSelectionState {
  /** Ids in selection order. An array, not a set, so the order a reader built is preserved. */
  ids: readonly string[]
}

export const EMPTY_TASK_SELECTION: TaskSelectionState = { ids: [] }

export function isTaskSelected(selection: TaskSelectionState, taskId: string): boolean {
  return selection.ids.indexOf(taskId) >= 0
}

export function toggleTaskSelection(
  selection: TaskSelectionState,
  taskId: string
): TaskSelectionState {
  if (isTaskSelected(selection, taskId)) {
    return { ids: selection.ids.filter((id) => id !== taskId) }
  }
  return { ids: [...selection.ids, taskId] }
}

/** Selects every task on the loaded page, keeping the page's order. */
export function selectAllOnPage(loadedIds: readonly string[]): TaskSelectionState {
  return { ids: [...loadedIds] }
}

export function clearTaskSelection(): TaskSelectionState {
  return EMPTY_TASK_SELECTION
}

/**
 * Drops selected ids that are no longer on the loaded page.
 *
 * Called whenever the page changes — a new page, a new filter, a refetch that removed a task. It is
 * what makes "selection is the loaded page" a property of the state rather than a promise in a
 * comment.
 */
export function retainLoaded(
  selection: TaskSelectionState,
  loadedIds: readonly string[]
): TaskSelectionState {
  const retained = selection.ids.filter((id) => loadedIds.indexOf(id) >= 0)
  if (retained.length === selection.ids.length) return selection
  return { ids: retained }
}

/** Every page id is selected, and there is at least one. Drives the header checkbox. */
export function isWholePageSelected(
  selection: TaskSelectionState,
  loadedIds: readonly string[]
): boolean {
  if (loadedIds.length === 0) return false
  return loadedIds.every((id) => isTaskSelected(selection, id))
}

/** Some but not all — the header checkbox's indeterminate state. */
export function isPageSelectionPartial(
  selection: TaskSelectionState,
  loadedIds: readonly string[]
): boolean {
  if (selection.ids.length === 0) return false
  return !isWholePageSelected(selection, loadedIds)
}

/**
 * What a bulk command may be issued with.
 *
 * `empty` never becomes a request: an empty selection posting `{ids: []}` would earn a 400 the
 * reader did not cause. `tooMany` is the backend's 200-id ceiling stated before the round trip, so
 * the reader is told the limit rather than shown a rejection.
 */
export type TaskSelectionCommandCheck =
  | { ok: true; ids: string[] }
  | { ok: false; reason: 'empty' }
  | { ok: false; reason: 'tooMany'; limit: number; selected: number }

export function checkSelectionForCommand(selection: TaskSelectionState): TaskSelectionCommandCheck {
  if (selection.ids.length === 0) return { ok: false, reason: 'empty' }
  if (selection.ids.length > TASK_BULK_MAX_IDS) {
    return {
      ok: false,
      reason: 'tooMany',
      limit: TASK_BULK_MAX_IDS,
      selected: selection.ids.length,
    }
  }
  return { ok: true, ids: [...selection.ids] }
}
