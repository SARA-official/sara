'use client'

import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertDialog,
  AlertDialogContent,
  Avatar,
  Button,
  Card,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  PageHeader,
  SaraIcon,
  SearchField,
  SegmentedControl,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/design-system'
import { archiveBoard, readBoards, type BoardDirectoryEntry } from '@/lib/api/boards'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'
import { toast } from '@/lib/toast'
import { taskKeys } from '@/features/tasks/model/query-keys'
import { useTaskBoardPreferences } from '@/features/tasks/data/use-task-board-preferences'
import { BoardContentDialog } from '@/features/boards/BoardContentDialog'
import { BoardCustomTypeDialog } from '@/features/boards/BoardCustomTypeDialog'
import { BoardTemplateImportPreviewDialog } from './BoardTemplateImportPreviewDialog'
import { BoardMark, BoardMarkPicker, readMark, type Mark } from './BoardMark'
import { BoardTemplateArt } from './BoardTemplateArt'
import styles from './BoardDirectory.module.css'

function boardHref(board: BoardDirectoryEntry) {
  return board.isTaskBoard
    ? '/tasks?board=' + encodeURIComponent(board.id)
    : '/boards/' + encodeURIComponent(board.id)
}

const templates = ['project', 'campaign', 'sales', 'blank'] as const
const groups = ['all', 'favorites', 'archive'] as const
type Editor = { board?: BoardDirectoryEntry; template?: (typeof templates)[number] }

