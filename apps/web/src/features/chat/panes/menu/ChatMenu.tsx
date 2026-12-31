'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'

import type { IconName } from '@/design-system/icons'
import { SaraIcon } from '@/design-system/icons'
import { ActionRow, ActionRowList } from '@/design-system/patterns/ActionRow'
import { Button } from '@/design-system/primitives/Button'
import { Separator } from '@/design-system/primitives/Separator'
import {
  downloadChatMarkdown,
  duplicateChatThread,
  fetchChatTranscriptText,
} from '@/lib/api/chat-thread-menu'
import { chatConversationHref } from '@/lib/chat-navigation'
import { chatQueryKeys } from '@/lib/chat-queries'
import { copyLoadingTextToClipboard } from '@/lib/clipboard'
import { useToast } from '@/lib/toast'

import { ChatNotebook } from '../conversation/ChatNotebook'
import type { ChatList } from './chat-list'
import styles from './ChatMenu.module.css'
import { ChatMenuStatus, type ChatMenuStatusProps } from './ChatMenuStatus'
import { RenameField } from './RenameField'
import { chatOverviewQuery } from './overview-query'

/** The chat a menu speaks about, from the open conversation or from a row of the list. */
export interface ChatMenuSubject {
  /** Null for a new chat that Core does not know yet. */
  id: string | null
  /** Empty while it has no name of its own. */
  title: string
  /** Renaming, sharing, archiving and deleting are the owner's. */
  owned: boolean
  shared: boolean
  archived: boolean
  /** Nothing was said yet: there is nothing to copy. */
  empty: boolean
  /** A conversation of the workspace itself (SARA's own thread): it can be read, not organized or copied. */
  fixed?: boolean
}

export type ChatMenuStep = 'menu' | 'folder' | 'notes'

export interface ChatMenuProps {
  chat: ChatMenuSubject
  /** The list of chats, which owns every write to one. Null outside the chat surface. */
  list: ChatList | null
  configured?: ChatMenuStatusProps['configured']
  step: ChatMenuStep
  onStepChange: (step: ChatMenuStep) => void
  /** Turns the chat's name into a field where it stands. Called inside the tap, for the phone's keyboard. */
  onRename: () => void
  /** The menu has done its work. */
  onClose: () => void
  /** A copy was made and is about to open. */
  onOpenChat?: () => void
  /** Where the menu stands in the place of a list: its head names the chat and leads back there. */
  onBack?: () => void
}

type Act = 'rename' | 'pin' | 'folder' | 'copy' | 'unshare' | 'duplicate' | 'markdown' | 'notes' | 'archive' | 'restore' | 'delete'

interface Item {
  act: Act
  label: string
  icon: IconName
  run: () => void
  disabled?: boolean
  count?: number
}

/**
 * The one menu for a whole chat: what it holds, then what can be done with it. The header's button and the
 * "..." of a row, on the phone and on the desktop, all show this component; only the shell around it differs.
 */
