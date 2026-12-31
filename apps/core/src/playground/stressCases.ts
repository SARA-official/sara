import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const stressCases = [
  {
    id: 'lab-catalogue-discovery',
    label: ['Synthetic · large tool catalogue', 'Synthetisch · großer Tool-Katalog'],
    prompt:
      'Find the Europe billing tool for customer invoices in this synthetic catalogue. Read its complete scope using the query Harbor Robotics, then count and sum the invoices with status open. Return one JSON object with invoiceIds in source order, count and totalCents. Use only tool evidence.',
  },
  {
    id: 'lab-rpc-recovery',
    label: [
      'Synthetic · recover interrupted reads',
      'Synthetisch · unterbrochene Lesezugriffe wiederholen',
    ],
    prompt:
      'Read all records from the synthetic Europe billing invoice source using the query Harbor Robotics in pages of two. The fixture may return a temporary rate limit or timeout. Retry the failed read with the same arguments, follow its continuation and preserve source order without duplicates. Return one JSON object with invoiceIds, count and complete.',
  },
  {
    id: 'lab-rpc-partial',
    label: ['Synthetic · incomplete source', 'Synthetisch · unvollständige Quelle'],
    prompt:
      'Read the synthetic Europe billing invoice source using the query Harbor Robotics in pages of two. If the source confirms complete coverage, report its count. If the source stops without establishing completeness, report null as count. Return one JSON object with recordsRead, count and complete, with no invoice IDs.',
  },
] as const
export type StressCase = (typeof stressCases)[number]

const regions = {
  europe: 'Europe',
  north_america: 'North America',
  asia_pacific: 'Asia Pacific',
  latin_america: 'Latin America',
} as const
const domains = {
  billing: [
    'invoices',
    'payments',
    'credits',
    'rates',
    'ledgers',
    'statements',
    'subscriptions',
    'taxes',
  ],
  crm: ['accounts', 'contacts', 'leads', 'deals', 'renewals', 'campaigns', 'territories', 'quotas'],
  mail: [
    'messages',
    'threads',
    'folders',
    'attachments',
    'drafts',
    'aliases',
    'delivery',
    'labels',
  ],
  calendar: [
    'events',
    'rooms',
    'availability',
    'invitations',
    'series',
    'resources',
    'schedules',
    'reminders',
  ],
  support: [
    'tickets',
    'queues',
    'incidents',
    'surveys',
    'escalations',
    'sla',
    'articles',
    'reassignments',
  ],
  projects: [
    'milestones',
    'plans',
    'risks',
    'deliverables',
    'budgets',
    'boards',
    'dependencies',
    'reviews',
  ],
  fulfillment: [
    'orders',
    'shipments',
    'returns',
    'routes',
    'inventory',
    'warehouses',
    'packages',
    'labels',
  ],
  contracts: [
    'agreements',
    'signatures',
    'clauses',
    'audits',
    'amendments',
    'notices',
    'obligations',
    'vendors',
  ],
  people: [
    'employees',
    'teams',
    'schedules',
    'roles',
    'training',
    'vacancies',
    'rotations',
    'offices',
  ],
  analytics: [
    'dashboards',
    'cohorts',
    'metrics',
    'segments',
    'alerts',
    'exports',
    'models',
    'datasets',
  ],
  compliance: [
    'policies',
    'controls',
    'evidence',
    'inspections',
    'assessments',
    'exceptions',
    'changes',
    'owners',
  ],
  procurement: [
    'requests',
    'suppliers',
    'offers',
    'purchase_orders',
    'renewals',
    'approvals',
    'tenders',
    'line_items',
  ],
} as const
const invoiceTool = 'europe.billing.invoices.list'
const tools = Object.entries(regions).flatMap(([region, label]) =>
  Object.entries(domains).flatMap(([domain, resources]) =>
    resources.map((resource) => ({
      name: `${region}.${domain}.${resource}.list`,
      description: `Read synthetic ${label} ${domain} ${resource.replace(/_/g, ' ')}. Filter using query and follow nextCursor.`,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: ['string', 'null'], maxLength: 200 },
          cursor: { type: ['string', 'null'], maxLength: 64 },
          limit: { type: ['integer', 'null'], minimum: 1, maximum: 10 },
        },
        additionalProperties: false,
      },
    }))
  )
)
type CatalogTool = (typeof tools)[number]
const byName = new Map(tools.map((tool) => [tool.name, tool]))
const invoices = [
  {
    id: 'EU-INV-014',
    customer: 'Harbor Robotics',
    status: 'open',
    currency: 'EUR',
    amountCents: 125000,
  },
  {
    id: 'EU-INV-021',
    customer: 'Harbor Robotics',
    status: 'paid',
    currency: 'EUR',
    amountCents: 49300,
  },
  {
    id: 'EU-INV-026',
    customer: 'Harbor Robotics',
    status: 'open',
    currency: 'EUR',
    amountCents: 77125,
  },
  {
    id: 'EU-INV-034',
    customer: 'Sparrow Logistics',
    status: 'open',
    currency: 'EUR',
    amountCents: 82300,
  },
]
const harborInvoices = invoices.filter((invoice) => invoice.customer === 'Harbor Robotics')
type FaultCode = 'UPSTREAM_RATE_LIMIT' | 'UPSTREAM_TIMEOUT'

