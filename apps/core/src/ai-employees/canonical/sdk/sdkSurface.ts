import { createHash } from 'node:crypto'
import { z } from 'zod'
import { chatReadOperations } from './chatReads'
import { getCanonicalAgentToolRegistryEntry, listCanonicalAgentToolRegistryEntries } from '../tools/registry'
import {
  calculateSchema, compileProviderSafeJsonSchema, DATA_QUERY_FILTER_FIELDS, dataQuerySchema, toolBrokerReadInternalSchema,
  workspaceReadModelSingleSchema,
} from '../tools/schemas'
import { declaredPlace, toolArgumentDiagnosticIssues, toolArgumentExpectedForm, toolArgumentForm } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { loadPinnedRunToolSurface } from '../tools/executor/capabilityTools'
import type { CanonicalAgentExecutorContext } from '../tools/executor/shared'
import { ROUTINE_MARK_DELETE, ROUTINE_PREPARE_DRAFT, ROUTINE_SET_STATE } from '../../../toolbroker/writes/RoutineCapabilities'
import { THOUGHT_CAPABILITY_ID } from '../../../toolbroker/writes/ThoughtCapability'

export const sdkDateHelpers = ['date.format', 'date.dayBounds', 'date.monthBounds'] as const

export type SdkOperation = { name: string; nativeName: string; inputSchema: Record<string, unknown>; description: string; effect?: unknown; reversible?: boolean; example?: unknown }

export const codeModeSafetyProfile = 'playground-code-mode-safety.v1' as const
export type SdkSurfaceOptions = {
  collections?: boolean
  profile?: typeof codeModeSafetyProfile
  chatWorkspaceReads?: boolean
  chatWriteOperations?: boolean
}

const routineNames = [ROUTINE_SET_STATE, ROUTINE_PREPARE_DRAFT, ROUTINE_MARK_DELETE] as const
const knowledgeAndThoughtNames = ['knowledge_remember', 'knowledge_correct', THOUGHT_CAPABILITY_ID] as const
const chatWriteNames = [...routineNames, ...knowledgeAndThoughtNames] as const

export function isSdkChatWriteOperation(name: string): name is typeof chatWriteNames[number] {
  return chatWriteNames.some(writeName => writeName === name)
}

/** Can a program write? Yes if it names a write, or reaches an operation in any other way than sara.<name>, because
 * then its name is only known while it runs. A wrong yes costs time, never an order: the program then ends its group. */
export function mayWriteInSdk(source: string): boolean {
  return chatWriteNames.some(name => source.includes(name)) ||
    /\b(?:sara|call)\b/.test(source.replace(/\bsara(?:\.\w+)+/g, ''))
}

function pinnedChatWriteOperations(availableTools: readonly string[]) {
  return chatWriteNames.filter(name => availableTools.includes(name)).map(name => {
    const entry = getCanonicalAgentToolRegistryEntry(name)
    return { name: entry.name, nativeName: entry.name, pin: entry.name,
      inputSchema: entry.inputSchema, description: entry.description, effect: entry.metadata.effect,
      reversible: entry.metadata.reversible === true }
  })
}

const proofCollectionSelectors = {
  query: z.string().max(200).nullish(),
  assignee: z.literal('me').nullish(),
}
const proofListSelectors = {
  query: proofCollectionSelectors.query,
  cursor: z.string().min(1).nullish(),
  limit: z.number().int().min(1).max(10).optional(),
  fields: z.array(z.string()).optional(),
}

const nextCursor = z.string().min(1).optional().describe('Repeat the same selectors with the exact nextCursor from the preceding response.')

function collectionQuerySchema(chatWorkspaceReads: boolean) {
  return dataQuerySchema.safeExtend({
    ...proofCollectionSelectors,
    entity: chatWorkspaceReads ? dataQuerySchema.shape.entity : z.enum(['task', 'initiative']),
    status: z.enum(['open', 'active']).nullish(),
    nextCursor,
    limit: z.number().int().min(1).max(100).optional(),
  })
}

