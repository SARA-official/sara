import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import Ajv2020 from 'ajv/dist/2020'
import { compileProviderSafeJsonSchema, workspaceReadSingleSchema } from '../tools/schemas'
import { getCanonicalAgentToolRegistryEntry } from '../tools/registry'
import { toolArgumentExpectedForm } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { latestMailTool } from '../round/latestMail'
import { dataQueryFields, requireCodeModeSafetyArguments } from '../sdk/sdkSurface'
import { prepareWorkspaceDataQuery } from '../tools/executor/dataQueryTools'
import { chatWording, dataQueryExample, inChatWording } from './chatCatalogue'
import { workspaceReadShapes } from './workspaceReadShapes'

type Schema = Record<string, any>
const registry = (name: 'workspace_read' | 'get_my_capabilities' | 'knowledge_remember' | 'chat_message_create') =>
  getCanonicalAgentToolRegistryEntry(name).definition

/** Every field with what a call has to respect: its type, its values, its largest size and whether it is required. */
function fields(schema: Schema, at = '', out: Record<string, string> = {}) {
  for (const [name, field] of Object.entries<Schema>(schema.properties ?? {})) {
    const path = at ? at + '.' + name : name
    const values = field.enum ?? (field.const === undefined ? undefined : [field.const])
    out[path] = JSON.stringify([values ? undefined : field.type ?? (field.anyOf ? 'string' : undefined), values,
      field.maximum === Number.MAX_SAFE_INTEGER ? undefined : field.maximum, field.maxItems, field.items?.enum, (schema.required ?? []).includes(name)])
    fields(field, path, out)
  }
  if (schema.items) fields(schema.items, at, out)
  return out
}
const wording = (name: string) => chatWording[name]!
const hidden = (name: string) => wording(name).hidden ?? []
// A text for one domain, such as note.query, stands for reads.query.
const described = (name: string) => [...new Set([...Object.keys(wording(name).fields).map(key =>
  name === 'workspace_read' && /^(?!reads\.)\w+\.\w+$/.test(key) ? 'reads.' + key.split('.')[1] : key), ...wording(name).clear, ...hidden(name)])].sort()

// A new field in a schema needs a text or a place in clear, or these tests turn red. A removed one must leave both.
it.each(['get_my_capabilities', 'knowledge_remember', 'chat_message_create'] as const)('restates %s without losing or adding a field, a value or a duty', name => {
  const before = fields(registry(name).inputSchema as Schema)
  // What stands inside a hidden field is hidden with it.
  for (const field of Object.keys(before)) if (hidden(name).some(parent => field.startsWith(parent + '.'))) delete before[field]
  expect(described(name)).toEqual(Object.keys(before).sort())
  // Fields without use for the model stay accepted by the server, so none of them may be a duty.
  for (const field of hidden(name)) { expect(JSON.parse(before[field]!).at(-1), field).toBe(false); delete before[field] }
  expect(fields(inChatWording(registry(name)).inputSchema as Schema)).toEqual(before)
})

it('offers each domain of a read exactly the fields, modes and duties that the reader checks', () => {
  const { inputSchema, description } = inChatWording(registry('workspace_read'), workspaceReadShapes())
  const { $defs, properties } = inputSchema as Schema
  const { properties: common, anyOf } = properties.reads.items as Schema
  const known = new Set(['missing_domains', 'reads', 'status_message'])
  for (const option of workspaceReadSingleSchema.options) {
    const reader = compileProviderSafeJsonSchema(option) as Schema, domain = reader.properties.domain.const as string
    const offered = (anyOf as Schema[]).find(shape => shape.properties.domain.const === domain)!
    expect(offered.description, domain).toBeTruthy()
    // A field beside the shapes names the domains that refuse it.
    const shared = Object.fromEntries(Object.entries<Schema>(common).filter(([field]) => field in reader.properties))
    const own = Object.fromEntries(Object.entries<Schema>(offered.properties).filter(([, form]) => form !== false).map(([field, form]) =>
      [field, form.$ref ? $defs[form.$ref.slice('#/$defs/'.length)] : { ...shared[field], ...form }]))
    const seen = fields({ properties: { ...shared, ...own }, required: [...offered.required, 'domain'] }), checked = fields(reader)
    for (const field of hidden('workspace_read')) {
      known.add(field)
      delete checked[field.slice('reads.'.length)]
    }
    expect(Object.keys(seen).sort(), domain).toEqual(Object.keys(checked).sort())
    for (const [field, form] of Object.entries(checked)) {
      known.add('reads.' + field)
      expect(seen[field], domain + '.' + field).toBe(form)
    }
    for (const field of Object.keys(common)) {
      if (field in reader.properties) continue
      expect(offered.properties[field], `${domain}.${field} must be vetoed in its branch`).toBe(false)
    }
  }
  expect(anyOf.flatMap((shape: Schema) => Object.entries(shape.properties)
    .filter(([, form]) => form === false)).length).toBe(6) // activity now accepts page for a name search.
  expect(described('workspace_read')).toEqual([...known].sort())
  expect(description).toContain('Every entry has domain, answer_contract and read_mode')
  expect(wording('workspace_read').fields['reads.stores']).toContain('all areas in changes_digest')
  expect(wording('workspace_read').fields['reads.stores']).toContain('Name development explicitly')
})