export function ChatMenu({ chat, list, configured, step, onStepChange, onRename, onClose, onOpenChat, onBack }: ChatMenuProps) {
  const t = useTranslations('chat.menu')
  const words = useTranslations('navigation.context')
  const notebook = useTranslations('chat.notebook')
  const locale = useLocale()
  const router = useRouter()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const statusId = useId()
  const root = useRef<HTMLDivElement>(null)
  const before = useRef<ChatMenuStep>('menu')
  const { id } = chat

  const overview = useQuery({ ...chatOverviewQuery(id), enabled: id !== null, refetchOnMount: 'always' })
  const [naming, setNaming] = useState(false)

  // The arrow keys work from the first moment on, and back from a step the item that led there has the focus.
  useEffect(() => {
    if (step !== 'folder') setNaming(false)
    if (step === 'menu') {
      const item = root.current?.querySelector<HTMLElement>(`[data-act="${before.current}"]`)
      ;(item ?? root.current)?.focus({ preventScroll: true })
    }
    before.current = step
  }, [step])

  const said = (title: string) => { toast({ variant: 'success', title }) }
  const failed = (title: string) => () => { toast({ variant: 'destructive', title }) }
  const organize = (patch: Parameters<ChatList['organizeThread']>[1], done: string) => {
    onClose()
    if (id && list) list.organizeThread(id, patch).then(() => said(done), failed(t('error.change')))
  }
  const name = chat.title || t('untitled')

  if (step === 'folder' && list) {
    const filedIn = list.placements.find((entry) => entry.thread_id === id)?.folder_id ?? null
    const move = (folder: { id: string; name: string } | null) => {
      if (folder?.id === filedIn) onClose()
      else organize({ folder_id: folder?.id ?? null }, folder ? t('done.moved', { folder: folder.name }) : t('done.unfiled'))
    }
    const fileInNew = (folderName: string) => {
      onClose()
      if (!id) return
      list.createFolder(folderName)
        .then((folder) => list.organizeThread(id, { folder_id: folder.id }).then(() => folder))
        .then((folder) => said(t('done.moved', { folder: folder.name })), failed(t('error.change')))
    }
    const folders = list.folders.filter((folder) => folder.deleted_at === null).sort((a, b) => a.position - b.position)
    return (
      <Step title={words('rail.moveToFolder')} backLabel={t('back')} onBack={() => onStepChange('menu')}>
        {folders.map((folder) => (
          <ActionRow key={folder.id} density="compact" icon="entity.folder" label={folder.name}
            aria-current={folder.id === filedIn ? 'true' : undefined} onClick={() => move(folder)}
            trailing={folder.id === filedIn ? <SaraIcon name="action.approve" size="md" decorative /> : null} />
        ))}
        {naming ? (
          <div className={styles.naming}>
            <RenameField value="" label={words('rail.folderRenameLabel')} submitLabel={words('renameSubmit')}
              cancelLabel={words('renameCancel')} onSubmit={fileInNew} onCancel={() => setNaming(false)} />
          </div>
        ) : (
          // The phone only brings up its keyboard for a focus inside the tap itself.
          <ActionRow density="compact" icon="action.create" label={words('rail.folderCreate')}
            onClick={() => flushSync(() => setNaming(true))} />
        )}
        {filedIn ? <ActionRow density="compact" icon="action.close" label={words('rail.removeFromFolder')} onClick={() => move(null)} /> : null}
      </Step>
    )
  }
  if (step === 'notes') {
    return (
      <Step title={notebook('title')} backLabel={t('back')} onBack={() => onStepChange('menu')}>
        <ChatNotebook threadId={id} onChanged={() => { void overview.refetch() }} />
      </Step>
    )
  }

  const pinned = list?.pins.some((pin) => pin.thread_id === id) ?? false
  const unsaved = id === null
  const mine = list !== null && !chat.fixed && (chat.owned || unsaved)
  const organizable = list !== null && !chat.fixed && list.organizationSupported

  const rename: Item = {
    act: 'rename', label: words('rename'), icon: 'action.edit', disabled: unsaved,
    // The phone only brings up its keyboard for a focus inside the tap itself.
    run: () => flushSync(() => { onClose(); onRename() }),
  }
  const pin: Item = {
    act: 'pin', label: words(pinned ? 'rail.unpin' : 'rail.pin'), icon: 'action.pin', disabled: unsaved,
    run: () => organize({ pinned: !pinned }, t(pinned ? 'done.unpinned' : 'done.pinned')),
  }
  const folder: Item = { act: 'folder', label: t('folder'), icon: 'action.moveToFolder', disabled: unsaved, run: () => onStepChange('folder') }
  const copy: Item = {
    act: 'copy', label: t('copy'), icon: 'action.copy', disabled: unsaved || chat.empty,
    run: () => {
      copyLoadingTextToClipboard(fetchChatTranscriptText(id!, locale)).then(() => said(t('done.copied')), failed(t('error.copy')))
      onClose()
    },
  }
  const unshare: Item = {
    act: 'unshare', label: words('rail.unshare'), icon: 'action.share',
    run: () => { onClose(); void list?.onShareThread(id!, true) },
  }
  const duplicate: Item = {
    act: 'duplicate', label: t('duplicate'), icon: 'entity.thread', disabled: unsaved || chat.empty,
    run: () => {
      const place = window.location.href
      onClose()
      duplicateChatThread(id!, { title: t('copyTitle', { title: name }), idempotency_key: crypto.randomUUID() }).then((made) => {
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
        // A reader who has gone on to something else is not pulled back; the copy is in the list.
        const stayed = window.location.href === place
        if (stayed) {
          onOpenChat?.()
          router.push(chatConversationHref(made.id), { scroll: false })
        }
        said(t(stayed ? 'done.duplicated' : 'done.created'))
      }, failed(t('error.duplicate')))
    },
  }
  const markdown: Item = {
    act: 'markdown', label: t('markdown'), icon: 'action.download', disabled: unsaved || chat.empty,
    run: () => {
      onClose()
      downloadChatMarkdown(id!, locale).then((file) => said(t('done.downloaded', { file })), failed(t('error.download')))
    },
  }
  const notes: Item = {
    act: 'notes', label: notebook('title'), icon: 'entity.checklist',
    count: unsaved ? 0 : overview.data?.notebook_count, run: () => onStepChange('notes'),
  }
  const archive: Item = chat.archived
    ? { act: 'restore', label: words('restore'), icon: 'action.archive', run: () => { onClose(); list?.rowActions.onRestore(id!) } }
    : { act: 'archive', label: words('archive'), icon: 'action.archive', disabled: unsaved, run: () => { onClose(); list?.onRemoveThread(id!, 'archived', name) } }
  const remove: Item = {
    act: 'delete', label: words('delete'), icon: 'action.delete', disabled: unsaved,
    run: () => { onClose(); list?.onRemoveThread(id!, 'deleted', name) },
  }

  const frequent = [...(mine ? [rename] : []), ...(organizable ? [pin, folder] : []), copy]
  // A single tile would be a bar across the menu: then it is a row like the others.
  const tiles = frequent.length > 1 ? frequent : []
  const rows = [
    ...(tiles.length ? [] : frequent), ...(mine && chat.shared ? [unshare] : []), ...(chat.fixed ? [] : [duplicate]), markdown, notes,
  ]
  const row = (item: Item) => (
    <ActionRow key={item.act} density="compact" data-act={item.act} icon={item.icon} label={item.label} disabled={item.disabled}
      tone={item.act === 'delete' ? 'danger' : 'default'} trailing={item.count} onClick={item.run} />
  )

  return (
    <>
      {onBack ? <Head title={name} backLabel={t('backToList')} onBack={onBack} /> : null}
      <div ref={root} className={styles.menu} tabIndex={-1} aria-describedby={statusId} onKeyDown={moveFocus} data-chat-menu="">
        <ChatMenuStatus id={statusId} overview={overview.data} empty={chat.empty} configured={configured}
          state={unsaved ? 'new' : overview.data ? 'ready' : overview.isError ? 'failed' : 'loading'}
          onRetry={() => { void overview.refetch() }} />
        <Line />
        {tiles.length ? (
          <div className={styles.tiles} role="group" aria-label={t('frequent')}>
            {tiles.map((item) => (
              <Button key={item.act} variant="ghost" layout="tile" leadingIcon={item.icon} data-act={item.act}
                disabled={item.disabled} disabledLook="dimmed" onClick={item.run}>{item.label}</Button>
            ))}
          </div>
        ) : null}
        <ActionRowList divider="none">{rows.map(row)}</ActionRowList>
        {mine ? (
          <>
            <Line />
            <ActionRowList divider="none">{[archive, remove].map(row)}</ActionRowList>
          </>
        ) : null}
      </div>
    </>
  )
}

