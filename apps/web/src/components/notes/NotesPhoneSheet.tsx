'use client'

import type { ReactNode, TouchEventHandler } from 'react'
import { useTranslations } from 'next-intl'

import { DrawerHeader, MobileDrawer } from '@/design-system'

type NotesPhoneSheetProps = {
  title: string
  closeLabel: string
  onClose: () => void
  /** A swipe down or to the left anywhere on the sheet closes it, not only on the handle. */
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  children: ReactNode
}

/** A phone sheet of the notes: the canonical drawer with its title and a close button in the head. */
export function NotesPhoneSheet({
  title,
  closeLabel,
  onClose,
  onTouchStart,
  onTouchEnd,
  children,
}: NotesPhoneSheetProps) {
  const tNav = useTranslations('navigation')
  return (
    <MobileDrawer
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={title}
      resizeLabel={tNav('chatFooter.resize')}
      pointLabels={{
        compact: tNav('chatFooter.sizeCompact'),
        half: tNav('chatFooter.sizeHalf'),
        full: tNav('chatFooter.sizeFull'),
      }}
      edgeToEdge
      header={
        <div onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
          <DrawerHeader title={title} closeLabel={closeLabel} onClose={onClose} />
        </div>
      }
    >
      <div
        data-sara-scroll
        className="nc-sheet-body"
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        {children}
      </div>
    </MobileDrawer>
  )
}