/** The fields of sara.data.query for the text of the program tool, always those the call is checked against. */
export function dataQueryFields(): string {
  type Form = { enum?: unknown[]; const?: unknown; anyOf?: Form[]; items?: Form; properties?: Record<string, Form>; required?: string[] }
  const shape = (form: Form): string[] => form.enum ? form.enum.filter(value => value !== null).map(String)
    : typeof form.const === 'string' ? [form.const] : form.anyOf ? form.anyOf.flatMap(shape)
    : form.properties ? ['{' + Object.keys(form.properties).join(',') + '}'] : form.items && shape(form.items).length ? ['[' + shape(form.items).join('|') + ']'] : []
  const { properties = {}, required = [] } = z.toJSONSchema(collectionQuerySchema(true), { io: 'input' }) as Form
  return Object.entries(properties).map(([name, form]) =>
    [name, required.includes(name) && '(required)', name === 'select' ? '"count" for the total, or a list of columns for documents (other entities return full rows)' : shape(form).join('|')].filter(Boolean).join(' ')).join(', ') + '. ' + DATA_QUERY_FILTER_FIELDS
}

export const sdkDealNames = ['crm.deal.search', 'crm.deal.read'] as const
export function isSdkDealRead(name: string): name is typeof sdkDealNames[number] {
  return sdkDealNames.some(operation => operation === name)
}

// For local helpers and reads, the Playground keeps its original proof manifest.
const codeModeSafetyOperations = [
  { name: 'calculate', pin: 'calculate', nativeName: 'calculate', get schema() { return calculateSchema },
    description: 'Calculate exact decimal amounts or elapsed time.' },
  { name: 'get_my_capabilities', pin: 'get_my_capabilities', nativeName: 'get_my_capabilities',
    schema: z.strictObject({}), description: 'List the operations available in this SDK run.' },
  ...sdkDateHelpers.map(name => ({ name, pin: 'get_my_capabilities', nativeName: name,
    schema: name === 'date.format' ? z.strictObject({ instant: z.string() }) : z.strictObject({ date: z.string() }),
    description: 'Use the authenticated actor’s timezone for date calculations.' })),
  { name: 'tasks.list', pin: 'workspace_read', nativeName: 'workspace_read',
    schema: z.strictObject({ ...proofListSelectors, status: z.literal('open').nullish(), assignee: proofCollectionSelectors.assignee }),
    description: 'Read authorized tasks. Repeat the same selectors with the returned cursor to continue.' },
  { name: 'projects.list', pin: 'workspace_read', nativeName: 'workspace_read',
    schema: z.strictObject({ ...proofListSelectors, status: z.literal('active').nullish() }),
    description: 'Read authorized initiatives. Repeat the same selectors with the returned cursor to continue.' },
  { name: 'data.query', pin: 'workspace_read', nativeName: 'workspace_read',
    get schema() { return collectionQuerySchema(false) },
    description: 'Query authorized tasks or initiatives. Repeat the same selectors with nextCursor to continue.' },
] as const

function codeModeReadOperations(chatWorkspaceReads: boolean, availableTools: readonly string[]) {
  const operations: Array<{ name: string; pin: string; nativeName: string; schema: z.ZodType; description: string }> =
    codeModeSafetyOperations.map(operation => operation.name === 'data.query' && chatWorkspaceReads
      ? { ...operation, schema: collectionQuerySchema(true),
          description: 'Run a structured workspace query. Repeat identical selectors with nextCursor until complete. For canonical read modes, details, and knowledge, use sara.workspace_read.' }
      : operation)
  if (!chatWorkspaceReads) return operations
  for (const operation of chatReadOperations) {
    operations.push({ ...operation, pin: 'workspace_read', nativeName: 'workspace_read' })
  }
  operations.push({
    name: 'workspace_read', pin: 'workspace_read', nativeName: 'workspace_read',
    schema: z.strictObject({ read: workspaceReadModelSingleSchema, nextCursor }),
    description: 'Pass one selector as read or reads:[selector] for one page. Multiple reads return ordered settled outcomes. Continue each page with its own read and outer nextCursor.',
  })
  if (availableTools.includes('connected_system_read')) {
    const { capability_version, count, coverage_goal, filters, order_by, question, query, record_ref } = toolBrokerReadInternalSchema.shape
    operations.push(
      { name: 'crm.deal.search', pin: 'connected_system_read', nativeName: 'connected_system_read',
        schema: z.strictObject({ capability_version, count, coverage_goal: coverage_goal.optional(), filters, order_by, question, query, nextCursor }),
        description: 'Search deals through the pinned CRM reader. Continue by repeating the same arguments with nextCursor.' },
      { name: 'crm.deal.read', pin: 'connected_system_read', nativeName: 'connected_system_read',
        schema: z.strictObject({ capability_version, record_ref: record_ref.unwrap().describe('Exact deal reference issued by a CRM read.'), nextCursor }),
        description: 'Read an exact deal through the pinned CRM reader. Use the reference returned by crm.deal.search.' },
    )
  }
  return operations
}

