import { useEffect, useMemo, useRef, useState } from 'react'

export type NotesSectionState = {
  links: boolean
  versions: boolean
  metadata: boolean
}

const DEFAULT_SECTIONS: NotesSectionState = {
  links: true,
  versions: false,
  metadata: false,
}

export function useNotesPreferences(userId?: string) {
  const contextStorageKey = useMemo(() => `sara.notes.context.${userId || 'anon'}`, [userId])
  const sectionsStorageKey = useMemo(() => `sara.notes.sections.${userId || 'anon'}`, [userId])
  const foldersStorageKey = useMemo(() => `sara.notes.folders.${userId || 'anon'}`, [userId])
  const [showContext, setShowContext] = useState(true)
  const [sections, setSections] = useState<NotesSectionState>(DEFAULT_SECTIONS)
  const [foldersOpen, setFoldersOpen] = useState(false)
  const contextLoadedRef = useRef(false)
  const sectionsLoadedRef = useRef(false)
  const foldersLoadedRef = useRef(false)

  useEffect(() => {
    if (contextLoadedRef.current) return
    contextLoadedRef.current = true
    const raw = localStorage.getItem(contextStorageKey)
    if (raw === '1') setShowContext(true)
    else if (raw === '0') setShowContext(false)
  }, [contextStorageKey])

  useEffect(() => {
    if (!contextLoadedRef.current) return
    localStorage.setItem(contextStorageKey, showContext ? '1' : '0')
  }, [contextStorageKey, showContext])

  useEffect(() => {
    if (sectionsLoadedRef.current) return
    sectionsLoadedRef.current = true
    const raw = localStorage.getItem(sectionsStorageKey)
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as Partial<NotesSectionState>
      setSections((prev) => ({
        links: typeof parsed.links === 'boolean' ? parsed.links : prev.links,
        versions: typeof parsed.versions === 'boolean' ? parsed.versions : prev.versions,
        metadata: typeof parsed.metadata === 'boolean' ? parsed.metadata : prev.metadata,
      }))
    } catch {
      // Ignore malformed local preference payload.
    }
  }, [sectionsStorageKey])

  useEffect(() => {
    if (!sectionsLoadedRef.current) return
    localStorage.setItem(sectionsStorageKey, JSON.stringify(sections))
  }, [sections, sectionsStorageKey])

  useEffect(() => {
    if (foldersLoadedRef.current) return
    foldersLoadedRef.current = true
    const raw = localStorage.getItem(foldersStorageKey)
    setFoldersOpen(raw === '1')
  }, [foldersStorageKey])

  useEffect(() => {
    if (!foldersLoadedRef.current) return
    localStorage.setItem(foldersStorageKey, foldersOpen ? '1' : '0')
  }, [foldersOpen, foldersStorageKey])

  return {
    showContext,
    setShowContext,
    sections,
    setSections,
    foldersOpen,
    setFoldersOpen,
  }
}
