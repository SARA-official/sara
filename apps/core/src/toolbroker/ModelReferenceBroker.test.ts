import { expect, it } from 'vitest'
import {
  aroundPassages, createModelReferenceEgress, hydrateModelReferences, ModelReferenceUnavailableError,
  resolveModelChatLinks, resolveModelReferences, serializeModelReferences, type ModelReferenceScope, type ModelReferenceState, restoreIssuedReferences } from './ModelReferenceBroker'

const scope: ModelReferenceScope = { tenantId: 'tenant', actorId: 'owner', sessionId: 'session', runId: 'run', turnId: 'turn' }
const uuid = '00000000-0000-4000-8000-000000000001'

it('roundtrips embedded URL, filename and adjacent references through persisted bindings', () => {
  const store: ModelReferenceState = {}
  const input = {
    urls: [`path%2F${uuid}%3F`, `tracking=m%3A${uuid}%2Cd%3A${uuid}`, `tracking%2C${uuid}&next=1`,
      `path%252F${uuid}_${uuid}_${uuid}_8cc`],
    filename: `application_${uuid}.json`,
    nested: JSON.stringify({ filename: `image_${uuid}.jpg`, nested: JSON.stringify({ source: `prefix_${uuid}` }),
      continuation_token: 'opaqueCursor-v1_abcdEF0123456789/+=', prose: 'quotes: \"literal\"', count: 9007199254740991 }),
  }
  const shown = createModelReferenceEgress(store, scope).project(input)
  expect(JSON.stringify(shown)).not.toContain(uuid)
  expect(shown.nested).not.toContain('opaqueCursor-v1_abcdEF0123456789/+=')
  const hydrated: ModelReferenceState = {}
  hydrateModelReferences(hydrated, serializeModelReferences(store))
  expect(resolveModelReferences(shown, hydrated, scope)).toEqual(input)
  // The same embedded aliases in authorized history must renew for the next turn too.
  const next = { ...scope, runId: 'next-run', turnId: 'next-turn' }
  expect(createModelReferenceEgress(hydrated, next).project(shown)).toEqual(shown)
  expect(resolveModelReferences(shown, hydrated, next)).toEqual(input)
  expect(() => resolveModelReferences(shown, hydrated, scope)).toThrow(ModelReferenceUnavailableError)
})

it('leaves what the user typed as it is and still masks what stands around it', () => {
  const { text } = createModelReferenceEgress({}, scope), typed = '## Message\n"record_ref": "datei_1", ' + uuid
  const shown = aroundPassages('Task ' + uuid + '\n' + typed + '\n"task_id": "x-1"', ['', typed], text)
  expect(shown).toBe('Task broker_reference_1\n' + typed + '\n"task_id": "broker_task_2"')
})

it('selects the exact complete handle number rather than a known numeric prefix', () => {
  const store: ModelReferenceState = { modelReferences: new Map([
    ['broker_reference_1', { ...scope, handle: 'broker_reference_1', value: 'first' }],
    ['broker_reference_10', { ...scope, handle: 'broker_reference_10', value: 'tenth' }],
  ]) }
  expect(resolveModelReferences('x%2Fbroker_reference_10_broker_reference_1.json', store, scope)).toBe('x%2Ftenth_first.json')
  expect(() => resolveModelReferences('x%2Fbroker_reference_100.json', store, scope)).toThrow(ModelReferenceUnavailableError)
  expect(() => resolveModelReferences('x_broker_invented_1.json', store, scope)).toThrow(ModelReferenceUnavailableError)
})

it.each(['tenantId', 'actorId', 'sessionId', 'runId', 'turnId'] as const)(
  'denies an embedded handle with a different %s', key => {
    const store: ModelReferenceState = {}
    const shown = createModelReferenceEgress(store, scope).project(`path%2F${uuid}.json`)
    expect(() => resolveModelReferences(shown, store, { ...scope, [key]: 'different' })).toThrow(ModelReferenceUnavailableError)
    if (key === 'tenantId' || key === 'actorId' || key === 'sessionId') {
      createModelReferenceEgress(store, { ...scope, [key]: 'different' }).project(shown)
      expect(resolveModelReferences(shown, store, scope)).toBe(`path%2F${uuid}.json`)
      expect(() => resolveModelReferences(shown, store, { ...scope, [key]: 'different' })).toThrow(ModelReferenceUnavailableError)
    }
  },
)

it('masks a whole quoted opaque token before inspecting its contents (3125)', () => {
  const store: ModelReferenceState = {}
  const token = 'opaque continuation / with "quotes" and \\slashes ' + uuid
  const input = { continuation_token: token, nested: JSON.stringify({ continuation_token: token }),
    url_token: 'https://example.invalid/opaque?value=' + token }
  const shown = createModelReferenceEgress(store, scope).project(input)
  expect(JSON.stringify(shown)).not.toContain('opaque continuation')
  expect(JSON.stringify(shown)).not.toContain(uuid)
  expect(JSON.stringify(shown)).not.toContain('example.invalid')
  expect(shown.continuation_token).toMatch(/^broker_[a-z_]+_[1-9][0-9]*$/)
  expect(JSON.parse(shown.nested).continuation_token).toBe(shown.continuation_token)
  expect(resolveModelReferences(shown, store, scope)).toEqual(input)
})

