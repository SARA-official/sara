import { createHash } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { workspaceReadInternalSingleSchema } from '../ai-employees/canonical/tools/schemas'
import { getDatabase } from '../config/database'
import { withIndependentDatabaseConnectionScope } from '../config/database-connection-scope'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { buildChatReadBundle, type ChatReadBundleIntent } from '../toolbroker/ChatReadBundle'
import { brokerPagingTasks } from '../toolbroker/ToolBrokerPaging'
import { ToolBrokerService } from '../toolbroker/ToolBrokerService'
import { ToolBrokerError } from '../toolbroker/errors/ToolBrokerError'
import { WORKSPACE_READ_CAPABILITY_ID } from '../toolbroker/internal/InternalCapabilityExecutors'
import type { ToolBrokerIntent } from '../toolbroker/types'
import { interpret } from './interpreter'
import { selectNonTestTasks, type CollectiveCase, type CollectiveCheck } from './fairCases'
import { createStressRuntime, type StressCase } from './stressCases'
import type { TenantReader } from './tenantReader'
import { checkWorkflowOperator, workflowPlanSchema, workflowSumMaxItems } from './workflowContract'

type Row = Record<string, string | number>
type Args = Record<string, unknown>
const OPERATION_LIMIT = 300
const tenantReadFields = {
  tasks: [
    'id',
    'ref',
    'title',
    'status',
    'priority',
    'due_date',
    'follow_up_at',
    'updated_at',
    'assignee',
    'board_ref',
    'board_name',
    'project_ref',
    'project_name',
    'initiative_ref',
    'initiative_name',
    'hat_ref',
    'hat_name',
    'company_ref',
    'company_name',
    'person_ref',
    'person_name',
    'blocked_reason',
    'waiting_for_person_name',
    'next_action',
    'truncated_fields',
    'display_labels',
    'is_test',
  ],
  projects: [
    'id',
    'ref',
    'name',
    'code',
    'status',
    'type',
    'priority',
    'start_date',
    'end_date',
    'target_date',
    'mission_title',
    'owner',
    'lead_agent',
  ],
} as const
const fixtureReadFields = {
  tasks: ['id', 'projectId', 'parentTaskId', 'processId', 'title', 'status'],
  projects: ['id', 'name', 'status'],
  docs: ['id', 'projectId', 'title', 'content'],
  invoices: ['id', 'projectId', 'number', 'amount', 'status'],
} as const
type ReadTool = {
  name: string
  description: string
  inputSchema: { type: string; properties: Record<string, unknown>; additionalProperties: boolean }
}
type ReadMode = 'items' | 'count'
type ReadPage = {
  items: Record<string, unknown>[]
  total: number | null
  amountTotal?: number
  nextCursor: string | null
  complete?: boolean
  source?: unknown
}
const listSchema = {
  type: 'object',
  properties: {
    query: {
      type: ['string', 'null'],
      description: 'Omit, use null, or use an empty string to list the entire collection.',
    },
    cursor: {
      type: ['string', 'null'],
      description: 'Omit or use null for the first page; then pass the returned nextCursor.',
    },
    limit: { type: ['integer', 'null'], minimum: 1, maximum: 10 },
  },
  additionalProperties: false,
}
const tenantTaskListSchema = {
  ...listSchema,
  properties: {
    ...listSchema.properties,
    status: {
      type: ['string', 'null'],
      enum: ['open', null],
      description: 'Use open for the canonical open-work statuses. Omit for all statuses.',
    },
    assignee: {
      type: ['string', 'null'],
      enum: ['me', null],
      description:
        'Use me only for tasks explicitly assigned to the signed-in member. Omit for visible work including unassigned tasks.',
    },
  },
}
const tenantProjectListSchema = {
  ...listSchema,
  properties: {
    ...listSchema.properties,
    status: {
      type: ['string', 'null'],
      enum: ['active', null],
      description: 'Use active to list active initiatives. Omit for all initiative statuses.',
    },
  },
}
const syntheticInvoiceListSchema = {
  ...listSchema,
  properties: {
    ...listSchema.properties,
    status: {
      type: ['string', 'null'],
      enum: ['unpaid', null],
      description: 'Use unpaid to exclude paid invoices. amountTotal covers the full matching set.',
    },
  },
}
const catalogue = [
  ...['projects', 'tasks', 'docs', 'invoices'].map((name) => ({
    name: `${name}.list`,
    description:
      name === 'invoices'
        ? 'List and paginate synthetic invoices. Use status=unpaid for unpaid invoices. amountTotal covers the full matching set.'
        : `List and paginate synthetic ${name}. Use an omitted, null or empty query for all records.`,
    inputSchema: name === 'invoices' ? syntheticInvoiceListSchema : listSchema,
  })),
  {
    name: 'tasks.update',
    description: 'Change a synthetic task status',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['open', 'in_progress', 'done'] },
      },
      required: ['id', 'status'],
      additionalProperties: false,
    },
  },
  {
    name: 'tasks.create_children',
    description: 'Create synthetic child tasks under an existing task',
    inputSchema: {
      type: 'object',
      properties: {
        parentTaskId: { type: 'string' },
        titles: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
      required: ['parentTaskId', 'titles'],
      additionalProperties: false,
    },
  },
  {
    name: 'docs.create',
    description: 'Create a synthetic document within a project',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        content: { type: 'string' },
        projectId: { type: 'string' },
      },
      required: ['title', 'content', 'projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'invoices.update',
    description: 'Change an unpaid synthetic invoice status',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'sent', 'paid'] },
      },
      required: ['id', 'status'],
      additionalProperties: false,
    },
  },
]
function copy<T>(v: T, limit = 100000): T {
  const s = JSON.stringify(v)
  if (s === undefined || s.length > limit) throw new Error('Value is not bounded JSON')
  return JSON.parse(s)
}
function object(v: unknown): Args {
  if (
    !v ||
    typeof v !== 'object' ||
    Array.isArray(v) ||
    (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)
  )
    throw new Error('Arguments must be an object')
  return v as Args
}
function str(v: unknown, name: string, max = 500): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max)
    throw new Error(`${name} must be a nonempty string of at most ${max} characters`)
  return v
}
function fields(a: Args, allowed: string[]): void {
  for (const k of Object.keys(a)) if (!allowed.includes(k)) throw new Error(`Unknown argument ${k}`)
}

