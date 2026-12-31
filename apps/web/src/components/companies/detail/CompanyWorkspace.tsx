'use client'

import { RecordFilesSection } from '@/components/dam/RecordFilesSection'
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { EntityKnowledgePanel } from '@/components/knowledge/EntityKnowledgePanel'
import { ObjectWikiBoundary } from '@/components/knowledge/ObjectWikiBoundary'
import {
  Alert,
  Button,
  ListRail,
  ListRailGroup,
  ListRailHint,
  ListRailItem,
  PanelCard,
  SaraIcon,
  Sheet,
  SheetContent,
  StatusDot,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  WorkspaceLayout,
  type IconName,
} from '@/design-system'
import {
  createCompanyMasterPlan,
  getCompanyDetails,
  type CompanyCanonicalPlan,
  type CompanyMasterPlan,
} from '@/lib/api/companies'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { CompanyDetailHeader } from '../CompanyDetailHeader'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { AuthContext } from '@/lib/supabase/auth-context'
import { toast } from '@/lib/toast'
import {
  companyMasterPlanOptions,
  invalidateCompaniesLists,
  useCompaniesListIdentity,
} from '@/lib/queries/companies'
import { isCompanyReadDenied } from '@/lib/queries/companies/cache-scope'
import { CompanyLabelsRow } from './CompanyLabelsRow'
import { CompanyAnalyticsDashboard } from '../CompanyAnalyticsDashboard'
import { CompanyContactsList } from '../CompanyContactsList'
import { CompanyAssignmentsPanel } from './CompanyAssignmentsPanel'
import { CompanyProjectsList, type CompanyProject } from '../CompanyProjectsList'
import { CompanyDocumentsPanel } from './CompanyDocumentsPanel'
import { CompanyCanonicalPlanView } from './CompanyCanonicalPlanView'
import { CompanyIntelligencePanel } from './CompanyIntelligencePanel'
import { CompanyDeliverySummary } from './CompanyDeliverySummary'
import { CompanyMasterPlanPanel } from './CompanyMasterPlanPanel'
import { CompanyCanonicalTasks } from './CompanyCanonicalTasks'
import { CompanyNotesPanel } from './CompanyNotesPanel'
import { CompanyNewsPanel } from './CompanyNewsPanel'
import { CompanyOverviewWork } from './CompanyOverviewWork'
import { CompanyProjectFocus, type ProjectView } from './CompanyProjectFocus'
import { CompanySuggestionsPanel } from './CompanySuggestionsPanel'
import { CompanyWorkCreateDialog } from './CompanyWorkCreateDialog'
import {
  CompanyWorkReadState,
  CompanyWorkView,
  type CompanyWorkspaceTask,
} from './CompanyWorkViews'
import { useCompanyTasks } from './useCompanyTasks'
import { CompanyDetailsView } from './CompanyDetailsView'
import { CompanySetupBanner, useCompanySetupInline } from './CompanySetupInline'
import type { CompanyProfile } from '@/lib/api/company-profile'
import { PlanSections } from './PanelParts'
import styles from './company-workspace.module.css'

export interface CompanyWorkspaceCompany {
  is_active?: boolean
  id: string
  name: string
  website?: string | null
  industry?: string | null
  size?: string | null
  created_at: string
  updated_at: string
}

export interface CompanyWorkspaceContact {
  id: string
  first_name: string
  last_name: string
  email?: string | null
  phone?: string | null
  role_title?: string | null
  department?: string | null
  is_primary?: boolean
}

interface CompanyWorkspaceProps {
  company: CompanyWorkspaceCompany
  profile: CompanyProfile
  tenantId: string
  contacts: CompanyWorkspaceContact[]
  contactOptions: Array<{
    id: string
    first_name: string
    last_name: string
    email?: string | null
  }>
  projects: CompanyProject[]
  tasks?: CompanyWorkspaceTask[]
  canonicalPlan?: CompanyCanonicalPlan
  /**
   * The object-wiki UI switch (`SARA_AU6_WIKI_UI_ENABLED`, default on), resolved on the server by
   * the route. Off hides the company wiki section and leaves the legacy knowledge card as it is.
   */
  wikiEnabled?: boolean
}

type PrimaryView =
  | 'overview'
  | 'details'
  | 'plan'
  | 'table'
  | 'board'
  | 'timeline'
  | 'knowledge'
  | 'notes'
  | 'documents'
  | 'news'
  | 'suggestions'

