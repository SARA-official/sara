'use client'

import { useCallback, useEffect, useRef } from 'react'
import { useTranslations } from 'next-intl'
import { integrationError } from './integration-request-error'
import { ToastAction, useToast } from '@/design-system'
import { restoreManagedConnection, type ConnectionDeletionResult } from '@/lib/api/connectors'

// The editor and catalog share one last-delete shortcut; the ordinary restore API owns the change.
let pendingUndo: (() => Promise<void>) | null = null

export function useConnectionTrash(onChange: () => Promise<void>) {
  const t = useTranslations('settings.connectorCatalog')
  const errors = useTranslations('settings.integrationErrors')
  const { toast } = useToast()
  const ownUndo = useRef<(() => Promise<void>) | null>(null)
  useEffect(() => {
    const clear = () => {
      pendingUndo = null
    }
    const keydown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) {
        clear()
        return
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'z' &&
        pendingUndo
      ) {
        event.preventDefault()
        const restore = pendingUndo
        pendingUndo = null
        void restore()
      } else if (!['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) clear()
    }
    window.addEventListener('keydown', keydown)
    window.addEventListener('pointerdown', clear, true)
    return () => {
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('pointerdown', clear, true)
      if (pendingUndo === ownUndo.current) pendingUndo = null
    }
  }, [])

  return useCallback(
    (result: ConnectionDeletionResult) => {
      let restoring = false
      let restored = false
      const undo = async () => {
        if (restoring || restored) return
        restoring = true
        if (pendingUndo === undo) pendingUndo = null
        try {
          await restoreManagedConnection(result.connection.id, result.connection.config_revision)
          restored = true
          await onChange()
          toast({ title: t('restored'), description: t('restoreHint') })
        } catch (error) {
          toast({
            title: t('restoreFailed'),
            description: integrationError(errors, error),
            variant: 'destructive',
          })
        } finally {
          restoring = false
        }
      }
      ownUndo.current = undo
      pendingUndo = undo
      toast({
        title: t('trashed'),
        description: t('trashHint'),
        duration: 10000,
        action: (
          <ToastAction altText={t('undo')} onClick={() => void undo()}>
            {t('undo')}
          </ToastAction>
        ),
      })
    },
    [onChange, t, errors, toast]
  )
}
