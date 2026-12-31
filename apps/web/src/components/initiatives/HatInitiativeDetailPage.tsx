'use client'

import Link from 'next/link'
import { ActivityDestinationBoundary } from '@/components/activity/ActivityDestinationBoundary'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import { useTranslations } from 'next-intl'

import {
  archiveInitiativeGoal,
  createInitiativeContextNote,
  createInitiativeDeliverable,
  createInitiativeGoal,
  createMetricRegistryItem,
  createTag,
  deleteInitiativeContextNote,
  deleteInitiativeDeliverable,
  deleteMetricRegistryItem,
  getInitiativeById,
  getInitiativeContextNotes,
  getInitiativeDependencies,
  getInitiativeDeliverables,
  getInitiativeGoals,
  getInitiativeStakeholders,
  getInitiativeTags,
  getInitiatives,
  getMetricRegistry,
  getTags,
  reorderInitiativeContextNotes,
  setInitiativeDependencies,
  setInitiativeGoalCurrentValue,
  setInitiativeStakeholders,
  setInitiativeTags,
  updateInitiativeContextNote,
  updateInitiative,
  updateInitiativeDeliverable,
  updateInitiativeGoal,
  updateMetricRegistryItem,
  type InitiativeContextNote,
  type Initiative,
  type InitiativeDependency,
  type InitiativeDeliverable,
  type InitiativeGoal,
  type InitiativeStakeholder,
  type InitiativeTag,
  type MetricRegistryItem,
  type RegistryTag,
} from '@/lib/api/initiatives'
import { getTasks, type Task } from '@/lib/api/tasks'
import {
  addContactToHat,
  createContact,
  getContactsEnhanced,
  getTenantId as getContactsTenantId,
  type Contact,
} from '@/lib/api/contacts'
import { getHats } from '@/lib/api/autonomy'
import { CreateTaskDialog } from '@/components/tasks/CreateTaskDialog'

import { ActionableEmptyState } from '@/components/ux/ActionableEmptyState'
import { SaveStateBar } from '@/components/ux/SaveStateBar'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  ColorSwatch,
  Combobox,
  Dialog,
  DialogContent,
  InfoPopover,
  Input,
  Label,
  PageHeader,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatTile,
  Switch,
  Textarea,
  type LabelColor,
} from '@/design-system'
import { cn } from '@/lib/utils'
import styles from './initiatives.module.css'
import { StructuredErrorCard } from '@/components/ux/StructuredErrorCard'

interface HatInitiativeDetailPageProps {
  hatId: string
  initiativeId: string
}

interface EditableGoal {
  title: string
  status: Initiative['status']
  metric_id: string
  target_value: string
  current_value: string
  notes: string
}

interface EditableDeliverable {
  title: string
  description: string
  status: InitiativeDeliverable['status']
  due_date: string
}

interface EditableMetric {
  key: string
  label: string
  unit: string
  value_type: string
  source: string
}

interface EditableStakeholder {
  contact_id: string | null
  agent_id: string | null
  role: string
  influence: string
  note: string
}

interface EditableDependency {
  depends_on_initiative_id: string
  dependency_type: InitiativeDependency['dependency_type']
  note: string
}

interface EditableContextNote {
  title: string
  content: string
  is_private: boolean
}

const METRIC_PRESETS: Array<{
  key: string
  label: string
  unit: string
  value_type: string
}> = [
  {
    key: 'monthly_revenue_eur',
    label: 'Monthly Revenue in Euro',
    unit: 'EUR',
    value_type: 'currency',
  },
  {
    key: 'monthly_profit_eur',
    label: 'Monthly Profit in Euro',
    unit: 'EUR',
    value_type: 'currency',
  },
  {
    key: 'yearly_customers_acquired',
    label: 'Yearly Customers Acquired',
    unit: 'count',
    value_type: 'numeric',
  },
  {
    key: 'quarterly_customer_growth_pct',
    label: 'Quarterly Customer Growth (%)',
    unit: '%',
    value_type: 'percentage',
  },
]

function compactAiPayload(value: unknown): unknown {
  if (value === null || value === undefined) return undefined

  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }

  if (Array.isArray(value)) {
    const compacted = value
      .map((item) => compactAiPayload(item))
      .filter((item) => item !== undefined)
    return compacted.length > 0 ? compacted : undefined
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, fieldValue]) => [key, compactAiPayload(fieldValue)] as const)
      .filter(([, fieldValue]) => fieldValue !== undefined)
    if (entries.length === 0) return undefined
    return Object.fromEntries(entries)
  }

  return value
}

function extractFirstContactValue(raw: unknown): string | null {
  if (!raw) return null
  if (typeof raw === 'string') {
    const value = raw.trim()
    return value.length > 0 ? value : null
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const value = extractFirstContactValue(entry)
      if (value) return value
    }
    return null
  }
  if (typeof raw === 'object') {
    const row = raw as Record<string, unknown>
    for (const key of ['value', 'email', 'address', 'raw', 'display']) {
      const candidate = row[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim()
      }
    }
  }
  return null
}

function extractContactEmail(contact: Contact): string {
  const row = contact as Contact & { email?: string | null; contacts?: Record<string, unknown> }
  const topLevelEmail = typeof row.email === 'string' ? row.email.trim() : ''
  if (topLevelEmail) return topLevelEmail

  const contacts = row.contacts || {}
  const direct = typeof contacts.email === 'string' ? contacts.email.trim() : ''
  if (direct) return direct

  const multi = extractFirstContactValue(contacts.emails)
  return multi || ''
}

