'use client'

import type { ReactNode, TouchEventHandler } from 'react'
import { useTranslations } from 'next-intl'

import { Button } from '@/design-system'

type NotesInspectorProps = {
  isMobileViewport: boolean
  editorFocused: boolean
  previewVisible: boolean
  showContext: boolean
  onToggleContext: () => void
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  children: ReactNode
}

export function NotesInspector({
  isMobileViewport,
  editorFocused,
  previewVisible,
  showContext,
  onToggleContext,
  onTouchStart,
  onTouchEnd,
  children,
}: NotesInspectorProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <aside
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      className="nc-inspector"
      data-phone={isMobileViewport || undefined}
      data-dimmed={editorFocused || undefined}
    >
      {!previewVisible && showContext && (
        <Button
          className="nc-inspector-collapse"
          variant="ghost"
          appearance="toolbar"
          iconOnly
          icon="action.toggleSidebar"
          onClick={onToggleContext}
          aria-label={showContext ? t('hideContext') : t('showContext')}
          title={showContext ? t('hideContext') : t('showContext')}
        />
      )}
      {children}
    </aside>
  )
}