const Line = () => <div className={styles.line}><Separator /></div>

function Head({ title, backLabel, onBack }: { title: string; backLabel: string; onBack: () => void }) {
  return (
    <header className={styles.head}>
      <Button variant="ghost" size="md" iconOnly icon="navigation.back" aria-label={backLabel} onClick={onBack} />
      <h2 className={styles.title} tabIndex={-1} data-chat-menu-title="">{title}</h2>
    </header>
  )
}

function Step({ title, backLabel, onBack, children }: { title: string; backLabel: string; onBack: () => void; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[data-chat-menu-title]')?.focus({ preventScroll: true })
  }, [])
  return (
    <div ref={root}>
      <Head title={title} backLabel={backLabel} onBack={onBack} />
      <div className={styles.step}>{children}</div>
    </div>
  )
}

/** Escape in a step goes one step back, like its arrow; the shell around the menu closes on it otherwise. */
export function useChatMenuStep() {
  const [step, setStep] = useState<ChatMenuStep>('menu')
  const onEscapeKeyDown = (event: { preventDefault: () => void }) => {
    if (step === 'menu') return
    event.preventDefault()
    setStep('menu')
  }
  return { step, setStep, onEscapeKeyDown }
}

const MOVES: Record<string, 'down' | 'up' | 'before' | 'after' | 'first' | 'last' | undefined> = {
  ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'before', ArrowRight: 'after', Home: 'first', End: 'last',
}

/** Arrow keys go by what the reader sees: up and down between the lines, left and right within one. */
function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if ((event.target as HTMLElement).closest('[data-table-scroll-container]')) return
  const move = MOVES[event.key]
  if (!move) return
  event.preventDefault()
  const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  const at = all.indexOf(document.activeElement as HTMLButtonElement)
  const first = all[0]
  const last = all[all.length - 1]
  if (move === 'first' || move === 'last' || at < 0) {
    ;(move === 'last' || move === 'up' ? last : first)?.focus()
    return
  }
  const box = (button: HTMLElement) => button.getBoundingClientRect()
  const here = box(all[at])
  if (move === 'before' || move === 'after') {
    const next = all[at + (move === 'after' ? 1 : -1)]
    if (next && Math.abs(box(next).top - here.top) < 2) next.focus()
    return
  }
  const down = move === 'down'
  const beyond = all.filter((button) => (down ? box(button).top >= here.bottom - 2 : box(button).bottom <= here.top + 2))
  const line = down ? Math.min(...beyond.map((button) => box(button).top)) : Math.max(...beyond.map((button) => box(button).top))
  const next = beyond
    .filter((button) => Math.abs(box(button).top - line) < 2)
    .sort((a, b) => Math.abs(box(a).left - here.left) - Math.abs(box(b).left - here.left))[0]
  ;(next ?? (down ? first : last))?.focus()
}