type SdkSurface = {
  operations: SdkOperation[]
  declarations: string
  sdk_surface_sha256: string
  manifest?: Readonly<{ version: typeof codeModeSafetyProfile; sha256: string; operations: readonly string[] }>
}

// The SDK splits multi-read calls at the guest boundary. Every RPC has one
// selector and one continuation scope, including direct-style singleton arrays.
export function workspaceReadArguments(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args
  const { nextCursor, ...selectors } = args as Record<string, unknown>
  const single = Object.keys(selectors).length === 1
  const read = 'domain' in selectors ? selectors
    : single && 'read' in selectors ? selectors.read
    : single && Array.isArray(selectors.reads) && selectors.reads.length === 1 ? selectors.reads[0] : undefined
  if (read === undefined) return args
  // The guest may attach its position to a batch leaf. Lift it before the
  // strict selector check. Two positions are ambiguous even if they agree.
  if (!('nextCursor' in args) && read && typeof read === 'object' && !Array.isArray(read)) {
    const leaf = read as Record<string, unknown>
    if (Object.hasOwn(leaf, 'nextCursor')) {
      const { nextCursor: position, ...selector } = leaf
      return { read: selector, nextCursor: position }
    }
    // A next request must consume a unique pending cursor. Missing, busy,
    // ambiguous or changed selectors still fail in the SDK host.
    if (leaf.domain === 'chat' && leaf.read_mode === 'transcript' && leaf.page === 'next')
      return { read, nextCursor: 'previous' }
  }
  return nextCursor === undefined ? { read } : { read, nextCursor }
}

export function requireCodeModeSafetyArguments(
  name: string, args: unknown, chatWorkspaceReads: boolean, availableTools: readonly string[],
): unknown {
  const operation = codeModeReadOperations(chatWorkspaceReads, availableTools).find(candidate => candidate.name === name)
  if (!operation) throw new Error('SDK_OPERATION_UNAVAILABLE')
  let input = chatWorkspaceReads && name === 'workspace_read' ? workspaceReadArguments(args) : args
  // The direct catalogue accepts progress wording. It is not a selector
  // and cannot alter the pinned set of operations visible inside a chat.
  if (chatWorkspaceReads && name === 'get_my_capabilities' && input && typeof input === 'object' && !Array.isArray(input)) {
    const { status_message: progress, ...selectors } = input as Record<string, unknown>
    if (typeof progress === 'string' && progress.trim()) input = selectors
  }
  const parsed = operation.schema.safeParse(input)
  if (!parsed.success) {
    if (name === 'mail.latest') throw new Error('SDK_INVALID_MAIL_ARGUMENTS')
    const declared = z.toJSONSchema(operation.schema, { io: 'input', unrepresentable: 'any' })
    const fields = toolArgumentDiagnosticIssues(parsed.error.issues, input).map(issue => {
      const { place, allowed } = declaredPlace(declared, issue.path, input)
      if (issue.code === 'custom') return (place || name) + ': ' + issue.message.replace(/\.$/, '')
      if (issue.code === 'unrecognized_keys') return 'unknown field in ' + (place || name) + (allowed ? ', allowed: ' + allowed : '')
      return (place || 'arguments') + ': received ' + toolArgumentForm(input, issue.path) + ', expected ' +
        toolArgumentExpectedForm(issue, input)
    })
    throw Object.assign(new Error('SDK_PROOF_ARGUMENTS_INVALID'),
      { correction: 'sara.' + name + ' was not run. ' + [...new Set(fields)].join('. ') + '.' })
  }
  return input
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, stable(item)]))
  return value
}

function schemaType(schema: any): string {
  if (!schema || typeof schema !== 'object') return 'unknown'
  if ('const' in schema) return JSON.stringify(schema.const)
  if (Array.isArray(schema.enum)) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(' | ') || 'never'
  const union = schema.anyOf ?? schema.oneOf
  if (Array.isArray(union)) return union.map(schemaType).join(' | ')
  if (Array.isArray(schema.type)) return schema.type.map((type: string) => schemaType({ ...schema, type })).join(' | ')
  if (schema.type === 'array') return `Array<${schemaType(schema.items)}>`
  if (schema.type === 'object' || schema.properties) {
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required : [])
    return `{ ${Object.entries(schema.properties ?? {}).map(([key, val]) => `${JSON.stringify(key)}${required.has(key) ? '' : '?'}: ${schemaType(val)}`).join('; ')} }`
  }
  return ({ string: 'string', integer: 'number', number: 'number', boolean: 'boolean', null: 'null' } as Record<string, string>)[schema.type] ?? 'unknown'
}