export class PlaygroundFieldError extends Error {
  readonly code = 'UNKNOWN_FIELD'
  readonly suggestion: string | undefined

  constructor(
    readonly field: string,
    readonly availableFields: readonly string[]
  ) {
    const normalized = (value: string) => value.replace(/_/g, '').toLowerCase()
    const suggestion = availableFields.find(
      (candidate) => normalized(candidate) === normalized(field)
    )
    super(
      `UNKNOWN_FIELD: ${field}. ${suggestion ? `Available field: ${suggestion}. ` : ''}` +
        `Supported fields: ${availableFields.join(', ')}.`
    )
    this.name = 'PlaygroundFieldError'
    this.suggestion = suggestion
  }
}

function projectionFields(projection: unknown, available: readonly string[]): Set<string> | null {
  if (projection == null) return null
  if (
    !Array.isArray(projection) ||
    !projection.length ||
    !projection.every((field) => typeof field === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(field))
  ) {
    throw new Error('List projection must contain top-level field names.')
  }
  for (const field of projection) {
    if (!available.includes(field)) throw new PlaygroundFieldError(field, available)
  }
  return new Set(projection)
}

function projectRows(items: Record<string, unknown>[], selected: Set<string>) {
  const keys = [...selected]
  return items.map((item) => Object.fromEntries(keys.map((key) => [key, item[key] ?? null])))
}

function withReadProjection(tool: ReadTool, fields: readonly string[]): ReadTool {
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        fields: {
          type: ['array', 'null'],
          minItems: 1,
          items: { type: 'string' },
          description: `Return only these fields, from ${fields.join(', ')}. Omit for the source preview.`,
        },
      },
    },
  }
}

function batchTool(tool: ReadTool): ReadTool {
  const { cursor, limit, ...properties } = tool.inputSchema.properties
  return {
    name: tool.name.replace(/\.list$/, '.read_all'),
    description:
      'Read every page in this authorized scope in canonical order. The server follows cursors. ' +
      'Use mode=count for the total and coverage without records. Only an exhausted scope proves the total. ' +
      tool.description,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...properties,
        mode: {
          type: ['string', 'null'],
          enum: ['items', 'count', null],
          description: 'Use items to include records or count for the number and coverage alone.',
        },
      },
    },
  }
}

function batchSourceSummary(source: unknown) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null
  const { authority, shape, limitations } = object(source)
  return {
    ...(typeof authority === 'string' && { authority }),
    ...(typeof shape === 'string' && { shape }),
    ...(Array.isArray(limitations) && {
      limitations: limitations.filter((line) => typeof line === 'string'),
    }),
  }
}

export function readScopeKey(args: unknown): string {
  const scope = args as { query?: string; status?: string; assignee?: string } | undefined
  return JSON.stringify([scope?.query ?? '', scope?.status ?? null, scope?.assignee ?? null])
}

export const tenantLabDomains = {
  tasks: 'tasks.list',
  projects: 'projects.list',
} as const
const tenantLabListTools = new Set<string>(Object.values(tenantLabDomains))

