import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  prepareWorkspaceDataQuery,
  workspaceDataQueryResult,
} from '../ai-employees/canonical/tools/executor/dataQueryTools'
import { getDatabase } from '../config/database'
import { withIndependentDatabaseConnectionScope } from '../config/database-connection-scope'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { executeBrokerPaging } from '../toolbroker/ToolBrokerPaging'
import { ToolBrokerService, type ExecuteToolBrokerReadInput } from '../toolbroker/ToolBrokerService'
import { chatToolModelView } from '../ai-employees/canonical/runtime/chatToolModelView'
import { privateFixtures } from './privateFixtures'

const calendarTool = 'calendar.join_candidates'
const contactTool = 'crm.contact_by_email'
const mailTool = 'mail.latest_inbound'
const calendarStart = '2026-11-23T00:00:00+01:00'
const calendarEnd = '2026-11-30T00:00:00+01:00'
const mailStart = '2026-10-23T00:00:00+01:00'
const candidateRank = 3

export const crossDomainFixtures = [
  {
    id: 'lab-tenant-crm-mail-calendar',
    label: ['Tenant · calendar, CRM and mail join', 'Tenant · Kalender, CRM und E-Mail verbinden'],
    prompt:
      'Join the third distinct non-self attendee from the first 12 visible calendar events (23–29 November 2026) to the exact CRM contact and the newest inbound email from the same address (23 October through 22 November 2026). Read calendar.join_candidates first. It returns up to three candidates ordered by calendar event and then address. Take only the third candidate. Call crm.contact_by_email and mail.latest_inbound with that candidate’s exact email. Return one JSON object with checked (1 if both source reads established a result, or 0 otherwise) and match containing eventRef, startsAt, contactRef and emailRef. Use the exact values from the tools. Return match null if the selected candidate is absent, has no unique CRM match or no mail. When a required read fails or lacks sufficient coverage, return match null, checked 0 and incomplete true. Do not write, send, create or modify anything.',
  },
] as const

export function findCrossDomainFixture(id: string | undefined, prompt: string) {
  return crossDomainFixtures.find((fixture) => fixture.id === id && fixture.prompt === prompt)
}

const noArguments = z.object({}).strict()
const emailArgument = z.object({ email: z.string().email().max(254) }).strict()
const emailContract = {
  type: 'object',
  properties: { email: { type: 'string', format: 'email', maxLength: 254 } },
  required: ['email'],
  additionalProperties: false,
}
const catalogue = [
  {
    name: calendarTool,
    description:
      'Read the fixed bounded calendar preview and up to three ordered non-self attendee candidates. The join uses only the third. Returns items with email, eventRef and startsAt.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: contactTool,
    description:
      'Read up to two exact CRM contacts for a calendar candidate email. Returns items with ref.',
    inputSchema: emailContract,
  },
  {
    name: mailTool,
    description:
      'Read the newest inbound email from a calendar candidate within the fixed window. Returns items with ref.',
    inputSchema: emailContract,
  },
]

type Tool = typeof calendarTool | typeof contactTool | typeof mailTool
type Row = Record<string, unknown>
type Candidate = { email: string; eventRef: string; startsAt: string }
type Evidence = {
  brokerRunId: string
  traceId: string
  capability: { id: string; version: string }
  authority: unknown
  queryShape: string
  hostRows: number
  sourceRefs: string[]
  coverage: { complete: boolean; hasMore: boolean; bounded: boolean }
}
type Result = { items: Row[]; source: Evidence }
type CrossDomainReader = (tool: Tool, email: string | null, signal?: AbortSignal) => Promise<Result>
type Receipt = { tool: Tool; email: string | null; result: Result }

type ProductCaseId = 'product-latest-mail' | 'product-tomorrow-calendar' | 'product-person-contact' | 'h2-product-latest-mail-person' | 'h2-product-calendar-2026-11-30'

