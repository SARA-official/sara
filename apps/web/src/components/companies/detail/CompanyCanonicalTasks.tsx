'use client'

import { useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  STATUS_TRANSLATION_KEY,
  type TaskPriorityKey,
  type TaskSortDirection,
  type TaskSortKey,
  type TaskWorkflowStatusKey,
} from '@sara/contracts'
import { Alert } from '@/design-system'
import {
  EMPTY_TASK_SELECTION,
  TASK_BULK_MAX_IDS,
  TaskBoard,
  TaskSelectionBar,
  TasksStateNotice,
  TasksTable,
  TasksToolbar,
  isForbiddenError,
  isPageSelectionPartial,
  isWholePageSelected,
  retainLoaded,
  selectAllOnPage,
  toBoardView,
  toTaskAppError,
  toggleTaskSelection,
  useTaskBulkCommand,
  useTaskCreate,
  useTaskMove,
  useTaskReadModel,
  type TaskBulkOutcome,
  type TaskMoveFailure,
  type TaskMoveVariables,
  type TasksFilterSelection,
} from '@/features/tasks'
import type { TaskBulkRequestFailure } from '@/features/tasks/data/use-task-bulk'
import { TasksPagination } from '@/features/tasks/panes/table/TasksPagination'
import styles from './company-work.module.css'

interface CompanyCanonicalTasksProps {
  companyId: string
  projectId?: string
  mode: 'table' | 'board'
  onModeChange: (mode: 'table' | 'board') => void
}

const STATUS_FILTER_OPTIONS: readonly TaskWorkflowStatusKey[] = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
]
const PRIORITY_FILTER_OPTIONS: readonly TaskPriorityKey[] = ['low', 'medium', 'high', 'urgent']

/**
 * Adapts the canonical Tasks panes to a fixed company scope. The route-level TasksScreen cannot be
 * mounted here because its URL controls may remove that scope; this adapter keeps company_id on
 * every read and create while leaving rendering, paging, moves, selection and errors to Tasks.
 */
