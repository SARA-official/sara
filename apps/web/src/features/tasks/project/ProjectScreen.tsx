'use client'

/**
 * An order project in the /tasks shell: the same frame, header, rail, phone footer and task drawer
 * as every board, with four views (overview, inbox, board, list) and the page of one Thema.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'

import { useActivityDestination } from '@/lib/activity/destination'
import { loadCode } from '@/lib/load-code'
import { toast } from '@/lib/toast'
import { whenIdle } from '@/lib/when-idle'
import { WITHOUT, workApi, type OrderProject } from '@/lib/api/work-orders'

import { useProjectCounts, useProjectRefresh, useProjectTopics, useProjectWrite } from '../data/use-project'
import { useTaskAssigneeOptions } from '../data/use-task-assignee-options'
import { useTaskBoardPreferences } from '../data/use-task-board-preferences'
import { useTaskBulkCommand } from '../data/use-task-bulk'
import { useTaskBoardRealtime } from '../data/use-task-board-realtime'
import { useTaskReadModelItem } from '../data/use-task-read-model-item'
import { toTaskDetailFailure, useTaskUpdate } from '../data/use-task-update'
import type { TaskDetailFailure } from '../panes/detail/contract'
import { BoardHeader } from '../panes/header/BoardHeader'
import { TasksPhoneFooter } from '../panes/header/TasksPhoneFooter'
import { ProjectRail } from '../panes/rail/ProjectRail'
import { ProjectSwitcher } from '../panes/rail/ProjectSwitcher'
import { useProjectChrome } from '../panes/rail/use-project-chrome'
import { TasksScreenFrame } from '../TasksScreenFrame'
import { OrderQuestionDialog, type OrderQuestion } from './OrderDialogs'
import { OverviewPane } from './OverviewPane'
import { activeCount } from './order-states'
import { ProjectContext, useProject, type ProjectContextValue, type ProjectForm } from './ProjectContext'
import { ProjectForms } from './ProjectForms'
import { ProjectRailEntries } from './ProjectRailEntries'
import { RowsSkeleton } from './parts'
import { ProjectToolbar, useFilterChips } from './ProjectToolbar'
import { goToPlace, usePlaceScroll } from './place'
import { parseProjectUrl, projectHref, type ProjectUrl } from './project-url'
import { usePhone } from './use-phone'

/* The overview is what the project opens with. The Eingang and a Thema bring Markdown, the
   columns the task board and the drawer the conversation, so their code follows on its own, before anybody taps. */
const TaskDetail = dynamic(() => loadCode(() => import('../panes/detail/TaskDetail')).then((module) => module.TaskDetail), { loading: () => null })
const OrdersBoard = dynamic(() => loadCode(() => import('./OrdersPane')).then((module) => module.OrdersBoard), { loading: () => <RowsSkeleton rows={8} /> })
const OrdersList = dynamic(() => loadCode(() => import('./OrdersPane')).then((module) => module.OrdersList), { loading: () => <RowsSkeleton rows={8} /> })
const InboxPane = dynamic(() => loadCode(() => import('./InboxPane')).then((module) => module.InboxPane), { loading: () => <RowsSkeleton rows={8} /> })
const TopicPane = dynamic(() => loadCode(() => import('./TopicPane')).then((module) => module.TopicPane), { loading: () => <RowsSkeleton rows={8} /> })
const TopicPath = dynamic(() => loadCode(() => import('./TopicPane')).then((module) => module.TopicPath), { loading: () => null })

