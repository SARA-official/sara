import { useSyncExternalStore } from 'react'

/**
 * Bridge between the phone footer (rendered by the app shell) and the notes workspace (which owns the
 * editor mode, the open note and the create / list actions). Same shape as the e-mail phone store:
 * module level state, `useSyncExternalStore` readers. The workspace publishes its state and registers
 * its existing actions; the footer only calls them.
 */
export type NotesPhoneEditorMode = 'visual' | 'text'

export interface NotesPhoneUiState {
  /** The notes workspace is mounted on a phone width and drives the footer. */
  active: boolean
  /** A note is open in the editor (false on the list page). */
  hasNote: boolean
  editorMode: NotesPhoneEditorMode
  /** The on-screen keyboard is open: the footer is not drawn then. */
  keyboardOpen: boolean
  /** A note is being created; the New cell is disabled meanwhile. */
  creating: boolean
  /** The list page is shown: search, new, filter in the footer. */
  listOpen: boolean
  /** The open drawer of the list page. */
  drawer: 'search' | 'filter' | null
  /** Choices of the filter drawer that differ from the default. */
  filterCount: number
}

export interface NotesPhoneActions {
  create: () => void
  toggleMode: () => void
  openSearch: () => void
  openFilter: () => void
  /** Starts editing the open note. */
  edit: () => void
}

const INACTIVE: NotesPhoneUiState = {
  active: false,
  hasNote: false,
  editorMode: 'text',
  keyboardOpen: false,
  creating: false,
  listOpen: false,
  drawer: null,
  filterCount: 0,
}

let state: NotesPhoneUiState = INACTIVE
let actions: NotesPhoneActions | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getState(): NotesPhoneUiState {
  return state
}

export function publishNotesPhoneUi(next: NotesPhoneUiState): void {
  if (
    next.active === state.active &&
    next.hasNote === state.hasNote &&
    next.editorMode === state.editorMode &&
    next.keyboardOpen === state.keyboardOpen &&
    next.creating === state.creating &&
    next.listOpen === state.listOpen &&
    next.drawer === state.drawer &&
    next.filterCount === state.filterCount
  ) {
    return
  }
  state = next
  for (const listener of [...listeners]) listener()
}

export function registerNotesPhoneActions(next: NotesPhoneActions | null): void {
  actions = next
}

export function resetNotesPhoneUi(): void {
  actions = null
  publishNotesPhoneUi(INACTIVE)
}

export function runNotesPhoneAction(name: keyof NotesPhoneActions): void {
  actions?.[name]()
}

export function useNotesPhoneUi(): NotesPhoneUiState {
  return useSyncExternalStore(subscribe, getState, getState)
}
