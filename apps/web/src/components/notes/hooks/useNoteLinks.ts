import { useCallback, useEffect, useState } from 'react'

import { notesApi, type LinkableEntity, type NoteDetail } from '@/lib/api/notes'

export type LinkDraft = {
  entity_type: string
  link_type: 'mention' | 'related' | 'source' | 'attachment'
  search_text: string
  entity_id: string
}

export type LinkEntityCache = Record<string, { label: string; secondary: string | null }>

export const DEFAULT_LINK_DRAFT: LinkDraft = {
  entity_type: 'contact',
  link_type: 'related',
  search_text: '',
  entity_id: '',
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function useNoteLinks({
  selectedNoteId,
  selectedNote,
  onUpdated,
  onError,
  onDuplicate,
}: {
  selectedNoteId: string | null
  selectedNote?: NoteDetail | null
  onUpdated?: (updated: NoteDetail) => void
  onError?: (title: string, error: unknown) => void
  onDuplicate?: () => void
}) {
  const [linkDraft, setLinkDraft] = useState<LinkDraft>(DEFAULT_LINK_DRAFT)
  const [advancedLinkMode, setAdvancedLinkMode] = useState(false)
  const [linkSearching, setLinkSearching] = useState(false)
  const [linkResults, setLinkResults] = useState<LinkableEntity[]>([])
  const [showLinkResults, setShowLinkResults] = useState(false)
  const [addingLink, setAddingLink] = useState(false)
  const [linkCache, setLinkCache] = useState<LinkEntityCache>({})

  useEffect(() => {
    if (!selectedNoteId) return
    const query = linkDraft.search_text.trim()
    if (query.length < 1 || advancedLinkMode) {
      setLinkResults([])
      return
    }

    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        setLinkSearching(true)
        const response = await notesApi.searchEntities({
          q: query,
          entity_type: linkDraft.entity_type,
          limit: 8,
        })
        if (cancelled) return
        setLinkResults(response.items)
        setShowLinkResults(true)
        if (response.items.length > 0) {
          setLinkCache((prev) => {
            const next: LinkEntityCache = { ...prev }
            for (const item of response.items) {
              next[`${item.entity_type}:${item.entity_id}`] = {
                label: item.label,
                secondary: item.secondary || null,
              }
            }
            const keys = Object.keys(next)
            if (keys.length > 200) {
              for (const key of keys.slice(0, keys.length - 200)) delete next[key]
            }
            return next
          })
        }
      } catch {
        if (!cancelled) setLinkResults([])
      } finally {
        if (!cancelled) setLinkSearching(false)
      }
    }, 180)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [advancedLinkMode, linkDraft.entity_type, linkDraft.search_text, selectedNoteId])

  const selectLinkResult = useCallback((item: LinkableEntity) => {
    setLinkDraft((prev) => ({ ...prev, entity_id: item.entity_id, search_text: item.label }))
    setShowLinkResults(false)
    setLinkCache((prev) => ({
      ...prev,
      [`${item.entity_type}:${item.entity_id}`]: {
        label: item.label,
        secondary: item.secondary || null,
      },
    }))
  }, [])

  const addLink = useCallback(async () => {
    if (!selectedNoteId) return
    const entityId = linkDraft.entity_id.trim()
    if (!entityId) {
      onError?.('Select an entity', 'Use the search field to pick an entity before linking.')
      return
    }
    if (advancedLinkMode && !UUID_REGEX.test(entityId)) {
      onError?.('Invalid entity ID', 'Manual entity ID must be a valid UUID.')
      return
    }
    const duplicate = (selectedNote?.links || []).some(
      (link) =>
        link.entity_type === linkDraft.entity_type &&
        link.entity_id === entityId &&
        link.link_type === linkDraft.link_type
    )
    if (duplicate) {
      onDuplicate?.()
      return
    }
    setAddingLink(true)
    try {
      const updated = await notesApi.addLinks(selectedNoteId, [
        {
          entity_type: linkDraft.entity_type,
          entity_id: entityId,
          link_type: linkDraft.link_type,
        },
      ])
      onUpdated?.(updated)
      setLinkDraft((prev) => ({
        ...DEFAULT_LINK_DRAFT,
        entity_type: prev.entity_type,
        link_type: prev.link_type,
      }))
      setShowLinkResults(false)
      setAdvancedLinkMode(false)
    } catch (error) {
      onError?.('Failed to add link', error)
    } finally {
      setAddingLink(false)
    }
  }, [advancedLinkMode, linkDraft, onDuplicate, onError, onUpdated, selectedNote, selectedNoteId])

  const removeLink = useCallback(
    async (linkId: string) => {
      if (!selectedNoteId) return
      try {
        const updated = await notesApi.removeLink(selectedNoteId, linkId)
        onUpdated?.(updated)
      } catch (error) {
        onError?.('Failed to remove link', error)
      }
    },
    [onError, onUpdated, selectedNoteId]
  )

  return {
    linkDraft,
    setLinkDraft,
    advancedLinkMode,
    setAdvancedLinkMode,
    linkSearching,
    setLinkSearching,
    linkResults,
    setLinkResults,
    showLinkResults,
    setShowLinkResults,
    addingLink,
    setAddingLink,
    linkCache,
    setLinkCache,
    selectLinkResult,
    addLink,
    removeLink,
  }
}