function Shell() {
  const t = useTranslations('tasks.project')
  const { project, url, go, openForm } = useProject()
  const phone = usePhone()
  const chrome = useProjectChrome(project.boardId, project.name)
  const counts = useProjectCounts(project.id)
  const topics = useProjectTopics(project.id)
  const chips = useFilterChips()
  const [question, setQuestion] = useState<OrderQuestion | null>(null)
  usePlaceScroll(projectHref(project.boardId, { ...url, taskId: null }))
  const topicName = url.view === 'topic' ? topics.data?.find((topic) => topic.id === url.topicId)?.name : undefined
  const title = url.view === 'overview' ? t('overview') : url.view === 'inbox' ? t('inbox') : url.view === 'topic' ? (topicName ?? t('topic')) : t('orders')
  const topicCount = topics.data ? new Set(topics.data.filter((topic) => !topic.archived).map((topic) => topic.id)).size : null
  const orderCount = counts ? activeCount(counts) : null
  const add = () => openForm({ kind: 'order', ...(url.topicId && url.topicId !== WITHOUT ? { topicId: url.topicId } : {}), ...(url.milestoneId ? { milestoneId: url.milestoneId } : {}), toInbox: url.view === 'inbox' })
  useActivityDestination({ objectType: 'task_board', objectId: project.boardId, objectTitle: topicName ?? project.name, canonicalHref: projectHref(project.boardId, { ...url, taskId: null }), surface: 'tasks' })
  return (
    <TasksScreenFrame
      aside={chrome.railOpen ? (
        <ProjectRail entries={<ProjectRailEntries inbox={counts?.inbox ?? null} orders={orderCount} />} onCollapse={() => chrome.setRailOpen(false)} subline={project.owner.name} switcher={chrome.switcherProps} taskCount={null} />
      ) : null}
      footer={<TasksPhoneFooter activeFilterCount={chips.length} onNew={add} />}
      header={
        <BoardHeader
          addLabel={t('addOrder')}
          favorite={chrome.favorite}
          favoriteDisabled={chrome.favoriteBusy}
          meta={url.view === 'topic' && url.topicId ? <TopicPath topicId={url.topicId} /> : topicCount === null || !counts ? <span>{t('owner', { name: project.owner.name })}</span> : <span>{t('metaLine', { topics: topicCount, inbox: counts.inbox })}</span>}
          onAddTask={add}
          onOpenRail={() => chrome.setRailOpen(true)}
          onToggleFavorite={url.view === 'overview' ? chrome.toggleFavorite : undefined}
          progress={null}
          railClosed={!chrome.railOpen}
          switcher={<ProjectSwitcher {...chrome.switcherProps} compact subline={null} />}
          title={title}
        />
      }
      heading={`${project.name}: ${title}`}
      toolbar={<ProjectToolbar phone={phone} />}
    >
      {url.view === 'overview' ? <OverviewPane /> : null}
      {url.view === 'topic' && url.topicId ? <TopicPane key={url.topicId} topicId={url.topicId} /> : null}
      {url.view === 'inbox' ? <InboxPane key={`${url.topicId}:${url.tagId}:${url.search}`} /> : null}
      {url.view === 'board' ? <OrdersBoard onAskResult={(order) => setQuestion({ kind: 'result', order })} onAskReturn={(order) => setQuestion({ kind: 'sendBack', order })} onAskWaiting={(order) => setQuestion({ kind: 'waiting', order })} /> : null}
      {url.view === 'table' ? <OrdersList /> : null}
      <OrderQuestionDialog onClose={() => setQuestion(null)} projectId={project.id} question={question} />
      <OrderDrawer onClose={() => go({ ...url, taskId: null })} />
      {chrome.createDialog}
    </TasksScreenFrame>
  )
}

