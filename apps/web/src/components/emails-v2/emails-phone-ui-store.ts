import { useSyncExternalStore } from 'react'

/**
 * Bridge between the phone footer (rendered by the app shell) and the e-mail route (which owns the
 * query, filter and sort state): which small drawer is open and how many filters are active. Same
 * shape as the composer host store: module level state, `useSyncExternalStore` readers.
 */
export type EmailsPhoneSheet = 'search' | 'filter' | null

export interface EmailsPhoneUiState {
  sheet: EmailsPhoneSheet
  activeFilterCount: number
}

let state: EmailsPhoneUiState = { sheet: null, activeFilterCount: 0 }
const listeners = new Set<() => void>()

function update(next: EmailsPhoneUiState): void {
  if (next.sheet === state.sheet && next.activeFilterCount === state.activeFilterCount) return
  state = next
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getState(): EmailsPhoneUiState {
  return state
}

/** Opens one drawer (which closes the other) or closes both with `null`. */
export function setEmailsPhoneSheet(sheet: EmailsPhoneSheet): void {
  update({ ...state, sheet })
}

/** The footer's Search and Filter cells: the drawer opens, or closes when it is the open one. */
export function toggleEmailsPhoneSheet(sheet: Exclude<EmailsPhoneSheet, null>): void {
  update({ ...state, sheet: state.sheet === sheet ? null : sheet })
}

export function publishEmailsActiveFilterCount(activeFilterCount: number): void {
  update({ ...state, activeFilterCount })
}

export function useEmailsPhoneUi(): EmailsPhoneUiState {
  return useSyncExternalStore(subscribe, getState, getState)
}