export function CompanyCanonicalTasks({
  companyId,
  projectId,
  mode,
  onModeChange,
}: CompanyCanonicalTasksProps) {
  const router = useRouter()
  const root = useTranslations()
  const [page, setPage] = useState(1)
  const [sort, setSort] = useState<TaskSortKey>('created_at')
  const [direction, setDirection] = useState<TaskSortDirection>('desc')
  const [search, setSearch] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [status, setStatus] = useState<TaskWorkflowStatusKey | null>(null)
  const [priority, setPriority] = useState<TaskPriorityKey | null>(null)
  const [composerFocusRequest, setComposerFocusRequest] = useState(0)
  const [selection, setSelection] = useState(EMPTY_TASK_SELECTION)
  const [moveFailure, setMoveFailure] = useState<TaskMoveFailure | null>(null)
  const [moveAnnouncement, setMoveAnnouncement] = useState<string | null>(null)
  const [createFailure, setCreateFailure] = useState(false)
  const [bulkOutcome, setBulkOutcome] = useState<TaskBulkOutcome | null>(null)
  const [bulkFailure, setBulkFailure] = useState<TaskBulkRequestFailure | null>(null)

  const queryInput = useMemo(
    () => ({
      company_id: companyId,
      ...(projectId ? { project_id: projectId } : {}),
      ...(search.trim() ? { search: search.trim() } : {}),
      ...(status ? { status } : {}),
      ...(priority ? { priority } : {}),
      page,
      page_size: 50,
      sort,
      direction,
    }),
    [companyId, direction, page, priority, projectId, search, sort, status]
  )
  const query = useTaskReadModel(queryInput)
  const items = useMemo(() => query.data?.items ?? [], [query.data])
  const pageInfo = query.data?.pageInfo ?? null
  const loadedIds = useMemo(() => items.map((item) => item.id), [items])
  const board = useMemo(() => toBoardView(items, pageInfo), [items, pageInfo])
  const wholePageSelected = isWholePageSelected(selection, loadedIds)
  const filters: TasksFilterSelection = {
    status,
    priority,
    boardId: null,
    projectId: null,
    initiativeId: null,
    assigneeUserProfileId: null,
    assignedAgentId: null,
  }

  useEffect(() => {
    setSelection((current) => retainLoaded(current, loadedIds))
  }, [loadedIds])

  const move = useTaskMove({
    onMoved: (variables) => {
      const task = items.find((item) => item.id === variables.taskId)
      setMoveFailure(null)
      setMoveAnnouncement(
        root('tasks.board.moved', {
          title: task?.title ?? '',
          status: root(STATUS_TRANSLATION_KEY[variables.toStatus]),
        })
      )
    },
    onFailure: (failure) => {
      setMoveAnnouncement(null)
      setMoveFailure(failure)
    },
  })
  const create = useTaskCreate({
    onCreated: () => setCreateFailure(false),
    onFailure: () => setCreateFailure(true),
  })
  const bulk = useTaskBulkCommand({
    onOutcome: (result) => {
      setBulkFailure(null)
      setBulkOutcome(result.outcome)
      if (result.issued) setSelection(EMPTY_TASK_SELECTION)
    },
    onFailure: (failure) => {
      setBulkOutcome(null)
      setBulkFailure(failure)
    },
  })

  const appError = query.isError ? toTaskAppError(query.error) : null
  if (query.isLoading || appError) {
    return (
      <TasksStateNotice
        kind={appError ? (isForbiddenError(appError) ? 'forbidden' : 'error') : 'loading'}
        messageKey={appError?.messageKey}
        params={appError?.params}
        traceId={appError?.traceId ?? null}
        action={
          appError && !isForbiddenError(appError)
            ? { labelKey: 'tasks.actions.retry', onAction: () => void query.refetch() }
            : null
        }
      />
    )
  }

  const issueBulk = (
    variables:
      | { kind: 'status'; ids: readonly string[]; status: TaskWorkflowStatusKey }
      | { kind: 'priority'; ids: readonly string[]; priority: TaskPriorityKey }
      | {
          kind: 'assignment'
          ids: readonly string[]
          assigneeUserProfileId: string | null
          assignedAgentId: string | null
        }
      | { kind: 'move'; ids: readonly string[]; boardId: string | null }
      | { kind: 'delete'; ids: readonly string[] }
  ) => bulk.mutate(variables)

  const failureTitles = Object.fromEntries(items.map((item) => [item.id, item.title]))

  return (
    <section className={styles.canonicalTasks}>
      <TasksToolbar
        showBoardHeader={false}
        showLenses={false}
        lenses={[]}
        activeLens="everything"
        onLensChange={() => router.push('/tasks')}
        view={mode}
        onViewChange={onModeChange}
        search={search}
        onSearchChange={(value) => {
          setSearch(value)
          setPage(1)
        }}
        searchExpanded={searchExpanded}
        onSearchExpandedChange={setSearchExpanded}
        filters={filters}
        onFiltersChange={(change) => {
          if ('status' in change) setStatus(change.status ?? null)
          if ('priority' in change) setPriority(change.priority ?? null)
          setPage(1)
        }}
        boardOptions={[]}
        statusOptions={STATUS_FILTER_OPTIONS}
        priorityOptions={PRIORITY_FILTER_OPTIONS}
        sort={sort}
        onSortChange={(value) => {
          setSort(value)
          setPage(1)
        }}
        direction={direction}
        onDirectionChange={(value) => {
          setDirection(value)
          setPage(1)
        }}
        onCreateTask={() => {
          onModeChange('board')
          setComposerFocusRequest((current) => current + 1)
        }}
        busy={bulk.isPending || move.isPending || create.isPending}
      />

      {selection.ids.length || bulkOutcome || bulkFailure ? (
        <TaskSelectionBar
          selectedCount={selection.ids.length}
          scopeMessageKey="tasks.selection.scopeLoaded"
          scopeMessageParams={{ count: loadedIds.length }}
          maxSelectable={TASK_BULK_MAX_IDS}
          onClear={() => setSelection(EMPTY_TASK_SELECTION)}
          onSetStatus={(status) => issueBulk({ kind: 'status', ids: selection.ids, status })}
          onSetPriority={(priority) =>
            issueBulk({ kind: 'priority', ids: selection.ids, priority })
          }
          onAssign={(assignee) =>
            issueBulk({
              kind: 'assignment',
              ids: selection.ids,
              assigneeUserProfileId: assignee?.kind === 'user' ? assignee.id : null,
              assignedAgentId: assignee?.kind === 'agent' ? assignee.id : null,
            })
          }
          onMoveToBoard={(boardId) => issueBulk({ kind: 'move', ids: selection.ids, boardId })}
          onDelete={() => issueBulk({ kind: 'delete', ids: selection.ids })}
          boardOptions={[]}
          busy={bulk.isPending}
          outcome={bulkOutcome}
          onDismissOutcome={() => setBulkOutcome(null)}
          requestFailure={bulkFailure}
          onDismissRequestFailure={() => setBulkFailure(null)}
          failureTitles={failureTitles}
        />
      ) : null}

      {moveFailure ? (
        <Alert
          tone="danger"
          density="compact"
          description={root(moveFailure.messageKey, moveFailure.params)}
        />
      ) : null}
      {createFailure ? (
        <Alert tone="danger" density="compact" description={root('errors.UNKNOWN')} />
      ) : null}

      {mode === 'board' ? (
        <>
          <TaskBoard
            columns={board.columns}
            density="comfortable"
            activeTaskId={null}
            onOpenTask={(taskId) => router.push(`/tasks?task=${encodeURIComponent(taskId)}`)}
            selectedIds={selection.ids}
            onToggleSelected={(taskId) =>
              setSelection((current) => toggleTaskSelection(current, taskId))
            }
            onMoveTask={(taskId, toStatus, position) => {
              const variables: TaskMoveVariables = { taskId, toStatus, position }
              move.mutate(variables)
            }}
            movingTaskIds={move.isPending && move.variables ? [move.variables.taskId] : []}
            moveAnnouncement={moveAnnouncement}
            moveFailureAnnouncement={
              moveFailure ? root(moveFailure.messageKey, moveFailure.params) : null
            }
            onCreateTask={(status, title) => {
              const trimmed = title.trim()
              if (!trimmed) return
              create.mutate({
                title: trimmed,
                status,
                companyId,
                projectId: projectId ?? null,
              })
            }}
            composerFocusRequest={composerFocusRequest}
            excludedCount={board.excludedCount}
            onShowList={() => onModeChange('table')}
            busy={bulk.isPending}
          />
          {pageInfo ? (
            <TasksPagination
              pageInfo={pageInfo}
              onPageChange={setPage}
              stale={query.isPlaceholderData}
            />
          ) : null}
        </>
      ) : pageInfo ? (
        <TasksTable
          items={items}
          sort={sort}
          direction={direction}
          onSortChange={(nextSort) => {
            setSort(nextSort)
            setPage(1)
          }}
          onDirectionChange={(nextDirection) => {
            setDirection(nextDirection)
            setPage(1)
          }}
          activeTaskId={null}
          onOpenTask={(taskId) => router.push(`/tasks?task=${encodeURIComponent(taskId)}`)}
          selectedIds={selection.ids}
          onToggleSelected={(taskId) =>
            setSelection((current) => toggleTaskSelection(current, taskId))
          }
          onToggleLoadedPage={() =>
            setSelection(wholePageSelected ? EMPTY_TASK_SELECTION : selectAllOnPage(loadedIds))
          }
          wholePageSelected={wholePageSelected}
          pageSelectionPartial={isPageSelectionPartial(selection, loadedIds)}
          pageInfo={pageInfo}
          onPageChange={setPage}
          stale={query.isPlaceholderData}
        />
      ) : null}
    </section>
  )
}