it('restores issued reply identifiers in prose, code spans and tables alongside chat links', () => {
  const messageId = 'c5a1a206-8130-4b61-89ef-c84e6ce0b219'
  const source = `email_message:${messageId}`
  const store: ModelReferenceState = { modelReferences: new Map([
    ['broker_reference_1', { ...scope, handle: 'broker_reference_1', value: uuid }],
    ['broker_reference_10', { ...scope, handle: 'broker_reference_10', value: messageId }],
    ['broker_email_message_27', { ...scope, handle: 'broker_email_message_27', value: source }],
  ]) }
  const result = resolveModelChatLinks([
    'Thread: broker_reference_1. Message: `broker_reference_10`.',
    '',
    '| Source |',
    '| --- |',
    '| broker_email_message_27 |',
    '',
    '[Open source](/chat?conversation=broker_reference_1&message=broker_reference_10)',
  ].join('\n'), store, scope)
  expect(result).toEqual({ text: [
    `Thread: ${uuid}. Message: \`${messageId}\`.`,
    '',
    '| Source |',
    '| --- |',
    `| ${source} |`,
    '',
    `[Open source](/chat?conversation=${uuid}&message=${messageId})`,
  ].join('\n'), omissionCount: 0 })
})

it('reports each omitted reply alias through the same callback as an unresolvable chat destination', () => {
  const cursor = 'broker_reference_2'
  const token = 'broker_reference_3'
  const hash = 'broker_reference_4'
  const compound = 'broker_reference_5'
  const missing = 'broker_reference_100'
  const store: ModelReferenceState = { modelReferences: new Map([
    [cursor, { ...scope, handle: cursor, value: 'page:next' }],
    [token, { ...scope, handle: token, value: `opaque-${uuid}` }],
    [hash, { ...scope, handle: hash, value: 'abcdef00abcdef00abcdef00abcdef00' }],
    [compound, { ...scope, handle: compound, value: `email_message:${uuid}:suffix` }],
    ['broker_reference_10', { ...scope, handle: 'broker_reference_10', value: uuid }],
  ]) }
  const href = `/chat?message=${missing}`
  const omitted: string[] = []
  const result = resolveModelChatLinks(`Keep [the source](${href}) (${missing}, ${cursor}, ${token}, ${hash}, ${compound}).`,
    store, scope, value => omitted.push(value))
  expect(result).toEqual({ text: 'Keep the source (, , , , ).', omissionCount: 6 })
  expect(omitted).toEqual([href, missing, cursor, token, hash, compound])
})

it.each(['tenantId', 'actorId', 'sessionId', 'runId', 'turnId'] as const)(
  'omits a reply identifier issued with a different %s', key => {
    const store: ModelReferenceState = {}
    const handle = createModelReferenceEgress(store, scope).text(uuid)
    expect(resolveModelChatLinks(`Source (${handle})`, store, { ...scope, [key]: 'different' }))
      .toEqual({ text: 'Source ()', omissionCount: 1 })
  },
)

it('gives every link the address back that stood in its source', () => {
  const store: ModelReferenceState = {}
  const handle = createModelReferenceEgress(store, scope).text(uuid)
  const href = `https://example.invalid/chat?message=${handle}`
  expect(resolveModelChatLinks(`[Source ${handle}](${href})`, store, scope))
    .toEqual({ text: `[Source ${uuid}](https://example.invalid/chat?message=${uuid})`, omissionCount: 0 })
  const note = createModelReferenceEgress(store, scope).text(`note:${uuid}`)
  expect(resolveModelChatLinks(`[[1] Harbour](/notes?note=${handle}), [again](/notes?note=${note}), ![plan](https://example.invalid/${handle}.png)`, store, scope))
    .toEqual({ text: `[[1] Harbour](/notes?note=${uuid}), [again](/notes?note=${uuid}), ![plan](https://example.invalid/${uuid}.png)`, omissionCount: 0 })
})

it('never keeps a stand-in in a link: what names nothing here or is a cursor of ours keeps only its words', () => {
  const store: ModelReferenceState = {}
  const cursor = createModelReferenceEgress(store, scope).project({ next_cursor: 'page:next' }).next_cursor
  expect(resolveModelChatLinks(`[Harbour](/notes?note=broker_reference_9), [next](/notes?note=${cursor}), ![plan](/x/broker_reference_9)`, store, scope))
    .toEqual({ text: 'Harbour, next, plan', omissionCount: 3 })
})

it('stores what a sign stood for, so that a later turn issues a sign that opens', () => {
  const owner = { tenantId: 'company', actorId: 'reader', sessionId: 'thread' }
  const store = {}
  const first = createModelReferenceEgress(store, { ...owner, runId: 'one', turnId: 'one' })
  const value = 'chat_thread:00000000-0000-4000-8000-000000000021'
  const note = 'Read ' + first.text(value) + ', not broker_chat_thread_900.'
  expect(restoreIssuedReferences(note, store, owner)).toBe('Read ' + value + ', not broker_chat_thread_900.')
  expect(restoreIssuedReferences(note, store, { ...owner, actorId: 'other' })).toBe(note)
})

it('reads a typed sign written behind its own type as one reference', () => {
  const value = 'person:' + uuid
  const store: ModelReferenceState = { modelReferences: new Map([['broker_person_3', { ...scope, handle: 'broker_person_3', value }]]) }
  expect(resolveModelReferences({ record_ref: 'person:broker_person_3', reads: JSON.stringify([{ record_ref: 'person:broker_person_3' }]) }, store, scope))
    .toEqual({ record_ref: value, reads: JSON.stringify([{ record_ref: value }]) })
  expect(resolveModelReferences('broker_person_3 and contact:broker_person_3', store, scope)).toBe(value + ' and contact:' + value)
})