it('sends effective domain exclusions that Draft 2020-12 rejects while accepting both valid forms', () => {
  const { inputSchema } = inChatWording(registry('workspace_read'), workspaceReadShapes())
  const validate = new Ajv2020({ strict: false }).compile(inputSchema as Schema)
  const knowledge = { reads: [{ domain: 'knowledge', answer_contract: 'list', read_mode: 'search', question: 'climate policy' }] }
  const currentState = { reads: [{ domain: 'current_state', answer_contract: 'list', read_mode: 'changes',
    date_range: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' } }] }
  expect(validate(knowledge), JSON.stringify(validate.errors)).toBe(true)
  expect(validate(currentState), JSON.stringify(validate.errors)).toBe(true)
  expect(validate({ reads: [{ ...currentState.reads[0], question: 'must not be dropped' }] })).toBe(false)
  expect(validate({ reads: [{ ...currentState.reads[0], record_ref: 'T1' }] })).toBe(false)
  expect(validate({ reads: [{ ...currentState.reads[0], date_range: { from: currentState.reads[0].date_range.from } }] })).toBe(false)
  expect(validate({ reads: [{ domain: 'current_state', answer_contract: 'list', read_mode: 'changes', page: 'next' }] })).toBe(true)
  expect(validate({ reads: [{ domain: 'current_state', answer_contract: 'list', read_mode: 'changes_digest', page: 'next' }] })).toBe(true)
  expect(validate({ reads: [{ domain: 'current_state', answer_contract: 'list', read_mode: 'open_and_new' }] })).toBe(true)
  expect(validate({ reads: [{ domain: 'current_state', answer_contract: 'list', read_mode: 'open_and_new',
    date_range: { from: '2026-12-01T00:00:00Z' } }] })).toBe(true)
})

it('distinguishes a quoted personal fact from an unquoted conclusion and states the delegate scope', () => {
  const { description, inputSchema } = inChatWording(registry('knowledge_remember'))
  expect((inputSchema as Schema).properties.quote.description).toContain('Exact words')
  expect(description).toContain('personal taste or project preference: category source_fact and label_key chat.source_fact')
  expect(description).toContain('delegate statement is a quoted fact for this chat only')
  expect(description).toContain('Only your own conclusion omits quote')
})

// The chat shows the texts of chatCatalogue.ts instead of those in the schemas and the registry. A field, value or
// sentence added there never reaches SARA by itself: the calendar's preparation read was missing that way.
// Red here: decide whether chatCatalogue.ts has to say it, then take over the new mark of that entry.
it('notices every change to a source text, field or value that the chat catalogue replaces', () => {
  const mark = (source: unknown) => createHash('sha256').update(JSON.stringify(source)).digest('hex').slice(0, 8)
  const tool = ({ description, inputSchema }: { description: string; inputSchema: unknown }) => mark([description, inputSchema])
  expect({
    ...Object.fromEntries(workspaceReadShapes().map(shape => [(shape as Schema).properties.domain.const, mark(shape)])),
    workspace_read: mark(registry('workspace_read').description),
    get_my_capabilities: tool(registry('get_my_capabilities')), knowledge_remember: tool(registry('knowledge_remember')),
    chat_message_create: tool(registry('chat_message_create')), mail_latest: tool(latestMailTool),
  }).toEqual({
    activity: '5480f22a', board: '5ceb05aa', calendar: '5c10ae71', chat: '5bd4ced7',
    chat_message_create: '6f2be843', company: '3a9e95cc', contact: '59be7951', current_state: 'b28068b6',
    document: 'a11b02dc', email: '84c84d58', get_my_capabilities: '2b9e08a5', initiative: 'd9ae453b',
    knowledge: 'fab18db0', knowledge_remember: '97c19055', lagebild: 'f17a8627', mail_latest: '23f72779',
    my_background_work: '40466236', note: '7b559058', product_help: '9a59b96e', routine: '3a8c5313',
    task: 'e3dbb577', workspace_read: '184d0423',
  })
})

it('leaves length limits to the reader, whose refusal states them', () => {
  const read = { domain: 'contact', read_mode: 'list', answer_contract: 'list', name: 'x'.repeat(121) }
  const result = workspaceReadSingleSchema.safeParse(read)
  expect(result.success).toBe(false)
  expect(toolArgumentExpectedForm(result.error!.issues[0]!, read)).toContain('120')
})

it('offers the same chat requests the direct and program readers accept', async () => {
  const { workspaceReadModelSingleSchema, workspaceReadInternalSingleSchema } = await import('../tools/schemas')
  const { inputSchema } = inChatWording(registry('workspace_read'), workspaceReadShapes())
  const validate = new Ajv2020({ strict: false }).compile(inputSchema as Schema)
  const check = (args: object, accepted: boolean) => {
    const read = { domain: 'chat', ...args }
    expect([validate({ reads: [read] }), workspaceReadModelSingleSchema.safeParse(read).success,
      workspaceReadSingleSchema.safeParse(read).success, workspaceReadInternalSingleSchema.safeParse(read).success],
    JSON.stringify(read)).toEqual(Array(4).fill(accepted))
  }
  const record_ref = 'Chat 2026-03-01 12:00:00.001 Vienna'
  for (const window of [{}, { date_range: { from: '2026-03-29T00:00:00+01:00', to: '2026-03-30T00:00:00+02:00' } }]) {
    for (const answer_contract of ['fact', 'list', 'verify', 'research'])
      check({ read_mode: 'thread_recency', answer_contract, ...window }, answer_contract !== 'research')
    for (const answer_contract of ['fact', 'research', 'aggregate'])
      check({ read_mode: 'transcript', answer_contract, record_ref, ...window }, !('date_range' in window))
  }
  check({ read_mode: 'topic_search', answer_contract: 'research' }, false)
  check({ read_mode: 'transcript', answer_contract: 'fact' }, false)
  check({ read_mode: 'topic_search', answer_contract: 'research', question: 'Where did we discuss packaging?' }, true)
  const summary = { read_mode: 'run_summary', answer_contract: 'fact', record_ref: 'selected answer' }
  check(summary, true)
  check({ ...summary, page: 'next' }, false)
  expect(workspaceReadInternalSingleSchema.safeParse({ domain: 'chat', ...summary, continuation_token: 'unexpected' }).success).toBe(false)
})

it('names every field of sara.data.query from its schema, and its example runs', () => {
  const text = wording('sara_code_mode').description
  let allowed = ''
  try { requireCodeModeSafetyArguments('data.query', { entity: 'task', invented: 1 }, true, []) } catch (error) {
    allowed = /allowed: ([\w, ]+)/.exec((error as { correction: string }).correction)![1]!
  }
  expect(allowed).toContain('entity, filter')
  const line = text.split('\n').find(part => part.startsWith('sara.data.query'))!
  for (const field of allowed.split(', ')) expect(line).toMatch(new RegExp('(?:: |, )' + field + '\\b'))
  expect(line).toContain(JSON.stringify(dataQueryExample))
  expect(requireCodeModeSafetyArguments('data.query', dataQueryExample, true, [])).toMatchObject(dataQueryExample)
  expect(prepareWorkspaceDataQuery({ ...dataQueryExample, operation: 'data.query', domain: 'email' }, { tenantId: 't', userId: 'u' }))
    .toBeTruthy()
})

it.each([false, true])('runs the advertised program and opens only a returned chat (hit %s)', async hit => {
  const { executePlaygroundJavaScript } = await import('../../../playground/javascript')
  const source = wording('sara_code_mode').description.split('\n').find(line => line.startsWith('Example: const hits='))!.slice(9)
  const ref = 'chat_thread:12345678-0000-4000-8000-000000000001'
  const calls: unknown[] = []
  const result = await executePlaygroundJavaScript(source, {
    sdk: true, boundReadResponses: true, tools: ['workspace_read', 'data.query'],
    call(name, args) {
      calls.push(requireCodeModeSafetyArguments(name, args, true, ['workspace_read']))
      return { items: hit && calls.length === 1 ? [{ ref }] : [], complete: true, nextCursor: null }
    },
  })
  expect(calls).toEqual([{ entity: 'chat', filter: [{ field: 'title', comparison: 'text', value: 'Budget' }] },
    ...(hit ? [{ read: { domain: 'chat', read_mode: 'transcript', answer_contract: 'fact', record_ref: ref } }] : [])])
  expect(result).toMatchObject({ incomplete: false })
})

it('says what select takes and where a gap belongs in sentences that can be read', () => {
  expect(dataQueryFields()).toContain('select "count" for the total, or a list of columns for documents (other entities return full rows), ')
  expect(chatWording.chat_message_create!.fields.content).toContain('Say a gap that changes a claim beside that claim, including latest visible imported mail.')
})
