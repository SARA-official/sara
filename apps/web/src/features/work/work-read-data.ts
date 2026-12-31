'use client'

/** Work reads existing canonical owners; validation never turns malformed data into an empty list. */
import { useContext, useEffect, useState, useSyncExternalStore } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { AuthContext, getTenantId } from '@/lib/supabase/auth-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { z } from 'zod'
import {
  getInitiativesPage,
  getInitiativeGoals,
  type InitiativePage,
  type InitiativeGoal,
} from '@/lib/api/initiatives'
import {
  getActiveWorkPage,
  getCompletedWorkPage,
  type ActiveWorkPage,
  type CompletedWorkPage,
} from '@/lib/api/processes'
import {
  getAgentRuntimeRunsPage,
  type AgentRuntimeRunListPage,
  type AgentRuntimeRunListStatus,
} from '@/lib/api/agent-runtime'
import {
  getAutomations,
  getAutomationById,
  getAutomationRunsPage,
  type AutomationListItem,
  type Automation,
  type AutomationRunHistoryPage,
} from '@/lib/api/automations'
import {
  getWorkProjectsPage,
  type WorkProject,
  type WorkProjectStatus,
} from '@/lib/api/work-projects'

const localHref = z.string().regex(/^\/(?!\/)/)
const activitySchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string().min(1),
        source: z.enum([
          'chat_turn',
          'agent_session',
          'task',
          'evidence_research_run',
          'communication_rebuild_job',
          'asset_processing_jobs',
          'artifact_render_operation',
        ]),
        status: z.enum(['queued', 'running', 'waiting']),
        who_label: z.string(),
        what_label: z.string(),
        href: localHref,
        since_at: z.string().nullable(),
        reason: z.string().nullable().optional(),
      })
    ),
    next_cursor: z.string().min(1).nullable(),
    has_more: z.boolean(),
    generated_at: z.string(),
  })
  .refine((page) => !page.has_more || page.next_cursor !== null)
const completedSchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string().min(1),
        source: z.string().min(1),
        title: z.string(),
        is_test: z.boolean().optional(),
        result: z.string().nullable(),
        company_label: z.string().nullable(),
        kind: z.string(),
        who_label: z.string().nullable(),
        closed_at: z.string().datetime(),
        href: localHref.nullable(),
        notification_ids: z.array(z.string()),
        held: z.boolean(),
        partial: z.boolean(),
      })
    ),
    next_cursor: z.string().min(1).nullable(),
    has_more: z.boolean(),
    generated_at: z.string(),
  })
  .refine((page) => !page.has_more || page.next_cursor !== null)

export function validateWorkCompleted(page: CompletedWorkPage): CompletedWorkPage {
  completedSchema.parse(page)
  return page
}

const runStatus = z.enum(['queued', 'running', 'success', 'partial', 'failed', 'blocked'])
const cadenceSchema = z.object({
  kind: z.enum(['daily', 'weekly', 'monthly_day', 'monthly_first_workday', 'hourly']),
  time: z.string().optional(),
  weekdays: z.array(z.number().int().min(0).max(6)).optional(),
  day: z.number().int().optional(),
})
const preparationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('off') }),
  z.object({ kind: z.literal('minutes'), minutes: z.number().int().nonnegative() }),
  z.object({
    kind: z.literal('previous_evening'),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  }),
])
const routineProjectionSchema = {
  routine_delete_request: z.object({ id: z.string().uuid(), reason: z.string() }).nullable().optional(),
  routine_sara_locked: z.boolean().optional(),
  is_deleted: z.boolean().optional(),
  holder_agent_id: z.string().nullable().optional(),
  holder_name: z.string().nullable().optional(),
  signoff_user_id: z.string().nullable().optional(),
  signoff_name: z.string().nullable().optional(),
  report_failures: z.boolean().optional(),
  origin: z.enum(['lane_test', 'acceptance']).nullable().optional(),
  cycle_status: z
    .enum(['gelaufen', 'läuft', 'vorbereitet', 'fällig', 'verpasst', 'gescheitert', 'übersprungen'])
    .optional(),
  cycle_note: z.string().nullable().optional(),
  next_runs: z.array(z.string().datetime()).optional(),
  preparation: preparationSchema.optional(),
  preparation_summary: z.string().nullable().optional(),
  preparation_finished_at: z.string().nullable().optional(),
  recent_failed_cycles: z.number().int().nonnegative().optional(),
  recent_cycle_count: z.number().int().nonnegative().optional(),
}
const routineTriggerFields = {
  cadence: cadenceSchema.nullable().optional(),
  next_run_at: z.string().nullable().optional(),
  prepare_before_minutes: z.number().int().nonnegative().nullable().optional(),
  overlap_policy: z.enum(['erlaubt', 'zusammengeführt', 'blockiert']).optional(),
  misfire_policy: z.enum(['auto', 'überspringen', 'nachholen', 'gebündelt']).optional(),
}
const routinesSchema = z.array(
  z.object({
    ...routineProjectionSchema,
    id: z.string().min(1),
    name: z.string(),
    description: z.string().nullable(),
    is_enabled: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    trigger: z
      .object({ trigger_type: z.enum(['event', 'schedule', 'manual']), ...routineTriggerFields })
      .nullable(),
    last_run: z
      .object({
        status: runStatus,
        started_at: z.string(),
        finished_at: z.string().nullable(),
        trigger: z.enum(['manual', 'schedule', 'event', 'resume']).nullable(),
      })
      .nullable(),
    consecutive_successful_scheduled_runs: z.number().int().nonnegative().nullable(),
  })
)
const scheduleSchema = z.object({
  ...routineProjectionSchema,
  trigger: z
    .object({
      trigger_type: z.enum(['event', 'schedule', 'manual']),
      schedule_cron: z.string().nullable(),
      schedule_timezone: z.string().nullable(),
      ...routineTriggerFields,
    })
    .nullable(),
})
const agentRunsSchema = z
  .object({
    runs: z.array(
      z.object({
        id: z.string().min(1),
        source: z.string(),
        source_entity_type: z.string(),
        source_href: localHref.nullable(),
        started_at: z.string(),
        finished_at: z.string().nullable(),
        status: z.enum(['running', 'ended', 'failed']),
      })
    ),
    next_cursor: z.string().min(1).nullable(),
    has_more: z.boolean(),
  })
  .refine((page) => !page.has_more || page.next_cursor !== null)

