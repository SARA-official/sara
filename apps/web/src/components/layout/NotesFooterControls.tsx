'use client'

import { PhoneFooterAction } from '@/design-system'
import { runNotesPhoneAction, useNotesPhoneUi } from '@/components/notes/notes-phone-ui-store'

export interface NotesFooterControlsLabels {
  /** Shown while the note is in markdown mode: switches to visual mode. */
  visualMode: string
  /** Shown while the note is in visual mode: switches to markdown mode. */
  markdownMode: string
  newNote: string
  edit: string
  search: string
  filter: string
  /** Accessible name of the filter cell while choices differ from the default. */
  filterActive: (count: number) => string
}

/**
 * What /notes puts into the app's phone footer (`AppFooter`, `pill`, like the chat's and the e-mail's).
 * On the list: search, new note (the disc), filter. On a note: editor mode, new note, edit. SARA is the footer's `lead`
 * (`ChatFooterLead`). Every control runs an action the notes workspace registered in the phone store.
 */
export function NotesFooterControls({ labels }: { labels: NotesFooterControlsLabels }) {
  const { hasNote, editorMode, creating, listOpen, drawer, filterCount } = useNotesPhoneUi()
  const inVisual = editorMode === 'visual'
  const create = (
    <PhoneFooterAction
      icon="action.create"
      emphasis="primary"
      label={labels.newNote}
      onClick={() => runNotesPhoneAction('create')}
      disabled={creating}
    />
  )
  if (listOpen) {
    return (
      <>
        <PhoneFooterAction
          icon="action.search"
          label={labels.search}
          onClick={() => runNotesPhoneAction('openSearch')}
          aria-haspopup="dialog"
          aria-expanded={drawer === 'search'}
        />
        {create}
        <PhoneFooterAction
          icon="action.filterList"
          label={filterCount > 0 ? labels.filterActive(filterCount) : labels.filter}
          badge={filterCount}
          onClick={() => runNotesPhoneAction('openFilter')}
          aria-haspopup="dialog"
          aria-expanded={drawer === 'filter'}
        />
      </>
    )
  }
  return (
    <>
      <PhoneFooterAction
        icon={inVisual ? 'editor.source' : 'editor.preview'}
        label={inVisual ? labels.markdownMode : labels.visualMode}
        onClick={() => runNotesPhoneAction('toggleMode')}
        disabled={!hasNote}
      />
      {create}
      <PhoneFooterAction
        icon="action.edit"
        label={labels.edit}
        onClick={() => runNotesPhoneAction('edit')}
        disabled={!hasNote}
      />
    </>
  )
}
