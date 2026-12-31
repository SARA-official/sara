import { getDatabase } from '../../config/database'
import type { CoreAnchors, CoreEngineResult } from '../../coreengine/types'
import { jsonbArray } from './chatJson'

interface PersistThreadAnchorsInput {
  tenantId: string
  chatThreadId: string
  userId: string
  anchors: CoreAnchors
  emailSubject?: string | null
  workspaceBrief?: WorkspaceBriefAnchor | null
}

interface LoadThreadAnchorsInput {
  tenantId: string
  chatThreadId: string
}

export interface WorkspaceBriefAnchor {
  domains: Array<'tasks' | 'mails' | 'schedules'>
  generated_at: string
  tasks: Array<{ id?: string; title: string; status?: string; created_at?: string }>
  mail_threads: Array<{
    id?: string
    subject: string
    last_message_at?: string
  }>
  calendar_entries: Array<{
    id?: string
    title: string
    start_time?: string
    created_at?: string
  }>
}

const MAX_REF_COUNT = 25

function normalizeWorkspaceBriefAnchor(value: unknown): WorkspaceBriefAnchor | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const domainsRaw = Array.isArray(record.domains) ? record.domains : []
  const domains = domainsRaw
    .map((domain) => String(domain))
    .filter(
      (domain): domain is 'tasks' | 'mails' | 'schedules' =>
        domain === 'tasks' || domain === 'mails' || domain === 'schedules'
    )
  const tasksRaw = Array.isArray(record.tasks) ? record.tasks : []
  const mailRaw = Array.isArray(record.mail_threads) ? record.mail_threads : []
  const calRaw = Array.isArray(record.calendar_entries) ? record.calendar_entries : []
  return {
    domains: domains.slice(0, 3),
    generated_at:
      typeof record.generated_at === 'string' ? record.generated_at : new Date().toISOString(),
    tasks: tasksRaw
      .map((item) => item as Record<string, unknown>)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : undefined,
        title: typeof item.title === 'string' ? item.title : '',
        status: typeof item.status === 'string' ? item.status : undefined,
        created_at: typeof item.created_at === 'string' ? item.created_at : undefined,
      }))
      .filter((item) => item.title.length > 0)
      .slice(0, 5),
    mail_threads: mailRaw
      .map((item) => item as Record<string, unknown>)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : undefined,
        subject: typeof item.subject === 'string' ? item.subject : '',
        last_message_at:
          typeof item.last_message_at === 'string' ? item.last_message_at : undefined,
      }))
      .filter((item) => item.subject.length > 0)
      .slice(0, 5),
    calendar_entries: calRaw
      .map((item) => item as Record<string, unknown>)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : undefined,
        title: typeof item.title === 'string' ? item.title : '',
        start_time: typeof item.start_time === 'string' ? item.start_time : undefined,
        created_at: typeof item.created_at === 'string' ? item.created_at : undefined,
      }))
      .filter((item) => item.title.length > 0)
      .slice(0, 5),
  }
}

function normalizeCoreAnchors(value: unknown): CoreAnchors | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const lastEntityRefs = Array.isArray(record.last_entity_refs)
    ? (record.last_entity_refs as Array<Record<string, unknown>>)
        .map((ref) => ({
          entity_type: typeof ref.entity_type === 'string' ? ref.entity_type : '',
          entity_id: typeof ref.entity_id === 'string' ? ref.entity_id : '',
        }))
        .filter((ref) => Boolean(ref.entity_type) && Boolean(ref.entity_id))
    : []

  return {
    last_email_thread_id:
      typeof record.last_email_thread_id === 'string' ? record.last_email_thread_id : null,
    last_task_id: typeof record.last_task_id === 'string' ? record.last_task_id : null,
    last_run_id: typeof record.last_run_id === 'string' ? record.last_run_id : null,
    last_entity_refs: lastEntityRefs.slice(-MAX_REF_COUNT),
  }
}

function mergeAnchorRefs(
  existing: Array<{ entity_type: string; entity_id: string }>,
  incoming: Array<{ entity_type: string; entity_id: string }>
): Array<{ entity_type: string; entity_id: string }> {
  const map = new Map<string, { entity_type: string; entity_id: string }>()
  for (const ref of [...existing, ...incoming]) {
    map.set(`${ref.entity_type}:${ref.entity_id}`, ref)
  }
  return [...map.values()].slice(-MAX_REF_COUNT)
}