/** Validate rendered fields but retain the original canonical contract, including unrendered fields. */
export function validateWorkActivity(page: ActiveWorkPage): ActiveWorkPage {
  activitySchema.parse(page)
  return page
}
export function validateWorkRoutines(items: AutomationListItem[]): AutomationListItem[] {
  routinesSchema.parse(items)
  return items
}
const routineRunsSchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string().min(1),
        status: runStatus,
        started_at: z.string(),
        finished_at: z.string().nullable(),
        trigger: z.enum(['manual', 'schedule', 'event', 'resume']).nullable(),
      })
    ),
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    has_more: z.boolean(),
    next_offset: z.number().int().nonnegative().nullable(),
  })
  .refine((page) => !page.has_more || page.next_offset !== null)
export function validateWorkRoutineRuns(page: AutomationRunHistoryPage): AutomationRunHistoryPage {
  routineRunsSchema.parse(page)
  return page
}
export function validateWorkSchedule(item: Automation): Automation {
  scheduleSchema.parse(item)
  return item
}
export function validateWorkAgentRuns(page: AgentRuntimeRunListPage): AgentRuntimeRunListPage {
  agentRunsSchema.parse(page)
  return page
}

export const WORK_READ_PAGE_SIZE = 20

interface WorkReadScope {
  tenantId: string
  userId: string
}

function subscribeWorkspace(change: () => void) {
  window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, change)
  window.addEventListener('storage', change)
  return () => {
    window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, change)
    window.removeEventListener('storage', change)
  }
}

/** Cache partition only. Core remains the authority for membership, tenant, role and row scope. */
export function useWorkReadScope() {
  const auth = useContext(AuthContext)
  const userId = auth?.user?.id
  const workspace = useSyncExternalStore(
    subscribeWorkspace,
    () => (userId ? getActiveWorkspaceId(userId) : null),
    () => null
  )
  let scope: WorkReadScope | null = null
  if (userId && auth?.user && !auth.loading) {
    try {
      scope = { userId, tenantId: workspace ?? getTenantId(auth.user) }
    } catch {
      /* Unresolved scope must not read or expose a previous cache. */
    }
  }
  return { scope, loading: auth?.loading ?? false }
}