type WorkspaceSection =
  | 'summary'
  | 'knowledge'
  | 'notes'
  | 'documents'
  | 'decisions'
  | 'requests'
  | 'oneOffs'
  | 'routines'
  | 'agents'

const PRIMARY_VIEWS: Array<{ key: PrimaryView; icon: IconName }> = [
  { key: 'overview', icon: 'navigation.dashboard' },
  { key: 'details', icon: 'action.columns' },
  { key: 'plan', icon: 'entity.file' },
  { key: 'table', icon: 'entity.table' },
  { key: 'board', icon: 'entity.project' },
  { key: 'timeline', icon: 'navigation.calendar' },
  { key: 'news', icon: 'entity.article' },
  { key: 'suggestions', icon: 'entity.proposal' },
]

const PROJECT_VIEWS: Array<{ key: ProjectView; icon: IconName }> = [
  { key: 'plan', icon: 'entity.file' },
  { key: 'table', icon: 'entity.table' },
  { key: 'board', icon: 'entity.project' },
  { key: 'timeline', icon: 'navigation.calendar' },
  { key: 'knowledge', icon: 'navigation.knowledge' },
  { key: 'notes', icon: 'entity.note' },
  { key: 'documents', icon: 'entity.file' },
]

const WORKSPACE_SECTIONS: Array<{ key: WorkspaceSection; icon: IconName }> = [
  { key: 'summary', icon: 'navigation.dashboard' },
  { key: 'knowledge', icon: 'navigation.knowledge' },
  { key: 'notes', icon: 'entity.note' },
  { key: 'documents', icon: 'entity.file' },
  { key: 'decisions', icon: 'navigation.decisions' },
]

const OTHER_WORK_SECTIONS: Array<{
  key: Extract<WorkspaceSection, 'requests' | 'oneOffs' | 'routines'>
  icon: IconName
}> = [
  { key: 'requests', icon: 'navigation.inbox' },
  { key: 'oneOffs', icon: 'field.select' },
  { key: 'routines', icon: 'status.recurring' },
]

const DECIDED_PROPOSAL_STATUSES = ['accepted', 'rejected', 'executed'] as const

function websiteDomain(value: string | null | undefined): string | null {
  if (!value?.trim()) return null
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname || null
  } catch {
    return null
  }
}

function AvailabilityNote({ requirement }: { requirement: string }) {
  const t = useTranslations('crm.companiesWorkspace')
  return (
    <Alert
      tone="amber"
      density="compact"
      role="note"
      description={t('availability.unavailableSentence', { requirement })}
    />
  )
}

function projectStatusTone(status: string): 'success' | 'danger' | 'warning' | 'info' | 'neutral' {
  const normalized = status.trim().toLowerCase()
  if (['done', 'completed'].includes(normalized)) return 'success'
  if (['blocked', 'cancelled', 'failed'].includes(normalized)) return 'danger'
  if (['paused', 'review', 'on_hold'].includes(normalized)) return 'warning'
  if (['active', 'in_progress', 'in-progress'].includes(normalized)) return 'info'
  return 'neutral'
}

function WorkspaceUnavailable({ view }: { view: Exclude<PrimaryView, 'overview' | 'details'> }) {
  const t = useTranslations('crm.companiesWorkspace')
  const requirement = t(`availability.${view}`)
  return (
    <PanelCard title={t(`tabs.${view}`)}>
      <AvailabilityNote requirement={requirement} />
    </PanelCard>
  )
}

function CompanyPlanUnavailable() {
  const t = useTranslations('crm.companiesWorkspace')
  return (
    <PanelCard
      title={t('plan.nativeHeading')}
      icon="entity.article"
      description={t('plan.nativeDescription')}
    >
      <PlanSections
        label={t('tabs.plan')}
        titles={(
          ['ourGoals', 'theirGoals', 'together', 'agreements', 'openQuestions', 'history'] as const
        ).map((key) => t(`plan.${key}`))}
      />
      <AvailabilityNote requirement={t('availability.plan')} />
    </PanelCard>
  )
}

function WorkspaceContentPanel({
  activeTabValue,
  children,
}: {
  activeTabValue: string
  children: ReactNode
}) {
  return activeTabValue === '__rail' ? (
    <div className={styles.railPanel}>{children}</div>
  ) : (
    <TabsContent value={activeTabValue}>{children}</TabsContent>
  )
}