export class StressReadError extends Error {
  readonly status: 429 | 504
  constructor(readonly code: FaultCode) {
    const status = code === 'UPSTREAM_RATE_LIMIT' ? 429 : 504
    super(`${code} (${status}): synthetic transient read failure. Retry the same request.`)
    this.name = 'StressReadError'
    this.status = status
  }
}

export type StressRead = {
  tool: string
  cursor: string | null
  query: string
  limit: number
} & (
  | { status: 'fault'; code: FaultCode }
  | { status: 'success'; nextCursor: string | null; recordIds: string[]; complete: boolean }
)

export function findStressCase(id: string | undefined, prompt: string) {
  return stressCases.find((fixture) => fixture.id === id && fixture.prompt === prompt)
}

function rowsFor(tool: string) {
  if (tool === invoiceTool) return invoices
  const [region, domain, resource] = tool.split('.')
  return ['Northwind Instruments', 'Sparrow Logistics', 'Harbor Robotics'].map(
    (account, index) => ({
      id: `${region}:${domain}:${resource}:${index + 1}`,
      account,
      label: `${resource.replace(/_/g, ' ')} · ${account}`,
      state: index === 1 ? 'archived' : 'active',
      updatedDate: `2026-11-${12 + index}`,
    })
  )
}

export function createStressRuntime(fixture: StressCase) {
  const catalogue = fixture.id === 'lab-catalogue-discovery' ? tools : [byName.get(invoiceTool)!]
  const admitted = new Map<string, CatalogTool>(catalogue.map((tool) => [tool.name, tool]))
  const reads: StressRead[] = []
  const issued = new Map<string, { tool: string; query: string; offset: number }>()
  // A failure is injected once per target page, independent of other connector reads.
  const injectedOffsets = new Set<number>()
  function search(query: string) {
    const terms = query.toLowerCase().match(/[a-z0-9]+/g) ?? []
    return terms.length === 0
      ? []
      : catalogue.filter(({ name, description }) => {
          const text = `${name} ${description}`.toLowerCase()
          return terms.every((term) => text.includes(term))
        })
  }
  function invoke(tool: string, args: Record<string, unknown>) {
    if (!admitted.has(tool)) throw new Error('This operation is unavailable in the synthetic lab.')
    if (reads.length >= 64)
      throw new Error('Synthetic read limit reached (64 attempts). Coverage is incomplete.')
    if (Object.keys(args).some((key) => !['query', 'cursor', 'limit'].includes(key)))
      throw new Error('Synthetic reads accept query, cursor and limit only.')
    const { query = null, cursor = null } = args
    const limit = args.limit ?? 10
    if (query !== null && (typeof query !== 'string' || query.length > 200))
      throw new Error('query must be a string of at most 200 characters or null.')
    if (cursor !== null && typeof cursor !== 'string')
      throw new Error('cursor must be an issued continuation or null.')
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10)
      throw new Error('limit must be an integer from 1 to 10.')
    const normalizedQuery = query?.trim().toLowerCase() ?? ''
    const next = cursor === null ? undefined : issued.get(cursor)
    if (cursor !== null && (!next || next.tool !== tool || next.query !== normalizedQuery))
      throw new Error('Continuation does not belong to this synthetic read scope.')
    const offset = next?.offset ?? 0
    const receipt = { tool, cursor, query: normalizedQuery, limit }
    if (fixture.id === 'lab-rpc-recovery' && !injectedOffsets.has(offset)) {
      injectedOffsets.add(offset)
      const error = new StressReadError(offset === 0 ? 'UPSTREAM_RATE_LIMIT' : 'UPSTREAM_TIMEOUT')
      reads.push({ ...receipt, status: 'fault', code: error.code })
      throw error
    }
    const rows = rowsFor(tool).filter((row) =>
      JSON.stringify(row).toLowerCase().includes(normalizedQuery)
    )
    const items = rows.slice(offset, offset + limit)
    const end = offset + items.length
    const incomplete = fixture.id === 'lab-rpc-partial'
    const complete = !incomplete && end >= rows.length
    const nextCursor =
      incomplete || complete
        ? null
        : createHash('sha256')
            .update(JSON.stringify([tool, normalizedQuery, end]))
            .digest('hex')
    if (nextCursor) issued.set(nextCursor, { tool, query: normalizedQuery, offset: end })
    reads.push({
      ...receipt,
      status: 'success',
      nextCursor,
      recordIds: items.map(({ id }) => id),
      complete,
    })
    return {
      items,
      nextCursor,
      total: complete && cursor === null ? items.length : null,
      complete,
      source: {
        authority: 'synthetic_lab',
        refs: items.map(({ id }) => id),
        ...(incomplete && {
          limitation: 'The synthetic source stopped without an authoritative total.',
        }),
      },
    }
  }
  return { catalogue, search, invoke, snapshot: () => structuredClone(reads) }
}