/** Read the authorized product fixture with the same broker and projection as Chat. */
export function createProductCaseReader(request: FastifyRequest) {
  const tenantId = request.tenantId
  const userId = request.user?.id
  const membership = request.tenantMemberships?.find((entry) => entry.tenant_id === tenantId)
  if (!privateFixtures || tenantId !== privateFixtures.ownerTenantId || !userId || !membership)
    throw new Error('Product fixtures require an authenticated owner-tenant membership.')
  const context = { tenantId, userId, tenantRole: membership.role === 'platform_admin' ? 'user' : membership.role, isPlatformAdmin: false }
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const tomorrow = new Date(`${date}T00:00:00Z`)
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
  const day = tomorrow.toISOString().slice(0, 10)

  async function read(id: ProductCaseId, cursor?: string, signal?: AbortSignal) {
    const calendar = id === 'product-tomorrow-calendar' || id === 'h2-product-calendar-2026-11-30'
    if (calendar && cursor) throw new Error('The calendar reader follows its own continuation.')
    const query = id === 'product-latest-mail' || id === 'h2-product-latest-mail-person'
      ? { entity: 'email', domain: 'email', filter: [
          { field: 'from', comparison: 'eq', value: privateFixtures!.products[id].address },
          { field: 'direction', comparison: 'eq', value: 'inbound' },
        ], order_by: { field: 'date', direction: 'desc' }, page: { size: 1, ...(cursor ? { cursor } : {}) } }
      : id === 'product-person-contact'
        ? { entity: 'contact', domain: 'contact', filter: [
            { field: 'email', comparison: 'eq', value: privateFixtures!.products[id].address },
          ], page: { size: 50, ...(cursor ? { cursor } : {}) } }
        : { entity: 'event', domain: 'calendar', filter: [
            { field: 'start', comparison: 'eq', value: id === 'h2-product-calendar-2026-11-30' ? '2026-11-30' : day },
            { field: 'status', comparison: 'ne', value: 'cancelled' },
          ], order_by: { field: 'start', direction: 'asc' }, page: { size: 50 } }
    const payload = { operation: 'data.query', ...query }
    return runWithDatabaseTenantContext(context, () => withIndependentDatabaseConnectionScope(async () => {
      const prepared = prepareWorkspaceDataQuery(payload, context)
      const broker = new ToolBrokerService(getDatabase())
      const request: ExecuteToolBrokerReadInput = {
        tenantId, requestedBy: userId, surface: 'api', signal,
        intent: { operation: 'read', capability_id: 'workspace.read', entity: 'workspace', mode: 'read',
          result_level: 'preview', workspace: prepared.workspace, count: prepared.workspace.count },
      }
      const output = calendar
        ? await executeBrokerPaging({
            request: { ...request, dataQueryAll: true, workspaceResultFits: () => true },
            state: null,
            read: (page) => broker.read({ ...page, dataQueryAll: false }),
            judge: async () => undefined,
            // The fixture consumes the entire cursor chain within this call. Each page is a broker run.
            persist: async () => {},
          })
        : await broker.read(request)
      const result = workspaceDataQueryResult(prepared, output.result)
      if (calendar && (output.paging?.has_more || output.paging?.reason)) {
        const reason = output.paging.reason ?? 'source_incomplete'
        result.status = result.completeness = 'partial'
        result.coverage.coverage = 'partial'
        result.coverage.has_more ||= output.paging.has_more
        result.coverage.absence_proven = false
        result.limitations.push(reason)
      }
      // Programs receive the original typed result; the main model receives Chat's view.
      const modelView = chatToolModelView('execute', payload, JSON.stringify(result))
      return { result, modelView, brokerRunId: output.broker_run_id, traceId: output.trace_id,
        pagesRead: output.paging?.read_pages ?? 1 }
    }))
  }
  return {
    holdout2Mail: (cursor?: string, signal?: AbortSignal) => read('h2-product-latest-mail-person', cursor, signal),
    holdout2Calendar: (signal?: AbortSignal) => read('h2-product-calendar-2026-11-30', undefined, signal),
    latestMail: (cursor?: string, signal?: AbortSignal) => read('product-latest-mail', cursor, signal),
    tomorrowCalendar: (signal?: AbortSignal) => read('product-tomorrow-calendar', undefined, signal),
    personContact: (cursor?: string, signal?: AbortSignal) => read('product-person-contact', cursor, signal),
  }
}