/** The one task drawer, fed with the open order. Its order sections read the order themselves. */
function OrderDrawer({ onClose }: { onClose: () => void }) {
  const t = useTranslations('tasks')
  const { url, openOrder } = useProject()
  const taskId = url.taskId
  const task = useTaskReadModelItem(taskId)
  const assignees = useTaskAssigneeOptions()
  const write = useProjectWrite(taskId)
  const [failure, setFailure] = useState<TaskDetailFailure | null>(null)
  useEffect(() => setFailure(null), [taskId])
  const [ready, setReady] = useState(taskId !== null)
  useEffect(() => {
    const cancels = [
      whenIdle(() => {
        void loadCode(() => import('./InboxPane'))
        void loadCode(() => import('./TopicPane'))
      }),
      whenIdle(() => void loadCode(() => import('../panes/detail/TaskDetail')).then(() => setReady(true))),
      whenIdle(() => void loadCode(() => import('./OrdersPane'))),
    ]
    return () => cancels.forEach((cancel) => cancel())
  }, [])
  const update = useTaskUpdate({ onFailure: setFailure, onUpdated: () => setFailure(null) })
  const remove = useTaskBulkCommand({
    onOutcome: (result) => {
      const failed = result.issued ? result.outcome.failures[0] : undefined
      if (failed) return setFailure({ messageKey: failed.messageKey, params: failed.params, retryable: failed.retryable })
      if (!result.issued) return
      onClose()
      write.mutate(() => Promise.resolve())
      toast.success({ title: t('detail.actions.deleted', { count: result.outcome.succeeded }) })
    },
    onFailure: (error) => setFailure({ messageKey: error.messageKey, params: error.params, retryable: error.retryable }),
  })
  const change = (command: () => Promise<unknown>) => write.mutate(command, { onError: (error) => setFailure(toTaskDetailFailure(error)), onSuccess: () => setFailure(null) })
  const patch = (value: Parameters<typeof update.mutate>[0]['patch']) => taskId && update.mutate({ taskId, patch: value })
  if (!ready && taskId === null) return null
  return (
    <TaskDetail
      assigneeOptions={(assignees.data ?? []).filter((option) => !option.isTest)}
      busy={write.isPending || update.isPending || remove.isPending}
      failure={failure}
      onAssigneeChange={(assignee) => taskId && change(() => workApi.updateOrder(taskId, { assignee: assignee ? { kind: assignee.kind === 'user' ? 'person' : 'employee', id: assignee.id } : null }))}
      onBoardChange={(boardId) => patch({ board_id: boardId })}
      onClose={onClose}
      onDelete={() => taskId && remove.mutate({ kind: 'delete', ids: [taskId] })}
      onDescriptionChange={(what) => taskId && change(() => workApi.updateOrder(taskId, { what }))}
      onDuplicate={() => undefined}
      onDueDateChange={(due_date) => patch({ due_date })}
      onMembershipsChange={() => void task.refetch()}
      onNavigate={openOrder}
      onPriorityChange={(priority) => patch({ priority })}
      onStatusChange={() => undefined}
      onTitleChange={(title) => taskId && change(() => workApi.updateOrder(taskId, { title }))}
      position={null}
      task={taskId ? (task.data ?? null) : null}
    />
  )
}

export function ProjectScreen({ project }: { project: OrderProject }) {
  const searchParams = useSearchParams()
  const url = useMemo(() => parseProjectUrl(searchParams), [searchParams])
  const [form, setForm] = useState<ProjectForm | null>(null)
  /* A form opened while another is open starts empty: every opening is its own instance. */
  const [formId, setFormId] = useState(0)
  const refresh = useProjectRefresh()
  useTaskBoardRealtime(true, () => void refresh())

  /* Like every board: /tasks opens the board that was open last. Nobody asked for this write, so its
     failure interrupts nobody; the next opening writes again. */
  const preferences = useTaskBoardPreferences(() => undefined, project.boardId)
  const remembered = useRef(false)
  useEffect(() => {
    if (!preferences.ready || remembered.current) return
    remembered.current = true
    if (preferences.lastBoardId !== project.boardId) preferences.save({ tasks_last_board_id: project.boardId })
  }, [preferences.ready])

  const href = useCallback((target: Partial<ProjectUrl>) => projectHref(project.boardId, target), [project.boardId])
  const urlRef = useRef(url)
  urlRef.current = url
  const value = useMemo<ProjectContextValue>(() => {
    /* A view or a Thema is a place the back button returns to; closing the drawer is not. */
    const go = (target: Partial<ProjectUrl>) => {
      const closing = urlRef.current.taskId !== null && !target.taskId
      goToPlace(href(target), closing ? 'replace' : 'push')
    }
    return { project, url, href, go, openOrder: (taskId) => go({ ...urlRef.current, taskId }), openForm: (next) => { setFormId((id) => id + 1); setForm(next) } }
  }, [project, url, href])
  return (
    <ProjectContext.Provider value={value}>
      <Shell />
      <ProjectForms form={form} key={formId} onClose={() => setForm(null)} />
    </ProjectContext.Provider>
  )
}
