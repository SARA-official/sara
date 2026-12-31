import { useCallback, useState } from 'react'

import type { NoteStatus } from '@/lib/api/notes'

export function useNoteDraft() {
  const [markdown, setMarkdown] = useState('')
  const [titleDraft, setTitleDraft] = useState('')
  const [titleManuallyEdited, setTitleManuallyEdited] = useState(false)
  const [statusDraft, setStatusDraft] = useState<NoteStatus>('active')
  const [pinnedDraft, setPinnedDraft] = useState(false)

  const resetDraft = useCallback(() => {
    setMarkdown('')
    setTitleDraft('')
    setTitleManuallyEdited(false)
    setStatusDraft('active')
    setPinnedDraft(false)
  }, [])

  return {
    markdown,
    setMarkdown,
    titleDraft,
    setTitleDraft,
    titleManuallyEdited,
    setTitleManuallyEdited,
    statusDraft,
    setStatusDraft,
    pinnedDraft,
    setPinnedDraft,
    resetDraft,
  }
}
