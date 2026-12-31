'use client'

import { useTranslations } from 'next-intl'
import { useState, type ReactElement } from 'react'

import { DrawerHeader, MobileDrawer } from '@/design-system/patterns/MobileDrawer'
import { Popover, PopoverContent, PopoverTrigger } from '@/design-system/primitives/Popover'

import { ChatMenu, useChatMenuStep, type ChatMenuProps } from './ChatMenu'
import styles from './ChatMenu.module.css'

/** What a menu needs to know wherever it opens; the shells below own how it opens, steps and closes. */
export type ChatMenuShellProps = Omit<ChatMenuProps, 'step' | 'onStepChange' | 'onClose' | 'onBack'> & {
  /** "Actions for the conversation: name", the same words the button carries. */
  label: string
}

/** Desktop: a dropdown at its button, right-aligned with it. */
export function ChatMenuPopover({ label, trigger, ...menu }: ChatMenuShellProps & { trigger: ReactElement }) {
  const [open, setOpen] = useState(false)
  const { step, setStep, onEscapeKeyDown } = useChatMenuStep()
  return (
    <Popover
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (next) setStep('menu')
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={4}
        width="2xl"
        inset="compact"
        aria-label={label}
        onEscapeKeyDown={onEscapeKeyDown}
        // The menu takes the focus itself, and a name that became a field keeps it.
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          if (document.activeElement instanceof HTMLInputElement) event.preventDefault()
        }}
      >
        <ChatMenu {...menu} step={step} onStepChange={setStep} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/** Phone: a drawer from the bottom edge, as high as the menu. */
export function ChatMenuDrawer({ label, id, open, onOpenChange, ...menu }: ChatMenuShellProps & {
  id: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useTranslations('chat.menu')
  const points = useTranslations('navigation.chatFooter')
  const { step, setStep, onEscapeKeyDown } = useChatMenuStep()
  const change = (next: boolean) => {
    setStep('menu')
    onOpenChange(next)
  }
  return (
    <MobileDrawer
      open={open}
      onOpenChange={change}
      id={id}
      title={label}
      fit="content"
      edgeToEdge
      header={<DrawerHeader title={menu.chat.title || t('untitled')} closeLabel={t('close')} onClose={() => change(false)} />}
      resizeLabel={t('close')}
      pointLabels={{ compact: points('sizeCompact'), half: points('sizeHalf'), full: points('sizeFull') }}
      onEscapeKeyDown={onEscapeKeyDown}
    >
      <div className={styles.drawer}>
        <ChatMenu {...menu} step={step} onStepChange={setStep} onClose={() => change(false)} />
      </div>
    </MobileDrawer>
  )
}