/** Paging and expanded rows belong to the current cache subject and survive Work view switches. */
export function useWorkSources(view: 'box' | 'flow' | 'timeline', closedOpen = false) {
  const { scope, loading } = useWorkReadScope()
  const scopeKey = JSON.stringify(scope)
  const prefix = [
    'work',
    'tenant',
    scope?.tenantId ?? 'unresolved',
    'user',
    scope?.userId ?? 'unresolved',
  ]
  const [pagingScope, setPagingScope] = useState(scopeKey)
  const scopeReady = scope !== null && pagingScope === scopeKey
  const [offsets, setOffsets] = useState([0])
  const [projectPage, setProjectPage] = useState(0)
  const [realProjectPage, setRealProjectPage] = useState(0)
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined])
  const [activityPage, setActivityPage] = useState(0)
  const [completedPage, setCompletedPage] = useState(0)
  const [completedCursors, setCompletedCursors] = useState<Array<string | undefined>>([undefined])
  const [routinePage, setRoutinePage] = useState(1)
  const [routineOpen, setRoutineOpen] = useState<Record<string, boolean>>({})
  const [routineRunOffsets, setRoutineRunOffsets] = useState<Record<string, number>>({})
  const [goalOpen, setGoalOpen] = useState<Record<string, boolean>>({})
  const [closedProjectStatus, setClosedProjectStatus] = useState<'completed' | 'archived'>(
    'completed'
  )
  const [closedSource, setClosedSource] = useState<'tasks' | 'projects' | 'agentRuns'>('tasks')
  const [closedProjectPage, setClosedProjectPage] = useState(0)
  const [closedProjectOffsets, setClosedProjectOffsets] = useState([0])
  const [closedRunStatus, setClosedRunStatus] = useState<AgentRuntimeRunListStatus>('ended')
  const [closedRunPage, setClosedRunPage] = useState(0)
  const [closedRunCursors, setClosedRunCursors] = useState<Array<string | undefined>>([undefined])
  useEffect(() => {
    if (pagingScope === scopeKey) return
    setOffsets([0])
    setProjectPage(0)
    setRealProjectPage(0)
    setCursors([undefined])
    setActivityPage(0)
    setCompletedPage(0)
    setCompletedCursors([undefined])
    setRoutinePage(1)
    setRoutineOpen({})
    setRoutineRunOffsets({})
    setGoalOpen({})
    setClosedProjectPage(0)
    setClosedProjectOffsets([0])
    setClosedProjectStatus('completed')
    setClosedSource('tasks')
    setClosedRunPage(0)
    setClosedRunCursors([undefined])
    setClosedRunStatus('ended')
    setPagingScope(scopeKey)
  }, [scopeKey, pagingScope])
  const [routineStorageLoaded, setRoutineStorageLoaded] = useState<string | null>(null)
  useEffect(() => {
    if (!scopeReady) return
    try {
      const stored = JSON.parse(
        window.localStorage.getItem(`work:routine-state:${scopeKey}`) ?? '{}'
      )
      setRoutinePage(Number.isInteger(stored.page) && stored.page > 0 ? stored.page : 1)
      setRoutineOpen(stored.open && typeof stored.open === 'object' ? stored.open : {})
    } catch {
      setRoutinePage(1)
      setRoutineOpen({})
    }
    setRoutineStorageLoaded(scopeKey)
  }, [scopeReady, scopeKey])
  useEffect(() => {
    if (!scopeReady || routineStorageLoaded !== scopeKey) return
    try {
      window.localStorage.setItem(
        `work:routine-state:${scopeKey}`,
        JSON.stringify({ page: routinePage, open: routineOpen })
      )
    } catch {
      /* Browser storage may be unavailable. */
    }
  }, [scopeReady, scopeKey, routineStorageLoaded, routinePage, routineOpen])
  const projects = useQuery({
    queryKey: [...prefix, 'initiatives', view === 'flow' ? 'active' : 'all', offsets[projectPage]],
    queryFn: async () =>
      validateWorkProjects(
        await getInitiativesPage({
          limit: WORK_READ_PAGE_SIZE,
          offset: offsets[projectPage],
          ...(view === 'flow' ? { status: 'active' as const } : {}),
        })
      ),
    enabled: scopeReady && (view === 'timeline' || view === 'flow'),
  })
  const realProjectStatus: WorkProjectStatus | undefined = view === 'flow' ? 'active' : undefined
  const realProjects = useQuery({
    queryKey: [...prefix, 'true-projects', realProjectStatus ?? 'all', realProjectPage],
    queryFn: () =>
      getWorkProjectsPage({
        page: realProjectPage + 1,
        page_size: WORK_READ_PAGE_SIZE,
        ...(realProjectStatus ? { status: realProjectStatus } : {}),
      }),
    enabled: scopeReady && (view === 'timeline' || view === 'flow'),
  })
  const closedProjects = useQuery({
    queryKey: [
      ...prefix,
      'closed-initiatives',
      closedProjectStatus,
      closedProjectOffsets[closedProjectPage],
    ],
    queryFn: async () =>
      validateWorkProjects(
        await getInitiativesPage({
          limit: WORK_READ_PAGE_SIZE,
          offset: closedProjectOffsets[closedProjectPage],
          status: closedProjectStatus,
        })
      ),
    enabled: scopeReady && view === 'flow' && closedOpen && closedSource === 'projects',
  })
  const closedRuns = useQuery({
    queryKey: [...prefix, 'closed-agent-runs', closedRunStatus, closedRunCursors[closedRunPage]],
    queryFn: async () =>
      validateWorkAgentRuns(
        await getAgentRuntimeRunsPage({
          status: closedRunStatus,
          cursor: closedRunCursors[closedRunPage],
          limit: WORK_READ_PAGE_SIZE,
        })
      ),
    enabled: scopeReady && view === 'flow' && closedOpen && closedSource === 'agentRuns',
  })
  const activity = useQuery({
    queryKey: [...prefix, 'active-work', cursors[activityPage]],
    queryFn: async () =>
      validateWorkActivity(
        await getActiveWorkPage({ limit: WORK_READ_PAGE_SIZE, cursor: cursors[activityPage] })
      ),
    enabled: scopeReady && view === 'flow',
  })
  const completed = useQuery({
    queryKey: [...prefix, 'completed-work', completedCursors[completedPage]],
    queryFn: async () =>
      validateWorkCompleted(
        await getCompletedWorkPage({
          limit: WORK_READ_PAGE_SIZE,
          cursor: completedCursors[completedPage],
        })
      ),
    enabled: scopeReady && view === 'flow' && closedOpen,
  })
  const routines = useQuery({
    queryKey: [...prefix, 'scheduled-automations'],
    queryFn: async () => validateWorkRoutines(await getAutomations()),
    enabled: scopeReady && view === 'flow',
    refetchInterval: 10_000,
  })
  const scheduleIds = Object.keys(routineOpen).filter((id) => routineOpen[id])
  const scheduleQueries = useQueries({
    queries: scheduleIds.map((id) => ({
      queryKey: [...prefix, 'automation-schedule', id],
      queryFn: async () => validateWorkSchedule(await getAutomationById(id)),
      enabled: scopeReady && view === 'flow',
      refetchInterval: 10_000,
    })),
  })
  const routineRunQueries = useQueries({
    queries: scheduleIds.map((id) => ({
      queryKey: [...prefix, 'automation-runs', id, routineRunOffsets[id] ?? 0],
      queryFn: async () =>
        validateWorkRoutineRuns(
          await getAutomationRunsPage(id, WORK_READ_PAGE_SIZE, routineRunOffsets[id] ?? 0)
        ),
      enabled: scopeReady && view === 'flow',
      refetchInterval: 10_000,
    })),
  })
  const goalIds = Object.keys(goalOpen).filter((id) => goalOpen[id])
  const goalQueries = useQueries({
    queries: goalIds.map((id) => ({
      queryKey: [...prefix, 'initiative-goals', id],
      queryFn: async () => validateWorkGoals(await getInitiativeGoals(id)),
      enabled: scopeReady && view === 'timeline',
    })),
  })
  const schedules: Record<string, (typeof scheduleQueries)[number]> = {}
  scheduleIds.forEach((id, index) => {
    schedules[id] = scheduleQueries[index]
  })
  const routineRuns: Record<string, (typeof routineRunQueries)[number]> = {}
  scheduleIds.forEach((id, index) => {
    routineRuns[id] = routineRunQueries[index]
  })
  const goals: Record<string, (typeof goalQueries)[number]> = {}
  goalIds.forEach((id, index) => {
    goals[id] = goalQueries[index]
  })
  return {
    scopeReady,
    scopeLoading: loading || (scope !== null && !scopeReady),
    projects,
    realProjects,
    closedProjects,
    closedSource,
    setClosedSource,
    closedProjectStatus,
    closedProjectPage,
    changeClosedProjectStatus: (status: 'completed' | 'archived') => {
      setClosedProjectStatus(status)
      setClosedProjectPage(0)
      setClosedProjectOffsets([0])
    },
    previousClosedProjects: () => setClosedProjectPage((page) => Math.max(0, page - 1)),
    nextClosedProjects: () => {
      const next = closedProjects.data?.next_offset
      if (!closedProjects.data?.has_more || next === null || next === undefined) return
      setClosedProjectOffsets((values) => [...values.slice(0, closedProjectPage + 1), next])
      setClosedProjectPage((page) => page + 1)
    },
    closedRuns,
    closedRunStatus,
    closedRunPage,
    changeClosedRunStatus: (status: AgentRuntimeRunListStatus) => {
      setClosedRunStatus(status)
      setClosedRunPage(0)
      setClosedRunCursors([undefined])
    },
    previousClosedRuns: () => setClosedRunPage((page) => Math.max(0, page - 1)),
    nextClosedRuns: () => {
      const next = closedRuns.data?.next_cursor
      if (!closedRuns.data?.has_more || !next) return
      setClosedRunCursors((values) => [...values.slice(0, closedRunPage + 1), next])
      setClosedRunPage((page) => page + 1)
    },
    completed,
    completedPage,
    previousCompleted: () => setCompletedPage((page) => Math.max(0, page - 1)),
    nextCompleted: () => {
      const next = completed.data?.next_cursor
      if (!completed.data?.has_more || !next) return
      setCompletedCursors((values) => [...values.slice(0, completedPage + 1), next])
      setCompletedPage((page) => page + 1)
    },
    activity,
    routines,
    scheduled: scopeReady
      ? (routines.data?.filter((item) => item.trigger?.trigger_type === 'schedule') ?? [])
      : [],
    routineOpen,
    routineRuns,
    routineRunOffsets,
    goalOpen,
    schedules,
    goals,
    toggleRoutine: (id: string, open: boolean) =>
      setRoutineOpen((values) => ({ ...values, [id]: open })),
    previousRoutineRuns: (id: string) =>
      setRoutineRunOffsets((values) => ({
        ...values,
        [id]: Math.max(0, (values[id] ?? 0) - WORK_READ_PAGE_SIZE),
      })),
    nextRoutineRuns: (id: string) => {
      const next = routineRuns[id]?.data?.next_offset
      if (!routineRuns[id]?.data?.has_more || next === null || next === undefined) return
      setRoutineRunOffsets((values) => ({ ...values, [id]: next }))
    },
    toggleGoal: (id: string, open: boolean) => setGoalOpen((values) => ({ ...values, [id]: open })),
    projectPage,
    realProjectPage,
    activityPage,
    routinePage,
    setRoutinePage,
    previousProjects: () => setProjectPage((page) => Math.max(0, page - 1)),
    nextProjects: () => {
      const next = projects.data?.next_offset
      if (!projects.data?.has_more || next === null || next === undefined) return
      setOffsets((values) => [...values.slice(0, projectPage + 1), next])
      setProjectPage((page) => page + 1)
    },
    previousRealProjects: () => setRealProjectPage((page) => Math.max(0, page - 1)),
    nextRealProjects: () => {
      if (!realProjects.data?.page_info.has_next_page) return
      setRealProjectPage((page) => page + 1)
    },
    previousActivity: () => setActivityPage((page) => Math.max(0, page - 1)),
    nextActivity: () => {
      const next = activity.data?.next_cursor
      if (!activity.data?.has_more || !next) return
      setCursors((values) => [...values.slice(0, activityPage + 1), next])
      setActivityPage((page) => page + 1)
    },
    pending:
      scopeReady &&
      ((view === 'flow' &&
        (projects.isFetching ||
          realProjects.isFetching ||
          activity.isFetching ||
          completed.isFetching ||
          routines.isFetching ||
          scheduleQueries.some((query) => query.isFetching) ||
          routineRunQueries.some((query) => query.isFetching) ||
          (closedOpen &&
            ((closedSource === 'projects' && closedProjects.isFetching) ||
              (closedSource === 'agentRuns' && closedRuns.isFetching))))) ||
        (view === 'timeline' &&
          (projects.isFetching ||
            realProjects.isFetching ||
            goalQueries.some((query) => query.isFetching)))),
  }
}

const projectSchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string().min(1),
        hat_id: z.string().min(1),
        name: z.string(),
        definition: z.string().nullable(),
        status: z.enum(['active', 'paused', 'completed', 'archived']),
        start_date: z.string().nullable(),
        target_date: z.string().nullable(),
        end_date: z.string().nullable(),
        created_at: z.string(),
        updated_at: z.string(),
      })
    ),
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    has_more: z.boolean(),
    next_offset: z.number().int().nonnegative().nullable(),
  })
  .refine((page) => !page.has_more || (page.next_offset !== null && page.next_offset > page.offset))
const goalSchema = z.array(
  z.object({
    id: z.string().min(1),
    title: z.string(),
    metric_id: z.string(),
    target_value: z.string(),
    current_value: z.string().nullable().optional(),
    progress_pct: z.number().finite().optional(),
    metric_label: z.string().nullable().optional(),
    metric_unit: z.string().nullable().optional(),
  })
)
export function validateWorkProjects(page: InitiativePage): InitiativePage {
  projectSchema.parse(page)
  return page
}
export function validateWorkGoals(items: InitiativeGoal[]): InitiativeGoal[] {
  goalSchema.parse(items)
  return items
}