function canonicalCandidates(records: Row[]) {
  const candidates = new Map<string, Candidate>()
  for (const record of records) {
    if (!Array.isArray(record.attendees)) continue
    const emails = record.attendees
      .flatMap((value: Row) => {
        if (!value || typeof value !== 'object' || value.is_self !== false) return []
        const email = typeof value.email === 'string' ? value.email.toLowerCase().trim() : ''
        return emailArgument.shape.email.safeParse(email).success ? [email] : []
      })
      .sort()
    if (!emails.length) continue
    if (typeof record.ref !== 'string' || typeof record.starts_at !== 'string')
      throw new Error('The calendar source did not identify the candidate event and its start.')
    for (const email of emails) {
      if (!candidates.has(email))
        candidates.set(email, { email, eventRef: record.ref, startsAt: record.starts_at })
      if (candidates.size === candidateRank) return [...candidates.values()]
    }
  }
  return [...candidates.values()]
}

/** All benchmark reads use one authenticated tenant member identity and canonical Broker policy. */
export function createCrossDomainReader(request: FastifyRequest): CrossDomainReader {
  const userId = request.user?.id
  const tenantId = request.tenantId
  const membership = request.tenantMemberships?.find((entry) => entry.tenant_id === tenantId)
  if (!userId || !tenantId || !membership)
    throw new Error('Cross-domain reads require an authenticated tenant membership.')
  const tenantRole = membership.role === 'platform_admin' ? 'user' : membership.role
  const context = { tenantId, userId, tenantRole, isPlatformAdmin: false }
  return (tool, email, signal) =>
    runWithDatabaseTenantContext(context, () =>
      withIndependentDatabaseConnectionScope(async () => {
        const query =
          tool === calendarTool
            ? {
                entity: 'event',
                domain: 'calendar',
                filter: [
                  { field: 'start', comparison: 'gte', value: calendarStart },
                  { field: 'start', comparison: 'lt', value: calendarEnd },
                  { field: 'status', comparison: 'ne', value: 'cancelled' },
                ],
                order_by: { field: 'start', direction: 'asc' },
                page: { size: 12 },
              }
            : tool === contactTool
              ? {
                  entity: 'contact',
                  domain: 'contact',
                  filter: [{ field: 'email', comparison: 'eq', value: email }],
                  page: { size: 2 },
                }
              : {
                  entity: 'email',
                  domain: 'email',
                  filter: [
                    { field: 'from', comparison: 'eq', value: email },
                    { field: 'direction', comparison: 'eq', value: 'inbound' },
                    { field: 'date', comparison: 'gte', value: mailStart },
                    { field: 'date', comparison: 'lt', value: calendarStart },
                  ],
                  order_by: { field: 'date', direction: 'desc' },
                  page: { size: 1 },
                }
        const prepared = prepareWorkspaceDataQuery({ ...query, operation: 'data.query' }, context)
        const output = await new ToolBrokerService(getDatabase()).read({
          tenantId,
          requestedBy: userId,
          surface: 'api',
          signal,
          intent: {
            operation: 'read',
            capability_id: 'workspace.read',
            entity: 'workspace',
            mode: 'read',
            result_level: 'preview',
            workspace: prepared.workspace,
            count: prepared.workspace.count,
          },
        })
        const exposed = workspaceDataQueryResult(prepared, output.result)
        const meta = output.result.read_adapter_meta
        if (!meta || ['deadline', 'timed_out'].includes(meta.read_outcome?.status ?? ''))
          throw new Error('A canonical cross-domain read did not establish its requested preview.')
        const records = output.result.records as Row[]
        // Exact CRM identity is narrower than synchronized external-contact discovery.
        const isExternalContact = tool === contactTool && meta.query_shape !== 'contact.by_email'
        const items =
          tool === calendarTool
            ? canonicalCandidates(records)
            : isExternalContact
              ? []
              : records.map((record) => {
                  if (typeof record.ref !== 'string')
                    throw new Error('Canonical source reference is missing.')
                  if (tool === contactTool && record.matched_email !== email)
                    throw new Error(
                      'The canonical CRM result did not match the exact candidate address.'
                    )
                  if (tool === mailTool && record.from_email_norm !== email)
                    throw new Error(
                      'The canonical mail result did not match the exact candidate address.'
                    )
                  return { ref: record.ref }
                })
        return {
          // The canonical adapter may prefetch several pages within one read budget.
          // Its descending recency order still defines the requested first message.
          items: tool === mailTool ? items.slice(0, 1) : items,
          source: {
            brokerRunId: output.broker_run_id,
            traceId: output.trace_id,
            capability: { id: output.capability.id, version: output.capability.version },
            authority: meta.authority,
            queryShape: meta.query_shape,
            hostRows: records.length,
            sourceRefs: output.result.provenance.source_refs,
            coverage: {
              complete: !isExternalContact && exposed.completeness === 'complete',
              hasMore: meta.coverage.has_more,
              bounded: tool === calendarTool || tool === mailTool,
            },
          },
        }
      })
    )
}

