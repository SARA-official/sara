'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'

import { Button } from '@/design-system/primitives/Button'

import { TopBarSlot } from '../topbar/TopBarSlot'
import type { ChatMenuProps } from './ChatMenu'
import { ChatMenuDrawer, ChatMenuPopover } from './ChatMenuShell'
import { RenameField } from './RenameField'
import { chatOverviewQuery } from './overview-query'

const DRAWER_ID = 'chat-menu'

/**
 * The menu of the open conversation, in the shell's bar above it: a dropdown in the wide header, a
 * drawer from the phone bar. Renaming turns the title of that same bar into a field.
 */
export function ChatHeaderMenu({ chat, list, configured }: Pick<ChatMenuProps, 'chat' | 'list' | 'configured'>) {
  const t = useTranslations('chat.menu')
  const words = useTranslations('navigation.context')
  const [open, setOpen] = useState(false)
  const [renaming, setRenaming] = useState<'header' | 'bar' | null>(null)
  const headerButton = useRef<HTMLButtonElement>(null)
  const barButton = useRef<HTMLButtonElement>(null)
  const label = `${words('rowActions')}: ${chat.title || t('untitled')}`
  const menu = { label, chat, list, configured }
  const queryClient = useQueryClient()
  // The numbers are on their way before the menu opens.
  const fetchAhead = () => { if (chat.id) void queryClient.prefetchQuery(chatOverviewQuery(chat.id)) }

  // Another conversation is another title: its field and its menu do not stay open over this one.
  useEffect(() => {
    setRenaming(null)
    setOpen(false)
  }, [chat.id])

  const done = (next?: string) => {
    if (next && chat.id) list?.rowActions.onRename(chat.id, next)
    const button = renaming === 'header' ? headerButton : barButton
    setRenaming(null)
    requestAnimationFrame(() => button.current?.focus({ preventScroll: true }))
  }
  const field = (
    <RenameField value={chat.title} label={words('renameLabel')} submitLabel={words('renameSubmit')}
      cancelLabel={words('renameCancel')} onSubmit={done} onCancel={() => done()} />
  )
  const look = { variant: 'ghost', size: 'md', iconOnly: true, icon: 'action.more', 'aria-label': label, 'data-sara-bar-kind': 'menu', onPointerDown: fetchAhead } as const

  return (
    <>
      <TopBarSlot at="header-actions">
        <ChatMenuPopover {...menu} onRename={() => setRenaming('header')} trigger={<Button ref={headerButton} title={label} {...look} />} />
      </TopBarSlot>
      <TopBarSlot at="header-title">{renaming === 'header' ? field : null}</TopBarSlot>
      <TopBarSlot at="bar-actions">
        <Button ref={barButton} {...look} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? DRAWER_ID : undefined}
          onClick={() => setOpen(true)} />
      </TopBarSlot>
      <TopBarSlot at="bar-title">{renaming === 'bar' ? field : null}</TopBarSlot>
      <ChatMenuDrawer {...menu} id={DRAWER_ID} open={open} onOpenChange={setOpen} onRename={() => setRenaming('bar')} />
    </>
  )
}
