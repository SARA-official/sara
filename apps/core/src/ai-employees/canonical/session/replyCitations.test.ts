import { chatSourceStatusNoticeMessageParams } from '../../../services/chat/chatSemanticMessages'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { coreIntentSchema } from '../../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../../coreengine/planner/buildPlan'
import { chatMessageCreateExecutionSchema, compileProviderSafeJsonSchema, exposedToolSchemas } from '../tools/schemas'
import { descriptionMap } from '../tools/metadata'
import { latestMailCounts, directMailCoverage, programMailCoverage } from '../runtime/mailCoverage'
import { bindDirectReadEvidence } from '../sdk/sdkHost'
import { hostReadEvidence } from '../sdk/hostReadEvidence'
import { chatReadSelectors, chatReadScope } from '../sdk/chatReads'
import { commitAnswer } from './delivery'
import { createCitationChoices } from './knowledgeCitations'
import { createModelReferenceEgress } from '../../../toolbroker/ModelReferenceBroker'

const ports = vi.hoisted(() => ({ begin: vi.fn(), writer: vi.fn(), prior: vi.fn() }))
vi.mock('../runtime/stepRecovery', () => ({ beginStepRecord: ports.begin }))
vi.mock('../tools/executor', () => ({ executeCanonicalAgentTool: ports.writer }))
vi.mock('../runtime/loopPromptCompaction', () => ({ createCanonicalAgentToolReferenceStore: () => ({ currentTurnWorkspaceSources: [] }) }))
vi.mock('../tools/executor/chatTools', () => ({
  resolveCanonicalChatReplySources: (_input: unknown, sources: unknown[]) => ({ sources }),
}))
vi.mock('../runtime/chatSourceAttachment', async importOriginal => ({
  ...await importOriginal<typeof import('../runtime/chatSourceAttachment')>(), loadPriorChatCitations: ports.prior,
}))

const guid = '00000000-0000-4000-8000-000000000001'
const owner = {
  tenantId: guid, userId: guid, threadId: guid, turnId: guid, sessionId: guid, runId: guid,
  userMessageId: guid, input: { agentId: guid }, run: { started_at: new Date() },
} as never
const focus = { subject: 'Progress', latest_report_or_proposal: null, question: null, options: [], status: 'done' }
const title = 'Reported fix'
const source = (id: string, label = title) => ({
  entity_type: 'atomic_unit', entity_id: 'atomic_unit:' + id, evidence_ids: ['atomic_unit:' + id],
  kind: 'atomic_unit', purpose: 'result' as const, tool: 'workspace_read' as const, title: label,
})
const text = 'The change was reported. Deployment is unverified.'

function deliver(sources?: unknown[], proposed: unknown = focus, current: unknown[] = []) {
  const referenceStore = { currentTurnWorkspaceSources: current, currentTurnWebSources: [] } as never
  return commitAnswer(owner, async () => {}, text, { sources, focus: proposed, referenceStore, language: 'en' })
}