export function createCrossDomainRuntime(read: CrossDomainReader) {
  const receipts: Receipt[] = []
  let authorizedEmail: string | null = null
  const called = new Set<Tool>()
  return {
    catalogue,
    receipts,
    async invoke(tool: string, args: unknown, signal?: AbortSignal) {
      if (tool !== calendarTool && tool !== contactTool && tool !== mailTool)
        throw new Error('Unknown cross-domain read operation.')
      const email =
        tool === calendarTool
          ? (noArguments.parse(args), null)
          : emailArgument.parse(args).email.toLowerCase()
      if (email !== null && email !== authorizedEmail)
        throw new Error('Only the selected address from this run’s calendar is admitted.')
      if (called.has(tool)) throw new Error('This fixed benchmark read was already attempted.')
      called.add(tool)
      const result = await read(tool, email, signal)
      receipts.push({ tool, email, result })
      if (tool === calendarTool) {
        const selectedEmail = result.items[candidateRank - 1]?.email
        if (typeof selectedEmail === 'string') authorizedEmail = selectedEmail
      }
      return result
    },
  }
}

function decide(receipts: readonly Receipt[]) {
  const calendar = receipts.find(({ tool }) => tool === calendarTool)
  if (!calendar) return { checked: 0, match: null, incomplete: true }
  const selected = calendar.result.items[candidateRank - 1]
  if (!selected) return { checked: 0, match: null }
  const { email, eventRef, startsAt } = selected
  const crm = receipts.find((entry) => entry.tool === contactTool && entry.email === email)?.result
  const mail = receipts.find((entry) => entry.tool === mailTool && entry.email === email)?.result
  if (
    !crm ||
    !mail ||
    (crm.items.length === 0 && !crm.source.coverage.complete) ||
    (mail.items.length === 0 && !mail.source.coverage.complete) ||
    (crm.items.length === 1 && crm.source.coverage.hasMore)
  )
    return { checked: 0, match: null, incomplete: true }
  if (crm.items.length !== 1 || mail.items.length !== 1) return { checked: 1, match: null }
  return {
    checked: 1,
    match: { eventRef, startsAt, contactRef: crm.items[0]!.ref, emailRef: mail.items[0]!.ref },
  }
}

export async function crossDomainReference(read: CrossDomainReader) {
  const { invoke, receipts } = createCrossDomainRuntime(read)
  const calendar = await invoke(calendarTool, {})
  const candidate = calendar.items[candidateRank - 1]
  if (candidate) {
    const args = { email: candidate.email }
    await Promise.all([invoke(contactTool, args), invoke(mailTool, args)])
  }
  return receipts
}

function fingerprint(receipts: readonly Receipt[]) {
  const semanticInputs = receipts
    .map(({ tool, email, result }) => ({
      tool,
      email,
      items: result.items,
      coverage: result.source.coverage,
    }))
    .sort((left, right) =>
      `${left.tool}\0${left.email}`.localeCompare(`${right.tool}\0${right.email}`)
    )
  return createHash('sha256').update(JSON.stringify(semanticInputs)).digest('hex')
}

export function evaluateCrossDomain(
  before: readonly Receipt[],
  after: readonly Receipt[],
  observed: readonly Receipt[],
  answer: unknown
) {
  const dataSha256 = fingerprint(before)
  const expected = decide(before)
  const snapshotStable = dataSha256 === fingerprint(after)
  const referenceComplete = expected.incomplete !== true
  const used = observed.filter(({ tool, email }) =>
    before.some((ref) => ref.tool === tool && ref.email === email)
  )
  return {
    snapshotStable,
    dataSha256: snapshotStable ? dataSha256 : null,
    referenceComplete,
    sourceCoverage: snapshotStable && referenceComplete ? dataSha256 === fingerprint(used) : null,
    answerCorrect: snapshotStable && referenceComplete ? isDeepStrictEqual(answer, expected) : null,
    brokerRuns: observed.length,
    rowsRead: observed.reduce((sum, receipt) => sum + receipt.result.source.hostRows, 0),
    realThreeDomainMatch: Boolean(expected.match),
  }
}