function SecondaryUnavailable({
  section,
}: {
  section: Exclude<WorkspaceSection, 'summary' | 'knowledge'>
}) {
  const t = useTranslations('crm.companiesWorkspace')
  const requirement = t(`availability.${section}`)
  return (
    <PanelCard title={t(`sections.${section}`)}>
      <AvailabilityNote requirement={requirement} />
    </PanelCard>
  )
}

function AdditionalUnavailable({ section }: { section: 'requests' | 'oneOffs' | 'routines' }) {
  const t = useTranslations('crm.companiesWorkspace')
  const label = t(`sections.${section}`)
  return (
    <PanelCard title={label} aside={t('sections.otherWork')}>
      <Alert
        tone="amber"
        density="compact"
        role="note"
        description={t('availability.otherWorkSentence', { area: label.toLocaleLowerCase() })}
      />
    </PanelCard>
  )
}

export function CompanyWorkspace({
  company: initialCompany,
  profile: initialProfile,
  tenantId,
  contacts,
  contactOptions,
  projects,
  tasks,
  canonicalPlan,
  wikiEnabled = true,
}: CompanyWorkspaceProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const tIndex = useTranslations('crm.companiesIndex')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const authenticatedUser = useContext(AuthContext)?.user ?? null
  const queryClient = useQueryClient()
  const [activeWorkspaceId, setActiveWorkspaceIdState] = useState(() =>
    authenticatedUser?.id ? getActiveWorkspaceId(authenticatedUser.id) : null
  )
  const [view, setView] = useState<PrimaryView>('overview')
  const [section, setSection] = useState<WorkspaceSection>('summary')
  const [workCreateOpen, setWorkCreateOpen] = useState(false)
  const [selectedProject, setSelectedProject] = useState<CompanyProject | null>(null)
  const [projectView, setProjectView] = useState<ProjectView>('plan')
  const [railOpen, setRailOpen] = useState(true)
  const [mobileRailOpen, setMobileRailOpen] = useState(false)
  const [companySnapshot, setCompanySnapshot] = useState(initialCompany)
  const [profileSnapshot, setProfileSnapshot] = useState(initialProfile)
  const companyIdRef = useRef(initialCompany.id)
  companyIdRef.current = initialCompany.id
  const companyReadIdRef = useRef(0)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const layoutRef = useRef<HTMLDivElement>(null)
  const primaryTabsRef = useRef<HTMLDivElement>(null)
  const company = companySnapshot.id === initialCompany.id ? companySnapshot : initialCompany
  const profile = companySnapshot.id === initialCompany.id ? profileSnapshot : initialProfile

  useEffect(() => {
    companyReadIdRef.current += 1
    setCompanySnapshot(initialCompany)
    setProfileSnapshot(initialProfile)
  }, [initialCompany, initialProfile])

  useEffect(() => {
    const userId = authenticatedUser?.id
    if (!userId) {
      setActiveWorkspaceIdState(null)
      return
    }

    const syncActiveWorkspace = () => {
      setActiveWorkspaceIdState(getActiveWorkspaceId(userId))
    }
    syncActiveWorkspace()
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, syncActiveWorkspace)
    return () => window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, syncActiveWorkspace)
  }, [authenticatedUser?.id])

  const companyIdentity = useCompaniesListIdentity()
  const masterPlanOptions = useMemo(
    () => companyMasterPlanOptions(companyIdentity, company.id),
    [company.id, companyIdentity]
  )
  const masterPlanRead = useQuery(masterPlanOptions)
  const masterPlanKey = masterPlanOptions.queryKey
  const masterPlan = masterPlanRead.data ?? null

  const reconcileMasterPlan = useCallback(
    async (plan: CompanyMasterPlan, queryKey = masterPlanKey) => {
      await queryClient.cancelQueries({ queryKey, exact: true })
      const current = queryClient.getQueryState(queryKey)
      if (!current || isCompanyReadDenied(current.error)) return
      queryClient.setQueryData(queryKey, plan)
      await queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' })
    },
    [masterPlanKey, queryClient]
  )

  const {
    mutate: ensureMasterPlan,
    reset: resetMasterPlanEnsure,
    variables: ensureTarget,
    isError: ensureFailed,
    isPending: ensurePending,
  } = useMutation({
    mutationFn: ({ companyId }: { companyId: string; queryKey: typeof masterPlanKey }) =>
      createCompanyMasterPlan(companyId),
    onSuccess: (plan, { queryKey }) => reconcileMasterPlan(plan, queryKey),
    onError: (_error, { queryKey }) => queryClient.invalidateQueries({ queryKey, exact: true }),
  })

  const refreshMasterPlan = useCallback(
    () =>
      queryClient.invalidateQueries(
        { queryKey: masterPlanKey, exact: true },
        { throwOnError: true }
      ),
    [masterPlanKey, queryClient]
  )
  const retryMasterPlanEnsure = useCallback(() => {
    resetMasterPlanEnsure()
    void refreshMasterPlan().catch(() => undefined)
  }, [refreshMasterPlan, resetMasterPlanEnsure])

  const ensureNeeded = Boolean(
    companyIdentity && masterPlan?.state === 'none' && !masterPlanRead.isError
  )
  const ensureAttempted = ensureTarget?.companyId === company.id
  useEffect(() => {
    if (ensureNeeded && !ensureAttempted && !masterPlanRead.isFetching) {
      ensureMasterPlan({ companyId: company.id, queryKey: masterPlanKey })
    }
  }, [
    company.id,
    ensureAttempted,
    ensureMasterPlan,
    ensureNeeded,
    masterPlanKey,
    masterPlanRead.isFetching,
  ])

  const masterPlanLoadFailed =
    masterPlanRead.isError || Boolean(ensureNeeded && ensureAttempted && ensureFailed)
  const masterPlanLoading =
    masterPlanRead.isPending || (ensureNeeded && (!ensureAttempted || ensurePending))

  useLayoutEffect(() => {
    const workspace = workspaceRef.current
    const layout = layoutRef.current
    const tabStrip = primaryTabsRef.current
    if (!workspace || !layout || !tabStrip) return

    const syncContentAlignment = () => {
      const scrollRegion = layout.querySelector<HTMLElement>('[data-sara-scroll-owner="workspace"]')
      if (!scrollRegion) return
      const workspaceRect = workspace.getBoundingClientRect()
      const scrollRect = scrollRegion.getBoundingClientRect()
      // Under 860 px the rail lives in a sheet and the title cell holds only its button (see the CSS).
      const compact = workspaceRect.width <= 860
      const contentInset = compact ? 16 : Math.max(32, (scrollRegion.clientWidth - 1180) / 2 + 32)
      const railOffset = scrollRect.left - workspaceRect.left
      const identityWidth = compact
        ? 48
        : railOffset > 0.5
          ? 240
          : Math.min(240, Math.max(28, contentInset - 1))
      const contentLeft = scrollRect.left + contentInset
      const tabInset = Math.max(0, contentLeft - (workspaceRect.left + identityWidth) - 1)
      const identityPaddingStart = Math.min(20, Math.max(0, (identityWidth - 28) / 2))
      const identityPaddingEnd = Math.min(
        12,
        Math.max(0, identityWidth - 28 - identityPaddingStart)
      )
      const identityGap = Math.min(
        10,
        Math.max(0, identityWidth - 28 - identityPaddingStart - identityPaddingEnd)
      )

      workspace.style.setProperty('--company-content-inline-inset', `${contentInset}px`)
      workspace.style.setProperty('--company-title-cell-width', `${identityWidth}px`)
      workspace.style.setProperty('--company-tabs-inline-inset', `${tabInset}px`)
      workspace.style.setProperty('--company-title-cell-padding-start', `${identityPaddingStart}px`)
      workspace.style.setProperty('--company-title-cell-padding-end', `${identityPaddingEnd}px`)
      workspace.style.setProperty('--company-title-cell-gap', `${identityGap}px`)
    }

    syncContentAlignment()
    const observer = new ResizeObserver(syncContentAlignment)
    observer.observe(workspace)
    observer.observe(layout)
    const scrollRegion = layout.querySelector<HTMLElement>('[data-sara-scroll-owner="workspace"]')
    if (scrollRegion) observer.observe(scrollRegion)
    window.addEventListener('resize', syncContentAlignment)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', syncContentAlignment)
    }
  }, [railOpen])

  const selectView = (next: PrimaryView) => {
    setSelectedProject(null)
    setView(next)
    setSection('summary')
  }

  const selectSection = (next: WorkspaceSection) => {
    setSelectedProject(null)
    setSection(next)
    setView('overview')
  }

  const activePrimary = section === 'summary' ? view : null
  const projectNames = new Map(projects.map((project) => [project.id, project.name]))
  const suggestionProjects = useMemo(
    () => projects.map((project) => ({ id: project.id, name: project.name })),
    [projects]
  )
  const taskIdentity = useMemo(() => {
    if (!authenticatedUser?.id) return null
    return {
      userId: authenticatedUser.id,
      tenantId,
      workspaceId: activeWorkspaceId ?? tenantId,
    }
  }, [activeWorkspaceId, authenticatedUser, tenantId])
  const reconcileCompanyProfile = useCallback(async () => {
    const targetCompanyId = company.id
    const readId = ++companyReadIdRef.current
    const details = await getCompanyDetails(targetCompanyId)
    if (companyIdRef.current !== targetCompanyId || companyReadIdRef.current !== readId) return
    setCompanySnapshot(details.company)
    setProfileSnapshot(details.profile)
    if (taskIdentity) void invalidateCompaniesLists(queryClient, taskIdentity)
  }, [company.id, queryClient, taskIdentity])
  const handleCompanyProfileChanged = useCallback(() => {
    void reconcileCompanyProfile().catch(() => {
      toast.error({ title: t('setupInline.readFailed') })
    })
  }, [reconcileCompanyProfile, t])
  const setupModel = useCompanySetupInline(companyIdentity, company.id, reconcileCompanyProfile)
  const taskRead = useCompanyTasks(taskIdentity, company.id, tasks)
  const tabLabel = (key: PrimaryView | ProjectView) => {
    if (key === 'knowledge' || key === 'notes' || key === 'documents') {
      return t(`sections.${key}`)
    }
    return t(`tabs.${key}`)
  }
  const projectTasks =
    selectedProject && taskRead.status === 'loaded'
      ? taskRead.tasks.filter((task) => task.project_id === selectedProject.id)
      : []
  const taskCount =
    taskRead.status === 'loaded'
      ? selectedProject
        ? projectTasks.length
        : taskRead.tasks.length
      : null

  const openProject = (project: CompanyProject) => {
    setSelectedProject(project)
    setProjectView('plan')
  }

  const backToSummary = () => {
    setSelectedProject(null)
    setView('overview')
    setSection('summary')
  }

  const railCountUnknown = { countUnknown: true, countTitle: tIndex('unavailableCount') }

  const workspaceNavigation = (onNavigate?: () => void) => {
    const sectionItem = (key: WorkspaceSection, icon: IconName, label: string) => (
      <ListRailItem
        key={key}
        icon={icon}
        label={label}
        current={
          !selectedProject &&
          (key === 'summary' ? section === 'summary' : view === 'overview' && section === key)
        }
        {...railCountUnknown}
        onClick={() => {
          selectSection(key)
          onNavigate?.()
        }}
      />
    )
    return (
      <div className={styles.railPane}>
        <ListRail label={t('sections.work')}>
          <ListRailGroup>
            {WORKSPACE_SECTIONS.map(({ key, icon }) =>
              sectionItem(key, icon, t(`sections.${key}`))
            )}
          </ListRailGroup>

          <ListRailGroup
            heading={t('sections.projects')}
            action={
              projects.length > 0 ? (
                <span
                  className={styles.railCount}
                  title={t('counts.projectCount', { count: projects.length })}
                >
                  {projects.length}
                </span>
              ) : undefined
            }
          >
            {projects.map((project) => (
              <ListRailItem
                key={project.id}
                leading={<StatusDot tone={projectStatusTone(project.status)} />}
                label={project.name}
                title={project.name}
                current={selectedProject?.id === project.id}
                onClick={() => {
                  openProject(project)
                  onNavigate?.()
                }}
              />
            ))}
          </ListRailGroup>
          {projects.length ? null : <ListRailHint>{t('projects.empty')}</ListRailHint>}
          <ListRailHint>{t('projects.lanesUnavailable')}</ListRailHint>

          <ListRailGroup
            heading={t('sections.otherWork')}
            action={
              <span className={styles.railCount} title={tIndex('unavailableCount')}>
                ?
              </span>
            }
          >
            {OTHER_WORK_SECTIONS.map(({ key, icon }) =>
              sectionItem(key, icon, t(`sections.${key}`))
            )}
          </ListRailGroup>
        </ListRail>

        <div className={styles.railFooter}>
          <ListRailGroup>
            {sectionItem('agents', 'navigation.contacts', t('sections.contactsAgents'))}
          </ListRailGroup>
        </div>
      </div>
    )
  }

  const activeTabValue = selectedProject ? projectView : (activePrimary ?? '__rail')
  return (
    <Tabs
      size="xs"
      className={styles.workspace}
      ref={workspaceRef}
      value={activeTabValue}
      onValueChange={(value) => {
        if (selectedProject) setProjectView(value as ProjectView)
        else selectView(value as PrimaryView)
      }}
    >
      <div className={styles.workspaceTop}>
        <div className={styles.railIdentity}>
          <span className={styles.desktopOnly}>
            <Button
              variant="ghost"
              appearance="toolbar"
              iconOnly
              icon={railOpen ? 'action.closeLeftPanel' : 'action.openLeftPanel'}
              onClick={() => setRailOpen((open) => !open)}
              aria-label={t(railOpen ? 'actions.hideNavigation' : 'actions.showNavigation')}
              title={t(railOpen ? 'actions.hideNavigation' : 'actions.showNavigation')}
              aria-expanded={railOpen}
            />
          </span>
          <span className={styles.mobileOnly}>
            <Button
              variant="ghost"
              appearance="toolbar"
              iconOnly
              icon="action.openLeftPanel"
              onClick={() => setMobileRailOpen(true)}
              aria-label={t('actions.showNavigation')}
            />
          </span>
          <strong title={company.name}>{company.name}</strong>
          {projects.length > 0 ? (
            <span
              className={styles.railCount}
              title={t('counts.projectCount', { count: projects.length })}
              aria-label={t('counts.projectCount', { count: projects.length })}
            >
              {projects.length}
            </span>
          ) : null}
        </div>
        <div className={styles.primaryTabsViewport}>
          <TabsList
            className={styles.primaryTabs}
            aria-label={t('overview.heading')}
            ref={primaryTabsRef}
          >
            {(selectedProject ? PROJECT_VIEWS : PRIMARY_VIEWS).map(({ key, icon }) => (
              <TabsTrigger value={key} key={key}>
                <span className={styles.tabContent}>
                  <span className={styles.tabIcon}>
                    <SaraIcon name={icon} size="sm" decorative />
                  </span>
                  <span>{tabLabel(key)}</span>
                  {(key === 'table' || key === 'board') && (taskCount === null || taskCount > 0) ? (
                    <small
                      className={styles.tabCount}
                      aria-label={
                        taskCount === null
                          ? t('counts.unknownDescription')
                          : t('counts.taskCount', { count: taskCount })
                      }
                      title={
                        taskCount === null
                          ? t('counts.unknownDescription')
                          : t('counts.taskCount', { count: taskCount })
                      }
                    >
                      {taskCount ?? '?'}
                    </small>
                  ) : null}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <div className={styles.workAction}>
          <Button
            size="sm"
            foldLabel
            leadingIcon="action.create"
            title={t('actions.addWork')}
            onClick={() => setWorkCreateOpen(true)}
          >
            {t('actions.addWork')}
          </Button>
        </div>
      </div>

      <WorkspaceLayout
        ref={layoutRef}
        scrollRegionLabel={company.name}
        aside={railOpen ? workspaceNavigation() : undefined}
        asideLabel={t('sections.work')}
      >
        <WorkspaceContentPanel activeTabValue={activeTabValue}>
          <main className={styles.content}>
            {!selectedProject && view === 'details' ? null : (
              <>
                <CompanyDetailHeader
                  company={company}
                  logoAsset={profile.logo_asset}
                  tenantId={tenantId}
                  showActions={false}
                  isOverview={!selectedProject && view === 'overview'}
                  setupModel={setupModel}
                />
                {!selectedProject && view === 'overview' && section === 'summary' ? (
                  <CompanySetupBanner
                    model={setupModel}
                    onJumpToReview={() => {
                      setView('details')
                      setSection('summary')
                    }}
                  />
                ) : null}
                <div className={styles.labels}>
                  <CompanyLabelsRow companyId={company.id} />
                </div>
              </>
            )}

            {selectedProject ? (
              <div className={styles.projectCrumb}>
                <Button
                  variant="ghost"
                  size="sm"
                  leadingIcon="navigation.back"
                  onClick={backToSummary}
                >
                  {t('projects.backToSummary')}
                </Button>
                <SaraIcon name="navigation.chevronRight" size="xs" decorative />
                <strong>{selectedProject.name}</strong>
              </div>
            ) : null}

            {!selectedProject && view === 'overview' && section === 'summary' ? (
              <div className={styles.summary}>
                <CompanyAnalyticsDashboard
                  analytics={{ total_people: contacts.length, total_projects: projects.length }}
                />

                <CompanyIntelligencePanel companyId={company.id} compact />

                <CompanySuggestionsPanel
                  companyId={company.id}
                  projects={suggestionProjects}
                  title={t('intelligence.needsYou')}
                  pendingOnly
                />

                {canonicalPlan ? (
                  <CompanyDeliverySummary
                    plan={canonicalPlan}
                    companyId={company.id}
                    contacts={contacts}
                  />
                ) : null}

                {taskRead.status === 'loaded' ? (
                  <CompanyOverviewWork tasks={taskRead.tasks} />
                ) : null}

                <CompanyProjectsList
                  projects={projects}
                  onOpenProject={openProject}
                  tasks={taskRead.status === 'loaded' ? taskRead.tasks : []}
                  tasksState={taskRead.status}
                />

                <RecordFilesSection entityType="company" entityId={company.id} />
              </div>
            ) : null}

            {/*
             * The company wiki over Atomic Units (plan item AU6.company-wiki), wiring only: the
             * component the initiative page and the memory inspector render, with its own states
             * and copy. It sits ABOVE the legacy knowledge card, which stays — `ai_knowledge_record`
             * remains the primary store until AU6.consumer-migration. `legacyFallback` is empty
             * on purpose: the legacy card is rendered below in every state, and handing it in
             * here would show it twice whenever the wiki is not ready.
             */}
            {wikiEnabled &&
            !selectedProject &&
            ((view === 'overview' && section === 'knowledge') || view === 'knowledge') ? (
              <div className={styles.wiki} data-testid="company-object-wiki">
                <ObjectWikiBoundary
                  enabled
                  objectType="company"
                  objectId={company.id}
                  displayName={company.name}
                  legacyFallback={null}
                />
              </div>
            ) : null}

            {!selectedProject &&
            ((view === 'overview' &&
              (section === 'knowledge' || section === 'notes' || section === 'documents')) ||
              view === 'knowledge' ||
              view === 'notes' ||
              view === 'documents') ? (
              <div className={styles.contextGrid}>
                <EntityKnowledgePanel
                  entityType="company"
                  entityId={company.id}
                  title={t('sections.knowledge')}
                  description={t('knowledge.description')}
                />
                <CompanyNotesPanel
                  entityId={company.id}
                  title={t('sections.notes')}
                  emptyLabel={t('notes.empty')}
                  loadingLabel={t('notes.loading')}
                  errorLabel={t('notes.errorUnknown')}
                  retryLabel={t('actions.retry')}
                />
                <CompanyDocumentsPanel
                  entityId={company.id}
                  title={t('sections.documents')}
                  emptyLabel={t('documents.empty')}
                  loadingLabel={t('documents.loading')}
                  errorLabel={t('documents.errorUnknown')}
                  retryLabel={t('actions.retry')}
                />
              </div>
            ) : null}

            {!selectedProject &&
            view === 'overview' &&
            (section === 'requests' || section === 'oneOffs' || section === 'routines') ? (
              <AdditionalUnavailable section={section} />
            ) : null}

            {!selectedProject && view === 'overview' && section === 'agents' ? (
              <div className={styles.detailsStack}>
                <CompanyContactsList
                  companyId={company.id}
                  companyName={company.name}
                  companyDomain={websiteDomain(company.website)}
                  contacts={contacts}
                  allContacts={contactOptions}
                  tenantId={tenantId}
                />
                <CompanyAssignmentsPanel companyId={company.id} />
              </div>
            ) : null}

            {!selectedProject && view === 'overview' && section === 'decisions' ? (
              <CompanySuggestionsPanel
                companyId={company.id}
                projects={suggestionProjects}
                title={t('sections.decisions')}
                statuses={[...DECIDED_PROPOSAL_STATUSES]}
                emptyLabel={t('decisions.empty')}
              />
            ) : null}

            {!selectedProject &&
            view === 'overview' &&
            section !== 'summary' &&
            section !== 'knowledge' &&
            section !== 'notes' &&
            section !== 'documents' &&
            section !== 'requests' &&
            section !== 'oneOffs' &&
            section !== 'routines' &&
            section !== 'agents' &&
            section !== 'decisions' ? (
              <SecondaryUnavailable section={section} />
            ) : null}

            {!selectedProject && view === 'details' ? (
              <CompanyDetailsView
                company={company}
                profile={profile}
                tenantId={tenantId}
                contacts={contacts}
                contactOptions={contactOptions}
                onProfileChanged={handleCompanyProfileChanged}
                onCompanyChanged={handleCompanyProfileChanged}
                onDeleted={(companyId) => {
                  window.location.assign(`/companies?undoCompany=${encodeURIComponent(companyId)}`)
                }}
                goals={canonicalPlan?.initiatives.flatMap((initiative) => initiative.goals) ?? []}
                setupModel={setupModel}
              />
            ) : null}

            {!selectedProject && view === 'plan' ? (
              <div className={styles.planStack}>
                <CompanyMasterPlanPanel
                  companyId={company.id}
                  resolvedPlan={masterPlanLoading ? null : masterPlan}
                  loading={masterPlanLoading}
                  loadFailed={masterPlanLoadFailed}
                  onEnsure={retryMasterPlanEnsure}
                  onRefresh={refreshMasterPlan}
                  onPlanChange={reconcileMasterPlan}
                />
                {canonicalPlan ? (
                  <CompanyCanonicalPlanView plan={canonicalPlan} />
                ) : (
                  <CompanyPlanUnavailable />
                )}
              </div>
            ) : null}

            {!selectedProject &&
            view !== 'overview' &&
            view !== 'details' &&
            view !== 'plan' &&
            view !== 'table' &&
            view !== 'board' &&
            view !== 'timeline' &&
            view !== 'knowledge' &&
            view !== 'notes' &&
            view !== 'documents' &&
            view !== 'news' &&
            view !== 'suggestions' ? (
              <WorkspaceUnavailable view={view} />
            ) : null}

            {!selectedProject && view === 'news' ? (
              <CompanyNewsPanel companyId={company.id} />
            ) : null}

            {!selectedProject && view === 'suggestions' ? (
              <CompanySuggestionsPanel
                companyId={company.id}
                projects={suggestionProjects}
                title={t('tabs.suggestions')}
              />
            ) : null}

            {!selectedProject && (view === 'table' || view === 'board') ? (
              <CompanyCanonicalTasks companyId={company.id} mode={view} onModeChange={selectView} />
            ) : null}

            {!selectedProject && view === 'timeline' && taskRead.status === 'loaded' ? (
              <CompanyWorkView
                mode={view}
                tasks={taskRead.tasks}
                projectNames={projectNames}
                canonicalPlan={canonicalPlan}
              />
            ) : null}

            {!selectedProject && view === 'timeline' && taskRead.status !== 'loaded' ? (
              <CompanyWorkReadState
                mode={view}
                status={taskRead.status}
                retry={taskRead.status === 'error' ? taskRead.retry : undefined}
              />
            ) : null}

            {selectedProject ? (
              <CompanyProjectFocus
                project={selectedProject}
                companyId={company.id}
                view={projectView}
                onViewChange={setProjectView}
                tasks={projectTasks}
                taskStatus={taskRead.status}
                retry={taskRead.status === 'error' ? taskRead.retry : undefined}
                canonicalPlan={canonicalPlan}
              />
            ) : null}
          </main>
        </WorkspaceContentPanel>
      </WorkspaceLayout>
      <Sheet open={mobileRailOpen} onOpenChange={setMobileRailOpen}>
        <SheetContent flush title={company.name} closeLabel={tIndex('close')} side="left">
          {workspaceNavigation(() => setMobileRailOpen(false))}
        </SheetContent>
      </Sheet>
      {workCreateOpen ? (
        <CompanyWorkCreateDialog
          companyId={company.id}
          companyName={company.name}
          projects={suggestionProjects}
          onClose={() => setWorkCreateOpen(false)}
          onCreated={() => {
            if (taskRead.status === 'loaded') taskRead.refresh()
          }}
        />
      ) : null}
    </Tabs>
  )
}
