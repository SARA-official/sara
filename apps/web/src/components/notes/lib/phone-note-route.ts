/**
 * On a phone the notes list is the page `/notes` and an open note is `/notes?note=<id>`. Both are history
 * entries of the same route, so the back gesture of the browser leads from a note to the list.
 */
const FROM_LIST = 'saraNoteFromList'

export function showPhoneNote(noteId: string): void {
  const params = new URLSearchParams(window.location.search)
  const url = `/notes?note=${encodeURIComponent(noteId)}`
  // Never hand the router's own history state back to it: it would then ignore the new address.
  const state = { [FROM_LIST]: Boolean(window.history.state?.[FROM_LIST]) }
  // From a note (or from `?create=1`) the entry is replaced, so that back still leads where it did.
  if (params.has('note') || params.has('create')) window.history.replaceState(state, '', url)
  else window.history.pushState({ [FROM_LIST]: true }, '', url)
}

export function showPhoneNoteList(): void {
  if (!new URLSearchParams(window.location.search).has('note')) return
  // Opened from the list: go back to it. Opened by a direct link: the note gives way to the list.
  if (window.history.state?.[FROM_LIST]) window.history.back()
  else window.history.replaceState(null, '', '/notes')
}
