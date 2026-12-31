'use client'

/**
 * The project switcher (spec 12, prototype v7 rail header): the project tile, its name and a sub
 * line, chevrons. Opens a popover with a search field, the groups "Task projects" and "Record
 * boards", then All projects and New project. A project is a task board; a record board opens on
 * its own route. Used by the rail (desktop) and by the header (phone, where the rail is not shown).
 * On the phone the same choice is the canonical MobileSelectSheet (decided 2026-12-04: like the chat
 * history sheet, handle, list straight on the sheet, search at the bottom).
 */

import { useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  MobileSelectSheet,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SaraIcon,
  type MobileSelectSheetGroup,
} from '@/design-system'

import type { TasksFilterOption } from '../toolbar/contract'
import styles from './ProjectSwitcher.module.css'

export interface ProjectSwitcherProps {
  readonly activeId: string | null
  readonly activeName: string
  readonly subline: ReactNode
  readonly taskBoards: readonly TasksFilterOption[]
  readonly recordBoards: readonly TasksFilterOption[]
  readonly onPickTaskBoard: (id: string) => void
  readonly onPickRecordBoard: (id: string) => void
  readonly onCreateProject?: () => void
  /** The phone header variant: same trigger, no sub line, sits above the title. */
  readonly compact?: boolean
}

export function ProjectSwitcher({
  activeId,
  activeName,
  subline,
  taskBoards,
  recordBoards,
  onPickTaskBoard,
  onPickRecordBoard,
  onCreateProject,
  compact = false,
}: ProjectSwitcherProps) {
  const t = useTranslations('tasks')
  const navigation = useTranslations('navigation')
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')

  const close = () => {
    setOpen(false)
    setQuery('')
  }

  const option = (board: TasksFilterOption, pick: (id: string) => void) => (
    <CommandItem
      aria-current={board.id === activeId || undefined}
      key={board.id}
      keywords={[board.label]}
      onSelect={() => {
        close()
        pick(board.id)
      }}
      value={board.id}
    >
      <span className={styles.optionRow}>
        <span className={styles.optionLabel}>{board.label}</span>
        {typeof board.count === 'number' ? <span className={styles.optionCount}>{board.count}</span> : null}
        {board.id === activeId ? (
          <span className={styles.optionCheck}>
            <SaraIcon decorative name="action.approve" size="xs" />
          </span>
        ) : null}
      </span>
    </CommandItem>
  )

  const trigger = (props: { onClick?: () => void }) => (
        <button
          {...(props.onClick ? { onClick: props.onClick } : {})}
          aria-label={`${t('rail.switchProject')}: ${activeName}`}
          className={compact ? `${styles.trigger} ${styles.compact}` : styles.trigger}
          data-open={open || undefined}
          title={t('rail.switchProject')}
          type="button"
        >
          <span aria-hidden="true" className={compact ? `${styles.tile} ${styles.tileCompact}` : styles.tile}>
            <SaraIcon decorative name="entity.project" size={compact ? 'xs' : 'sm'} />
          </span>
          <span className={styles.text}>
            <span className={compact ? `${styles.name} ${styles.nameCompact}` : styles.name}>{activeName}</span>
            {compact ? null : <span className={styles.sub}>{subline}</span>}
          </span>
          <span className={styles.chevrons}>
            <SaraIcon decorative name="action.switchWorkspace" size="xs" />
          </span>
        </button>
  )
  const list = (
          <Command
            appearance="bare"
            density="compact"
            filter={(value, search, keywords) =>
              (keywords ?? []).join(' ').toLowerCase().includes(search.trim().toLowerCase()) ? 1 : 0
            }
            label={t('rail.findProject')}
          >
            <CommandInput onValueChange={setQuery} placeholder={t('rail.findProject')} value={query} />
            <CommandList>
              <CommandEmpty>{t('rail.noProjectMatch')}</CommandEmpty>
              <CommandGroup heading={t('rail.taskProjects')}>
                {taskBoards.map((board) => option(board, onPickTaskBoard))}
              </CommandGroup>
              {recordBoards.length > 0 ? (
                <CommandGroup heading={t('rail.recordBoards')}>
                  {recordBoards.map((board) => option(board, onPickRecordBoard))}
                </CommandGroup>
              ) : null}
              <CommandSeparator />
              <CommandGroup>
                <CommandItem
                  keywords={[t('rail.allProjects')]}
                  onSelect={() => {
                    close()
                    router.push('/boards')
                  }}
                  value="__all__"
                >
                  <span className={styles.footerAction}>
                    <SaraIcon decorative name="navigation.views" size="sm" />
                    <span>{t('rail.allProjects')}</span>
                  </span>
                </CommandItem>
                {onCreateProject ? (
                  <CommandItem
                    keywords={[t('rail.newProject')]}
                    onSelect={() => {
                      close()
                      onCreateProject()
                    }}
                    value="__new__"
                  >
                    <span className={styles.footerAction}>
                      <SaraIcon decorative name="action.create" size="sm" />
                      <span>{t('rail.newProject')}</span>
                    </span>
                  </CommandItem>
                ) : null}
              </CommandGroup>
            </CommandList>
          </Command>
  )

  /* Phone: the canonical phone selection (MobileSelectSheet); desktop: the 320px popover under the
     rail header. */
  if (compact) {
    const toGroup = (id: string, label: string, boards: readonly TasksFilterOption[]): MobileSelectSheetGroup => ({
      id,
      label,
      options: boards.map((board) => ({
        id: board.id,
        label: board.label,
        ...(typeof board.count === 'number' ? { meta: board.count } : {}),
      })),
    })
    const groups = [
      toGroup('tasks', t('rail.taskProjects'), taskBoards),
      ...(recordBoards.length > 0 ? [toGroup('records', t('rail.recordBoards'), recordBoards)] : []),
    ]
    return (
      <>
        {trigger({ onClick: () => setOpen(true) })}
        <MobileSelectSheet
          closeLabel={t('rail.closeSwitcher')}
          actions={[
            { id: 'all', icon: 'navigation.views', label: t('rail.allProjects'), onSelect: () => router.push('/boards') },
            ...(onCreateProject
              ? [{ id: 'new', icon: 'action.create' as const, label: t('rail.newProject'), onSelect: onCreateProject }]
              : []),
          ]}
          clearLabel={navigation('context.rail.searchClear')}
          emptyLabel={t('rail.noProjectMatch')}
          groups={groups}
          onOpenChange={(next) => (next ? setOpen(true) : close())}
          onSelect={(option, group) => (group.id === 'records' ? onPickRecordBoard(option.id) : onPickTaskBoard(option.id))}
          open={open}
          pointLabels={{
            compact: navigation('chatFooter.sizeCompact'),
            half: navigation('chatFooter.sizeHalf'),
            full: navigation('chatFooter.sizeFull'),
          }}
          resizeLabel={navigation('chatFooter.resize')}
          searchLabel={t('rail.findProject')}
          searchPlaceholder={t('rail.findProject')}
          selectedId={activeId}
          title={t('rail.switchProject')}
        />
      </>
    )
  }

  return (
    <Popover onOpenChange={(next) => (next ? setOpen(true) : close())} open={open}>
      <PopoverTrigger asChild>{trigger({})}</PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={t('rail.switchProject')}
        collisionPadding={8}
        flush
        side="bottom"
        sideOffset={4}
        width="xl"
      >
        <div className={styles.panel}>{list}</div>
      </PopoverContent>
    </Popover>
  )
}