export const collectiveReadTool = {
  name: 'workspace_read',
  description:
    'Read all the authorized source checks for the selected person or topics together. No arguments. Returns checks with domain, complete, limitations and typed items. Call once before answering.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}

type WorkspaceRead = ReturnType<typeof workspaceReadInternalSingleSchema.parse>
type CollectiveReadResult = Awaited<ReturnType<ToolBrokerService['read']>>

function collectiveWorkspaceReads(fixture: CollectiveCase, scope: ChatReadBundleIntent) {
  const { reads } = buildChatReadBundle(scope, fixture.prompt)
  if (scope.purpose === 'person') {
    // The latest FROM the named sender is the canonical recency shape, not a thread/reply query.
    return reads.map((read) =>
      workspaceReadInternalSingleSchema.parse(
        read.domain !== 'email' ? read : {
          ...read,
          answer_contract: 'fact',
          direction: 'inbound',
          order_by: 'newest_first',
          count: 1,
          participants: scope.targets.map(({ name }) => ({ name, role: 'sender' })),
        }
      )
    )
  }

  // The ordinary Chat bundle lets its ongoing MAIN loop request person-related tasks later.
  // This comparison gets one answer turn, so include that same canonical reader in the wave.
  for (const { kind, name } of scope.targets) {
    if (kind !== 'person') continue
    const task = {
      domain: 'task',
      read_mode: 'open_enumeration',
      answer_contract: 'list',
      question: fixture.prompt,
    }
    reads.push(
      { ...task, assignee: { name } },
      { ...task, task_filters: { query: name } }
    )
  }

  return reads.map((read) => workspaceReadInternalSingleSchema.parse(read))
}

// An exact fixture assertion on visible titles and links. A storage substring such as
// "Nora" in "Business" is a candidate from the reader, not source evidence about Nora.
function visibleTaskMatch(workspace: WorkspaceRead, record: Record<string, unknown>) {
  if (workspace.domain !== 'task' || !workspace.task_filters?.query) return true
  const normalize = (value: string) =>
    value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  const target = normalize(workspace.task_filters.query)
  return ['title', 'person_name', 'waiting_for_person_name', 'company_name',
    'board_name', 'project_name', 'initiative_name'].some((field) => {
      const value = record[field]
      return typeof value === 'string' &&
        normalize(value).split(/[^\p{L}\p{N}]+/u).includes(target)
    })
}

function collectiveItem(
  workspace: WorkspaceRead,
  record: Record<string, unknown>,
  newest: boolean,
  openIndex: number
) {
  // This alias serves only to deduplicate the same source across benchmark selectors.
  const sourceKey = typeof record.ref === 'string'
    ? createHash('sha256').update(record.ref).digest('hex')
    : undefined
  if (workspace.domain === 'task')
    return { sourceKey, title: record.title, status: record.status, isTest: record.is_test === true }
  if (workspace.domain === 'calendar')
    return { sourceKey, title: record.title, startsAt: record.starts_at, status: record.status }
  if (workspace.domain === 'email')
    return newest
      ? { sourceKey, subject: record.subject, receivedAt: record.received_at ?? record.effective_at }
      : {
          sourceKey,
          subject: record.subject,
          isOpen: Array.isArray(record.values) && openIndex >= 0 && record.values[openIndex] === true,
        }
  // The other books provide context, not assertions that an item is outstanding.
  return {
    sourceKey,
    ...(typeof record.title === 'string' && { title: record.title }),
    ...(typeof record.name === 'string' && { name: record.name }),
    ...(typeof record.display_name === 'string' && { name: record.display_name }),
  }
}

export function createCollectiveReader(request: FastifyRequest) {
  const userId = request.user?.id
  const tenantId = request.tenantId
  const membership = request.tenantMemberships?.find((entry) => entry.tenant_id === tenantId)
  if (!userId || !tenantId || !membership)
    throw new Error('Collective reads require an authenticated tenant membership.')
  const tenantContext = {
    tenantId,
    userId,
    tenantRole: membership.role === 'platform_admin' ? 'user' : membership.role,
    isPlatformAdmin: false,
  }

  return async (fixture: CollectiveCase, scope: ChatReadBundleIntent, signal?: AbortSignal) => {
    const reads = collectiveWorkspaceReads(fixture, scope)
    async function read(workspace: WorkspaceRead): Promise<CollectiveCheck> {
      const newest = workspace.domain === 'email' && fixture.purpose === 'person'
      const sourceScope = JSON.stringify(
        Object.fromEntries(Object.entries(workspace).filter(([key]) =>
          key !== 'question' && key !== 'status_message'
        ))
      )
      const check: CollectiveCheck = {
        domain: workspace.domain, scope: sourceScope, complete: false,
        pages: 0, rows: 0, total: null, items: [], sourceRefs: [], brokerRunIds: [], limitations: [],
      }
      try {
        await runWithDatabaseTenantContext(tenantContext, () =>
          withIndependentDatabaseConnectionScope(async () => {
            const service = new ToolBrokerService(getDatabase())
            let intent: ToolBrokerIntent = {
              operation: 'read',
              capability_id: WORKSPACE_READ_CAPABILITY_ID,
              entity: 'workspace',
              mode: 'read',
              result_level: 'preview',
              workspace,
              count: workspace.count,
            }
            const seen = new Set<string>()
            const taskRefs = new Set<string>()
            for (;;) {
              const output: CollectiveReadResult = await service.read({
                tenantId, requestedBy: userId, surface: 'api', signal, intent,
                requestQuestion: fixture.prompt,
              })
              check.pages++
              check.brokerRunIds.push(output.broker_run_id)
              check.sourceRefs.push(...output.result.provenance.source_refs)
              const meta = output.result.read_adapter_meta
              const coverage = meta?.coverage
              const records = output.result.records as Record<string, unknown>[]
              check.rows += records.length
              if (workspace.domain === 'task')
                for (const row of records)
                  if (typeof row.ref === 'string') taskRefs.add(row.ref)
              if (!meta || !coverage || ['deadline', 'timed_out'].includes(meta.read_outcome?.status ?? '')) {
                check.limitations.push('The workspace reader did not establish the requested coverage.')
                break
              }
              check.limitations.push(...meta.limitations)
              check.total ??= coverage.total_count ?? null
              const applied = meta.predicate_facts?.executed as Record<string, unknown> | undefined
              const storedOpenThreads = meta.query_shape === 'email.participant_open_threads'
              if (storedOpenThreads && typeof applied?.without_reply_threads === 'number')
                check.total ??= applied.without_reply_threads
              const columns = applied?.record_columns
              const openIndex = Array.isArray(columns) ? columns.indexOf('open_is_open') : -1
              const selected = newest ? records.slice(0, 1) : records
              const facts = selected
                .filter((row) => workspace.domain !== 'calendar' || row.status !== 'cancelled')
                .filter((row) => visibleTaskMatch(workspace, row))
                .map((row) => collectiveItem(workspace, row, newest, openIndex))
              if ((workspace.domain === 'task' || newest) && facts.some((fact) => !fact.sourceKey)) {
                check.limitations.push('The source did not identify all returned records.')
                break
              }
              check.items.push(...facts)
              if (newest && check.items.length > 0) {
                check.complete = meta.query_shape === 'email.sender_recency' &&
                  typeof check.items[0]?.receivedAt === 'string'
                break
              }
              if (!coverage.has_more) {
                // The exact task count verifies this declared predicate only.
                // A literal topic read still cannot establish broader semantic absence.
                check.complete = workspace.domain === 'task' && check.total !== null
                  ? check.rows === check.total && taskRefs.size === check.total
                  : coverage.predicate_exhausted && coverage.negative_claims_allowed
                break
              }
              // Enumerate the requested task and open-thread scopes. Other contextual
              // previews retain the canonical first page and report their boundary.
              if (workspace.domain !== 'task' && !storedOpenThreads) break
              const next = brokerPagingTasks(intent, output).find((page) => page.kind === 'source')
              if (!next || seen.has(next.key)) {
                check.limitations.push('The reader did not provide a fresh continuation.')
                break
              }
              seen.add(next.key)
              intent = next.intent
            }
          })
        )
      } catch (error) {
        check.complete = false
        check.limitations.push(error instanceof ToolBrokerError
          ? `Workspace read failed (${error.code}): ${error.message}`
          : 'The workspace reader could not finish.')
      }
      if (workspace.domain === 'task' && workspace.task_filters?.query)
        check.limitations.push('The graded task matches require a whole-word match in a visible title or link. Description-only candidates are outside this fixture’s score.')
      check.limitations = [...new Set(check.limitations)]
      return check
    }

    // Match the canonical Chat admission width while settling every requested source.
    const admissionWidth = 4
    const checks: CollectiveCheck[] = []
    for (let start = 0; start < reads.length; start += admissionWidth)
      checks.push(...await Promise.all(reads.slice(start, start + admissionWidth).map(read)))
    return checks
  }
}

/** Facts sent to the sandbox or answer model. Internal references stay in the run receipt. */
export function collectiveReadView(checks: readonly CollectiveCheck[]) {
  return {
    checks: checks.map(({ domain, complete, items, limitations }) => ({
      domain, complete, items, limitations,
    })),
  }
}

export function createPlaygroundRuntime(
  scenario: string,
  tenantReader?: TenantReader,
  {
    batchTools = false,
    readOnly = false,
    stressCase,
  }: { batchTools?: boolean; readOnly?: boolean; stressCase?: StressCase } = {}
) {
  if (typeof scenario !== 'string' || scenario.length > 4000)
    throw new Error('Scenario must be a string of at most 4000 characters')
  const live = scenario === 'tenant'
  if (live && !tenantReader) throw new Error('An authorized tenant reader is required.')
  if (stressCase && scenario !== 'workspace')
    throw new Error('Synthetic stress fixtures require the workspace scenario.')
  const stress = stressCase ? createStressRuntime(stressCase) : null
  const previewFields: Readonly<Partial<Record<string, readonly string[]>>> = live
    ? tenantReadFields
    : fixtureReadFields
  const admitted = live
    ? catalogue
        .filter(({ name }) => tenantLabListTools.has(name))
        .map((tool) => ({
          ...tool,
          description:
            tool.name === 'projects.list'
              ? 'Read projects (initiatives) visible in the current tenant. Use status=active for active projects. Follow nextCursor with the same filter for a complete list. Project items use id, ref, name, status, priority, start_date, end_date and target_date.'
              : 'Read visible tenant tasks in priority, due-date and recency order. For the next N open tasks, use status=open and limit=N. Continue the same scope only when needed. Task items use id, ref, title, status, priority, due_date, updated_at and is_test when present. Read due dates from due_date, not dueDate.',
          inputSchema: tool.name === 'tasks.list' ? tenantTaskListSchema : tenantProjectListSchema,
        }))
    : catalogue
  const listTools = admitted.flatMap((tool) => {
    const entity = tool.name.split('.')[0]
    const fields = previewFields[entity]
    return tool.name.endsWith('.list') && fields ? [withReadProjection(tool, fields)] : []
  })
  const available = stress?.catalogue ?? [
    ...listTools,
    ...(batchTools ? listTools.map(batchTool) : []),
    ...(readOnly ? [] : admitted.filter((tool) => !tool.name.endsWith('.list'))),
  ]
  const readFieldContracts = Object.fromEntries(
    available
      .filter((tool) => /\.(list|read_all)$/.test(tool.name))
      .map(({ name }) => [name, previewFields[name.split('.')[0]] ?? []])
  )
  const data: Record<string, Row[]> = live
    ? { projects: [], tasks: [], docs: [], invoices: [] }
    : {
        projects: [
          { id: 'p1', name: 'Aurora', status: 'active' },
          { id: 'p2', name: 'Harbor', status: 'active' },
          { id: 'p3', name: 'Cedar', status: 'completed' },
        ],
        tasks: [
          { id: 't1', projectId: 'p1', title: 'Review launch plan', status: 'open' },
          { id: 't2', projectId: 'p1', title: 'Prepare demo', status: 'in_progress' },
          { id: 't3', projectId: 'p2', title: 'Review invoice', status: 'open' },
          { id: 't4', projectId: 'p2', title: 'Archive notes', status: 'done' },
          { id: 't5', projectId: 'p3', title: 'Close project', status: 'done' },
        ],
        docs: [
          {
            id: 'd1',
            projectId: 'p1',
            title: 'Aurora launch plan',
            content: 'Launch planned for June.',
          },
          {
            id: 'd2',
            projectId: 'p2',
            title: 'Harbor notes',
            content: 'The project is awaiting review.',
          },
        ],
        invoices: [
          { id: 'i1', projectId: 'p1', number: 'INV-100', amount: 1200, status: 'sent' },
          { id: 'i2', projectId: 'p2', number: 'INV-101', amount: 800, status: 'draft' },
          { id: 'i3', projectId: 'p3', number: 'INV-102', amount: 500, status: 'paid' },
        ],
      }
  const initial = copy(data)
  const trace: Array<Record<string, unknown>> = []
  const batches: {
    tool: string
    scope: Args
    mode: ReadMode
    fields: string[] | null
    coverage: {
      pagesRead: number
      recordsReturned: number
      testRecords: number
      complete: boolean
      stopReason: 'operation_limit' | 'source_incomplete' | null
    }
  }[] = []
  const keys = new Map<string, { signature: string; result: unknown }>()
  let pendingReads = 0
  const atOperationLimit = () => trace.length + pendingReads >= OPERATION_LIMIT
  async function invoke(tool: string, input: unknown, idempotencyKey?: string): Promise<unknown> {
    if (typeof tool !== 'string' || !available.some((x) => x.name === tool))
      throw new Error('This operation is unavailable in the selected data source.')
    const args = object(copy(input))
    if (stress) {
      const result = stress.invoke(tool, args)
      trace.push({
        kind: 'read',
        tool,
        args: { ...args, cursor: args.cursor ?? null },
        result: copy(result),
      })
      return result
    }
    const [entity, action] = tool.split('.')
    if (action === 'read_all') {
      const { mode = 'items', fields: projection, ...scope } = args
      const readMode = mode ?? 'items'
      if (readMode !== 'items' && readMode !== 'count')
        throw new Error('mode must be items or count')
      if (readMode === 'count' && projection != null)
        throw new Error('A count-only read does not accept a field projection.')
      return readAll(`${entity}.list`, scope, projection, readMode)
    }
    if (atOperationLimit())
      throw new Error(`Operation limit exceeded (${OPERATION_LIMIT} pages or actions).`)
    if (action === 'list') {
      const allowed = ['query', 'cursor', 'limit', 'fields']
      const invoiceList = !live && entity === 'invoices'
      const allowedStatus = invoiceList ? 'unpaid' : entity === 'tasks' ? 'open' : 'active'
      if (invoiceList || (live && (entity === 'tasks' || entity === 'projects')))
        allowed.push('status')
      if (live && entity === 'tasks') allowed.push('assignee')
      fields(args, allowed)
      const selected = projectionFields(args.fields, readFieldContracts[tool])
      const projection = selected ? { fields: [...selected] } : {}
      const status = args.status ?? undefined
      const assignee = args.assignee ?? undefined
      if (status !== undefined && status !== allowedStatus)
        throw new Error(`${entity} status filter must be ${allowedStatus}.`)
      if (assignee !== undefined && assignee !== 'me')
        throw new Error('Task assignee filter must be me.')
      const query =
        args.query == null || args.query === '' ? '' : str(args.query, 'query', 200).toLowerCase()
      const limit = args.limit ?? 3
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10)
        throw new Error('limit must be an integer from 1 to 10')
      if (live && tenantReader && (entity === 'projects' || entity === 'tasks')) {
        const cursor =
          args.cursor == null || args.cursor === '' ? null : str(args.cursor, 'cursor', 16000)
        const pageArgs = {
          query,
          cursor,
          limit,
          ...((status === 'open' || status === 'active') && { status }),
          ...(assignee && { assignee }),
        }
        pendingReads++
        let result: Awaited<ReturnType<TenantReader>>
        try {
          result = await tenantReader(entity, pageArgs)
        } finally {
          pendingReads--
        }
        trace.push({
          tool,
          args: { ...pageArgs, ...projection },
          result: copy(result, 1_000_000),
          kind: 'read',
        })
        return selected ? { ...result, items: projectRows(result.items, selected) } : result
      }
      const cursor = args.cursor == null || args.cursor === '' ? 0 : Number(args.cursor)
      if (
        args.cursor != null &&
        args.cursor !== '' &&
        (typeof args.cursor !== 'string' || !/^\d+$/.test(args.cursor))
      )
        throw new Error('Invalid cursor')
      const rows = data[entity].filter(
        (row) =>
          (status !== 'unpaid' || row.status !== 'paid') &&
          (!query || JSON.stringify(row).toLowerCase().includes(query))
      )
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > rows.length)
        throw new Error('Invalid cursor')
      const next = cursor + limit < rows.length ? String(cursor + limit) : null
      const result = {
        items: copy(rows.slice(cursor, cursor + limit)),
        total: rows.length,
        nextCursor: next,
        ...(invoiceList && { amountTotal: rows.reduce((sum, row) => sum + Number(row.amount), 0) }),
      }
      trace.push({
        tool,
        args: { query, cursor: String(cursor), limit, ...(status && { status }), ...projection },
        result: copy(result),
        kind: 'read',
      })
      return selected ? { ...result, items: projectRows(result.items, selected) } : result
    }
    const key = str(idempotencyKey, 'idempotencyKey', 120)
    const signature = JSON.stringify([tool, args])
    const prior = keys.get(key)
    if (prior) {
      if (prior.signature !== signature)
        throw new Error('Idempotency key already used with different operation')
      trace.push({
        tool,
        args: copy(args),
        idempotencyKey: key,
        kind: 'replay',
        result: copy(prior.result),
      })
      return copy(prior.result)
    }
    let result: Row | { children: Row[] }
    if (tool === 'tasks.create_children') {
      fields(args, ['parentTaskId', 'titles'])
      const parentTaskId = str(args.parentTaskId, 'parentTaskId', 40)
      const parent = data.tasks.find((task) => task.id === parentTaskId)
      if (!parent) throw new Error('Parent task does not exist')
      if (!Array.isArray(args.titles) || args.titles.length < 1 || args.titles.length > 20)
        throw new Error('titles must contain 1 to 20 entries')
      const titles = args.titles.map((title) => str(title, 'title', 200))
      if (data.tasks.length + titles.length > 100) throw new Error('Task limit reached')
      const children = titles.map((title, index) => ({
        id: `t${data.tasks.length + index + 1}`,
        parentTaskId,
        projectId: parent.projectId,
        ...(parent.processId === undefined ? {} : { processId: parent.processId }),
        title,
        status: 'open',
      }))
      data.tasks.push(...children)
      result = { children }
    } else if (tool === 'docs.create') {
      fields(args, ['title', 'content', 'projectId'])
      const title = str(args.title, 'title', 200)
      const content = str(args.content, 'content', 2000)
      const projectId = str(args.projectId, 'projectId', 40)
      if (!data.projects.some((p) => p.id === projectId)) throw new Error('Project does not exist')
      if (data.docs.length >= 100) throw new Error('Document limit reached')
      result = { id: `d${data.docs.length + 1}`, projectId, title, content }
      data.docs.push(result)
    } else {
      fields(args, ['id', 'status'])
      const id = str(args.id, 'id', 40)
      const status = str(args.status, 'status', 40)
      const row = data[entity].find((r) => r.id === id)
      if (!row) throw new Error('Fixture item not found')
      const allowed =
        entity === 'tasks' ? ['open', 'in_progress', 'done'] : ['draft', 'sent', 'paid']
      if (!allowed.includes(status)) throw new Error('Invalid status')
      if (entity === 'invoices' && row.status === 'paid' && status !== 'paid')
        throw new Error('Paid invoices cannot be reopened')
      row.status = status
      result = row
    }
    const saved = copy(result)
    keys.set(key, { signature, result: saved })
    trace.push({ tool, args: copy(args), idempotencyKey: key, kind: 'mutation', result: saved })
    return copy(saved)
  }
  function search(query: unknown) {
    const q = str(query, 'query', 200).toLowerCase()
    if (stress) return copy(stress.search(q), 500_000)
    return copy(available.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q)))
  }
  async function readAll(
    tool: unknown,
    scope?: unknown,
    projection?: unknown,
    mode: ReadMode = 'items'
  ) {
    if (stress)
      throw new Error('Use the synthetic catalogue tools directly and follow their continuation.')
    const name = str(tool, 'read tool', 100)
    if (!name.endsWith('.list') || !available.some((entry) => entry.name === name)) {
      throw new Error('readAll accepts an available .list tool')
    }
    const filters =
      scope == null || scope === ''
        ? {}
        : typeof scope === 'string'
          ? { query: str(scope, 'query', 200) }
          : object(scope)
    fields(filters, ['query', 'status', 'assignee'])
    const selectedFields = projectionFields(projection, readFieldContracts[name])
    const items: Record<string, unknown>[] = []
    const ids = new Set<string>()
    const cursors = new Set<string>()
    const sources: unknown[] = []
    const summarizedSources = new Set<string>()
    let cursor: string | null = null
    let amountTotal: number | undefined
    let pagesRead = 0
    let testRecords = 0
    let stopReason: 'operation_limit' | 'source_incomplete' | null = null
    do {
      if (atOperationLimit()) {
        stopReason = 'operation_limit'
        break
      }
      const page = (await invoke(name, {
        ...filters,
        limit: 10,
        ...(cursor === null ? {} : { cursor }),
      })) as ReadPage
      pagesRead++
      for (const item of page.items) {
        if (typeof item.id !== 'string' || ids.has(item.id))
          throw new Error(
            'The list returned an invalid or duplicate record identity. Coverage is incomplete.'
          )
        ids.add(item.id)
        if (item.is_test === true) testRecords++
      }
      if (mode === 'items')
        items.push(...(selectedFields ? projectRows(page.items, selectedFields) : page.items))
      amountTotal = page.amountTotal ?? amountTotal
      cursor = page.nextCursor
      if (page.source) {
        if (mode === 'items') sources.push(page.source)
        else {
          const summary = batchSourceSummary(page.source)
          if (summary && Object.keys(summary).length > 0) {
            const key = JSON.stringify(summary)
            if (!summarizedSources.has(key)) {
              summarizedSources.add(key)
              sources.push(summary)
            }
          }
        }
      }
      if (cursor === null && page.complete === false) stopReason = 'source_incomplete'
      if (cursor !== null) {
        if (cursors.has(cursor)) throw new Error('Continuation repeated; the list is incomplete.')
        cursors.add(cursor)
      }
    } while (cursor !== null)
    const complete = stopReason === null
    const coverage = { pagesRead, recordsReturned: ids.size, testRecords, complete, stopReason }
    batches.push({
      tool: name,
      scope: copy(filters),
      mode,
      fields: selectedFields ? [...selectedFields] : null,
      coverage,
    })
    return {
      ...(mode === 'items' && { items }),
      total: complete ? ids.size : null,
      ...(mode === 'items' && amountTotal !== undefined && { amountTotal }),
      nextCursor: cursor,
      complete,
      sources,
      coverage,
    }
  }
  function executeCode(
    source: string,
    scope: 'execute' | 'search' = 'execute',
    bindings: Record<string, unknown> = {}
  ) {
    if (typeof source !== 'string' || !['execute', 'search'].includes(scope))
      throw new Error('Invalid program or scope')
    return interpret(
      source,
      scope === 'search' ? { search } : { search, call: invoke, readAll },
      bindings
    )
  }
  async function executeWorkflow(input: unknown, externalRead?: (tool: string, args: unknown) => Promise<unknown>) {
    const plan = workflowPlanSchema.parse(copy(input))
    const stepFields = new Map<string, readonly string[] | undefined>()
    const reservedProperties = new Set(['constructor', 'prototype', '__proto__'])
    function referencePath(value: unknown) {
      if (typeof value !== 'string') throw new Error('Workflow $ref must be a reference string.')
      const [id, ...parts] = value.split('.')
      if (!id || parts.some((part) => !part || reservedProperties.has(part)))
        throw new Error('Invalid workflow reference')
      return [id, ...parts] as const
    }
    function fieldSpec(value: unknown) {
      const spec = object(value)
      const field = str(spec.field, 'workflow field', 80)
      if (
        !Object.hasOwn(spec, 'items') ||
        !/^[a-z][\w]*$/i.test(field) ||
        reservedProperties.has(field)
      )
        throw new Error('A workflow item operator requires items and a supported field name.')
      return { items: spec.items, field, date: spec.date }
    }
    function dateSpec(value: unknown) {
      const spec = fieldSpec(value)
      const date = spec.date
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))
        throw new Error('Workflow $before requires a valid ISO calendar day (YYYY-MM-DD).')
      const cutoff = Date.parse(date)
      if (!Number.isFinite(cutoff) || new Date(cutoff).toISOString().slice(0, 10) !== date)
        throw new Error('Workflow $before requires a valid ISO calendar day (YYYY-MM-DD).')
      return { ...spec, cutoff }
    }
    function validateItemOperatorField(spec: { items: unknown; field: string }) {
      if (!spec.items || typeof spec.items !== 'object' || !Object.hasOwn(spec.items, '$ref'))
        return
      const [step, ...path] = referencePath(object(spec.items).$ref)
      const available = stepFields.get(step)
      if (path.length === 1 && path[0] === 'items' && available && !available.includes(spec.field))
        throw new PlaygroundFieldError(spec.field, available)
    }
    function equalityOperands(value: unknown) {
      if (!Array.isArray(value) || value.length !== 2)
        throw new Error('Equality requires two operands')
      return value
    }
    function validateExpression(value: unknown, depth = 0): void {
      if (depth > 30) throw new Error('Workflow nesting limit')
      if (Array.isArray(value)) {
        for (const item of value) validateExpression(item, depth + 1)
        return
      }
      if (!value || typeof value !== 'object') return
      const expression = object(value)
      const operator = checkWorkflowOperator(expression)
      if (!operator) {
        for (const child of Object.values(expression)) validateExpression(child, depth + 1)
        return
      }
      switch (operator) {
        case '$ref': {
          const [id] = referencePath(expression.$ref)
          if (!stepFields.has(id)) throw new Error('Unknown workflow reference')
          break
        }
        case '$sum':
        case '$groupCount': {
          const spec = fieldSpec(expression[operator])
          validateExpression(spec.items, depth + 1)
          validateItemOperatorField(spec)
          break
        }
        case '$before': {
          const spec = dateSpec(expression.$before)
          validateExpression(spec.items, depth + 1)
          validateItemOperatorField(spec)
          break
        }
        case '$testScope': {
          const spec = object(expression.$testScope)
          validateExpression(spec.items, depth + 1)
          validateItemOperatorField({ items: spec.items, field: 'is_test' })
          break
        }
        case '$count':
          validateExpression(expression.$count, depth + 1)
          break
        case '$eq':
          for (const item of equalityOperands(expression.$eq)) validateExpression(item, depth + 1)
          break
      }
    }

    const steps = plan.steps.map((step) => {
      const { id, tool } = step
      if (stepFields.has(id)) throw new Error('Duplicate workflow step id.')
      const contract = readFieldContracts[tool]
      let selected: Set<string> | null = null
      if (step.fields != null) {
        if (!tool.endsWith('.list')) throw new Error('Workflow fields require a .list operation.')
        selected = projectionFields(step.fields, contract ?? [])
      }
      validateExpression(step.args)
      if (contract && step.args && typeof step.args === 'object' && !Array.isArray(step.args)) {
        const projection = object(step.args).fields
        if (Array.isArray(projection) && projection.every((field) => typeof field === 'string')) {
          if (selected)
            throw new Error('Set the workflow projection in step.fields or args.fields only once.')
          selected = projectionFields(projection, contract)
        }
      }
      validateExpression(step.when)
      validateExpression(step.idempotencyKey)
      stepFields.set(id, selected ? [...selected] : contract)
      return { step, id, tool }
    })
    validateExpression(plan.return)

    const values: Record<string, unknown> = Object.create(null)
    function resolve(v: unknown, depth = 0): any {
      if (depth > 30) throw new Error('Workflow nesting limit')
      if (Array.isArray(v)) return v.map((x) => resolve(x, depth + 1))
      if (v && typeof v === 'object') {
        const obj = object(v)
        if (Object.hasOwn(obj, '$sum')) {
          const spec = fieldSpec(obj.$sum)
          validateItemOperatorField(spec)
          const items = resolve(spec.items, depth + 1)
          if (!Array.isArray(items) || items.length > workflowSumMaxItems)
            throw new Error(
              `Workflow $sum requires an array of at most ${workflowSumMaxItems} items.`
            )
          let total = 0
          for (const item of items) {
            const row = object(item)
            const value = row[spec.field]
            if (typeof value === 'boolean') total += Number(value)
            else if (typeof value === 'number' && Number.isFinite(value)) total += value
            else throw new Error('Sum field must contain finite numbers or booleans.')
            if (!Number.isFinite(total)) throw new Error('Sum must be finite')
          }
          return total
        }
        if (Object.hasOwn(obj, '$count')) {
          const items = resolve(obj.$count, depth + 1)
          if (!Array.isArray(items)) throw new Error('Workflow $count requires an array')
          return items.length
        }
        if (Object.hasOwn(obj, '$groupCount')) {
          const spec = fieldSpec(obj.$groupCount)
          validateItemOperatorField(spec)
          const items = resolve(spec.items, depth + 1)
          if (!Array.isArray(items)) throw new Error('Workflow $groupCount requires an array')
          const counts: Record<string, number> = Object.create(null)
          for (const item of items) {
            const group = object(item)[spec.field]
            if (typeof group !== 'string' || !group.trim() || reservedProperties.has(group))
              throw new Error('Workflow $groupCount requires nonempty string group values.')
            counts[group] = (counts[group] ?? 0) + 1
          }
          return counts
        }
        if (Object.hasOwn(obj, '$before')) {
          const spec = dateSpec(obj.$before)
          validateItemOperatorField(spec)
          const items = resolve(spec.items, depth + 1)
          if (!Array.isArray(items)) throw new Error('Workflow $before requires an array')
          return items.filter((item) => {
            const date = object(item)[spec.field]
            if (date == null) return false
            if (
              typeof date !== 'string' ||
              !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(date)
            ) {
              throw new Error('Workflow $before requires ISO date values or null.')
            }
            const time = Date.parse(date)
            if (
              !Number.isFinite(time) ||
              new Date(time).toISOString().slice(0, 10) !== date.slice(0, 10)
            )
              throw new Error('Workflow $before requires ISO date values or null.')
            return time < spec.cutoff
          })
        }
        if (Object.hasOwn(obj, '$testScope')) {
          const spec = object(obj.$testScope)
          const items = resolve(spec.items, depth + 1)
          if (!Array.isArray(items)) throw new Error('Workflow $testScope requires an array.')
          const scoped = selectNonTestTasks(items.map(object), spec.limit as number | undefined)
          return spec.mode === 'items' ? scoped.items : scoped.excludedTestCount
        }
        if (Object.hasOwn(obj, '$eq')) {
          const [a, b] = equalityOperands(obj.$eq).map((x) => resolve(x, depth + 1))
          if ((a !== null && typeof a === 'object') || (b !== null && typeof b === 'object'))
            throw new Error('Equality requires primitive operands')
          return a === b
        }
        if (Object.hasOwn(obj, '$ref')) {
          const [id, ...parts] = referencePath(obj.$ref)
          let result: any = values[id]
          if (result === undefined) throw new Error('Unknown workflow reference')
          for (const p of parts) {
            if (!result || typeof result !== 'object' || !Object.hasOwn(result, p))
              throw new Error('Invalid workflow reference')
            result = result[p]
          }
          return copy(result)
        }
        return Object.fromEntries(Object.entries(obj).map(([k, x]) => [k, resolve(x, depth + 1)]))
      }
      return v
    }
    for (const { step, id, tool } of steps) {
      if (step.when !== undefined) {
        const condition = resolve(step.when)
        if (typeof condition !== 'boolean')
          throw new Error('Workflow when must resolve to a boolean')
        if (!condition) {
          values[id] = null
          continue
        }
      }
      const args = resolve(step.args)
      const contract = readFieldContracts[tool]
      if (
        contract &&
        step.fields == null &&
        args &&
        typeof args === 'object' &&
        !Array.isArray(args)
      ) {
        const selected = projectionFields(object(args).fields, contract)
        stepFields.set(id, selected ? [...selected] : contract)
      }
      if (step.allPages) {
        if (externalRead) throw new Error('This reader requires explicit continuation calls.')
        if (step.idempotencyKey !== undefined) throw new Error('All-pages steps are read-only.')
        if (args && typeof args === 'object' && !Array.isArray(args)) {
          const { fields: argsFields, ...scope } = object(args)
          if (step.fields != null && argsFields != null)
            throw new Error('Set the workflow projection in step.fields or args.fields only once.')
          values[id] = await readAll(tool, scope, step.fields ?? argsFields)
        } else {
          values[id] = await readAll(tool, args, step.fields)
        }
      } else {
        if (externalRead && step.idempotencyKey !== undefined)
          throw new Error('This reader does not support write operations.')
        const isList = tool.endsWith('.list')
        const listArgs = isList && step.fields != null ? object(args) : null
        if (listArgs && listArgs.fields != null)
          throw new Error('Set the workflow projection in step.fields or args.fields only once.')
        const value = externalRead
          ? await externalRead(tool, listArgs ? { ...listArgs, fields: step.fields } : args)
          : await invoke(
              tool,
              listArgs ? { ...listArgs, fields: step.fields } : args,
              step.idempotencyKey === undefined
                ? undefined
                : str(resolve(step.idempotencyKey), 'idempotencyKey', 120)
            )
        if (isList) {
          const page = object(value)
          values[id] = {
            ...page,
            sources: page.source == null ? [] : [page.source],
          }
        } else values[id] = value
      }
    }
    return plan.return === undefined ? copy(values) : copy(resolve(plan.return))
  }
  function snapshot() {
    return {
      scenario,
      initial: copy(initial),
      data: copy(data, 500000),
      trace: copy(trace, 10000000),
      batchReads: copy(batches, 1000000),
      stressReads: stress?.snapshot() ?? [],
    }
  }
  function verify(answer: string, { allowLongAnswer = false } = {}) {
    if (typeof answer !== 'string' || (!allowLongAnswer && answer.length > 20000))
      throw new Error('Answer must be a string of at most 20000 characters')
    const reads = trace.filter((t) => t.kind === 'read')
    const mutations = trace.filter((t) => t.kind === 'mutation')
    const replays = trace.filter((t) => t.kind === 'replay')
    const incomplete = reads
      .filter((t) => (t.result as any).nextCursor !== null || (t.result as any).complete === false)
      .map((t) => ({ tool: t.tool, args: t.args, nextCursor: (t.result as any).nextCursor }))
      .filter(
        (page) =>
          !reads.some(
            (t) =>
              page.nextCursor !== null &&
              t.tool === page.tool &&
              (t.args as any).cursor === page.nextCursor &&
              readScopeKey(t.args) === readScopeKey(page.args)
          )
      )
    const invariants = {
      referencesValid: [...data.tasks, ...data.docs, ...data.invoices].every((r) =>
        data.projects.some((p) => p.id === r.projectId)
      ),
      taskParentsValid: data.tasks.every(
        (task) =>
          task.parentTaskId === undefined ||
          data.tasks.some(
            (parent) =>
              parent.id === task.parentTaskId &&
              parent.projectId === task.projectId &&
              parent.processId === task.processId
          )
      ),
      paidInvoicesNotReopened: initial.invoices
        .filter((r) => r.status === 'paid')
        .every((r) => data.invoices.find((x) => x.id === r.id)?.status === 'paid'),
    }
    return {
      evidence: {
        readCalls: reads.length,
        operations: trace.length,
        answerProvided: answer.trim().length > 0,
      },
      pagination: { complete: incomplete.length === 0, unfollowed: incomplete },
      mutations: { count: mutations.length, operations: copy(mutations, 1000000) },
      idempotency: { uniqueKeys: keys.size, replays: replays.length },
      businessInvariants: invariants,
      answerGrounding: {
        verified: false,
        reason:
          'Free-text answer accuracy requires independent semantic evaluation against the trace; this runtime does not infer it.',
      },
    }
  }
  return {
    catalogue: copy(available, stress ? 500_000 : 100_000),
    readFieldContracts: copy(readFieldContracts),
    search,
    invoke,
    executeCode,
    executeWorkflow,
    verify,
    snapshot,
  }
}