export async function loadThreadAnchors(
  input: LoadThreadAnchorsInput
): Promise<CoreAnchors | null> {
  const row = await getDatabase()
    .selectFrom('chat_threads')
    .select(['detected_entities'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.chatThreadId)
    .executeTakeFirst()

  const entities = Array.isArray(row?.detected_entities)
    ? (row.detected_entities as Array<Record<string, unknown>>)
    : []

  return readCoreAnchors(entities)
}

function readCoreAnchors(entities: Array<Record<string, unknown>>): CoreAnchors | null {
  const coreAnchorEntity = entities
    .slice()
    .reverse()
    .find((entity) => entity && entity.type === 'core_anchor_v1')

  if (coreAnchorEntity) {
    const normalized = normalizeCoreAnchors(coreAnchorEntity)
    if (normalized) {
      return normalized
    }
  }

  const legacyEmailAnchor = entities
    .slice()
    .reverse()
    .find(
      (entity) =>
        entity &&
        entity.type === 'email_thread_anchor' &&
        typeof entity.thread_id === 'string' &&
        entity.thread_id.length > 0
    )

  if (!legacyEmailAnchor || typeof legacyEmailAnchor.thread_id !== 'string') {
    return null
  }

  return {
    last_email_thread_id: legacyEmailAnchor.thread_id,
    last_task_id: null,
    last_run_id: null,
    last_entity_refs: [
      {
        entity_type: 'email_thread',
        entity_id: legacyEmailAnchor.thread_id,
      },
    ],
  }
}

export async function persistThreadAnchors(input: PersistThreadAnchorsInput): Promise<void> {
  const db = getDatabase()
  const existing = await db
    .selectFrom('chat_threads')
    .select(['detected_entities'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.chatThreadId)
    .where('owner_user_id', '=', input.userId)
    .executeTakeFirst()
  if (!existing) return

  const entities = Array.isArray(existing.detected_entities)
    ? (existing.detected_entities as Array<Record<string, unknown>>)
    : []

  const prior = readCoreAnchors(entities)
  const merged: CoreAnchors = {
    last_email_thread_id: input.anchors.last_email_thread_id ?? prior?.last_email_thread_id ?? null,
    last_task_id: input.anchors.last_task_id ?? prior?.last_task_id ?? null,
    last_run_id: input.anchors.last_run_id ?? prior?.last_run_id ?? null,
    last_entity_refs: mergeAnchorRefs(
      prior?.last_entity_refs ?? [],
      input.anchors.last_entity_refs
    ),
  }

  const filtered = entities.filter(
    (entity) =>
      !(
        entity &&
        (entity.type === 'core_anchor_v1' ||
          entity.type === 'email_thread_anchor' ||
          entity.type === 'workspace_brief_anchor_v1')
      )
  )

  const nextEntities: Array<Record<string, unknown>> = [
    ...filtered.slice(-24),
    {
      type: 'core_anchor_v1',
      ...merged,
      updated_at: new Date().toISOString(),
    },
  ]

  if (merged.last_email_thread_id) {
    nextEntities.push({
      type: 'email_thread_anchor',
      thread_id: merged.last_email_thread_id,
      subject: input.emailSubject ?? null,
      updated_at: new Date().toISOString(),
    })
  }

  if (input.workspaceBrief) {
    nextEntities.push({
      type: 'workspace_brief_anchor_v1',
      ...input.workspaceBrief,
      updated_at: new Date().toISOString(),
    })
  }

  await db
    .updateTable('chat_threads')
    .set({
      detected_entities: jsonbArray(nextEntities),
      updated_at: new Date(),
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.chatThreadId)
    .where('owner_user_id', '=', input.userId)
    .execute()
}

export async function loadWorkspaceBriefAnchor(
  input: LoadThreadAnchorsInput
): Promise<WorkspaceBriefAnchor | null> {
  const row = await getDatabase()
    .selectFrom('chat_threads')
    .select(['detected_entities'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.chatThreadId)
    .executeTakeFirst()

  const entities = Array.isArray(row?.detected_entities)
    ? (row.detected_entities as Array<Record<string, unknown>>)
    : []
  const workspaceEntity = entities
    .slice()
    .reverse()
    .find((entity) => entity && entity.type === 'workspace_brief_anchor_v1')
  return workspaceEntity ? normalizeWorkspaceBriefAnchor(workspaceEntity) : null
}

export function extractEmailSubjectFromCoreResult(result: CoreEngineResult): string | null {
  if (!Array.isArray(result.data)) {
    return null
  }
  for (const item of result.data) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const thread = row.thread
    if (!thread || typeof thread !== 'object') continue
    const subject = (thread as Record<string, unknown>).subject_norm
    if (typeof subject === 'string' && subject.trim().length > 0) {
      return subject
    }
  }
  return null
}

export function extractWorkspaceBriefAnchorFromCoreResult(
  result: CoreEngineResult
): WorkspaceBriefAnchor | null {
  if (!Array.isArray(result.data)) {
    return null
  }
  const row = result.data.find((item) => {
    if (!item || typeof item !== 'object') return false
    return (item as Record<string, unknown>).type === 'workspace.latest_brief.result'
  }) as Record<string, unknown> | undefined
  if (!row) return null

  const mailThreadsRaw = Array.isArray(row.mail_threads) ? row.mail_threads : []
  const calendarRaw = Array.isArray(row.calendar_entries) ? row.calendar_entries : []
  const tasksRaw = Array.isArray(row.tasks) ? row.tasks : []
  const domainsRaw = Array.isArray(row.domains) ? row.domains : []
  const domains = domainsRaw
    .map((domain) => String(domain))
    .filter(
      (domain): domain is 'tasks' | 'mails' | 'schedules' =>
        domain === 'tasks' || domain === 'mails' || domain === 'schedules'
    )

  return {
    domains,
    generated_at: new Date().toISOString(),
    tasks: tasksRaw
      .map((item) => item as Record<string, unknown>)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : undefined,
        title: typeof item.title === 'string' ? item.title : '',
        status: typeof item.status === 'string' ? item.status : undefined,
        created_at: typeof item.created_at === 'string' ? item.created_at : undefined,
      }))
      .filter((item) => item.title.length > 0)
      .slice(0, 5),
    mail_threads: mailThreadsRaw
      .map((item) => item as Record<string, unknown>)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : undefined,
        subject:
          typeof item.subject_display === 'string'
            ? item.subject_display
            : typeof item.subject_norm === 'string'
              ? item.subject_norm
              : '',
        last_message_at:
          typeof item.last_message_at === 'string' ? item.last_message_at : undefined,
      }))
      .filter((item) => item.subject.length > 0)
      .slice(0, 5),
    calendar_entries: calendarRaw
      .map((item) => item as Record<string, unknown>)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : undefined,
        title: typeof item.title === 'string' ? item.title : '',
        start_time: typeof item.start_time === 'string' ? item.start_time : undefined,
        created_at: typeof item.created_at === 'string' ? item.created_at : undefined,
      }))
      .filter((item) => item.title.length > 0)
      .slice(0, 5),
  }
}