export function BoardDirectory() {
  const t = useTranslations('boards.directory')
  const tasks = useTranslations('tasks')
  const locale = useLocale()
  const dates = new Intl.DateTimeFormat(locale === 'de' ? 'de-AT' : locale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Europe/Vienna',
  })
  const router = useRouter()
  const cache = useQueryClient()
  const testId = useId()
  const prefs = useTaskBoardPreferences(
    () => toast.error({ title: tasks('toolbar.board.preferenceError') }),
    'directory'
  )
  const settings = useUserPreferencesQuery(prefs.userId).data?.additional_preferences as
    | Record<string, unknown>
    | undefined
  const directory = useQuery({
    queryKey: ['boards', 'overview', prefs.userId],
    queryFn: ({ signal }) => readBoards({ signal, directory: true }),
    retry: false,
  })
  const [editor, setEditor] = useState<Editor | null>(null)
  const [mark, setMark] = useState<Mark | null>(null)
  const [archiving, setArchiving] = useState<BoardDirectoryEntry | null>(null)
  const [pending, setPending] = useState(false)
  const [custom, setCustom] = useState(false)
  const [preview, setPreview] = useState(false)
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [layout, setLayout] = useState('grid')
  const [alphabetical, setAlphabetical] = useState(false)
  const boards = directory.data ?? []
  const active = boards.filter((board) => !board.archived)
  const favorites = prefs.favoriteBoardIds
  const sets = {
    all: active,
    favorites: active.filter((board) => favorites.includes(board.id)),
    archive: boards.filter((board) => board.archived),
  }
  const visible = (sets[filter as keyof typeof sets] ?? active).filter((board) =>
    board.name.toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale))
  )
  if (alphabetical) visible.sort((a, b) => a.name.localeCompare(b.name, locale, { numeric: true }))
  const regular = visible.filter((board) => !board.isTest)
  const tests = visible.filter((board) => board.isTest)
  const testsOpen = prefs.layout.testBoardsOpen || !!query.trim() || prefs.readError
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['boards'] })
    void cache.invalidateQueries({ queryKey: taskKeys.boards() })
  }
  function open(next: Editor) {
    setMark(null)
    setEditor(next)
  }
  function stored(id?: string) {
    return readMark(id ? settings?.['board_mark:' + id] : undefined)
  }
  async function archive(board: BoardDirectoryEntry) {
    if (pending || board.readOnly || board.archived) return
    setPending(true)
    try {
      await archiveBoard(board.id)
      refresh()
      setArchiving(null)
      toast.success({ title: t('archived', { name: board.name }) })
    } catch {
      toast.error({ title: tasks('toolbar.board.archiveFailed') })
    } finally {
      setPending(false)
    }
  }
  function date(value: string | undefined, label: string) {
    if (!value || !Number.isFinite(Date.parse(value))) return null
    const text = dates.format(new Date(value))
    return (
      <time dateTime={value} title={label + ' · ' + text} aria-label={label + ' · ' + text}>
        {text}
      </time>
    )
  }
  function renderBoards(entries: BoardDirectoryEntry[], label: string) {
    return (
      <ul className={styles.boards} data-layout={layout} aria-label={label}>
        {entries.map((board) => {
          const favorite = favorites.includes(board.id)
          const person = board.updatedBy?.trim()
          const [first, ...rest] = person?.split(/\s+/) ?? []
          const name = rest.length ? first + ' ' + rest.at(-1)?.[0] + '.' : first
          const title = (
            <>
              <BoardMark mark={stored(board.id)} />
              <span className={styles.title}>
                <strong>{board.name}</strong>
                <span className={styles.meta}>
                  {board.itemCount === undefined
                    ? t('itemCountUnknown')
                    : t('itemCount', { count: board.itemCount })}
                  {board.readOnly && (
                    <>
                      <SaraIcon decorative name="action.showContext" size="xs" />
                      {t('readOnly')}
                    </>
                  )}
                </span>
              </span>
            </>
          )
          return (
            <li key={board.id}>
              <Card size="sm">
                <div className={styles.entry}>
                  {board.archived ? (
                    <div className={styles.link}>{title}</div>
                  ) : (
                    <Link
                      className={styles.link}
                      href={boardHref(board)}
                      title={board.name}
                      prefetch={false}
                    >
                      {title}
                      <LinkOpeningMark />
                    </Link>
                  )}
                  {!board.archived && (
                    <div className={styles.actions}>
                      <Button
                        variant="ghost"
                        appearance="quiet"
                        iconOnly
                        icon="action.favourite"
                        aria-pressed={favorite}
                        disabled={!prefs.ready || prefs.saving}
                        aria-label={t(favorite ? 'removeFavorite' : 'favorite', {
                          name: board.name,
                        })}
                        onClick={() =>
                          prefs.save({
                            tasks_favorite_board_ids: favorite
                              ? favorites.filter((id) => id !== board.id)
                              : [...favorites, board.id],
                          })
                        }
                      />
                      {!board.readOnly && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              appearance="toolbar"
                              iconOnly
                              icon="action.more"
                              aria-label={t('manage', { name: board.name })}
                            />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent density="compact" align="end">
                            <DropdownMenuItem icon="action.edit" onSelect={() => open({ board })}>
                              {t('edit')}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              icon="action.archive"
                              onSelect={() => setArchiving(board)}
                            >
                              {t('archiveBoard')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                  )}
                  {(board.createdAt || board.updatedAt) && (
                    <div className={styles.activity}>
                      <span className={styles.created}>{date(board.createdAt, t('created'))}</span>
                      {board.updatedAt && (
                        <span className={styles.updated}>
                          {person && (
                            <span className={styles.person} title={person}>
                              <Avatar size="2xs" name={person} />
                              <span>{name}</span>
                            </span>
                          )}
                          <span className={styles.when}>
                            <SaraIcon decorative name="status.quiet" size="xs" />
                            {date(board.updatedAt, t('updated'))}
                          </span>
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </Card>
            </li>
          )
        })}
      </ul>
    )
  }
  return (
    <section className={styles.page} aria-labelledby="boards-directory-title">
      <PageHeader
        titleId="boards-directory-title"
        title={t('title')}
        actions={
          <div className={styles.controls}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" iconOnly icon="action.more" aria-label={t('more')} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" density="compact">
                <DropdownMenuItem onSelect={() => setCustom(true)}>
                  {t('createCustomType')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setPreview(true)}>
                  {t('previewTemplateImport')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button leadingIcon="action.create" size="sm" onClick={() => open({})}>
              {t('new')}
            </Button>
          </div>
        }
      />
      <div className={styles.templates}>
        {templates.map((key, index) => (
          <Card key={key} interactive size="xs" onActivate={() => open({ template: key })}>
            <BoardTemplateArt index={index} />
            <div className={styles.caption}>
              {t(key)}
              <SaraIcon decorative name="navigation.forward" size="sm" />
            </div>
          </Card>
        ))}
      </div>
      {directory.isPending ? (
        <div role="status" aria-label={t('loading')} className={styles.boards}>
          {Array.from({ length: 6 }, (_, index) => (
            <Card key={index} size="sm">
              <div className={styles.loading}>
                <Skeleton size="lg" />
                <Skeleton size="sm" />
              </div>
            </Card>
          ))}
        </div>
      ) : directory.isError ? (
        <EmptyState
          state="failure"
          title={t('error')}
          description={t('retryHint')}
          errorCode="BOARD_DIRECTORY"
          action={<Button onClick={() => void directory.refetch()}>{t('retry')}</Button>}
        />
      ) : !boards.length ? (
        <div className={styles.empty}>
          <EmptyState
            state="empty"
            presentation="first-use"
            icon="entity.project"
            title={t('emptyTitle')}
            description={t('emptyHint')}
            action={
              <Button leadingIcon="action.create" onClick={() => open({ template: 'blank' })}>
                {t('emptyAction')}
              </Button>
            }
          />
        </div>
      ) : (
        <Tabs value={filter} onValueChange={setFilter} size="sm">
          <div className={styles.bar}>
            <TabsList aria-label={t('title')}>
              {groups.map((key) => (
                <TabsTrigger key={key} value={key}>
                  {t(key)}{' '}
                  <span className={styles.count}>{sets[key].filter((b) => !b.isTest).length}</span>
                </TabsTrigger>
              ))}
            </TabsList>
            <div className={styles.tools}>
              <SearchField
                value={query}
                onChange={setQuery}
                placeholder={t('search')}
                clearLabel={t('clear')}
              />
              <Button
                iconOnly
                icon="action.sortOrder"
                variant="ghost"
                appearance="toolbar"
                aria-pressed={alphabetical}
                aria-label={t(alphabetical ? 'recent' : 'sort')}
                title={t(alphabetical ? 'recent' : 'sort')}
                onClick={() => setAlphabetical(!alphabetical)}
              />
              <SegmentedControl
                label={t('layout')}
                size="compact"
                value={layout}
                onValueChange={setLayout}
                options={[
                  {
                    value: 'grid',
                    label: null,
                    icon: 'navigation.overview',
                    ariaLabel: t('grid'),
                    title: t('grid'),
                  },
                  {
                    value: 'list',
                    label: null,
                    icon: 'navigation.list',
                    ariaLabel: t('list'),
                    title: t('list'),
                  },
                ]}
              />
            </div>
          </div>
          <TabsContent value={filter}>
            {regular.length > 0 && renderBoards(regular, t('activeBoards'))}
            {!visible.length && (
              <EmptyState
                state="empty"
                icon={
                  query
                    ? 'action.search'
                    : filter === 'favorites'
                      ? 'action.favourite'
                      : 'action.archive'
                }
                title={t(
                  query ? 'noResults' : filter === 'favorites' ? 'noFavorites' : 'noArchive'
                )}
                description={t(
                  query ? 'searchHint' : filter === 'favorites' ? 'favoriteHint' : 'archiveHint'
                )}
                action={
                  query ? (
                    <Button variant="secondary" onClick={() => setQuery('')}>
                      {t('clear')}
                    </Button>
                  ) : undefined
                }
              />
            )}
            {tests.length > 0 && (
              <section className={styles.tests} aria-label={t('testData')}>
                <Button
                  variant="ghost"
                  aria-expanded={testsOpen}
                  aria-controls={testId}
                  leadingIcon={testsOpen ? 'action.collapse' : 'action.expand'}
                  onClick={() => prefs.updateLayout({ testBoardsOpen: !testsOpen })}
                >
                  {t('testData')} ({tests.length})
                </Button>
                <div id={testId} hidden={!testsOpen}>
                  {testsOpen && renderBoards(tests, t('testData'))}
                </div>
              </section>
            )}
          </TabsContent>
        </Tabs>
      )}
      {editor && (
        <BoardContentDialog
          open
          mode={editor.board ? 'settings' : 'create'}
          boardId={editor.board?.id}
          template={
            editor.template
              ? { name: t(editor.template), phases: t(editor.template + 'Phases') }
              : undefined
          }
          directoryOptions={
            prefs.ready ? (
              <BoardMarkPicker mark={mark ?? stored(editor.board?.id)} change={setMark} />
            ) : undefined
          }
          appearanceChanged={mark !== null}
          onDirectorySave={(id) => {
            if (mark) prefs.save({ ['board_mark:' + id]: mark })
          }}
          onOpenChange={(next) => {
            if (!next) setEditor(null)
          }}
          onScopesChanged={refresh}
          onCreated={(board) => {
            refresh()
            router.push(boardHref(board))
          }}
        />
      )}
      <BoardCustomTypeDialog
        open={custom}
        onOpenChange={setCustom}
        onCreated={(name) => toast.success({ title: t('customTypeCreated', { name }) })}
      />
      <BoardTemplateImportPreviewDialog open={preview} onOpenChange={setPreview} />
      <AlertDialog
        open={!!archiving}
        onOpenChange={(next) => {
          if (!next && !pending) setArchiving(null)
        }}
      >
        {archiving && (
          <AlertDialogContent
            title={t('archiveTitle')}
            verb={t('archiveBoard')}
            target={archiving.name}
            consequence={t('archiveHint')}
            cancelLabel={t('cancel')}
            confirmLabel={t('archiveBoard')}
            confirmDisabled={pending}
            onConfirm={(e) => {
              e.preventDefault()
              void archive(archiving)
            }}
          />
        )}
      </AlertDialog>
    </section>
  )
}