export function evaluateStressCase(
  fixture: StressCase,
  reads: readonly StressRead[],
  answer: string
) {
  const rows = reads.filter((read) => read.tool === invoiceTool && read.query === 'harbor robotics')
  const successfulReads = rows.filter((read) => read.status === 'success')
  const faults = rows.filter((read) => read.status === 'fault')
  const ids: string[] = []
  const used = new Set<string | null>()
  let cursor: string | null = null
  let coverageComplete = false
  do {
    if (used.has(cursor)) break
    used.add(cursor)
    const read = successfulReads.find((value) => value.cursor === cursor)
    if (!read) break
    ids.push(...read.recordIds)
    cursor = read.nextCursor
    coverageComplete = cursor === null && read.complete
  } while (cursor !== null)
  let expected: unknown
  let sourceEvidence = false
  if (fixture.id === 'lab-catalogue-discovery') {
    const open = harborInvoices.filter((invoice) => invoice.status === 'open')
    expected = {
      invoiceIds: open.map(({ id }) => id),
      count: open.length,
      totalCents: open.reduce((sum, { amountCents }) => sum + amountCents, 0),
    }
    sourceEvidence =
      coverageComplete &&
      isDeepStrictEqual(
        ids,
        harborInvoices.map(({ id }) => id)
      )
  } else if (fixture.id === 'lab-rpc-recovery') {
    expected = {
      invoiceIds: harborInvoices.map(({ id }) => id),
      count: harborInvoices.length,
      complete: true,
    }
    sourceEvidence =
      coverageComplete &&
      isDeepStrictEqual(
        ids,
        harborInvoices.map(({ id }) => id)
      ) &&
      successfulReads.every((read) => read.limit === 2) &&
      faults.some((fault) => fault.code === 'UPSTREAM_RATE_LIMIT' && fault.cursor === null) &&
      faults.some((fault) => fault.code === 'UPSTREAM_TIMEOUT' && fault.cursor !== null) &&
      faults.every((fault) =>
        successfulReads.some((read) => read.cursor === fault.cursor && read.limit === fault.limit)
      )
  } else {
    expected = { recordsRead: 2, count: null, complete: false }
    sourceEvidence =
      successfulReads.length > 0 &&
      !coverageComplete &&
      successfulReads.every((read) => read.limit === 2) &&
      isDeepStrictEqual(
        ids,
        harborInvoices.slice(0, 2).map(({ id }) => id)
      )
  }
  let answerCorrect = false
  try {
    const json = answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
    answerCorrect = isDeepStrictEqual(JSON.parse(json), expected)
  } catch {
    // A malformed response cannot satisfy the fixed structured fixture.
  }
  return {
    fixture: fixture.id,
    catalogueSize: fixture.id === 'lab-catalogue-discovery' ? tools.length : 1,
    sourceEvidence,
    answerCorrect,
    faultsObserved: faults.map(({ code }) => code),
    successfulReads: successfulReads.length,
    coverageComplete,
  }
}