function toNumberOrNull(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function slugifyMetricKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function normalizeInitiativeForm(initiative: Initiative | null) {
  if (!initiative) {
    return {
      name: '',
      code: '',
      definition: '',
      status: 'active' as Initiative['status'],
      type: 'standard' as Initiative['type'],
      start_date: '',
      target_date: '',
      budget_planned: '',
      resource_alloc_pct: '',
    }
  }
  return {
    name: initiative.name || '',
    code: initiative.code || '',
    definition: initiative.definition || '',
    status: initiative.status,
    type: initiative.type,
    start_date: initiative.start_date || '',
    target_date: initiative.target_date || initiative.end_date || '',
    budget_planned: initiative.budget_planned || '',
    resource_alloc_pct: initiative.resource_alloc_pct || '',
  }
}

/** A labelled control with its explanation behind the information button. */
function TipField({
  label,
  tip,
  className,
  children,
}: {
  label: string
  tip: string
  className?: string
  children: (id: string) => ReactNode
}) {
  const id = useId()
  return (
    <div className={cn(styles.field, className)}>
      <div className={styles.fieldLabel}>
        <Label htmlFor={id}>{label}</Label>
        {/* The explanation shows on hover as before, and as a popover for touch and keyboard. */}
        <InfoPopover label={label} triggerProps={{ title: tip }}>
          {tip}
        </InfoPopover>
      </div>
      {children(id)}
    </div>
  )
}

/** A tag keeps one colour everywhere: it is derived from its name. */
function tagColor(tagName: string): LabelColor {
  const colors: LabelColor[] = ['green', 'blue', 'amber', 'purple', 'red', 'cyan']
  let hash = 0
  for (let i = 0; i < tagName.length; i += 1) hash = (hash * 31 + tagName.charCodeAt(i)) >>> 0
  return colors[hash % colors.length]!
}

function AddItemButton({ onClick, label = 'Add' }: { onClick: () => void; label?: string }) {
  return (
    <Button variant="neutral" size="sm" leadingIcon="action.create" onClick={onClick}>
      {label}
    </Button>
  )
}

function toEditableStakeholder(item: InitiativeStakeholder): EditableStakeholder {
  return {
    contact_id: item.contact_id ?? null,
    agent_id: item.agent_id ?? null,
    role: item.role || '',
    influence: item.influence ? String(item.influence) : '',
    note: item.note || '',
  }
}

function toEditableDependency(item: InitiativeDependency): EditableDependency {
  return {
    depends_on_initiative_id: item.depends_on_initiative_id,
    dependency_type: item.dependency_type || 'blocks',
    note: item.note || '',
  }
}

function toEditableGoal(goal: InitiativeGoal): EditableGoal {
  return {
    title: goal.title,
    status: goal.status,
    metric_id: goal.metric_id,
    target_value: String(goal.target_value ?? ''),
    current_value: String(goal.current_value ?? ''),
    notes: goal.notes || '',
  }
}

function toEditableDeliverable(item: InitiativeDeliverable): EditableDeliverable {
  return {
    title: item.title,
    description: item.description || '',
    status: item.status,
    due_date: item.due_date || '',
  }
}

function toEditableContextNote(item: InitiativeContextNote): EditableContextNote {
  return {
    title: item.title || '',
    content: item.content || '',
    is_private: Boolean(item.is_private),
  }
}

export function HatInitiativeDetailPage({ hatId, initiativeId }: HatInitiativeDetailPageProps) {
  const ta = useTranslations('common.actions')
  const [initiative, setInitiative] = useState<Initiative | null>(null)
  const [hatName, setHatName] = useState('Hat')
  const [tasks, setTasks] = useState<Task[]>([])
  const [goals, setGoals] = useState<InitiativeGoal[]>([])
  const [goalDrafts, setGoalDrafts] = useState<Record<string, EditableGoal>>({})
  const [deliverables, setDeliverables] = useState<InitiativeDeliverable[]>([])
  const [deliverableDrafts, setDeliverableDrafts] = useState<Record<string, EditableDeliverable>>(
    {}
  )
  const [stakeholders, setStakeholders] = useState<InitiativeStakeholder[]>([])
  const [stakeholderDrafts, setStakeholderDrafts] = useState<EditableStakeholder[]>([])
  const [dependencies, setDependencies] = useState<InitiativeDependency[]>([])
  const [dependencyDrafts, setDependencyDrafts] = useState<EditableDependency[]>([])
  const [contextNotes, setContextNotes] = useState<InitiativeContextNote[]>([])
  const [contextNoteDrafts, setContextNoteDrafts] = useState<Record<string, EditableContextNote>>(
    {}
  )
  const [tags, setTags] = useState<InitiativeTag[]>([])
  const [allTags, setAllTags] = useState<RegistryTag[]>([])
  const [metrics, setMetrics] = useState<MetricRegistryItem[]>([])
  const [metricDrafts, setMetricDrafts] = useState<Record<string, EditableMetric>>({})
  const [allHatInitiatives, setAllHatInitiatives] = useState<Initiative[]>([])
  const [contacts, setContacts] = useState<Contact[]>([])
  const [contactsTenantId, setContactsTenantId] = useState<string | null>(null)
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([])
  const [savingAction, setSavingAction] = useState<string | null>(null)
  const [actionMessage, setActionMessage] = useState<string | null>(null)
  const [actionErrorMessage, setActionErrorMessage] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [editForm, setEditForm] = useState(normalizeInitiativeForm(null))

  const [newGoal, setNewGoal] = useState({
    title: '',
    metric_id: '',
    target_value: '',
    notes: '',
  })

  const [newMetric, setNewMetric] = useState({
    key: '',
    label: '',
    unit: '',
    value_type: 'numeric',
    source: '',
  })

  const [newDeliverable, setNewDeliverable] = useState({
    title: '',
    description: '',
    due_date: '',
    status: 'planned' as InitiativeDeliverable['status'],
  })

  const [newRelation, setNewRelation] = useState({
    mode: 'existing' as 'existing' | 'new',
    contactId: '',
    first_name: '',
    last_name: '',
    email: '',
    role: '',
    influence: '',
    note: '',
  })

  const [newDependency, setNewDependency] = useState({
    depends_on_initiative_id: '',
    dependency_type: 'blocks' as InitiativeDependency['dependency_type'],
    note: '',
  })
  const [newContextNote, setNewContextNote] = useState({
    title: '',
    content: '',
    is_private: false,
  })

  const [newTagName, setNewTagName] = useState('')
  const [showAddGoal, setShowAddGoal] = useState(false)
  const [showAddDeliverable, setShowAddDeliverable] = useState(false)
  const [showAddRelation, setShowAddRelation] = useState(false)
  const [showAddDependency, setShowAddDependency] = useState(false)
  const [showAddContext, setShowAddContext] = useState(false)
  const [showMetricsModal, setShowMetricsModal] = useState(false)
  const [draggedContextNoteId, setDraggedContextNoteId] = useState<string | null>(null)
  const [editingGoalIds, setEditingGoalIds] = useState<string[]>([])
  const [editingDeliverableIds, setEditingDeliverableIds] = useState<string[]>([])
  const [editingRelationIndexes, setEditingRelationIndexes] = useState<number[]>([])
  const [editingDependencyIndexes, setEditingDependencyIndexes] = useState<number[]>([])
  const [contactSearchQuery, setContactSearchQuery] = useState('')
  const [contactSearchLoading, setContactSearchLoading] = useState(false)

  const runAction = async (action: string, fn: () => Promise<void>) => {
    setSavingAction(action)
    setActionMessage(null)
    setActionErrorMessage(null)
    try {
      await fn()
      setActionErrorMessage(null)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Action failed'
      setActionMessage(message)
      setActionErrorMessage(message)
    } finally {
      setSavingAction(null)
    }
  }

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [
        initiativeData,
        taskData,
        goalsData,
        deliverablesData,
        stakeholdersData,
        dependenciesData,
        contextNotesData,
        tagsData,
        allTagsData,
        metricsData,
        hatInitiativesData,
        contactsData,
        hatsData,
        tenantIdData,
      ] = await Promise.all([
        getInitiativeById(initiativeId),
        getTasks({ initiative_id: initiativeId }),
        getInitiativeGoals(initiativeId),
        getInitiativeDeliverables(initiativeId),
        getInitiativeStakeholders(initiativeId),
        getInitiativeDependencies(initiativeId),
        getInitiativeContextNotes(initiativeId),
        getInitiativeTags(initiativeId),
        getTags(),
        getMetricRegistry(),
        getInitiatives({ hat_id: hatId, limit: 200 }),
        getContactsEnhanced({
          activity: 'all',
          page: 1,
          pageSize: 50,
          sortBy: 'last_name',
          sortOrder: 'asc',
        }),
        getHats(),
        getContactsTenantId(),
      ])

      setInitiative(initiativeData)
      setTasks(taskData)
      setGoals(goalsData)
      setDeliverables(deliverablesData)
      setStakeholders(stakeholdersData)
      setDependencies(dependenciesData)
      setContextNotes(contextNotesData)
      setTags(tagsData)
      setAllTags(allTagsData)
      setMetrics(metricsData)
      setAllHatInitiatives(hatInitiativesData)
      setContacts(contactsData.data || [])
      setContactsTenantId(tenantIdData)
      setSelectedTagIds(tagsData.map((tag) => tag.id))
      setHatName(hatsData.find((hat) => hat.id === hatId)?.name || 'Hat')
      setEditForm(normalizeInitiativeForm(initiativeData))
      setGoalDrafts(Object.fromEntries(goalsData.map((goal) => [goal.id, toEditableGoal(goal)])))
      setDeliverableDrafts(
        Object.fromEntries(deliverablesData.map((item) => [item.id, toEditableDeliverable(item)]))
      )
      setEditingGoalIds([])
      setEditingDeliverableIds([])
      setMetricDrafts(
        Object.fromEntries(
          metricsData.map((metric) => [
            metric.id,
            {
              key: metric.key,
              label: metric.label,
              unit: metric.unit || '',
              value_type: metric.value_type,
              source: metric.source || '',
            },
          ])
        )
      )
      setStakeholderDrafts(stakeholdersData.map(toEditableStakeholder))
      setDependencyDrafts(dependenciesData.map(toEditableDependency))
      setContextNoteDrafts(
        Object.fromEntries(contextNotesData.map((item) => [item.id, toEditableContextNote(item)]))
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load initiative')
    } finally {
      setLoading(false)
    }
  }, [hatId, initiativeId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (newRelation.mode !== 'existing' || !showAddRelation) return

    let cancelled = false
    const query = contactSearchQuery.trim()
    const timer = setTimeout(() => {
      void (async () => {
        try {
          setContactSearchLoading(true)
          const result = await getContactsEnhanced({
            activity: 'all',
            search: query || undefined,
            page: 1,
            pageSize: 100,
            sortBy: 'last_name',
            sortOrder: 'asc',
          })
          if (!cancelled) {
            setContacts(result.data || [])
          }
        } catch {
          // Keep existing options on transient lookup failures.
        } finally {
          if (!cancelled) {
            setContactSearchLoading(false)
          }
        }
      })()
    }, 180)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [contactSearchQuery, newRelation.mode, showAddRelation])

  const refreshGoals = useCallback(async () => {
    if (!initiative) return
    const goalsData = await getInitiativeGoals(initiative.id)
    setGoals(goalsData)
    setGoalDrafts(Object.fromEntries(goalsData.map((goal) => [goal.id, toEditableGoal(goal)])))
    setEditingGoalIds((prev) =>
      prev.filter((goalId) => goalsData.some((goal) => goal.id === goalId))
    )
  }, [initiative])

  const refreshTasks = useCallback(async () => {
    const taskData = await getTasks({ initiative_id: initiativeId })
    setTasks(taskData)
  }, [initiativeId])

  const refreshDeliverables = useCallback(async () => {
    if (!initiative) return
    const deliverablesData = await getInitiativeDeliverables(initiative.id)
    setDeliverables(deliverablesData)
    setDeliverableDrafts(
      Object.fromEntries(deliverablesData.map((item) => [item.id, toEditableDeliverable(item)]))
    )
    setEditingDeliverableIds((prev) =>
      prev.filter((itemId) => deliverablesData.some((item) => item.id === itemId))
    )
  }, [initiative])

  const refreshMetrics = useCallback(async () => {
    const metricsData = await getMetricRegistry()
    setMetrics(metricsData)
    setMetricDrafts(
      Object.fromEntries(
        metricsData.map((metric) => [
          metric.id,
          {
            key: metric.key,
            label: metric.label,
            unit: metric.unit || '',
            value_type: metric.value_type,
            source: metric.source || '',
          },
        ])
      )
    )
  }, [])

  const refreshStakeholders = useCallback(async () => {
    if (!initiative) return
    const stakeholdersData = await getInitiativeStakeholders(initiative.id)
    setStakeholders(stakeholdersData)
    setStakeholderDrafts(stakeholdersData.map(toEditableStakeholder))
    setEditingRelationIndexes([])
  }, [initiative])

  const refreshDependencies = useCallback(async () => {
    if (!initiative) return
    const dependenciesData = await getInitiativeDependencies(initiative.id)
    setDependencies(dependenciesData)
    setDependencyDrafts(dependenciesData.map(toEditableDependency))
    setEditingDependencyIndexes([])
  }, [initiative])

  const refreshContextNotes = useCallback(async () => {
    if (!initiative) return
    const contextNotesData = await getInitiativeContextNotes(initiative.id)
    setContextNotes(contextNotesData)
    setContextNoteDrafts(
      Object.fromEntries(contextNotesData.map((item) => [item.id, toEditableContextNote(item)]))
    )
  }, [initiative])

  const refreshTagRegistry = useCallback(async () => {
    const allTagsData = await getTags()
    setAllTags(allTagsData)
    return allTagsData
  }, [])

  const refreshInitiativeTags = useCallback(async () => {
    if (!initiative) return
    const tagsData = await getInitiativeTags(initiative.id)
    setTags(tagsData)
    setSelectedTagIds(tagsData.map((tag) => tag.id))
  }, [initiative])

  const metricOptions = useMemo(
    () => metrics.map((item) => ({ id: item.id, label: item.label })),
    [metrics]
  )

  const contactLabelById = useMemo(() => {
    const map = new Map<string, string>()
    for (const contact of contacts) {
      const fullName = `${contact.first_name} ${contact.last_name}`.trim() || 'Unnamed Contact'
      const email = extractContactEmail(contact)
      map.set(contact.id, email ? `${fullName} | ${email}` : fullName)
    }
    return map
  }, [contacts])

  const contactNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const contact of contacts) {
      const fullName = `${contact.first_name} ${contact.last_name}`.trim() || 'Unnamed Contact'
      map.set(contact.id, fullName)
    }
    return map
  }, [contacts])

  const contactEmailById = useMemo(() => {
    const map = new Map<string, string>()
    for (const contact of contacts) {
      const email = extractContactEmail(contact)
      if (email) {
        map.set(contact.id, email)
      }
    }
    return map
  }, [contacts])

  const dependencyCandidates = useMemo(
    () =>
      allHatInitiatives
        .filter((item) => item.id !== initiativeId)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [allHatInitiatives, initiativeId]
  )

  const contactOptions = useMemo(
    () =>
      contacts
        .slice()
        .sort((a, b) =>
          `${a.first_name} ${a.last_name}`.localeCompare(`${b.first_name} ${b.last_name}`)
        )
        .map((contact) => ({
          value: contact.id,
          label: (() => {
            const fullName =
              `${contact.first_name} ${contact.last_name}`.trim() || 'Unnamed Contact'
            const email = extractContactEmail(contact)
            return email ? `${fullName} | ${email}` : fullName
          })(),
          searchText: `${contact.first_name} ${contact.last_name} ${extractContactEmail(contact)} ${
            contact.contacts?.role || ''
          }`.trim(),
        })),
    [contacts]
  )

  const usedMetrics = useMemo(() => {
    const usedIds = new Set(goals.map((goal) => goal.metric_id))
    return metrics.filter((metric) => usedIds.has(metric.id))
  }, [metrics, goals])

  const orderedContextNotes = useMemo(
    () => [...contextNotes].sort((a, b) => a.sort_order - b.sort_order),
    [contextNotes]
  )

  const initiativeDirty = useMemo(() => {
    const baseline = normalizeInitiativeForm(initiative)
    return JSON.stringify(baseline) !== JSON.stringify(editForm)
  }, [initiative, editForm])

  const initiativeAiData = useMemo(() => {
    const rawPayload = !initiative
      ? {}
      : {
          initiative: {
            id: initiative.id,
            hat_id: initiative.hat_id,
            name: initiative.name,
            code: initiative.code,
            definition: initiative.definition,
            status: initiative.status,
            type: initiative.type,
            start_date: initiative.start_date,
            target_date: initiative.target_date || initiative.end_date,
            owner_contact_id: initiative.owner_contact_id,
            lead_agent_id: initiative.lead_agent_id,
            strategic_theme_id: initiative.strategic_theme_id,
            budget_planned: initiative.budget_planned,
            resource_alloc_pct: initiative.resource_alloc_pct,
            notes: initiative.notes,
          },
          metrics: usedMetrics.map((item) => ({
            key: item.key,
            label: item.label,
            unit: item.unit,
            value_type: item.value_type,
          })),
          goals: goals.map((goal) => ({
            title: goal.title,
            status: goal.status,
            metric_key: goal.metric_key || null,
            metric_label: goal.metric_label || null,
            metric_unit: goal.metric_unit || null,
            target_value: goal.target_value,
            current_value: goal.current_value ?? null,
            progress_pct: goal.progress_pct ?? 0,
          })),
          deliverables: deliverables.map((item) => ({
            title: item.title,
            status: item.status,
            due_date: item.due_date,
          })),
          relations: stakeholders.map((item) => ({
            contact_name: item.contact_id ? contactLabelById.get(item.contact_id) || null : null,
            contact_id: item.contact_id,
            role: item.role,
            influence: item.influence,
          })),
          dependencies: dependencies.map((item) => ({
            depends_on_name: item.depends_on_name || null,
            dependency_type: item.dependency_type,
            note: item.note,
          })),
          tags: tags.map((tag) => tag.name),
          initiative_context_notes: contextNotes
            .filter((item) => !item.is_private)
            .sort((a, b) => a.sort_order - b.sort_order)
            .map((item) => ({
              title: item.title,
              content: item.content,
            })),
          tasks: tasks.map((task) => ({
            title: task.title,
            status: task.status,
            priority: task.priority,
            due_date: task.due_date,
          })),
        }

    return (compactAiPayload(rawPayload) as Record<string, unknown>) || {}
  }, [
    initiative,
    usedMetrics,
    goals,
    deliverables,
    stakeholders,
    dependencies,
    tags,
    contextNotes,
    tasks,
    contactLabelById,
  ])

  const initiativeAllData = useMemo(
    () => ({
      hat_id: hatId,
      hat_name: hatName,
      initiative_id: initiativeId,
      initiative,
      goals,
      deliverables,
      stakeholders,
      dependencies,
      context_notes: contextNotes,
      tags,
      all_tags: allTags,
      metrics,
      selected_tag_ids: selectedTagIds,
      tasks,
      contacts,
      dependency_candidates: dependencyCandidates,
    }),
    [
      hatId,
      hatName,
      initiativeId,
      initiative,
      goals,
      deliverables,
      stakeholders,
      dependencies,
      contextNotes,
      tags,
      allTags,
      metrics,
      selectedTagIds,
      tasks,
      contacts,
      dependencyCandidates,
    ]
  )

  const initiativeAiDataText = useMemo(
    () => JSON.stringify(initiativeAiData, null, 2),
    [initiativeAiData]
  )
  const initiativeAllDataText = useMemo(
    () => JSON.stringify(initiativeAllData, null, 2),
    [initiativeAllData]
  )

  const beginGoalEdit = (goal: InitiativeGoal) => {
    setGoalDrafts((prev) => ({ ...prev, [goal.id]: toEditableGoal(goal) }))
    setEditingGoalIds((prev) => (prev.includes(goal.id) ? prev : [...prev, goal.id]))
  }

  const cancelGoalEdit = (goal: InitiativeGoal) => {
    setGoalDrafts((prev) => ({ ...prev, [goal.id]: toEditableGoal(goal) }))
    setEditingGoalIds((prev) => prev.filter((itemId) => itemId !== goal.id))
  }

  const beginDeliverableEdit = (item: InitiativeDeliverable) => {
    setDeliverableDrafts((prev) => ({ ...prev, [item.id]: toEditableDeliverable(item) }))
    setEditingDeliverableIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]))
  }

  const cancelDeliverableEdit = (item: InitiativeDeliverable) => {
    setDeliverableDrafts((prev) => ({ ...prev, [item.id]: toEditableDeliverable(item) }))
    setEditingDeliverableIds((prev) => prev.filter((itemId) => itemId !== item.id))
  }

  const beginRelationEdit = (index: number) => {
    if (index < 0 || index >= stakeholderDrafts.length) return
    setEditingRelationIndexes((prev) => (prev.includes(index) ? prev : [...prev, index]))
  }

  const cancelRelationEdit = (index: number) => {
    const source = stakeholders[index]
    if (source) {
      setStakeholderDrafts((prev) =>
        prev.map((item, rowIndex) => (rowIndex === index ? toEditableStakeholder(source) : item))
      )
    }
    setEditingRelationIndexes((prev) => prev.filter((itemIndex) => itemIndex !== index))
  }

  const beginDependencyEdit = (index: number) => {
    if (index < 0 || index >= dependencyDrafts.length) return
    setEditingDependencyIndexes((prev) => (prev.includes(index) ? prev : [...prev, index]))
  }

  const cancelDependencyEdit = (index: number) => {
    const source = dependencies[index]
    if (source) {
      setDependencyDrafts((prev) =>
        prev.map((item, rowIndex) => (rowIndex === index ? toEditableDependency(source) : item))
      )
    }
    setEditingDependencyIndexes((prev) => prev.filter((itemIndex) => itemIndex !== index))
  }

  const onSaveInitiative = async (event: FormEvent) => {
    event.preventDefault()
    if (!initiative) return
    await runAction('save-initiative', async () => {
      const updatedInitiative = await updateInitiative(initiative.id, {
        name: editForm.name.trim(),
        code: editForm.code.trim() || null,
        definition: editForm.definition.trim() || null,
        status: editForm.status,
        type: editForm.type,
        start_date: editForm.start_date || null,
        target_date: editForm.target_date || null,
        budget_planned: toNumberOrNull(editForm.budget_planned),
        resource_alloc_pct: toNumberOrNull(editForm.resource_alloc_pct),
      })
      setInitiative(updatedInitiative)
      setEditForm(normalizeInitiativeForm(updatedInitiative))
      setActionMessage('Initiative updated.')
    })
  }

  const onCreateGoal = async (event: FormEvent) => {
    event.preventDefault()
    if (!initiative || !newGoal.title.trim() || !newGoal.metric_id || !newGoal.target_value) return
    await runAction('create-goal', async () => {
      await createInitiativeGoal(initiative.id, {
        title: newGoal.title.trim(),
        metric_id: newGoal.metric_id,
        target_value: Number(newGoal.target_value),
        notes: newGoal.notes.trim() || null,
      })
      setNewGoal({ title: '', metric_id: newGoal.metric_id, target_value: '', notes: '' })
      setShowAddGoal(false)
      await refreshGoals()
      setActionMessage('Goal created.')
    })
  }

  const onSaveGoal = async (goalId: string) => {
    if (!initiative) return
    const draft = goalDrafts[goalId]
    if (!draft || !draft.title.trim() || !draft.metric_id || !draft.target_value.trim()) return
    await runAction(`save-goal-${goalId}`, async () => {
      await updateInitiativeGoal(initiative.id, {
        goal_id: goalId,
        title: draft.title.trim(),
        status: draft.status,
        metric_id: draft.metric_id,
        target_value: Number(draft.target_value),
        notes: draft.notes.trim() || null,
      })
      const currentValue = toNumberOrNull(draft.current_value)
      if (currentValue !== null) {
        await setInitiativeGoalCurrentValue(goalId, currentValue)
      }
      await refreshGoals()
      setEditingGoalIds((prev) => prev.filter((itemId) => itemId !== goalId))
      setActionMessage('Goal updated.')
    })
  }

  const onArchiveGoal = async (goalId: string) => {
    if (!initiative) return
    await runAction(`archive-goal-${goalId}`, async () => {
      await archiveInitiativeGoal(initiative.id, goalId)
      await refreshGoals()
      setEditingGoalIds((prev) => prev.filter((itemId) => itemId !== goalId))
      setActionMessage('Goal archived.')
    })
  }

  const onCreateMetric = async (event: FormEvent) => {
    event.preventDefault()
    if (!newMetric.label.trim()) return
    await runAction('create-metric', async () => {
      const normalizedKey = slugifyMetricKey(newMetric.key || newMetric.label)
      if (!normalizedKey) {
        throw new Error('Metric name is required.')
      }
      await createMetricRegistryItem({
        key: normalizedKey,
        label: newMetric.label.trim(),
        unit: newMetric.unit.trim() || null,
        value_type: newMetric.value_type.trim(),
        source: newMetric.source.trim() || null,
      })
      setNewMetric({ key: '', label: '', unit: '', value_type: 'numeric', source: '' })
      await refreshMetrics()
      setActionMessage('Metric created.')
    })
  }

  const onSaveMetric = async (metricId: string) => {
    const draft = metricDrafts[metricId]
    if (!draft || !draft.label.trim() || !draft.value_type.trim()) return
    await runAction(`save-metric-${metricId}`, async () => {
      const normalizedKey = slugifyMetricKey(draft.key || draft.label)
      if (!normalizedKey) {
        throw new Error('Metric name is required.')
      }
      await updateMetricRegistryItem({
        metric_id: metricId,
        key: normalizedKey,
        label: draft.label.trim(),
        unit: draft.unit.trim() || null,
        value_type: draft.value_type.trim(),
        source: draft.source.trim() || null,
      })
      await refreshMetrics()
      setActionMessage('Metric updated.')
    })
  }

  const onDeleteMetric = async (metricId: string) => {
    await runAction(`delete-metric-${metricId}`, async () => {
      await deleteMetricRegistryItem(metricId)
      await refreshMetrics()
      await refreshGoals()
      setActionMessage('Metric deleted.')
    })
  }

  const onAddMetricPresets = async () => {
    await runAction('add-metric-presets', async () => {
      const known = new Set(metrics.map((item) => item.key.trim().toLowerCase()))
      for (const preset of METRIC_PRESETS) {
        if (known.has(preset.key)) continue
        await createMetricRegistryItem({
          key: preset.key,
          label: preset.label,
          unit: preset.unit,
          value_type: preset.value_type,
        })
      }
      await refreshMetrics()
      setActionMessage('Metric presets synced.')
    })
  }

  const onCreateDeliverable = async (event: FormEvent) => {
    event.preventDefault()
    if (!initiative || !newDeliverable.title.trim()) return
    await runAction('create-deliverable', async () => {
      await createInitiativeDeliverable(initiative.id, {
        title: newDeliverable.title.trim(),
        description: newDeliverable.description.trim() || null,
        due_date: newDeliverable.due_date || null,
        status: newDeliverable.status,
      })
      setNewDeliverable({ title: '', description: '', due_date: '', status: 'planned' })
      setShowAddDeliverable(false)
      await refreshDeliverables()
      setActionMessage('Deliverable created.')
    })
  }

  const onSaveDeliverable = async (deliverableId: string) => {
    if (!initiative) return
    const draft = deliverableDrafts[deliverableId]
    if (!draft || !draft.title.trim()) return
    await runAction(`save-deliverable-${deliverableId}`, async () => {
      await updateInitiativeDeliverable(initiative.id, {
        deliverable_id: deliverableId,
        title: draft.title.trim(),
        description: draft.description.trim() || null,
        status: draft.status,
        due_date: draft.due_date || null,
      })
      await refreshDeliverables()
      setEditingDeliverableIds((prev) => prev.filter((itemId) => itemId !== deliverableId))
      setActionMessage('Deliverable updated.')
    })
  }

  const onDeleteDeliverable = async (deliverableId: string) => {
    if (!initiative) return
    await runAction(`delete-deliverable-${deliverableId}`, async () => {
      await deleteInitiativeDeliverable(initiative.id, deliverableId)
      await refreshDeliverables()
      setEditingDeliverableIds((prev) => prev.filter((itemId) => itemId !== deliverableId))
      setActionMessage('Deliverable deleted.')
    })
  }

  const persistStakeholders = async (items: EditableStakeholder[], successMessage: string) => {
    if (!initiative) return
    await runAction('save-relations', async () => {
      const payload = items
        .map((item) => ({
          contact_id: item.contact_id || null,
          agent_id: item.agent_id || null,
          role: item.role.trim() || null,
          influence: toNumberOrNull(item.influence),
          note: item.note.trim() || null,
        }))
        .filter((item) => item.contact_id || item.agent_id)
      await setInitiativeStakeholders(initiative.id, payload)
      await refreshStakeholders()
      setActionMessage(successMessage)
    })
  }

  const onAddRelation = async (event: FormEvent) => {
    event.preventDefault()
    if (!initiative) return
    await runAction('create-relation', async () => {
      let contactId = newRelation.contactId || null

      if (newRelation.mode === 'new') {
        if (!newRelation.first_name.trim() || !newRelation.last_name.trim()) {
          throw new Error('First name and last name are required for a new contact.')
        }
        if (!contactsTenantId) {
          throw new Error('Unable to resolve tenant for contact creation.')
        }
        const contact = await createContact({
          tenant_id: contactsTenantId,
          first_name: newRelation.first_name.trim(),
          last_name: newRelation.last_name.trim(),
          email: newRelation.email.trim() || null,
          role: newRelation.role.trim() || null,
        })
        contactId = contact.id
        setContacts((prev) => [contact, ...prev.filter((item) => item.id !== contact.id)])
      }

      if (!contactId) {
        throw new Error('Please select a contact.')
      }

      await addContactToHat(hatId, contactId, newRelation.role.trim() || undefined)

      const nextItems = [
        ...stakeholderDrafts,
        {
          contact_id: contactId,
          agent_id: null,
          role: newRelation.role,
          influence: newRelation.influence,
          note: newRelation.note,
        },
      ]
      await persistStakeholders(nextItems, 'Relation added.')
      setNewRelation({
        mode: 'existing',
        contactId: '',
        first_name: '',
        last_name: '',
        email: '',
        role: '',
        influence: '',
        note: '',
      })
      setContactSearchQuery('')
      setShowAddRelation(false)
    })
  }

  const onSaveRelation = async (index: number) => {
    if (index < 0 || index >= stakeholderDrafts.length) return
    await persistStakeholders(stakeholderDrafts, 'Relation updated.')
  }

  const onRemoveRelation = async (index: number) => {
    if (index < 0 || index >= stakeholderDrafts.length) return
    const next = stakeholderDrafts.filter((_, rowIndex) => rowIndex !== index)
    await persistStakeholders(next, 'Relation removed.')
  }

  const persistDependencies = async (items: EditableDependency[], successMessage: string) => {
    if (!initiative) return
    await runAction('save-dependencies', async () => {
      const payload = items
        .filter(
          (item) => item.depends_on_initiative_id && item.depends_on_initiative_id !== initiative.id
        )
        .map((item) => ({
          depends_on_initiative_id: item.depends_on_initiative_id,
          dependency_type: item.dependency_type,
          note: item.note.trim() || null,
        }))
      await setInitiativeDependencies(initiative.id, payload)
      await refreshDependencies()
      setActionMessage(successMessage)
    })
  }

  const onAddDependency = async (event: FormEvent) => {
    event.preventDefault()
    if (!newDependency.depends_on_initiative_id) return
    const next = [...dependencyDrafts, { ...newDependency }]
    await persistDependencies(next, 'Dependency added.')
    setNewDependency({
      depends_on_initiative_id: '',
      dependency_type: 'blocks',
      note: '',
    })
    setShowAddDependency(false)
  }

  const onSaveDependency = async (index: number) => {
    if (index < 0 || index >= dependencyDrafts.length) return
    await persistDependencies(dependencyDrafts, 'Dependency updated.')
  }

  const onRemoveDependency = async (index: number) => {
    if (index < 0 || index >= dependencyDrafts.length) return
    const next = dependencyDrafts.filter((_, rowIndex) => rowIndex !== index)
    await persistDependencies(next, 'Dependency removed.')
  }

  const onAddContextNote = async (event: FormEvent) => {
    event.preventDefault()
    if (!initiative || !newContextNote.content.trim()) return
    await runAction('create-context-note', async () => {
      await createInitiativeContextNote(initiative.id, {
        title: newContextNote.title.trim() || null,
        content: newContextNote.content.trim(),
        is_private: newContextNote.is_private,
      })
      setNewContextNote({
        title: '',
        content: '',
        is_private: false,
      })
      setShowAddContext(false)
      await refreshContextNotes()
      setActionMessage('Context note added.')
    })
  }

  const onSaveContextNote = async (noteId: string) => {
    if (!initiative) return
    const draft = contextNoteDrafts[noteId]
    if (!draft || !draft.content.trim()) return
    await runAction(`save-context-note-${noteId}`, async () => {
      const updated = await updateInitiativeContextNote(initiative.id, noteId, {
        title: draft.title.trim() || null,
        content: draft.content.trim(),
        is_private: draft.is_private,
      })
      setContextNotes((prev) => prev.map((item) => (item.id === noteId ? updated : item)))
      setContextNoteDrafts((prev) => ({ ...prev, [noteId]: toEditableContextNote(updated) }))
      setActionMessage('Context note saved.')
    })
  }

  const onDeleteContextNote = async (noteId: string) => {
    if (!initiative) return
    await runAction(`delete-context-note-${noteId}`, async () => {
      await deleteInitiativeContextNote(initiative.id, noteId)
      setContextNotes((prev) => prev.filter((item) => item.id !== noteId))
      setContextNoteDrafts((prev) => {
        const next = { ...prev }
        delete next[noteId]
        return next
      })
      setActionMessage('Context note removed.')
    })
  }

  const onReorderContextNotes = async (orderedIds: string[]) => {
    if (!initiative) return
    await runAction('reorder-context-notes', async () => {
      await reorderInitiativeContextNotes(initiative.id, orderedIds)
      setActionMessage('Context note order updated.')
    })
  }

  const onDropContextNote = async (targetNoteId: string) => {
    if (!draggedContextNoteId || draggedContextNoteId === targetNoteId) return
    const fromIndex = contextNotes.findIndex((item) => item.id === draggedContextNoteId)
    const toIndex = contextNotes.findIndex((item) => item.id === targetNoteId)
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return

    const reordered = [...contextNotes]
    const [moved] = reordered.splice(fromIndex, 1)
    reordered.splice(toIndex, 0, moved)
    setContextNotes(reordered.map((item, index) => ({ ...item, sort_order: index + 1 })))

    const orderedIds = reordered.map((item) => item.id)
    setDraggedContextNoteId(null)
    await onReorderContextNotes(orderedIds)
  }

  const moveContextNoteByStep = async (noteId: string, step: -1 | 1) => {
    const fromIndex = orderedContextNotes.findIndex((item) => item.id === noteId)
    const toIndex = fromIndex + step
    if (fromIndex < 0 || toIndex < 0 || toIndex >= orderedContextNotes.length) return
    const reordered = [...orderedContextNotes]
    const [moved] = reordered.splice(fromIndex, 1)
    reordered.splice(toIndex, 0, moved)
    setContextNotes(reordered.map((item, index) => ({ ...item, sort_order: index + 1 })))
    await onReorderContextNotes(reordered.map((item) => item.id))
  }

  const assignTagIds = async (nextIds: string[], message: string, actionKey: string) => {
    if (!initiative) return
    await runAction(actionKey, async () => {
      setSelectedTagIds(nextIds)
      await setInitiativeTags(initiative.id, nextIds)
      await refreshInitiativeTags()
      setActionMessage(message)
    })
  }

  const onAssignExistingTag = async (tagId: string) => {
    if (selectedTagIds.includes(tagId)) return
    const nextIds = Array.from(new Set([...selectedTagIds, tagId]))
    await assignTagIds(nextIds, 'Tag assigned.', `assign-tag-${tagId}`)
    setNewTagName('')
  }

  const onRemoveAssignedTag = async (tagId: string) => {
    if (!selectedTagIds.includes(tagId)) return
    const nextIds = selectedTagIds.filter((id) => id !== tagId)
    await assignTagIds(nextIds, 'Tag removed.', `remove-tag-${tagId}`)
  }

  const onCreateOrAssignTag = async (event: FormEvent) => {
    event.preventDefault()
    if (!initiative || !newTagName.trim()) return
    const tagName = newTagName.trim()
    await runAction('create-or-assign-tag', async () => {
      const existing = allTags.find((tag) => tag.name.toLowerCase() === tagName.toLowerCase())
      let nextIds = selectedTagIds

      if (existing) {
        nextIds = Array.from(new Set([...selectedTagIds, existing.id]))
      } else {
        await createTag({ name: tagName })
        const tagsAfterCreate = await refreshTagRegistry()
        const created = tagsAfterCreate.find(
          (tag) => tag.name.toLowerCase() === tagName.toLowerCase()
        )
        if (created) {
          nextIds = Array.from(new Set([...selectedTagIds, created.id]))
        }
      }

      setSelectedTagIds(nextIds)
      await setInitiativeTags(initiative.id, nextIds)
      await refreshInitiativeTags()
      setNewTagName('')
      setActionMessage('Tag saved.')
    })
  }

  const onToggleTag = async (tagId: string, checked?: boolean) => {
    const isSelected = selectedTagIds.includes(tagId)
    const shouldSelect = typeof checked === 'boolean' ? checked : !isSelected
    if (shouldSelect) {
      await onAssignExistingTag(tagId)
      return
    }
    await onRemoveAssignedTag(tagId)
  }

  const visibleTags = useMemo(() => {
    const query = newTagName.trim().toLowerCase()
    const base = query
      ? allTags.filter((tag) => tag.name.toLowerCase().includes(query))
      : [...allTags]
    return base
      .sort((a, b) => {
        const aSelected = selectedTagIds.includes(a.id) ? 0 : 1
        const bSelected = selectedTagIds.includes(b.id) ? 0 : 1
        if (aSelected !== bSelected) return aSelected - bSelected
        return a.name.localeCompare(b.name)
      })
      .slice(0, query ? 40 : 20)
  }, [allTags, newTagName, selectedTagIds])

  if (loading) {
    return (
      <div className={styles.page} aria-busy="true">
        <Card size="lg" className="space-y-4">
          <Skeleton size="lg" className="w-1/3" />
          <Skeleton size="xs" className="w-2/3" />
          <Skeleton size="lg" />
        </Card>
        <div className="grid gap-4 lg:grid-cols-2">
          {[0, 1, 2, 3].map((card) => (
            <Card key={card} size="md" className="space-y-3">
              <Skeleton size="md" className="w-1/4" />
              <Skeleton size="xs" />
              <Skeleton size="xs" className="w-3/4" />
            </Card>
          ))}
        </div>
      </div>
    )
  }

  if (error || !initiative) {
    return (
      <div className={styles.page}>
        <StructuredErrorCard
          title="Initiative unavailable"
          message={error || 'Initiative not found'}
          details="Check hat access, initiative identifier, and tenant context."
        />
        <div>
          <Button asChild variant="neutral" size="sm" leadingIcon="navigation.back">
            <Link href={`/hats/${hatId}/initiatives`}>Back to initiatives</Link>
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <ActivityDestinationBoundary
        destination={{
          objectType: 'initiative',
          objectId: initiative.id,
          objectTitle: initiative.name,
          canonicalHref: `/hats/${encodeURIComponent(hatId)}/initiatives/${encodeURIComponent(initiative.id)}`,
          surface: 'initiatives',
          parentObjectType: 'hat',
          parentObjectId: hatId,
        }}
      />
      <PageHeader title={initiative.name} description={`Initiative Workspace, Hat: ${hatName}`} />
      <Card size="md" className="space-y-4">
        <div className={styles.lead}>
          <p className={styles.definition}>{initiative.definition || 'No definition provided.'}</p>
          <div className={styles.leadFields}>
            <TipField label="Type" tip="Initiative category used for planning and reporting.">
              {(id) => (
                <Select
                  value={editForm.type}
                  onValueChange={(value) =>
                    setEditForm((prev) => ({
                      ...prev,
                      type: value as Initiative['type'],
                    }))
                  }
                >
                  <SelectTrigger fill id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="standard">standard</SelectItem>
                    <SelectItem value="ongoing">ongoing</SelectItem>
                    <SelectItem value="campaign">campaign</SelectItem>
                    <SelectItem value="transformation">transformation</SelectItem>
                    <SelectItem value="experiment">experiment</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </TipField>
            <TipField label="Status" tip="Lifecycle state of the initiative.">
              {(id) => (
                <Select
                  value={editForm.status}
                  onValueChange={(value) =>
                    setEditForm((prev) => ({
                      ...prev,
                      status: value as Initiative['status'],
                    }))
                  }
                >
                  <SelectTrigger fill id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="active">active</SelectItem>
                    <SelectItem value="paused">paused</SelectItem>
                    <SelectItem value="completed">completed</SelectItem>
                    <SelectItem value="archived">archived</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </TipField>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <StatTile
            size="sm"
            label="Timeline"
            value={
              initiative.start_date || initiative.target_date
                ? `${initiative.start_date || 'n/a'} to ${initiative.target_date || 'n/a'}`
                : 'n/a'
            }
          />
          <StatTile size="sm" label="Planned Budget" value={initiative.budget_planned || 'n/a'} />
          <StatTile
            size="sm"
            label="Resource Allocation"
            value={initiative.resource_alloc_pct ? `${initiative.resource_alloc_pct}%` : 'n/a'}
          />
        </div>

        <form className="grid gap-3 sm:grid-cols-2" onSubmit={onSaveInitiative}>
          <TipField label="Name" tip="Human-readable initiative title used across workspace views.">
            {(id) => (
              <Input
                value={editForm.name}
                onChange={(event) => setEditForm((prev) => ({ ...prev, name: event.target.value }))}
                placeholder="Initiative name"
                id={id}
              />
            )}
          </TipField>
          <TipField
            label="Code"
            tip="Short unique code for fast referencing in meetings and notes."
          >
            {(id) => (
              <Input
                value={editForm.code}
                onChange={(event) => setEditForm((prev) => ({ ...prev, code: event.target.value }))}
                placeholder="e.g. SOFT-LAUNCH-01"
                id={id}
              />
            )}
          </TipField>
          <TipField
            label="Definition"
            tip="One clear sentence describing what this initiative delivers."
            className="sm:col-span-2"
          >
            {(id) => (
              <Input
                value={editForm.definition}
                onChange={(event) =>
                  setEditForm((prev) => ({ ...prev, definition: event.target.value }))
                }
                placeholder="Definition"
                id={id}
              />
            )}
          </TipField>
          <div className="sm:col-span-2 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <TipField label="Start Date" tip="When this initiative officially starts.">
              {(id) => (
                <Input
                  type="date"
                  value={editForm.start_date}
                  onChange={(event) =>
                    setEditForm((prev) => ({ ...prev, start_date: event.target.value }))
                  }
                  id={id}
                />
              )}
            </TipField>
            <TipField label="Target Date" tip="Preferred completion date for key outcomes.">
              {(id) => (
                <Input
                  type="date"
                  value={editForm.target_date}
                  onChange={(event) =>
                    setEditForm((prev) => ({ ...prev, target_date: event.target.value }))
                  }
                  id={id}
                />
              )}
            </TipField>
            <TipField label="Planned Budget" tip="Expected monetary spend for this initiative.">
              {(id) => (
                <Input
                  type="number"
                  step="0.01"
                  value={editForm.budget_planned}
                  onChange={(event) =>
                    setEditForm((prev) => ({ ...prev, budget_planned: event.target.value }))
                  }
                  placeholder="Planned budget"
                  id={id}
                />
              )}
            </TipField>
            <TipField
              label="Resource Allocation %"
              tip="Estimated share of available capacity for this initiative."
            >
              {(id) => (
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  max="100"
                  value={editForm.resource_alloc_pct}
                  onChange={(event) =>
                    setEditForm((prev) => ({ ...prev, resource_alloc_pct: event.target.value }))
                  }
                  placeholder="Resource allocation %"
                  id={id}
                />
              )}
            </TipField>
          </div>
          <div className="sm:col-span-2 flex items-center justify-end gap-2">
            <SaveStateBar
              className="mr-auto"
              dirty={initiativeDirty}
              saving={Boolean(savingAction)}
              error={actionErrorMessage}
              successMessage={actionErrorMessage ? null : actionMessage}
            />
            <Button
              size="sm"
              type="submit"
              disabled={Boolean(savingAction) || !initiativeDirty}
              loading={savingAction === 'save-initiative'}
            >
              Save Initiative
            </Button>
          </div>
        </form>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <PanelCard
          size="lg"
          title="Goals"
          description="Structured goals with current progress."
          actions={
            <>
              <Button variant="neutral" size="sm" onClick={() => setShowMetricsModal(true)}>
                Manage Metrics
              </Button>
              <AddItemButton onClick={() => setShowAddGoal((prev) => !prev)} />
            </>
          }
        >
          {usedMetrics.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {usedMetrics.map((metric) => (
                <Badge size="xs" icon={false} key={metric.id}>
                  {metric.label}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-sm text-sara-color-text-secondary">
              No metrics linked to goals yet. Use "Manage Metrics" to define your metric catalog.
            </p>
          )}
          {showAddGoal ? (
            <form className={styles.addForm} onSubmit={onCreateGoal}>
              <TipField label="Goal Title" tip="Specific outcome this initiative should reach.">
                {(id) => (
                  <Input
                    value={newGoal.title}
                    onChange={(event) =>
                      setNewGoal((prev) => ({ ...prev, title: event.target.value }))
                    }
                    placeholder="New goal title"
                    id={id}
                  />
                )}
              </TipField>
              <div className="grid gap-3 sm:grid-cols-2">
                <TipField label="Metric" tip="Metric used to measure this goal.">
                  {(id) => (
                    <Select
                      value={newGoal.metric_id || '__none__'}
                      onValueChange={(value) =>
                        setNewGoal((prev) => ({
                          ...prev,
                          metric_id: value === '__none__' ? '' : value,
                        }))
                      }
                    >
                      <SelectTrigger fill id={id}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">Select metric</SelectItem>
                        {metricOptions.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </TipField>
                <TipField label="Target Value" tip="Target amount to hit for this goal.">
                  {(id) => (
                    <Input
                      type="number"
                      step="0.0001"
                      min="0"
                      value={newGoal.target_value}
                      onChange={(event) =>
                        setNewGoal((prev) => ({ ...prev, target_value: event.target.value }))
                      }
                      placeholder="Target value"
                      id={id}
                    />
                  )}
                </TipField>
              </div>
              <TipField label="Notes" tip="Optional context for execution and reporting.">
                {(id) => (
                  <Input
                    value={newGoal.notes}
                    onChange={(event) =>
                      setNewGoal((prev) => ({ ...prev, notes: event.target.value }))
                    }
                    placeholder="Notes"
                    id={id}
                  />
                )}
              </TipField>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-sara-color-text-secondary">
                  This saves immediately when you click Add Goal.
                </p>
                <Button
                  className="ml-auto"
                  variant="neutral"
                  size="sm"
                  type="submit"
                  disabled={
                    Boolean(savingAction) ||
                    !newGoal.title.trim() ||
                    !newGoal.metric_id ||
                    !newGoal.target_value
                  }
                >
                  Add Goal
                </Button>
              </div>
            </form>
          ) : null}
          {goals.length === 0 ? (
            <ActionableEmptyState
              title="No goals yet"
              description="Add the first measurable goal for this initiative."
              ctaLabel="Add Goal"
              onCta={() => setShowAddGoal(true)}
            />
          ) : (
            <div className="space-y-2">
              {goals.map((goal) => {
                const draft = goalDrafts[goal.id]
                if (!draft) return null
                const isEditing = editingGoalIds.includes(goal.id)
                const baseDraft = toEditableGoal(goal)
                const isDirty = JSON.stringify(draft) !== JSON.stringify(baseDraft)
                const metricLabel =
                  metrics.find((metric) => metric.id === goal.metric_id)?.label || goal.metric_label
                return (
                  <Card size="sm" key={goal.id}>
                    {!isEditing ? (
                      <>
                        <div className={styles.itemHead}>
                          <div>
                            <p className="text-sm font-semibold">{goal.title}</p>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-sara-color-text-secondary">
                              <Badge size="xs" icon={false}>
                                {goal.status}
                              </Badge>
                              {metricLabel ? (
                                <Badge size="xs" icon={false}>
                                  {metricLabel}
                                </Badge>
                              ) : null}
                              {goal.target_value ? (
                                <Badge size="xs" icon={false}>
                                  Target {goal.target_value}
                                </Badge>
                              ) : null}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <Button
                              variant="neutral"
                              size="sm"
                              onClick={() => beginGoalEdit(goal)}
                              disabled={Boolean(savingAction)}
                              leadingIcon="action.edit"
                            >
                              Edit
                            </Button>
                            <Button
                              tone="alert"
                              variant="secondary"
                              size="sm"
                              onClick={() => void onArchiveGoal(goal.id)}
                              disabled={Boolean(savingAction)}
                            >
                              Archive
                            </Button>
                          </div>
                        </div>
                        {goal.notes ? (
                          <p className="mt-2 text-sm text-sara-color-text-secondary">
                            {goal.notes}
                          </p>
                        ) : null}
                        <p className="mt-2 text-xs text-sara-color-text-secondary">
                          Progress: {Math.round(goal.progress_pct || 0)}%
                          {goal.current_value ? ` | Current ${goal.current_value}` : ''}
                        </p>
                      </>
                    ) : (
                      <>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Input
                            value={draft.title}
                            onChange={(event) =>
                              setGoalDrafts((prev) => ({
                                ...prev,
                                [goal.id]: { ...prev[goal.id], title: event.target.value },
                              }))
                            }
                            placeholder="Title"
                            className="sm:col-span-2"
                            aria-label="Title"
                          />
                          <Select
                            value={draft.status}
                            onValueChange={(value) =>
                              setGoalDrafts((prev) => ({
                                ...prev,
                                [goal.id]: {
                                  ...prev[goal.id],
                                  status: value as Initiative['status'],
                                },
                              }))
                            }
                          >
                            <SelectTrigger fill aria-label="Status">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="active">active</SelectItem>
                              <SelectItem value="paused">paused</SelectItem>
                              <SelectItem value="completed">completed</SelectItem>
                              <SelectItem value="archived">archived</SelectItem>
                            </SelectContent>
                          </Select>
                          <Select
                            value={draft.metric_id || '__none__'}
                            onValueChange={(value) =>
                              setGoalDrafts((prev) => ({
                                ...prev,
                                [goal.id]: {
                                  ...prev[goal.id],
                                  metric_id: value === '__none__' ? '' : value,
                                },
                              }))
                            }
                          >
                            <SelectTrigger fill aria-label="Metric">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="__none__">Metric</SelectItem>
                              {metricOptions.map((item) => (
                                <SelectItem key={item.id} value={item.id}>
                                  {item.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Input
                            type="number"
                            min="0"
                            step="0.0001"
                            value={draft.target_value}
                            onChange={(event) =>
                              setGoalDrafts((prev) => ({
                                ...prev,
                                [goal.id]: { ...prev[goal.id], target_value: event.target.value },
                              }))
                            }
                            placeholder="Target"
                            aria-label="Target"
                          />
                          <Input
                            type="number"
                            min="0"
                            step="0.0001"
                            value={draft.current_value}
                            onChange={(event) =>
                              setGoalDrafts((prev) => ({
                                ...prev,
                                [goal.id]: { ...prev[goal.id], current_value: event.target.value },
                              }))
                            }
                            placeholder="Current value"
                            aria-label="Current value"
                          />
                          <Input
                            value={draft.notes}
                            onChange={(event) =>
                              setGoalDrafts((prev) => ({
                                ...prev,
                                [goal.id]: { ...prev[goal.id], notes: event.target.value },
                              }))
                            }
                            placeholder="Notes"
                            className="sm:col-span-2"
                            aria-label="Notes"
                          />
                        </div>
                        <div className="mt-3 flex justify-end gap-2">
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => cancelGoalEdit(goal)}
                            disabled={Boolean(savingAction)}
                          >
                            Cancel
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void onSaveGoal(goal.id)}
                            disabled={Boolean(savingAction) || !isDirty}
                          >
                            Save
                          </Button>
                        </div>
                      </>
                    )}
                  </Card>
                )
              })}
            </div>
          )}
        </PanelCard>

        <Dialog open={showMetricsModal} onOpenChange={setShowMetricsModal}>
          <DialogContent
            width="wide"
            title="Goal Metrics"
            description="Metrics are managed here and then selected inside Goals."
            closeLabel={ta('close')}
          >
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-sara-color-text-secondary">
                  Tip: add descriptive names like "Monthly Revenue in Euro".
                </p>
                <Button
                  variant="neutral"
                  size="sm"
                  onClick={() => void onAddMetricPresets()}
                  disabled={Boolean(savingAction)}
                >
                  Add Defaults
                </Button>
              </div>

              <form className={styles.addForm} onSubmit={onCreateMetric}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <TipField label="Name" tip="Human-readable metric name shown in goals.">
                    {(id) => (
                      <Input
                        value={newMetric.label}
                        onChange={(event) =>
                          setNewMetric((prev) => ({ ...prev, label: event.target.value }))
                        }
                        placeholder="e.g. Monthly Revenue in Euro"
                        id={id}
                      />
                    )}
                  </TipField>
                  <TipField label="Unit" tip="Display unit such as EUR, %, count.">
                    {(id) => (
                      <Input
                        value={newMetric.unit}
                        onChange={(event) =>
                          setNewMetric((prev) => ({ ...prev, unit: event.target.value }))
                        }
                        placeholder="Unit"
                        id={id}
                      />
                    )}
                  </TipField>
                  <TipField label="Value Type" tip="Data type, for example numeric or currency.">
                    {(id) => (
                      <Input
                        value={newMetric.value_type}
                        onChange={(event) =>
                          setNewMetric((prev) => ({ ...prev, value_type: event.target.value }))
                        }
                        placeholder="Value type"
                        id={id}
                      />
                    )}
                  </TipField>
                  <TipField label="Key (optional)" tip="If empty, key is auto-generated from Name.">
                    {(id) => (
                      <Input
                        value={newMetric.key}
                        onChange={(event) =>
                          setNewMetric((prev) => ({ ...prev, key: event.target.value }))
                        }
                        placeholder="Optional metric key"
                        id={id}
                      />
                    )}
                  </TipField>
                  <TipField
                    label="Source"
                    tip="Optional source system or ownership note for this metric."
                    className="sm:col-span-2"
                  >
                    {(id) => (
                      <Input
                        value={newMetric.source}
                        onChange={(event) =>
                          setNewMetric((prev) => ({ ...prev, source: event.target.value }))
                        }
                        placeholder="Source (optional)"
                        id={id}
                      />
                    )}
                  </TipField>
                </div>
                <div className="flex justify-end">
                  <Button
                    variant="neutral"
                    size="sm"
                    type="submit"
                    disabled={Boolean(savingAction) || !newMetric.label.trim()}
                  >
                    Add Metric
                  </Button>
                </div>
              </form>

              {metrics.length === 0 ? (
                <ActionableEmptyState
                  title="No metrics yet"
                  description="Create a metric to quantify initiative goals."
                />
              ) : (
                <div className="space-y-2">
                  {metrics.map((metric) => {
                    const draft = metricDrafts[metric.id]
                    if (!draft) return null
                    return (
                      <Card size="sm" key={metric.id}>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Input
                            value={draft.label}
                            onChange={(event) =>
                              setMetricDrafts((prev) => ({
                                ...prev,
                                [metric.id]: { ...prev[metric.id], label: event.target.value },
                              }))
                            }
                            placeholder="Name"
                            aria-label="Name"
                          />
                          <Input
                            value={draft.key}
                            onChange={(event) =>
                              setMetricDrafts((prev) => ({
                                ...prev,
                                [metric.id]: { ...prev[metric.id], key: event.target.value },
                              }))
                            }
                            placeholder="Key"
                            aria-label="Key"
                          />
                          <Input
                            value={draft.unit}
                            onChange={(event) =>
                              setMetricDrafts((prev) => ({
                                ...prev,
                                [metric.id]: { ...prev[metric.id], unit: event.target.value },
                              }))
                            }
                            placeholder="Unit"
                            aria-label="Unit"
                          />
                          <Input
                            value={draft.value_type}
                            onChange={(event) =>
                              setMetricDrafts((prev) => ({
                                ...prev,
                                [metric.id]: { ...prev[metric.id], value_type: event.target.value },
                              }))
                            }
                            placeholder="Value Type"
                            aria-label="Value Type"
                          />
                        </div>
                        <div className="mt-3 flex justify-end gap-2">
                          <Button
                            tone="alert"
                            variant="secondary"
                            size="sm"
                            onClick={() => void onDeleteMetric(metric.id)}
                            disabled={Boolean(savingAction)}
                          >
                            Delete
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void onSaveMetric(metric.id)}
                            disabled={Boolean(savingAction)}
                          >
                            Save
                          </Button>
                        </div>
                      </Card>
                    )
                  })}
                </div>
              )}
            </div>
          </DialogContent>
        </Dialog>

        <PanelCard
          size="lg"
          title="Deliverables"
          description="Concrete outputs and due dates."
          actions={<AddItemButton onClick={() => setShowAddDeliverable((prev) => !prev)} />}
        >
          {showAddDeliverable ? (
            <form className={styles.addForm} onSubmit={onCreateDeliverable}>
              <TipField label="Title" tip="Concrete output to deliver from this initiative.">
                {(id) => (
                  <Input
                    value={newDeliverable.title}
                    onChange={(event) =>
                      setNewDeliverable((prev) => ({ ...prev, title: event.target.value }))
                    }
                    placeholder="Deliverable title"
                    id={id}
                  />
                )}
              </TipField>
              <TipField label="Description" tip="Optional details of scope or quality criteria.">
                {(id) => (
                  <Input
                    value={newDeliverable.description}
                    onChange={(event) =>
                      setNewDeliverable((prev) => ({ ...prev, description: event.target.value }))
                    }
                    placeholder="Description"
                    id={id}
                  />
                )}
              </TipField>
              <div className="grid gap-3 sm:grid-cols-2">
                <TipField label="Due Date" tip="Target date for this deliverable.">
                  {(id) => (
                    <Input
                      type="date"
                      value={newDeliverable.due_date}
                      onChange={(event) =>
                        setNewDeliverable((prev) => ({ ...prev, due_date: event.target.value }))
                      }
                      id={id}
                    />
                  )}
                </TipField>
                <TipField label="Status" tip="Execution state of this deliverable.">
                  {(id) => (
                    <Select
                      value={newDeliverable.status}
                      onValueChange={(value) =>
                        setNewDeliverable((prev) => ({
                          ...prev,
                          status: value as InitiativeDeliverable['status'],
                        }))
                      }
                    >
                      <SelectTrigger fill id={id}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="planned">planned</SelectItem>
                        <SelectItem value="in_progress">in_progress</SelectItem>
                        <SelectItem value="done">done</SelectItem>
                        <SelectItem value="blocked">blocked</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </TipField>
              </div>
              <div className="flex justify-end">
                <Button
                  variant="neutral"
                  size="sm"
                  type="submit"
                  disabled={Boolean(savingAction) || !newDeliverable.title.trim()}
                >
                  Add Deliverable
                </Button>
              </div>
            </form>
          ) : null}
          {deliverables.length === 0 ? (
            <ActionableEmptyState
              title="No deliverables yet"
              description="Add concrete deliverables and due dates."
              ctaLabel="Add Deliverable"
              onCta={() => setShowAddDeliverable(true)}
            />
          ) : (
            <div className="space-y-2">
              {deliverables.map((item) => {
                const draft = deliverableDrafts[item.id]
                if (!draft) return null
                const isEditing = editingDeliverableIds.includes(item.id)
                const baseDraft = toEditableDeliverable(item)
                const isDirty = JSON.stringify(draft) !== JSON.stringify(baseDraft)
                return (
                  <Card size="sm" key={item.id}>
                    {!isEditing ? (
                      <>
                        <div className={styles.itemHead}>
                          <div>
                            <p className="text-sm font-semibold">{item.title}</p>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-sara-color-text-secondary">
                              <Badge size="xs" icon={false}>
                                {item.status}
                              </Badge>
                              {item.due_date ? (
                                <Badge size="xs" icon={false}>
                                  Due {new Date(item.due_date).toLocaleDateString()}
                                </Badge>
                              ) : null}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <Button
                              variant="neutral"
                              size="sm"
                              onClick={() => beginDeliverableEdit(item)}
                              disabled={Boolean(savingAction)}
                              leadingIcon="action.edit"
                            >
                              Edit
                            </Button>
                            <Button
                              tone="alert"
                              variant="secondary"
                              size="sm"
                              onClick={() => void onDeleteDeliverable(item.id)}
                              disabled={Boolean(savingAction)}
                            >
                              Delete
                            </Button>
                          </div>
                        </div>
                        {item.description ? (
                          <p className="mt-2 text-sm text-sara-color-text-secondary">
                            {item.description}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Input
                            value={draft.title}
                            onChange={(event) =>
                              setDeliverableDrafts((prev) => ({
                                ...prev,
                                [item.id]: { ...prev[item.id], title: event.target.value },
                              }))
                            }
                            placeholder="Title"
                            className="sm:col-span-2"
                            aria-label="Title"
                          />
                          <Input
                            value={draft.description}
                            onChange={(event) =>
                              setDeliverableDrafts((prev) => ({
                                ...prev,
                                [item.id]: { ...prev[item.id], description: event.target.value },
                              }))
                            }
                            placeholder="Description"
                            className="sm:col-span-2"
                            aria-label="Description"
                          />
                          <Input
                            type="date"
                            value={draft.due_date}
                            onChange={(event) =>
                              setDeliverableDrafts((prev) => ({
                                ...prev,
                                [item.id]: { ...prev[item.id], due_date: event.target.value },
                              }))
                            }
                            aria-label="Due Date"
                          />
                          <Select
                            value={draft.status}
                            onValueChange={(value) =>
                              setDeliverableDrafts((prev) => ({
                                ...prev,
                                [item.id]: {
                                  ...prev[item.id],
                                  status: value as InitiativeDeliverable['status'],
                                },
                              }))
                            }
                          >
                            <SelectTrigger fill aria-label="Status">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="planned">planned</SelectItem>
                              <SelectItem value="in_progress">in_progress</SelectItem>
                              <SelectItem value="done">done</SelectItem>
                              <SelectItem value="blocked">blocked</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="mt-3 flex justify-end gap-2">
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => cancelDeliverableEdit(item)}
                            disabled={Boolean(savingAction)}
                          >
                            Cancel
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void onSaveDeliverable(item.id)}
                            disabled={Boolean(savingAction) || !isDirty}
                          >
                            Save
                          </Button>
                        </div>
                      </>
                    )}
                  </Card>
                )
              })}
            </div>
          )}
        </PanelCard>

        <PanelCard
          size="lg"
          title="Relation"
          description="Contacts and AI agents linked to this initiative."
          actions={
            <AddItemButton
              onClick={() => {
                setContactSearchQuery('')
                setShowAddRelation((prev) => !prev)
              }}
            />
          }
        >
          {showAddRelation ? (
            <form className={styles.addForm} onSubmit={onAddRelation}>
              <TipField
                label="Mode"
                tip="Pick an existing contact or create a new one directly here."
              >
                {(id) => (
                  <Select
                    value={newRelation.mode}
                    onValueChange={(value) =>
                      setNewRelation((prev) => ({
                        ...prev,
                        mode: value as 'existing' | 'new',
                      }))
                    }
                  >
                    <SelectTrigger fill id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="existing">Use existing contact</SelectItem>
                      <SelectItem value="new">Create new contact</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </TipField>
              {newRelation.mode === 'existing' ? (
                <TipField
                  label="Contact"
                  tip="Select an existing contact to link to this initiative."
                >
                  {(id) => (
                    <Combobox
                      id={id}
                      label="Contact"
                      options={contactOptions}
                      value={newRelation.contactId || null}
                      onValueChange={(next) => {
                        const value = next ?? ''
                        return setNewRelation((prev) => ({ ...prev, contactId: value }))
                      }}
                      inputValue={contactSearchQuery}
                      onInputValueChange={setContactSearchQuery}
                      placeholder="Select contact"
                      searchLabel="Search contacts..."
                      searchPlaceholder="Search contacts..."
                      emptyMessage={
                        contactSearchLoading ? 'Searching contacts...' : 'No contacts found.'
                      }
                    />
                  )}
                </TipField>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <TipField label="First Name" tip="Contact first name.">
                    {(id) => (
                      <Input
                        value={newRelation.first_name}
                        onChange={(event) =>
                          setNewRelation((prev) => ({ ...prev, first_name: event.target.value }))
                        }
                        placeholder="First name"
                        id={id}
                      />
                    )}
                  </TipField>
                  <TipField label="Last Name" tip="Contact last name.">
                    {(id) => (
                      <Input
                        value={newRelation.last_name}
                        onChange={(event) =>
                          setNewRelation((prev) => ({ ...prev, last_name: event.target.value }))
                        }
                        placeholder="Last name"
                        id={id}
                      />
                    )}
                  </TipField>
                  <TipField
                    label="Email"
                    tip="Optional email for direct outreach and CRM linking."
                    className="sm:col-span-2"
                  >
                    {(id) => (
                      <Input
                        type="email"
                        value={newRelation.email}
                        onChange={(event) =>
                          setNewRelation((prev) => ({ ...prev, email: event.target.value }))
                        }
                        placeholder="email@example.com"
                        id={id}
                      />
                    )}
                  </TipField>
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <TipField label="Role" tip="Role this contact has in the initiative context.">
                  {(id) => (
                    <Input
                      value={newRelation.role}
                      onChange={(event) =>
                        setNewRelation((prev) => ({ ...prev, role: event.target.value }))
                      }
                      placeholder="Role in context"
                      id={id}
                    />
                  )}
                </TipField>
                <TipField
                  label="Influence (1-5)"
                  tip="Decision influence level for prioritization."
                >
                  {(id) => (
                    <Input
                      type="number"
                      min="1"
                      max="5"
                      value={newRelation.influence}
                      onChange={(event) =>
                        setNewRelation((prev) => ({ ...prev, influence: event.target.value }))
                      }
                      placeholder="1-5"
                      id={id}
                    />
                  )}
                </TipField>
              </div>
              <TipField label="Notes" tip="Any context useful for collaboration with this contact.">
                {(id) => (
                  <Input
                    value={newRelation.note}
                    onChange={(event) =>
                      setNewRelation((prev) => ({ ...prev, note: event.target.value }))
                    }
                    placeholder="Notes"
                    id={id}
                  />
                )}
              </TipField>
              <div className="flex justify-end">
                <Button variant="neutral" size="sm" type="submit" disabled={Boolean(savingAction)}>
                  Add Relation
                </Button>
              </div>
            </form>
          ) : null}
          {stakeholderDrafts.length === 0 ? (
            <ActionableEmptyState
              title="No relations set"
              description="Link contacts or agents that matter for this initiative."
              ctaLabel="Add Relation"
              onCta={() => setShowAddRelation(true)}
            />
          ) : (
            <div className="space-y-2">
              {stakeholderDrafts.map((item, index) => {
                const source = stakeholders[index]
                const displayName = item.contact_id
                  ? contactLabelById.get(item.contact_id) || item.contact_id
                  : item.agent_id
                    ? `Agent ${item.agent_id}`
                    : 'Unknown'
                const fallbackName = displayName.includes('|')
                  ? displayName.split('|')[0].trim()
                  : displayName
                const sourceName =
                  source && typeof source.contact_name === 'string'
                    ? source.contact_name.trim()
                    : ''
                const sourceEmail =
                  source && typeof source.contact_email === 'string'
                    ? source.contact_email.trim()
                    : ''
                const contactName = item.contact_id
                  ? sourceName || contactNameById.get(item.contact_id) || fallbackName
                  : displayName
                const contactEmail = item.contact_id
                  ? sourceEmail ||
                    contactEmailById.get(item.contact_id) ||
                    (displayName.includes('|')
                      ? displayName.split('|').slice(1).join('|').trim()
                      : '')
                  : ''
                const isEditing = editingRelationIndexes.includes(index)
                const baseline = source ? toEditableStakeholder(source) : item
                const isDirty = JSON.stringify(item) !== JSON.stringify(baseline)
                return (
                  <Card size="sm" key={`${item.contact_id || item.agent_id || 'rel'}-${index}`}>
                    {!isEditing ? (
                      <>
                        <div className={styles.itemHead}>
                          <div>
                            <p className="text-sm font-semibold">{contactName}</p>
                            {contactEmail ? (
                              <p className="mt-1 text-xs text-sara-color-text-secondary">
                                {contactEmail}
                              </p>
                            ) : null}
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-sara-color-text-secondary">
                              {item.role ? (
                                <Badge size="xs" icon={false}>
                                  {item.role}
                                </Badge>
                              ) : null}
                              {item.influence ? (
                                <Badge size="xs" icon={false}>
                                  Influence {item.influence}/5
                                </Badge>
                              ) : null}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <Button
                              variant="neutral"
                              size="sm"
                              onClick={() => beginRelationEdit(index)}
                              disabled={Boolean(savingAction)}
                              leadingIcon="action.edit"
                            >
                              Edit
                            </Button>
                            <Button
                              tone="alert"
                              variant="secondary"
                              size="sm"
                              onClick={() => void onRemoveRelation(index)}
                              disabled={Boolean(savingAction)}
                            >
                              Remove
                            </Button>
                          </div>
                        </div>
                        {item.note ? (
                          <p className="mt-2 text-sm text-sara-color-text-secondary">{item.note}</p>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <div className="grid gap-3 sm:grid-cols-3">
                          <Input
                            value={item.role}
                            onChange={(event) =>
                              setStakeholderDrafts((prev) =>
                                prev.map((row, rowIndex) =>
                                  rowIndex === index ? { ...row, role: event.target.value } : row
                                )
                              )
                            }
                            placeholder="Role"
                            aria-label="Role"
                          />
                          <Input
                            type="number"
                            min="1"
                            max="5"
                            value={item.influence}
                            onChange={(event) =>
                              setStakeholderDrafts((prev) =>
                                prev.map((row, rowIndex) =>
                                  rowIndex === index
                                    ? { ...row, influence: event.target.value }
                                    : row
                                )
                              )
                            }
                            placeholder="Influence 1-5"
                            aria-label="Influence 1-5"
                          />
                          <Input
                            value={item.note}
                            onChange={(event) =>
                              setStakeholderDrafts((prev) =>
                                prev.map((row, rowIndex) =>
                                  rowIndex === index ? { ...row, note: event.target.value } : row
                                )
                              )
                            }
                            placeholder="Note"
                            aria-label="Note"
                          />
                        </div>
                        <div className="mt-3 flex justify-end gap-2">
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => cancelRelationEdit(index)}
                            disabled={Boolean(savingAction)}
                          >
                            Cancel
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void onSaveRelation(index)}
                            disabled={Boolean(savingAction) || !isDirty}
                          >
                            Save
                          </Button>
                        </div>
                      </>
                    )}
                  </Card>
                )
              })}
            </div>
          )}
        </PanelCard>

        <PanelCard
          size="lg"
          title="Dependencies"
          description="Blocked/related/requires graph."
          actions={<AddItemButton onClick={() => setShowAddDependency((prev) => !prev)} />}
        >
          {showAddDependency ? (
            <form className={styles.addForm} onSubmit={onAddDependency}>
              <TipField
                label="Depends On"
                tip="Initiative that blocks, relates, or is required first."
              >
                {(id) => (
                  <Select
                    value={newDependency.depends_on_initiative_id || '__none__'}
                    onValueChange={(value) =>
                      setNewDependency((prev) => ({
                        ...prev,
                        depends_on_initiative_id: value === '__none__' ? '' : value,
                      }))
                    }
                  >
                    <SelectTrigger fill id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">Select initiative</SelectItem>
                      {dependencyCandidates.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </TipField>
              <div className="grid gap-3 sm:grid-cols-2">
                <TipField label="Dependency Type" tip="How this dependency affects execution flow.">
                  {(id) => (
                    <Select
                      value={newDependency.dependency_type}
                      onValueChange={(value) =>
                        setNewDependency((prev) => ({
                          ...prev,
                          dependency_type: value as InitiativeDependency['dependency_type'],
                        }))
                      }
                    >
                      <SelectTrigger fill id={id}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="blocks">blocks</SelectItem>
                        <SelectItem value="related">related</SelectItem>
                        <SelectItem value="requires">requires</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </TipField>
                <TipField label="Note" tip="Optional detail about sequencing or constraints.">
                  {(id) => (
                    <Input
                      value={newDependency.note}
                      onChange={(event) =>
                        setNewDependency((prev) => ({ ...prev, note: event.target.value }))
                      }
                      placeholder="Dependency note"
                      id={id}
                    />
                  )}
                </TipField>
              </div>
              <div className="flex justify-end">
                <Button
                  variant="neutral"
                  size="sm"
                  type="submit"
                  disabled={Boolean(savingAction) || !newDependency.depends_on_initiative_id}
                >
                  Add Dependency
                </Button>
              </div>
            </form>
          ) : null}
          {dependencyDrafts.length === 0 ? (
            <ActionableEmptyState
              title="No dependencies set"
              description="Define blocked/related initiatives to avoid execution blind spots."
              ctaLabel="Add Dependency"
              onCta={() => setShowAddDependency(true)}
            />
          ) : (
            <div className="space-y-2">
              {dependencyDrafts.map((item, index) => {
                const source = dependencies[index]
                const isEditing = editingDependencyIndexes.includes(index)
                const baseline = source ? toEditableDependency(source) : item
                const isDirty = JSON.stringify(item) !== JSON.stringify(baseline)
                const dependencyName =
                  dependencyCandidates.find(
                    (candidate) => candidate.id === item.depends_on_initiative_id
                  )?.name ||
                  source?.depends_on_name ||
                  item.depends_on_initiative_id
                return (
                  <Card size="sm" key={`${item.depends_on_initiative_id}-${index}`}>
                    {!isEditing ? (
                      <>
                        <div className={styles.itemHead}>
                          <div>
                            <p className="text-sm font-semibold">
                              {dependencyName || 'Unnamed dependency'}
                            </p>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-sara-color-text-secondary">
                              <Badge size="xs" icon={false}>
                                {item.dependency_type}
                              </Badge>
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <Button
                              variant="neutral"
                              size="sm"
                              onClick={() => beginDependencyEdit(index)}
                              disabled={Boolean(savingAction)}
                              leadingIcon="action.edit"
                            >
                              Edit
                            </Button>
                            <Button
                              tone="alert"
                              variant="secondary"
                              size="sm"
                              onClick={() => void onRemoveDependency(index)}
                              disabled={Boolean(savingAction)}
                            >
                              Remove
                            </Button>
                          </div>
                        </div>
                        {item.note ? (
                          <p className="mt-2 text-sm text-sara-color-text-secondary">{item.note}</p>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Select
                            value={item.depends_on_initiative_id || '__none__'}
                            onValueChange={(value) =>
                              setDependencyDrafts((prev) =>
                                prev.map((row, rowIndex) =>
                                  rowIndex === index
                                    ? {
                                        ...row,
                                        depends_on_initiative_id: value === '__none__' ? '' : value,
                                      }
                                    : row
                                )
                              )
                            }
                          >
                            <SelectTrigger fill aria-label="Select initiative">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="__none__">Select initiative</SelectItem>
                              {dependencyCandidates.map((candidate) => (
                                <SelectItem key={candidate.id} value={candidate.id}>
                                  {candidate.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Select
                            value={item.dependency_type}
                            onValueChange={(value) =>
                              setDependencyDrafts((prev) =>
                                prev.map((row, rowIndex) =>
                                  rowIndex === index
                                    ? {
                                        ...row,
                                        dependency_type:
                                          value as InitiativeDependency['dependency_type'],
                                      }
                                    : row
                                )
                              )
                            }
                          >
                            <SelectTrigger fill aria-label="Dependency Type">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="blocks">blocks</SelectItem>
                              <SelectItem value="related">related</SelectItem>
                              <SelectItem value="requires">requires</SelectItem>
                            </SelectContent>
                          </Select>
                          <Input
                            value={item.note}
                            onChange={(event) =>
                              setDependencyDrafts((prev) =>
                                prev.map((row, rowIndex) =>
                                  rowIndex === index ? { ...row, note: event.target.value } : row
                                )
                              )
                            }
                            placeholder="Note"
                            className="sm:col-span-2"
                            aria-label="Note"
                          />
                        </div>
                        <div className="mt-3 flex justify-end gap-2">
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => cancelDependencyEdit(index)}
                            disabled={Boolean(savingAction)}
                          >
                            Cancel
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => void onSaveDependency(index)}
                            disabled={Boolean(savingAction) || !isDirty}
                          >
                            Save
                          </Button>
                        </div>
                      </>
                    )}
                  </Card>
                )
              })}
            </div>
          )}
        </PanelCard>

        <PanelCard
          size="lg"
          title="Context"
          description="Structured context snippets for you and AI-Employees."
          actions={<AddItemButton onClick={() => setShowAddContext((prev) => !prev)} />}
          className="lg:col-span-2"
        >
          {showAddContext ? (
            <form className={styles.addForm} onSubmit={onAddContextNote}>
              <TipField label="Title" tip="Short title so this snippet is easy to scan later.">
                {(id) => (
                  <Input
                    value={newContextNote.title}
                    onChange={(event) =>
                      setNewContextNote((prev) => ({ ...prev, title: event.target.value }))
                    }
                    placeholder="Context title (optional)"
                    id={id}
                  />
                )}
              </TipField>
              <TipField label="Content" tip="The full snippet content.">
                {(id) => (
                  <Textarea
                    rows={4}
                    value={newContextNote.content}
                    onChange={(event) =>
                      setNewContextNote((prev) => ({ ...prev, content: event.target.value }))
                    }
                    placeholder="Write the context snippet..."
                    id={id}
                  />
                )}
              </TipField>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  className="inline-flex items-center gap-2 text-sm text-sara-color-text-secondary"
                  title="Private = Only visible to you. AI-Employees cannot read this note."
                >
                  <Switch
                    flush
                    checked={newContextNote.is_private}
                    onCheckedChange={(checked) =>
                      setNewContextNote((prev) => ({ ...prev, is_private: checked }))
                    }
                  />
                  Private
                </label>
                <Button
                  variant="neutral"
                  size="sm"
                  type="submit"
                  disabled={Boolean(savingAction) || !newContextNote.content.trim()}
                >
                  Add Context
                </Button>
              </div>
            </form>
          ) : null}
          {orderedContextNotes.length === 0 ? (
            <ActionableEmptyState
              title="No context snippets yet"
              description="Add context snippets to guide execution and AI memory."
              ctaLabel="Add Context"
              onCta={() => setShowAddContext(true)}
            />
          ) : (
            <div className="space-y-2">
              {orderedContextNotes.map((item, index) => {
                const draft = contextNoteDrafts[item.id]
                if (!draft) return null
                return (
                  <Card
                    size="sm"
                    key={item.id}
                    draggable
                    onDragStart={() => setDraggedContextNoteId(item.id)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={() => void onDropContextNote(item.id)}
                    onDragEnd={() => setDraggedContextNoteId(null)}
                    className={draggedContextNoteId === item.id ? 'opacity-60' : undefined}
                  >
                    <div className="flex items-start gap-2">
                      <Button
                        variant="ghost"
                        size="xs"
                        title="Drag to reorder"
                        iconOnly
                        icon="action.drag"
                        aria-label="Drag to reorder"
                      />
                      <div className="flex-1">
                        <Input
                          value={draft.title}
                          onChange={(event) =>
                            setContextNoteDrafts((prev) => ({
                              ...prev,
                              [item.id]: { ...prev[item.id], title: event.target.value },
                            }))
                          }
                          placeholder="Title (optional)"
                          aria-label="Title (optional)"
                        />
                      </div>
                    </div>
                    <div className="mt-2">
                      <Textarea
                        rows={4}
                        value={draft.content}
                        onChange={(event) =>
                          setContextNoteDrafts((prev) => ({
                            ...prev,
                            [item.id]: { ...prev[item.id], content: event.target.value },
                          }))
                        }
                        placeholder="Context snippet"
                        aria-label="Context snippet"
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <label
                        className="inline-flex items-center gap-2 text-sm text-sara-color-text-secondary"
                        title="Private = Only visible to you. AI-Employees cannot read this note."
                      >
                        <Switch
                          flush
                          checked={draft.is_private}
                          onCheckedChange={(checked) =>
                            setContextNoteDrafts((prev) => ({
                              ...prev,
                              [item.id]: { ...prev[item.id], is_private: checked },
                            }))
                          }
                        />
                        Private
                      </label>
                      <div className={styles.contextActions}>
                        <span className="text-xs text-sara-color-text-secondary">
                          #{index + 1} {draft.is_private ? 'Private' : 'Shared with AI'}
                        </span>
                        <div className="flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void moveContextNoteByStep(item.id, -1)}
                            disabled={Boolean(savingAction) || index === 0}
                            leadingIcon="navigation.chevronUp"
                          >
                            Up
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void moveContextNoteByStep(item.id, 1)}
                            disabled={
                              Boolean(savingAction) || index === orderedContextNotes.length - 1
                            }
                            leadingIcon="action.expand"
                          >
                            Down
                          </Button>
                        </div>
                        <Button
                          tone="alert"
                          variant="secondary"
                          size="sm"
                          onClick={() => void onDeleteContextNote(item.id)}
                          disabled={Boolean(savingAction)}
                        >
                          Delete
                        </Button>
                        <Button
                          variant="neutral"
                          size="sm"
                          onClick={() => void onSaveContextNote(item.id)}
                          disabled={Boolean(savingAction) || !draft.content.trim()}
                        >
                          Save
                        </Button>
                      </div>
                    </div>
                  </Card>
                )
              })}
            </div>
          )}
        </PanelCard>
      </div>

      <PanelCard
        size="lg"
        title="Tags"
        description="Reusable labels for filtering, reporting, and prompt context."
      >
        {tags.length === 0 ? (
          <ActionableEmptyState
            title="No tags assigned"
            description="Assign tags to improve filtering and prompt context."
          />
        ) : null}
        <form onSubmit={onCreateOrAssignTag}>
          <TipField label="Add Tag" tip="Type to find existing tags or create a new one.">
            {(id) => (
              <div className={styles.tagEntry}>
                <Input
                  id={id}
                  value={newTagName}
                  onChange={(event) => setNewTagName(event.target.value)}
                  placeholder="Type to add or create tags..."
                />
                <Button
                  variant="neutral"
                  size="md"
                  type="submit"
                  disabled={Boolean(savingAction) || !newTagName.trim()}
                >
                  Add
                </Button>
              </div>
            )}
          </TipField>
        </form>

        <div className="space-y-2">
          <p className="text-xs text-sara-color-text-secondary">
            {newTagName.trim()
              ? 'Matching tags (checkbox = active)'
              : 'Available tags (checkbox = active)'}
          </p>
          <div className="flex flex-wrap gap-2">
            {visibleTags.map((tag) => {
              const selected = selectedTagIds.includes(tag.id)
              return (
                <div key={tag.id} className={styles.tag} data-selected={selected || undefined}>
                  <Checkbox
                    flush
                    size="sm"
                    checked={selected}
                    onCheckedChange={(checked) => void onToggleTag(tag.id, checked === true)}
                    disabled={Boolean(savingAction)}
                    aria-label={`Toggle tag ${tag.name}`}
                  />
                  {selected ? <ColorSwatch color={tagColor(tag.name)} /> : null}
                  <span>{tag.name}</span>
                  <Button
                    variant="ghost"
                    size="3xs"
                    shape="pill"
                    iconOnly
                    icon="action.close"
                    onClick={() => void onRemoveAssignedTag(tag.id)}
                    disabled={Boolean(savingAction) || !selected}
                    aria-label={`Remove tag ${tag.name}`}
                    title={selected ? 'Remove tag' : 'Tag not active'}
                  />
                </div>
              )
            })}
          </div>
          {visibleTags.length === 0 ? (
            <p className="text-xs text-sara-color-text-secondary">No tags found.</p>
          ) : null}
        </div>
      </PanelCard>

      <PanelCard
        size="lg"
        title="Tasks"
        description="Tasks connected to this initiative."
        actions={
          <CreateTaskDialog
            defaultInitiativeId={initiative.id}
            defaultHatId={hatId}
            onCreate={(newTask) => {
              if (newTask.initiative_id !== initiative.id) return
              setTasks((prev) => [newTask, ...prev.filter((item) => item.id !== newTask.id)])
              void refreshTasks()
            }}
            trigger={
              <Button size="sm">
                {tasks.length === 0 ? 'Create your first Task' : 'Create a Task'}
              </Button>
            }
          />
        }
      >
        {tasks.length === 0 ? (
          <ActionableEmptyState
            title="No tasks attached yet"
            description="Create a task to move this initiative forward."
          />
        ) : (
          <ul className="space-y-2">
            {tasks.map((task) => (
              <li key={task.id} className={styles.taskRow}>
                <p className="text-sm font-medium">{task.title}</p>
                <p className="text-xs text-sara-color-text-secondary">
                  {task.status}
                  {task.priority ? ` | ${task.priority}` : ''}
                  {task.due_date ? ` | due ${new Date(task.due_date).toLocaleDateString()}` : ''}
                </p>
              </li>
            ))}
          </ul>
        )}
      </PanelCard>

      <Accordion type="single" collapsible variant="card">
        <AccordionItem value="content">
          <AccordionTrigger>Initiative JSON Preview</AccordionTrigger>
          <AccordionContent>
            <PanelCard
              as="h4"
              title="AI-Data + Full Data"
              description="AI-Data contains compact runtime fields only. All Data contains all loaded initiative page data."
              actions={
                <Button
                  variant="neutral"
                  size="sm"
                  onClick={() => void load()}
                  disabled={loading || Boolean(savingAction)}
                  loading={loading}
                >
                  Refresh
                </Button>
              }
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <StatTile size="sm" label="Initiative" value={initiative.name} />
                <StatTile
                  size="sm"
                  label="Status / Type"
                  value={
                    <>
                      {initiative.status} / {initiative.type}
                    </>
                  }
                />
                <StatTile
                  size="sm"
                  label="Counts"
                  value={
                    <>
                      G:{goals.length} D:{deliverables.length} R:{stakeholders.length} C:
                      {contextNotes.length} T:{tasks.length}
                    </>
                  }
                />
              </div>
              <Accordion type="single" collapsible>
                <AccordionItem value="content">
                  <AccordionTrigger>AI-Data JSON</AccordionTrigger>
                  <AccordionContent>
                    <CodeBlock label="AI-Data JSON" maxHeight="md">
                      {initiativeAiDataText}
                    </CodeBlock>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
              <Accordion type="single" collapsible>
                <AccordionItem value="content">
                  <AccordionTrigger>All Data JSON</AccordionTrigger>
                  <AccordionContent>
                    <CodeBlock label="All Data JSON" maxHeight="md">
                      {initiativeAllDataText}
                    </CodeBlock>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </PanelCard>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
}