function missingCodeModeSafetyOperations(availableTools: readonly string[]) {
  return codeModeSafetyOperations.filter(operation => !availableTools.includes(operation.pin))
}

export function requireCodeModeSafetyPins(availableTools: readonly string[]): void {
  const missing = missingCodeModeSafetyOperations(availableTools)
  if (missing.length) throw new Error(`SDK_PROOF_PIN_MISSING: ${missing.map(operation => operation.name).join(', ')}`)
}

export function describeChatCodeRun(availableTools: readonly string[]): string | null {
  if (missingCodeModeSafetyOperations(availableTools).length) return null
  const names = codeModeReadOperations(true, availableTools).map(operation => operation.name).join(', ')
  const routines = routineNames.filter(name => availableTools.includes(name)).map(name => `sara.${name}`)
  const knowledgeAndThoughts = knowledgeAndThoughtNames.filter(name => availableTools.includes(name)).map(name => `sara.${name}`)
  return `Use code.run with {source: string} for work that requires a program, such as a requested join or calculation. The SDK provides ${names}.` +
    ' Use data.query for structured workspace queries and workspace_read({read: selectors}) for canonical workspace read modes, including knowledge and details. Use get_my_capabilities for field details.' +
    ' Use the items from every page of the selection for the requested join or calculation. Continue with identical selectors and the returned nextCursor until complete, including after an empty page that has a continuation. Use separate reads for different selectors.' +
    ' Once a complete selection is covered by a successful authorized SDK receipt, use it for the answer without starting it again with SDK or direct reads. If SDK evidence is rejected, follow the regular authorized read instructions. Disclose unavailable or incomplete sources. The program cannot browse the web or call paid models.' +
    (availableTools.includes('connected_system_read') ? ' Use the governed CRM deal readers for deals. Disclose if the connected source is unavailable.'
      : ' CRM deal reads require an available connector reader in the current run.') +
    (routines.length ? ` The program can call ${routines.join(', ')} with those same arguments and receives the direct operation receipts.` : '') +
    (knowledgeAndThoughts.length ? ` For batches and combinations, call ${knowledgeAndThoughts.join(', ')} with the same arguments as the direct tools. ` +
      'These are reversible internal writes with the same receipts. Use the direct tools when a program is unnecessary.' : '')
}

function buildCodeModeSafetySurface(availableTools: readonly string[], options: SdkSurfaceOptions): SdkSurface {
  requireCodeModeSafetyPins(availableTools)
  const pinnedOperations: Array<SdkOperation & { pin: string }> = codeModeReadOperations(
    options.chatWorkspaceReads === true, availableTools,
  ).map(({ name, nativeName, pin, schema, description }) => ({
    name, nativeName, pin, inputSchema: z.toJSONSchema(schema), description,
  }))
  if (options.chatWriteOperations) pinnedOperations.push(...pinnedChatWriteOperations(availableTools))
  const sha256 = createHash('sha256').update(JSON.stringify(stable({
    version: codeModeSafetyProfile,
    operations: pinnedOperations.map(({ name, nativeName, pin, inputSchema, effect, reversible }) => ({ name, nativeName, pin, inputSchema, effect, reversible })),
  }))).digest('hex')
  return {
    operations: pinnedOperations,
    declarations: pinnedOperations.map(operation =>
      `sara.${operation.name}(args: ${schemaType(operation.inputSchema)}): Promise<unknown>;` +
      (typeof operation.effect === 'string' ? ` // Effect: ${operation.effect}${operation.reversible ? ', reversible' : ''}` : '')).join('\n'),
    sdk_surface_sha256: sha256,
    manifest: Object.freeze({ version: codeModeSafetyProfile, sha256,
      operations: Object.freeze(pinnedOperations.map(operation => operation.name)) }),
  }
}

type SdkRunContext = Pick<CanonicalAgentExecutorContext, 'db' | 'input'>

export async function requireSdkRunPin(ctx: SdkRunContext) {
  const pinned = await loadPinnedRunToolSurface(ctx)
  if (pinned.status !== 'pinned') throw new Error(`SDK_SURFACE_UNAVAILABLE: ${pinned.reason}`)
  return pinned
}