describe('one reply evidence list, server-owned focus bindings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ports.begin.mockResolvedValue('step')
    ports.prior.mockResolvedValue({ sources: [], recordRefs: new Map() })
    ports.writer.mockResolvedValue(JSON.stringify({ status: 'success', runtime_wait: { stepSettled: true, stepId: 'step' },
      message: { id: 'reply', content: text }, action_log_id: 'action' }))
  })

  it('leaves out the numbers of a record this turn deleted, and says of no source that it is missing', async () => {
    const choices = createCitationChoices(), sources = [source('1', 'Gone'), source('2', 'Kept')], cite = choices.headings(sources as never)
    for (const item of sources) cite(item.title, item.entity_id)
    const referenceStore = { currentTurnWorkspaceSources: [sources[1]], currentTurnWebSources: [], removedRecords: new Set([sources[0]!.entity_id]) } as never
    await commitAnswer(owner, async () => {}, '- [1] Gone is deleted [1, 2]. Kept [2] stays, `list[1]` too.', { sources: [1, 2], referenceStore, citationSelections: choices.selections, language: 'en' })
    const { payload } = ports.writer.mock.calls[0]![0] as { payload: { content: string; sources: { entity_id: string }[]; source_omissions?: unknown } }
    expect(payload.content).toBe('- Gone is deleted [2]. Kept [2] stays, `list[1]` too.')
    expect(payload.sources.map(item => item.entity_id)).toEqual([sources[1]!.entity_id])
    expect(payload.source_omissions).toBeUndefined()
  })

  it('stores a text written without the reply tool with working links, never with a stand-in', async () => {
    const scope = { tenantId: guid, actorId: guid, sessionId: guid, runId: guid, turnId: guid }
    const referenceStore = { currentTurnWorkspaceSources: [], currentTurnWebSources: [] } as never
    const handle = createModelReferenceEgress(referenceStore, scope).text(guid)
    expect(handle).toBe('broker_reference_1')
    await commitAnswer(owner, async () => {}, `The note [[1] Harbour](/notes?note=${handle}) is updated. [Old](/notes?note=broker_reference_9).`, { referenceStore, language: 'en' })
    const { inputJson, normalizedInputJson } = ports.begin.mock.calls[0]![0]
    expect(normalizedInputJson.content).toBe(`The note [[1] Harbour](/notes?note=${guid}) is updated. Old.`)
    expect(normalizedInputJson.source_omission_names).toHaveLength(1)
    expect(normalizedInputJson.content).not.toContain('broker_')
    expect(inputJson.content).toContain(handle)
  })

  it('offers one number and title list and accepts a focus without evidence administration', () => {
    const schema = exposedToolSchemas.chat_message_create
    const compiled = compileProviderSafeJsonSchema(schema) as any
    expect(compiled.properties.sources.items.anyOf).toMatchObject([{ type: 'integer' }, { type: 'string' }])
    expect(schema.safeParse({ content: text, sources: [1, 4, title], focus }).success).toBe(true)
    expect(compiled.properties.focus.properties).not.toHaveProperty('sources')
    expect(compiled.properties.focus.required).not.toContain('sources')
    expect(schema.safeParse({ content: text, sources: [title], focus }).success).toBe(true)
    expect(descriptionMap.chat_message_create).not.toContain('source references with individual data dates')
  })

  it('commits the chosen receipt and its observation and keeps unknown positions out of the card and focus', async () => {
    const first = { ...source('a'), as_of: '2026-12-22T11:03:49.000Z' }
    const second = { ...source('b'), as_of: '2026-12-23T12:05:00.000Z' }
    const current = [second, first]
    const referenceStore = { currentTurnWorkspaceSources: current, currentTurnWebSources: [] } as never
    const choices = createCitationChoices()
    const heading = choices.headings(current)
    expect(heading(title, first.entity_id)).toBe('[1] ')
    expect(heading(title, second.entity_id)).toBe('[2] ')
    await commitAnswer(owner, async () => {}, text, {
      sources: [1, 0, 3, 1], focus, referenceStore, citationSelections: choices.selections, language: 'en',
    })
    const payload = ports.writer.mock.calls[0]![0].payload
    expect(payload.sources).toMatchObject([{ title, entity_id: first.entity_id, as_of: first.as_of }])
    expect(payload.focus.sources).toEqual([{ reference: title, as_of: first.as_of }])
    expect(payload.source_omissions).toHaveLength(2)
    expect(ports.begin.mock.calls[0]![0].inputJson.sources).toEqual([1, 0, 3, 1])
    expect(ports.begin.mock.calls[0]![0].normalizedInputJson).toEqual(payload)
  })

  it('keeps the chat numbers when the answer cites originals in a different order', async () => {
    const current = [source('a'), source('b'), source('c', 'Unnumbered')]
    const referenceStore = { currentTurnWorkspaceSources: current, currentTurnWebSources: [] } as never
    const choices = createCitationChoices()
    const heading = choices.headings(current)
    heading(title, current[0]!.entity_id)
    heading(title, current[1]!.entity_id)
    const content = 'See [2], then [1]. `[57]` stays as written.'
    await commitAnswer(owner, async () => {}, content, {
      sources: [2, 'Unnumbered', 1], referenceStore, citationSelections: choices.selections, language: 'en',
    })
    const payload = ports.writer.mock.calls[0]![0].payload
    expect(payload.content).toBe(content)
    expect(payload.sources.map((card: any) => [card.entity_id, card.citation_number])).toEqual([
      ['atomic_unit:b', 2], ['atomic_unit:a', 1], ['atomic_unit:c', undefined],
    ])
    const accepted = chatMessageCreateExecutionSchema.parse(payload)
    const intent = coreIntentSchema.parse({ intent: 'chat.message.create', payload: { ...accepted, role: 'assistant' } })
    expect(buildPlanFromIntent(intent).actions[0]).toMatchObject({ payload: {
      sources: [{ citation_number: 2 }, { citation_number: 1 }, { entity_id: 'atomic_unit:c' }],
    } })
  })

  it('binds only the attached receipts, in order, and ignores forged source metadata', async () => {
    const receipts = [{ ...source('a'), as_of: '2026-12-23' }, source('b', 'Observed behavior'), source('c', 'Unused')]
    const modelFocus = { ...focus, sources: [{ ref: 'Unused', as_of: '2099-01-01' }] }
    await deliver([title, { reference: 'Observed behavior' }, { ref: title }], modelFocus, receipts)
    const expected = { ...focus, sources: [
      { reference: title, as_of: '2026-12-23' }, { reference: 'Observed behavior', as_of: null },
    ] }
    const payload = ports.writer.mock.calls[0]![0].payload
    expect(payload.focus).toEqual(expected)
    expect(payload.sources).toHaveLength(2)
    expect(payload.content).toBe(text)
    const accepted = chatMessageCreateExecutionSchema.parse(payload)
    const intent = coreIntentSchema.parse({ intent: 'chat.message.create', payload: { ...accepted, role: 'assistant' } })
    const [action] = buildPlanFromIntent(intent).actions
    expect(action).toMatchObject({ type: 'chat.message.create', payload: {
      content: text, focus: expected, sources: [
        { entity_id: 'atomic_unit:a', title, as_of: '2026-12-23' },
        { entity_id: 'atomic_unit:b', title: 'Observed behavior' },
      ],
    } })
    expect(ports.begin.mock.calls[0]![0].normalizedInputJson).toEqual(payload)
    expect(modelFocus.sources[0]!.as_of).toBe('2099-01-01')
  })

  it('does not make a lookup for a judgment about the previous exchange', async () => {
    await deliver()
    expect(ports.prior).not.toHaveBeenCalled()
    expect(ports.writer.mock.calls[0]![0].payload).toMatchObject({ content: text, focus: { ...focus, sources: [] } })
  })

  it('keeps unresolved selections out of focus without erasing verified neighbors', async () => {
    await deliver([title, 'Unknown', 'Verified'], focus, [source('a'), source('b'), source('c', 'Verified')])
    const payload = ports.writer.mock.calls[0]![0].payload
    expect(payload.sources).toHaveLength(1)
    expect(payload.focus.sources).toEqual([{ reference: 'Verified', as_of: null }])
    expect(payload.source_omissions).toHaveLength(2)
  })

  it('cannot smuggle a source through an old focus-only call', async () => {
    await deliver(undefined, { ...focus, sources: [{ reference: title, as_of: '2026-12-01' }] })
    expect(ports.writer.mock.calls[0]![0].payload.focus.sources).toEqual([])
    expect(ports.prior).not.toHaveBeenCalled()
  })

  it.each([{ ...focus, sources: [{ ref: 'one', reference: 'two', as_of: null }] },
    { ...focus, status: 'wrong' }])('rejects invalid legacy context before the writer step', async invalid => {
    await expect(deliver([], invalid)).rejects.toThrow()
    expect(ports.begin).not.toHaveBeenCalled()
    expect(ports.writer).not.toHaveBeenCalled()
  })
})