export async function requireCodeModeSafetyRunPin(ctx: SdkRunContext): Promise<void> {
  requireCodeModeSafetyPins((await requireSdkRunPin(ctx)).availableToolKeys)
}

/** The run snapshot is loaded from the same authority as get_my_capabilities. */
export async function loadSdkSurface(ctx: SdkRunContext, options: SdkSurfaceOptions = {}) {
  const pinned = await requireSdkRunPin(ctx)
  return buildSdkSurface(pinned.availableToolKeys, pinned.sourceType, undefined, {
    ...options, chatWriteOperations: options.chatWriteOperations && pinned.codeRunAllowed,
  })
}

export function buildSdkSurface(
  availableTools: readonly string[],
  sourceType: 'chat' | 'task' | 'chore',
  entries?: ReturnType<typeof listCanonicalAgentToolRegistryEntries>,
  options: SdkSurfaceOptions = {},
): SdkSurface {
  if (options.profile === codeModeSafetyProfile)
    return buildCodeModeSafetySurface(availableTools, {
      ...options,
      chatWorkspaceReads: sourceType === 'chat' && options.chatWorkspaceReads,
      chatWriteOperations: sourceType === 'chat' && options.chatWriteOperations,
    })

  const allowed = new Set(availableTools)
  const operations: SdkOperation[] = (entries ?? listCanonicalAgentToolRegistryEntries())
    .filter(entry => allowed.has(entry.name) && !entry.name.endsWith('.read_all') && entry.scopes.includes(sourceType) && (entry.name === 'artifact_create' ? sourceType === 'chat' : !entry.metadata.side_effects && entry.metadata.concurrency_class !== 'mutation'))
    .map(entry => ({ name: entry.name, nativeName: entry.name, inputSchema: entry.inputSchema,
      description: entry.description, ...(entry.metadata.example !== undefined ? { example: entry.metadata.example } : {}) }))
  if (operations.some(operation => operation.name === 'workspace_read')) {
    const schema = compileProviderSafeJsonSchema(dataQuerySchema)
    const resume = { type: 'string', description: 'Resume with the exact nextCursor returned by this authorized read.' }
    const query = { type: ['string', 'null'], description: 'Optional literal collection search for tasks or projects.' }
    operations.push({ name: 'data.query', nativeName: 'workspace_read', inputSchema: {
      ...schema, properties: {
        ...(schema.properties as Record<string, unknown>), nextCursor: resume,
        ...(options.collections ? {
          query, status: { enum: ['open', 'active', null], description: 'Task (open) or project (active) collection scope.' },
          assignee: { enum: ['me', null], description: 'Only tasks explicitly assigned to the authenticated user.' },
        } : {}),
      },
    }, description: options.collections
      ? 'Query authorized workspace data. For tasks or projects, page "all" walks the collection; repeat identical selectors with nextCursor until complete.'
      : 'Query authorized workspace data.' })

    if (options.collections) for (const [name, status, description] of [
      ['tasks.list', 'open', 'Read a page of authorized tasks with saved status, due_date, updated_at, initiative_ref and is_test.'],
      ['projects.list', 'active', 'Read a page of authorized SARA initiatives with id, name and status.'],
    ] as const) {
      operations.push({ name, nativeName: 'workspace_read', description, inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query, cursor: { ...resume, type: ['string', 'null'] }, status: { enum: [status, null] },
          limit: { type: 'integer', minimum: 1, maximum: 10 },
          fields: { type: 'array', items: { type: 'string' } },
          ...(status === 'open' ? { assignee: { enum: ['me', null] } } : {}),
        },
      } })
    }
  }
  operations.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const sdk_surface_sha256 = createHash('sha256').update(JSON.stringify(stable({ operations: operations.map(({ name, inputSchema }) => ({ name, inputSchema })), dateHelpers: sdkDateHelpers }))).digest('hex')
  const declarations = [...operations.map(operation => `sara.${operation.name}(args: ${schemaType(operation.inputSchema)}): Promise<unknown>;${operation.example === undefined ? '' : ` // Example: ${JSON.stringify(operation.example)}`}`), 'sara.date.format(args: { instant: string }): Promise<{ date: string; time: string; timeZone: string; complete: true }>;', ...sdkDateHelpers.slice(1).map(name => `sara.${name}(args: { date: string }): Promise<{ start: string; endExclusive: string; timeZone: string; complete: true }>;`)].join('\n')
  return { operations, declarations, sdk_surface_sha256 }
}