describe('mail coverage in the actual chat writer and recovery draft', () => {
  // A list of several mails. The latest mail alone is the last case below.
  const request = { ...chatReadSelectors('mail.latest', { from: 'Alex', view: 'original' })!, count: 3 }
  const coverage = { returned_count: 1, omitted_count: 177, examined_count: 178, has_more: true }
  const meta = { query_shape: 'email.sender_recency' }
  const direct = (counts = coverage, selectors = request) => bindDirectReadEvidence({
    tenantId: guid, userId: guid, agentId: guid, toolName: 'workspace_read', payload: selectors,
  }, JSON.stringify({
    paging_facts: { more_available: true }, result: { records: [{ ref: 'email_message:source' }], read_adapter_meta: meta, coverage: counts },
  }))!.mailCoverage!
  const original = 'Im Index warten 177 Jobs. Bei 5 von 8 Postfächern fehlt der Abgleich.'
  beforeEach(() => {
    vi.clearAllMocks()
    ports.begin.mockResolvedValue('step')
    ports.writer.mockImplementation(async ({ payload }) => JSON.stringify({ status: 'success',
      runtime_wait: { stepSettled: true, stepId: 'step' }, message: { id: 'reply', content: payload.content }, action_log_id: 'action' }))
  })

  it('keeps omitted matches out of the text and names them under the answer exactly once', async () => {
    const mailCoverage = latestMailCounts([...direct(), ...direct()])
    const options = { language: 'de', mailCoverage, mailboxStatuses: [{ active: 8, inactive: 0, sync_unavailable: 5, no_recorded_sync: 4 }] }
    const result = await commitAnswer(owner, async () => {}, original, options)
    expect(result.text).toBe(original)
    expect(ports.begin.mock.calls[0]![0]).toMatchObject({ inputJson: { content: original }, normalizedInputJson: { content: original } })
    const notice: string = ports.writer.mock.calls[0]![0].runtime.chatReplySourceStatusNotice
    const lines = notice.split('\n')
    expect(new Set(lines).size).toBe(lines.length)
    expect(notice.match(/177 weitere Mails wurden nicht angezeigt/g)).toHaveLength(1)
    expect(lines).toContain('› 177 Mails nicht angezeigt')
    expect(lines).toContain('» 5 Postfächer ohne Abgleich')
    expect(ports.writer).toHaveBeenCalledOnce()
  })

  it('uses only the authenticated SDK page, even if the program returns invented coverage', async () => {
    const read = { call: 1, operation: 'mail.latest', workspaceScope: chatReadScope(request),
      rows: 1, complete: false, nextCursor: 'private', resumeCursor: null }
    const issued = { items: [{}], complete: false, nextCursor: 'private', read_adapter_meta: { ...meta,
      coverage: { ...coverage, examined_count: 24, omitted_count: 23, lower_bound: true } } }
    const reads = hostReadEvidence([read], new WeakMap([[read, issued]]), { coverage }, false)
    const mailCoverage = latestMailCounts(programMailCoverage(reads))
    const result = await commitAnswer(owner, async () => {}, 'Here is the latest message.', { language: 'en', mailCoverage })
    const notice: string = ports.writer.mock.calls[0]![0].runtime.chatReplySourceStatusNotice
    expect(result.text).toBe('Here is the latest message.')
    expect(notice).toContain('1 of at least 24 matches checked. At least 23 more emails were not shown. I can fetch the next page on request.')
    expect(notice).not.toMatch(/private|178|177/)
    expect(programMailCoverage(hostReadEvidence([read], new WeakMap(), issued, true))).toEqual([])
  })

  it('updates only the same selection and never presents the previous page as the remaining count', () => {
    const next = { ...request, page: 'next' }
    const continued = direct({ ...coverage, examined_count: 177, omitted_count: 176 }, next)
    const end = direct({ ...coverage, has_more: false, examined_count: 1, omitted_count: 0 }, next)
    expect(latestMailCounts([...direct(), ...continued])).toMatchObject([{ shown: 1, examined: 177, omitted: 176 }])
    expect(latestMailCounts([...direct(), ...continued, ...end])).toEqual([])
    expect(latestMailCounts([...direct(coverage, { ...request, participants: [{ name: 'Other' }] }), ...end])).toHaveLength(1)
    expect(latestMailCounts(direct({ ...coverage, omitted_count: 0 }))).toEqual([])
  })

  it('counts no unshown mails under the answer when exactly one mail was asked for', async () => {
    const one = direct(coverage, { ...request, count: 1 })
    // What the model reads is formed from the page itself and keeps the number and the way on.
    expect(latestMailCounts(one)).toMatchObject([{ omitted: 177, canContinue: true, single: true }])
    await commitAnswer(owner, async () => {}, original, { language: 'de', mailCoverage: latestMailCounts(one) })
    const notice: string = ports.writer.mock.calls[0]![0].runtime.chatReplySourceStatusNotice
    expect(notice).not.toMatch(/177|nicht angezeigt/)
    expect(JSON.parse(String(chatSourceStatusNoticeMessageParams(notice).source_status_notice))).toEqual({ lines: [], paged: true })
  })

  it('does not offer an unconfirmed continuation or count ranked candidates as matching mail', async () => {
    const page = { records: [{}], read_adapter_meta: { ...meta, coverage,
      limitations: ['More messages match; the reported match total is a floor, not an exact count.'] } }
    const mailCoverage = latestMailCounts(directMailCoverage(request, { result: page, paging_facts: { more_available: false } }))
    const result = await commitAnswer(owner, async () => {}, original, { language: 'de', mailCoverage })
    expect(result.text).toBe(original)
    expect(ports.writer.mock.calls.at(-1)![0].runtime.chatReplySourceStatusNotice).toContain('mindestens 178 geprüften Treffern. Mindestens 177 weitere Mails wurden nicht angezeigt. Eine nächste Seite ist nicht bestätigt.')
    expect(directMailCoverage(request, { ...page, read_adapter_meta: { query_shape: 'email.ranked_search', coverage } })).toEqual([])
  })
})
