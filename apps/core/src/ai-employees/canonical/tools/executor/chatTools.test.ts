import { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { coreEngine } from '../../../../coreengine/coreEngine'
import { canonicalAgentToolSchemas } from '../schemas'
import { splitChatSourceOmissions } from '../../runtime/toolResultBudget'
import { executeCanonicalAgentChatTool } from './chatTools'
import { executeCanonicalAgentTool } from './index'
import { CanonicalAgentExecutorRuntimeStoppedError, createCanonicalAgentFixtureReplayContext,
  computeCanonicalCoreEngineIdempotencyKey,
  type CanonicalAgentExecutorContext } from './shared'
import * as completionWriter from './presentationCompletionReply'
import * as capabilityTools from './capabilityTools'
import { waitForChatDocumentPdfs } from './documentOutputReadiness'
import * as completionCounts from '../../../../services/audio-presentation/presentationCompletionReply'
import { buildPresentationCompletionFacts, type PresentationFactMentions } from '../../../../services/audio-presentation/presentationCompletionReply'

const artifactCreateDispatch = vi.hoisted(() => vi.fn(async (_ctx: CanonicalAgentExecutorContext): Promise<string | null> => null))
vi.mock('./artifactCreate', () => ({ executeCanonicalAgentArtifactCreateTool: artifactCreateDispatch }))

const workspaceReadDispatch = vi.hoisted(() => vi.fn(async (ctx: any) =>
  ctx.input.toolName === 'workspace_read' ? JSON.stringify({ status: 'success', dispatched: ctx.parsed.data }) : undefined))
vi.mock('./toolBrokerTools', () => ({ executeCanonicalAgentToolBrokerTool: workspaceReadDispatch, pinnedConnectionReads: async () => undefined }))

// This unit exercises the canonical writer's exact envelope; CoreEngine itself is the mock port.
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('./documentOutputReadiness', () => ({ waitForChatDocumentPdfs: vi.fn(async () => undefined) }))

/**
 * These payloads are what `enrichChatMessageCreatePayload` produces, not what the model sends. The
 * executor is only ever handed the enriched payload, and the thread/session/run attribution is
 * always on it; the fixtures used to omit the session and run, which stopped being representable
 * once the execution shape was parsed rather than cast.
 */
const THREAD_ID = '11111111-1111-4111-8111-111111111111'
const SESSION_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const TRACE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const serverOwnedRouting = {
  thread_id: THREAD_ID,
  agent_session_id: SESSION_ID,
  agent_session_run_id: RUN_ID,
}

describe('executeCanonicalAgentChatTool', () => {
  it('does not deliver an empty reply after removing provider control tags', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockClear()
    const payload = { ...serverOwnedRouting, content: '<|DSML|function_calls> </|DSML|function_calls>' }
    const result = await executeCanonicalAgentChatTool({ input: {
      tenantId: 'tenant', userId: 'owner', agentId: 'agent', toolName: 'chat_message_create', payload,
    }, db: {} as never, parsed: { data: payload } })
    expect(execute).not.toHaveBeenCalled()
    expect(result).toContain('CHAT_ANSWER_EMPTY')
  })

  it.each(['match', 'tenantId', 'userId', 'turnId', 'runId'])('binds write display only to the same principal and run: %s', async mismatch => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({ status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const id = 'b48b1f96-135b-4034-aec9-80f151f409b8'
    const scope = { tenantId: 'tenant', userId: 'owner', turnId: '55555555-5555-4555-8555-555555555555', runId: RUN_ID }
    const currentTurnWriteDisplays = { ...scope, ...(mismatch === 'match' ? {} : { [mismatch]: 'other' }), receipts: {
      [id]: { outcome: 'executed', display_labels: { de: { operation: 'Datenänderung', references: { [`task:${id}`]: 'TEST Aufgabe' } } } },
    } }
    const content = `data.change task:${id}`
    const payload = { ...serverOwnedRouting, chat_turn_id: scope.turnId, content,
      details:'Ausgeführt über data.change.',response_choices:[{label:'Weiter nach data.change.',value:'keep-internal-action-value'}] }
    await executeCanonicalAgentChatTool({ input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent',
      toolName: 'chat_message_create', payload, runtime: { chatTurnId: scope.turnId, runId: RUN_ID },
      referenceStore: { currentTurnWriteDisplays } } as any, db: {} as any, parsed: { data: payload } })
    const actual = (execute.mock.calls.at(-1)![0].raw_intent as any).payload
    expect(actual.content).toBe(mismatch === 'match' ? 'Datenänderung TEST Aufgabe' : content)
    expect(actual.details).toBe(mismatch === 'match' ? 'Ausgeführt über Datenänderung.' : payload.details)
    expect(actual.response_choices[0].label).toBe(mismatch === 'match' ? 'Weiter nach Datenänderung.' : payload.response_choices[0].label)
    expect(actual.response_choices[0].value).toBe('keep-internal-action-value')
  })

  it('filters internal presentation tokens on the real visible writer without rewriting routing or choice values', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const payload = { ...serverOwnedRouting, chat_turn_id: '55555555-5555-4555-8555-555555555555', content: 'Beleg AR-2026-0431: #M5, deal_id=136, in_progress.',
      details: 'has_more=false; negative_claims_allowed=false; attendee_source_empty=true.',
      response_choices: [{ label: 'Quelle #D1', value: 'keep-internal-action-value' }] }
    const writeAheadKey = computeCanonicalCoreEngineIdempotencyKey('chat_message_create', payload)
    await executeCanonicalAgentChatTool({ input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent',
      toolName: 'chat_message_create', payload }, db: {} as any, parsed: { data: payload } })
    const actual = (execute.mock.calls.at(-1)![0].raw_intent as any).payload
    expect(actual.content).toContain('AR-2026-0431')
    expect(actual.content).toContain('136')
    expect(actual.content).toContain('in Arbeit')
    expect(`${actual.content} ${actual.details} ${actual.response_choices[0].label}`).not.toMatch(/#M5|#D1|\b\w+_id\b|has_more|negative_claims_allowed|attendee_source_empty|in_progress/)
    expect(actual.response_choices[0].value).toBe('keep-internal-action-value')
    expect(actual.thread_id).toBe(THREAD_ID)
    // The durable running step hashes the accepted execution input, before presentation filtering.
    expect(execute.mock.calls.at(-1)![0].idempotency_key).toBe(writeAheadKey)
    expect(computeCanonicalCoreEngineIdempotencyKey('chat_message_create', { ...payload,
      details: actual.details, response_choices: actual.response_choices })).not.toBe(writeAheadKey)
  })

  it('keeps explicitly English replies English when translating technical status/coverage labels', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({ status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const payload = { ...serverOwnedRouting, response_language: 'en', content: 'The task is in_progress.',
      details: 'complete_for_request=false; negative_claims_allowed=false.' }
    await executeCanonicalAgentChatTool({ input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent',
      toolName: 'chat_message_create', payload }, db: {} as any, parsed: { data: payload } })
    const actual = (execute.mock.calls.at(-1)![0].raw_intent as any).payload
    expect(actual.content).toBe('The task is in progress.')
    expect(actual.details).toContain('incomplete for this request')
    expect(actual.details).not.toMatch(/für|Lesung|Abwesenheit/)
    expect(actual).not.toHaveProperty('response_language')
  })

  it.each([
    {
      payload: { content: 'The answer is ready.', sources: [{ ref: 'datei_99' }] },
      expected: { prefix: 'The answer is ready.', notice: '2 sources could not be linked: 1 task without a title · 1 document without a title', sources: [] },
      omissions: [{ family: 'ordinal', reason: 'document_handle_unavailable' }],
    },
    {
      payload: { content: 'The [file](/dam?asset=unissued) is ready.', details: 'See [details](/dam?asset=unissued).' },
      expected: { prefix: 'The file is ready.', notice: '2 sources could not be linked: 1 task without a title · 1 source without a title', details: 'See details.', sources: null },
      omissions: [{ family: 'url', reason: 'link_not_issued' }, { family: 'url', reason: 'link_not_issued' }],
    },
  ])('records $omissions on the server while retaining the existing reply presentation', async ({ payload, expected, omissions }) => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const preAttached = [{ family: 'task', reason: 'no_match' }]
    const authored = { ...payload, response_language: 'en', source_omissions: preAttached }
    const enriched = { ...serverOwnedRouting, ...authored }
    const raw = await executeCanonicalAgentChatTool({
      input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent', toolName: 'chat_message_create',
        payload: enriched, runtime: { sessionId: SESSION_ID, runId: RUN_ID } } as any,
      db: {} as any, parsed: { data: enriched },
    })
    const [command, context] = execute.mock.calls.at(-1)!
    const saved = (command.raw_intent as any).payload
    const { prefix, notice, ...fields } = expected
    const names = notice.slice(notice.indexOf(': ') + 2).split(' · ')
    expect(saved).toMatchObject({ ...fields, content: prefix })
    expect(saved).not.toHaveProperty('source_omissions')
    const recorded = [...preAttached, ...omissions.map(omission => ({
      ...omission, receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u),
    }))]
    expect(context?.canonicalChatRunCommitAuthority?.sourceOmissions).toEqual(recorded)
    expect(context?.canonicalChatRunCommitAuthority?.sourceOmissionNames).toEqual(names)
    if (omissions.length === 2) {
      const evidence = context?.canonicalChatRunCommitAuthority?.sourceOmissions
      expect(evidence?.[1]?.receipt_key).toBe(evidence?.[2]?.receipt_key)
    }
    const receipt = splitChatSourceOmissions('chat_message_create', raw!)
    expect(receipt.source_omissions).toEqual(recorded)
    expect(JSON.parse(receipt.result)).not.toHaveProperty('source_omissions')
    expect(canonicalAgentToolSchemas.chat_message_create.safeParse(authored).success).toBe(false)
  })

  it('publishes the complete unchanged reply only after the document PDF barrier releases', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    vi.mocked(waitForChatDocumentPdfs).mockImplementationOnce(() => pending)
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const content = 'Der CV liegt als PDF vor. Die vollständige Beschreibung bleibt erhalten.'
    const completion = executeCanonicalAgentChatTool({ input: {
      tenantId: 'tenant', userId: 'owner', agentId: 'agent', toolName: 'chat_message_create', payload: {},
    }, db: {} as any, parsed: { data: { ...serverOwnedRouting, content } } })
    await vi.waitFor(() => expect(waitForChatDocumentPdfs).toHaveBeenCalled())
    expect(execute).not.toHaveBeenCalled()
    release()
    await completion
    expect(execute).toHaveBeenCalledOnce()
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(content)
  })

  it('does not call the visible writer when document export readiness fails', async () => {
    vi.mocked(waitForChatDocumentPdfs).mockRejectedValueOnce(new Error('CHAT_DOCUMENT_PDF_NOT_READY'))
    const execute = vi.spyOn(coreEngine, 'execute')
    execute.mockClear()
    await expect(executeCanonicalAgentChatTool({ input: {
      tenantId: 'tenant', agentId: 'agent', toolName: 'chat_message_create', payload: {},
    }, db: {} as any, parsed: { data: { ...serverOwnedRouting, content: 'Das PDF liegt vor.' } } }))
      .rejects.toThrow('CHAT_DOCUMENT_PDF_NOT_READY')
    expect(execute).not.toHaveBeenCalled()
  })

  describe('artifact audit_message envelope recovery', () => {
    const declared = {
      type: 'document', title: 'Evidence review', schema: 'document.v1', outputs: ['pdf'],
      spec: { title: 'Evidence review', blocks: [{ block: 'paragraph', text: 'The source assertion stays unchanged.' }] },
    }
    const invoke = (payload: Record<string, unknown>, runtime?: any) => executeCanonicalAgentTool({
      tenantId: 'tenant-1', agentId: 'agent-1', userId: 'user-1', toolName: 'artifact_create', payload, runtime,
    }, {} as CanonicalAgentExecutorContext['db'])
    const writer = () => artifactCreateDispatch.mockClear()
      .mockImplementation(async ctx => ctx.input.toolName === 'artifact_create'
        ? JSON.stringify({ artifact_ref: 'art_test', revision_ref: 'revision-test', state: 'queued' }) : null)

    it('dispatches unchanged declared source once and records only the removed key once', async () => {
      const handler = writer()
      const remembered: { kind: string; detail: string }[] = []
      const recordArgumentRepairs = vi.fn((repairs) => remembered.push(...structuredClone(repairs)))
      const payload = { ...declared, audit_message: 'discarded-audit-value' }
      const original = structuredClone(payload)
      const result = JSON.parse(await invoke(payload, { recordArgumentRepairs }))
      expect(handler).toHaveBeenCalledOnce()
      expect(handler.mock.calls[0]![0].input.payload).toEqual(declared)
      expect(handler.mock.calls[0]![0].parsed.data).toEqual(declared)
      expect(payload).toEqual(original)
      expect(result.artifact_ref).toBe('art_test')
      expect(result.argument_repairs).toEqual([{
        kind: 'artifact_create_audit_message_removed', detail: expect.stringMatching(/^angepasst:.*audit_message/),
      }])
      expect(JSON.stringify(result)).not.toContain('discarded-audit-value')
      expect(remembered).toEqual(result.argument_repairs)
    })

    it('dispatches an already-valid artifact without an audit repair', async () => {
      const handler = writer()
      const result = JSON.parse(await invoke(declared))
      expect(handler).toHaveBeenCalledOnce()
      expect(handler.mock.calls[0]![0].input.payload).toEqual(declared)
      expect(result.argument_repairs).toBeUndefined()
    })

    it.each([
      { audit_message: 42 }, { audit_message: null }, { audit_message: { text: 'opaque' } },
      { audit_message: 'opaque', unexpected: true },
      { audit_message: 'opaque', tenant_id: 'foreign-tenant' },
      { audit_message: 'opaque', owner_user_id: 'foreign-owner' },
      { audit_message: 'opaque', run_id: 'foreign-run' },
      { audit_message: 'opaque', title: '' },
      { audit_message: 'opaque', outputs: ['invalid-format'] },
      { audit_message: 'opaque', spec: '{"blocks":[' },
    ])('keeps invalid, authority-bearing or incomplete arguments rejected: %j', async invalid => {
      const handler = writer()
      const result = JSON.parse(await invoke({ ...declared, ...invalid }))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(result.argument_repairs).toBeUndefined()
      expect(handler).not.toHaveBeenCalled()
    })

    it('does not remove nested undeclared keys or rewrite chart source', async () => {
      const handler = writer()
      const payload = { type: 'chart', title: 'Source', audit_message: 'opaque',
        chart_data: { data: [{ category: 'A', amount: 1 }], audit_message: 'nested-value' } }
      const original = structuredClone(payload)
      const result = JSON.parse(await invoke(payload))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(result.argument_repairs).toBeUndefined()
      expect(handler).not.toHaveBeenCalled()
      expect(payload).toEqual(original)
    })

    it('does not broaden audit repair to another writer', async () => {
      const handler = writer()
      const result = JSON.parse(await executeCanonicalAgentTool({
        tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'note_create',
        payload: { title: 'Note', content: 'Original note', audit_message: 'opaque' },
      }, {} as CanonicalAgentExecutorContext['db']))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(handler).not.toHaveBeenCalled()
    })
  })

  describe('journal identity survives executor argument repairs', () => {
    it.each([
      { name: 'used_snippets as text', raw: { used_snippets: '' }, repaired: { used_snippets: [''] } },
      { name: 'response_choices value with trailing whitespace',
        raw: { response_choices: [{ label: 'Continue', value: 'Continue. ' }] },
        repaired: { response_choices: [{ label: 'Continue', value: 'Continue.' }] } },
      { name: 'trailing details in content',
        raw: { content: 'The checked reply.\n\n[Details]\nAll checked details.' },
        repaired: { content: 'The checked reply.', details: 'All checked details.' } },
      { name: 'unknown source envelope fields',
        raw: { source: 'discarded', source_refs: ['discarded'], source_refs_value: 'discarded' },
        repaired: {} },
      { name: 'whitespace around content', raw: { content: '  The checked reply. \n' },
        repaired: { content: 'The checked reply.' } },
    ])('keeps the raw journal key and writes repaired arguments: $name', async ({ raw, repaired }) => {
      const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
        status: 'success', execution: { status: 'executed' }, errors: [],
        data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
      } as any)
      const payload = { ...serverOwnedRouting, content: 'The checked reply.', ...raw }
      const original = structuredClone(payload)
      const journalKey = computeCanonicalCoreEngineIdempotencyKey('chat_message_create', payload)
      const result = JSON.parse(await executeCanonicalAgentTool({
        tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create', payload,
      }, {} as CanonicalAgentExecutorContext['db']))
      expect(result.error_code).toBeUndefined()
      expect(execute).toHaveBeenCalledOnce()
      const command = execute.mock.calls[0]![0]
      const written = (command.raw_intent as any).payload
      expect(written).toMatchObject({ content: 'The checked reply.', ...repaired })
      for (const field of ['source', 'source_refs', 'source_refs_value']) expect(written).not.toHaveProperty(field)
      expect(payload).toEqual(original)
      expect(command.idempotency_key).toBe(journalKey)
    })
  })

  it('10.57 keeps the persisted draft key when the quality stage changes the written reply', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'same-reply' } }],
    } as any)
    const draft = { ...serverOwnedRouting, content: 'The positive finding. No unanswered mail.' }
    const payload = { ...draft, content: 'The positive finding. The mailbox could not be checked.' }
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(), createIntrospector: db => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler() } })
    db.getExecutor().executeQuery = (async (query: { sql: string }) => ({ rows: query.sql.includes('needs_ancestry')
      ? [{ needs_ancestry: false }] : [] })) as any
    const result = JSON.parse(await executeCanonicalAgentTool({
      tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create', payload,
      runtime: { sessionId: 'session', runId: 'run', toolCallId: 'draft-call',
        chatReplyDraftIdentity: { payload: draft } },
    }, db))
    expect(result.error_code).toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
    const command = execute.mock.calls[0]![0]
    expect(command.idempotency_key).toBe(computeCanonicalCoreEngineIdempotencyKey('chat_message_create', draft))
    expect(command.idempotency_key).not.toBe(computeCanonicalCoreEngineIdempotencyKey('chat_message_create', payload))
    expect((command.raw_intent as any).payload.content).toBe(payload.content)
    await db.destroy()
  })

  describe('undeclared top-level reply envelope recovery', () => {
    const content = 'The checked invoices are listed here.'
    const details = 'Only the returned records were checked.'
    const extras = { job_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', counts: { value: 3 },
      disclosures: ['discarded-value'], claims: ['discarded-value'], outputs: ['discarded-value'] }
    const invoke = (payload: Record<string, unknown>, runtime?: any) => executeCanonicalAgentTool({
      tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create', payload, runtime,
    }, {} as CanonicalAgentExecutorContext['db'])
    const writer = () => vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'retained-reply' } }],
    } as any)

    it.each([extras, { stray: { value: 'discarded-value' } }])(
      'stores a valid reply once and diagnoses only removed field names: %j', async undeclared => {
        const execute = writer()
        const payload = { ...serverOwnedRouting, content, details, ...undeclared }
        const result = JSON.parse(await invoke(payload))
        expect(result.error_code).toBeUndefined()
        expect(execute).toHaveBeenCalledOnce()
        const command = execute.mock.calls[0]![0]
        expect((command.raw_intent as any).payload).toMatchObject({ ...serverOwnedRouting, content, details })
        for (const key of Object.keys(undeclared)) expect((command.raw_intent as any).payload).not.toHaveProperty(key)
        expect(command.idempotency_key).toBe(computeCanonicalCoreEngineIdempotencyKey('chat_message_create', payload))
        expect(result.argument_repairs).toEqual([{ kind: 'chat_reply_undeclared_fields_removed',
          detail: expect.stringContaining(Object.keys(undeclared).sort().join(', ')) }])
        expect(JSON.stringify(result.argument_repairs)).not.toContain('discarded-value')
        expect(Object.keys(payload)).toEqual(expect.arrayContaining(Object.keys(undeclared)))
      }
    )

    it.each([
      { content: undefined }, { content: '   ' }, { details: 17 }, { thread_id: 'not-a-uuid' },
    ])('does not rescue another invalid declared reply field: %j', async invalid => {
      const execute = writer()
      const result = JSON.parse(await invoke({ ...serverOwnedRouting, content, details, ...extras, ...invalid }))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(result.argument_repairs).toBeUndefined()
      expect(execute).not.toHaveBeenCalled()
    })

    it('does not strip undeclared fields nested in a declared argument', async () => {
      const execute = writer()
      const result = JSON.parse(await invoke({ ...serverOwnedRouting, content, ...extras,
        response_choices: [{ label: 'One', value: 'The first option.', stray: true }] }))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(execute).not.toHaveBeenCalled()
    })

    it('retains declared presentation annotations for the existing writer checks', async () => {
      const execute = writer()
      const inspect = vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue(null)
      // The execution contract intentionally accepts opaque annotations; the existing
      // presentation writer validates them only when there is an actual completion job.
      const annotations = [{ job_id: 'invalid', counts: {}, disclosures: [], outputs: [], claims: [] }]
      const result = JSON.parse(await invoke({ ...serverOwnedRouting, content, ...extras,
        presentation_fact_mentions: annotations }))
      expect(result.error_code).toBeUndefined()
      expect(inspect.mock.calls[0]![1].presentation_fact_mentions).toEqual(annotations)
      expect(execute).toHaveBeenCalledOnce()
      expect(result.argument_repairs[0].detail).not.toContain('presentation_fact_mentions')
    })

    it('does not recover undeclared fields for another writer', async () => {
      const execute = writer()
      const result = JSON.parse(await executeCanonicalAgentTool({ tenantId: 'tenant-1', agentId: 'agent-1',
        toolName: 'note_create', payload: { title: 'Note', content, ...extras },
      }, {} as CanonicalAgentExecutorContext['db']))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(execute).not.toHaveBeenCalled()
    })

    it('does not bypass the existing visible-reply content gate', async () => {
      const execute = writer()
      const result = JSON.parse(await invoke({ ...serverOwnedRouting, ...extras,
        content: JSON.stringify({ kind: 'skip', research_requested: false, comparison_requested: false }) }))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(result.detected?.core_error_code).toBe('CHAT_UTILITY_OUTPUT_NOT_VISIBLE_REPLY')
      expect(execute).not.toHaveBeenCalled()
    })

    it('keeps source admission authoritative before recovering the envelope', async () => {
      const execute = writer()
      vi.spyOn(capabilityTools, 'getCanonicalAgentToolDispatchRefusal').mockResolvedValue('surface denied')
      const result = await invoke({ ...serverOwnedRouting, content, ...extras }, { chatTurnId: 'turn' })
      expect(result).toBe('surface denied')
      expect(execute).not.toHaveBeenCalled()
    })
  })

  it.each([
    { kind: 'skip', research_requested: false, comparison_requested: false },
    { kind: 'action', text: 'Ich prüfe den Prompt im Anhang von Marjam.', research_requested: false, comparison_requested: false },
    { kind: 'social', text: 'Thanks!', research_requested: false, comparison_requested: false },
  ])('refuses utility $kind output before writing and accepts a model correction in the same run', async utility => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const input = { tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create' as const,
      payload: { ...serverOwnedRouting, content: JSON.stringify(utility) } }
    const result = JSON.parse(await executeCanonicalAgentTool(input, {} as CanonicalAgentExecutorContext['db']))
    expect(result).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', runtime_retryable: false,
      planner_retryable: true, detected: { field: 'content', core_error_code: 'CHAT_UTILITY_OUTPUT_NOT_VISIBLE_REPLY' },
      recovery: { strategy: 'answer_original_request', tool_name: 'chat_message_create' } })
    expect(execute).not.toHaveBeenCalled()
    const corrected = { ...input, payload: { ...input.payload, content: 'The prompt needs a clearer evaluation criterion.' } }
    const saved = JSON.parse(await executeCanonicalAgentTool(corrected, {} as CanonicalAgentExecutorContext['db']))
    expect(saved.error_code).toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].raw_intent).toMatchObject({ payload: corrected.payload })
  })

  it('refuses the exact legacy delivery sentinel before persistence and accepts a normal correction in the same run', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({ status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }] } as any)
    const content = '[Already delivered in message 3d85216a-7773-4c00-a7f8-6600c11089d9; the full answer appears separately in this conversation.]'
    const input = { tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create' as const,
      payload: { ...serverOwnedRouting, content, details: content } }
    const refused = JSON.parse(await executeCanonicalAgentTool(input, {} as CanonicalAgentExecutorContext['db']))
    expect(refused).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', runtime_retryable: false, planner_retryable: true,
      detected: { field: 'content', core_error_code: 'CHAT_DELIVERY_RECEIPT_NOT_VISIBLE_REPLY' },
      recovery: { strategy: 'answer_original_request', tool_name: 'chat_message_create' } })
    expect(execute).not.toHaveBeenCalled()
    const corrected = { ...input, payload: { ...input.payload, content: 'The authorized answer.', details: 'Checked the authorized source.' } }
    expect(JSON.parse(await executeCanonicalAgentTool(corrected, {} as CanonicalAgentExecutorContext['db'])).error_code).toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].raw_intent).toMatchObject({ payload: corrected.payload })
  })

  it('refuses an exact legacy Details sentinel before repair annotations and accepts corrected Details', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({ status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }] } as any)
    const details = '[Already delivered in message 3d85216a-7773-4c00-a7f8-6600c11089d9; the full Details appear separately in this conversation.]'
    const payload = { ...serverOwnedRouting, content: 'The authorized answer.', details }
    const argumentRepairDetails = vi.fn(() => ['An earlier tool argument was repaired.'])
    const refused = JSON.parse((await executeCanonicalAgentChatTool({
      input: { tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create', payload,
        runtime: { argumentRepairDetails } as any },
      db: {} as any, parsed: { data: payload },
    }))!)
    expect(refused).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', runtime_retryable: false, planner_retryable: true,
      detected: { field: 'details', core_error_code: 'CHAT_DELIVERY_RECEIPT_NOT_VISIBLE_REPLY' },
      recovery: { strategy: 'answer_original_request', tool_name: 'chat_message_create' } })
    expect(argumentRepairDetails).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    const corrected = { ...payload, details: 'Checked the authorized source.' }
    expect(JSON.parse(await executeCanonicalAgentTool({ tenantId: 'tenant-1', agentId: 'agent-1',
      toolName: 'chat_message_create', payload: corrected }, {} as any)).error_code).toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].raw_intent).toMatchObject({ payload: corrected })
  })

  it('allows legitimate prose quoting legacy delivery markers in content and Details', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({ status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }] } as any)
    const marker = '[Already delivered in message 3d85216a-7773-4c00-a7f8-6600c11089d9; the full Details appear separately in this conversation.]'
    const payload = { ...serverOwnedRouting, content: `The history contained this receipt: ${marker}`,
      details: `The quoted receipt is: ${marker}` }
    expect(JSON.parse(await executeCanonicalAgentTool({ tenantId: 'tenant-1', agentId: 'agent-1',
      toolName: 'chat_message_create', payload }, {} as any)).error_code).toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].raw_intent).toMatchObject({ payload })
  })

  it.each(['Ordinary final prose.', '{"kind":"action","text":"Documented API example"}',
    '{"items":[1,2,3]}', '```json\n{"kind":"skip"}\n```'])('allows ordinary reply content: %s', async content => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const payload = { ...serverOwnedRouting, content }
    await executeCanonicalAgentTool({ tenantId: 'tenant-1', agentId: 'agent-1',
      toolName: 'chat_message_create', payload }, {} as CanonicalAgentExecutorContext['db'])
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].raw_intent).toMatchObject({ payload })
  })

  it('passes prepared audit work only through trusted runtime context, never model arguments', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'executed' }, errors: [],
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    const turnId = '55555555-5555-4555-8555-555555555555'
    const preparation = Promise.resolve({ tenantId: 'tenant-1', agentId: 'agent-1',
      hatId: 'unassigned', turnId, sessionId: SESSION_ID, runId: RUN_ID, injectionHash: 'hash' })
    const payload = { ...serverOwnedRouting, content: 'Prepared audit passthrough.' }
    const result = JSON.parse((await executeCanonicalAgentChatTool({
      input: { tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create', payload, runtime: {
        sessionId: SESSION_ID, runId: RUN_ID, chatTurnId: turnId,
        runLeaseOwner: 'lease-owner', runLeaseGeneration: 1,
        throwIfStopped: vi.fn(async () => {}), preparedAgentJournalMeta: preparation,
      } }, db: {} as CanonicalAgentExecutorContext['db'], parsed: { data: payload },
    }))!)
    expect(result.error_code).toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![1]?.preparedAgentJournalMeta).toBe(preparation)
    expect(execute.mock.calls[0]![1]?.canonicalChatRunCommitAuthority).toMatchObject({ runId: RUN_ID, turnId })
    expect(JSON.stringify(execute.mock.calls[0]![0])).not.toContain('preparedAgentJournalMeta')
    expect(JSON.stringify(payload)).not.toContain('injectionHash')
  })

  it.each([' Reply with surrounding whitespace.\n', '\nReply with a trailing space. '])(
    'matches the write-ahead identity after the canonical writer trims content: %j',
    async (content) => {
      const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
        status: 'success', execution: { status: 'executed' }, errors: [],
        data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
      } as any)
      const payload = { ...serverOwnedRouting, content, details: 'Preserved details.' }
      const writeAheadKey = computeCanonicalCoreEngineIdempotencyKey('chat_message_create', payload)

      const result = JSON.parse(await executeCanonicalAgentTool({
        tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create', payload,
      }, {} as CanonicalAgentExecutorContext['db']))

      expect(result.error_code).toBeUndefined()
      expect(execute).toHaveBeenCalledOnce()
      const command = execute.mock.calls[0]![0]
      expect(command.idempotency_key).toBe(writeAheadKey)
      expect((command.raw_intent as any).payload.content).toBe(content.trim())
      expect((command.raw_intent as any).payload.details).toBe(payload.details)
      expect(computeCanonicalCoreEngineIdempotencyKey('chat_message_create', {
        ...payload, content: content.trim() + ' Changed reply.',
      })).not.toBe(writeAheadKey)
      expect(payload.content).toBe(content)
    }
  )

  it.each([
    ['CHAT_RUN_COMMIT_STEP_MISMATCH', 'CHAT_RUN_COMMIT_STEP_MISMATCH',
      'The reply could not be matched to its exact running durable tool step.'],
    ['CHAT_RUN_COMMIT_STEP_MISMATCH; credential=private-secret', null,
      'The underlying CoreEngine cause is not classified.'],
    ['private unknown driver failure', null, 'The underlying CoreEngine cause is not classified.'],
  ])('projects only an exact known real Error cause: %s', async (message, expectedCode, detail) => {
    const cause = Object.assign(new Error(message), { code: 'PRIVATE_DRIVER_CODE' })
    cause.stack = `Error: ${message}\n    at private-customer-path.ts:42:7`
    vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'failed', execution: { status: 'error' }, data: [],
      errors: [{ code: 'EXECUTION_ERROR', message: cause.message, details: cause }],
    } as any)
    const payload = { ...serverOwnedRouting, content: 'A reply that could not be written.' }
    const result = await executeCanonicalAgentChatTool({
      input: { tenantId: 'tenant-1', agentId: 'agent-1', toolName: 'chat_message_create', payload },
      db: {} as CanonicalAgentExecutorContext['db'], parsed: { data: payload },
    })
    expect(JSON.parse(result!).detected).toMatchObject({
      core_error_class: 'other', core_cause_code: expectedCode, core_cause_detail: detail,
    })
    expect(result).not.toContain('private-secret')
    expect(result).not.toContain('PRIVATE_DRIVER_CODE')
    expect(result).not.toContain('private unknown driver failure')
    expect(result).not.toContain('private-customer-path.ts')
  })

  const dispatchPayload = { ...serverOwnedRouting,
    chat_turn_id: '55555555-5555-4555-8555-555555555555', content: 'Hallo!' }
  const dispatchInput = (throwIfStopped: () => Promise<void> | void) => ({
    tenantId: 'tenant', agentId: 'agent', toolName: 'chat_message_create' as const,
    payload: dispatchPayload,
    runtime: { sessionId: SESSION_ID, runId: RUN_ID, throwIfStopped },
  })

  it('repairs a missing read answer contract through normal model continuation without guessing a default', async () => {
    workspaceReadDispatch.mockClear()
    // Actual swap132 failed leaf keys, with source facts redacted. The model omitted this field.
    const payload = { domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'Test Contact',
      question: 'What is recorded about this contact?', status_message: 'I am checking the recorded information.' }
    const input = { tenantId: 'tenant', agentId: 'agent', toolName: 'workspace_read' as const, payload }
    const omitted = JSON.parse(await executeCanonicalAgentTool(input, {} as CanonicalAgentExecutorContext['db']))
    expect(omitted).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', runtime_retryable: false, planner_retryable: true })
    expect(omitted.message).toContain('answer_contract: received missing; expected')
    for (const choice of ['fact', 'list', 'aggregate', 'relationship', 'verify', 'explain', 'research']) expect(omitted.message).toContain(`"${choice}"`)
    expect(omitted.message).toContain('submit workspace_read again with the original question and selectors')
    expect(omitted.message).not.toContain('(arguments): received object')
    expect(workspaceReadDispatch).not.toHaveBeenCalled()
    expect(payload).not.toHaveProperty('answer_contract')
    const repaired = { ...payload, answer_contract: 'relationship' }
    const result = JSON.parse(await executeCanonicalAgentTool({ ...input, payload: repaired }, {} as CanonicalAgentExecutorContext['db']))
    expect(result.status).toBe('success')
    expect(workspaceReadDispatch).toHaveBeenCalledOnce()
    expect(result.dispatched).toMatchObject({ domain: 'knowledge', answer_contract: 'relationship', question: payload.question, name: payload.name })
    expect(result.dispatched).not.toHaveProperty('status_message')
    expect(workspaceReadDispatch.mock.calls[0]![0].input.payload).toEqual(repaired)
    for (const answer_contract of [{ kind: 'relationship' }, 'object']) {
      const invalid = JSON.parse(await executeCanonicalAgentTool({ ...input, payload: { ...payload, answer_contract } }, {} as CanonicalAgentExecutorContext['db']))
      expect(invalid).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', runtime_retryable: false, planner_retryable: true })
      expect(invalid.message).toContain('answer_contract: received')
      expect(invalid.message).not.toContain('(arguments): received object')
    }
    const unknownField = JSON.parse(await executeCanonicalAgentTool({ ...input, payload: { ...repaired, unsupported: true } }, {} as CanonicalAgentExecutorContext['db']))
    expect(unknownField.message).toContain('unsupported: received boolean; expected a declared field')
    expect(workspaceReadDispatch).toHaveBeenCalledOnce()
  })

  it('dispatches the unchanged canonical reply after email draft and replay with live pre/post fences', async () => {
    const throwIfStopped = vi.fn()
    const execute = vi.spyOn(coreEngine, 'execute').mockImplementation(async () => {
      // Entry and a fresh dispatch fence; the preceding name misses do not poll.
      expect(throwIfStopped).toHaveBeenCalledTimes(2)
      return { status: 'success', execution: { status: 'success' },
        data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }] } as any
    })
    const result = await executeCanonicalAgentTool(dispatchInput(throwIfStopped),
      {} as CanonicalAgentExecutorContext['db'])
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].raw_intent).toMatchObject({ payload: dispatchPayload })
    expect(result).toContain('reply')
    expect(throwIfStopped).toHaveBeenCalledTimes(3)
  })

  it.each(['CHAT_TURN_CANCELLED', 'RUN_LEASE_LOST'])(
    'keeps the immediate pre-effect %s fence before canonical persistence', async reason => {
      const execute = vi.spyOn(coreEngine, 'execute')
      const throwIfStopped = vi.fn(() => {
        if (throwIfStopped.mock.calls.length === 2) {
          throw new CanonicalAgentExecutorRuntimeStoppedError(reason)
        }
      })
      const result = await executeCanonicalAgentTool(dispatchInput(throwIfStopped),
        {} as CanonicalAgentExecutorContext['db'])
      expect(result).toContain(reason)
      expect(execute).not.toHaveBeenCalled()
      expect(throwIfStopped).toHaveBeenCalledTimes(2)
    })

  const workspacePayload = { domain: 'email', read_mode: 'list', topic_terms: ['fictional'],
    answer_contract: 'fact', status_message: 'Reading the fictional test source.' }
  const workspaceInput = (throwIfStopped: () => Promise<void> | void) => ({
    tenantId: 'tenant', agentId: 'agent', toolName: 'workspace_read' as const, payload: workspacePayload,
    runtime: { sessionId: SESSION_ID, runId: RUN_ID, throwIfStopped },
  })

  it('starts the surface probe while entry admission waits, then dispatches only after both pass', async () => {
    let admit!: () => void
    const entry = new Promise<void>(resolve => { admit = resolve })
    const throwIfStopped = vi.fn().mockImplementationOnce(() => entry)
    const surface = vi.spyOn(capabilityTools, 'getCanonicalAgentToolDispatchRefusal').mockResolvedValue(null)
    workspaceReadDispatch.mockClear()
    const result = executeCanonicalAgentTool({ ...workspaceInput(throwIfStopped),
      runtime: { ...workspaceInput(throwIfStopped).runtime, chatTurnId: 'turn' },
    }, {} as CanonicalAgentExecutorContext['db'])
    await Promise.resolve()
    expect(surface).toHaveBeenCalledOnce()
    expect(workspaceReadDispatch).not.toHaveBeenCalled()
    admit()
    expect(JSON.parse(await result).status).toBe('success')
    expect(throwIfStopped).toHaveBeenCalledTimes(3)
  })

  it('refuses a denied surface before dispatch after the entry fence passes', async () => {
    vi.spyOn(capabilityTools, 'getCanonicalAgentToolDispatchRefusal').mockResolvedValue('surface denied')
    workspaceReadDispatch.mockClear()
    const throwIfStopped = vi.fn()
    expect(await executeCanonicalAgentTool({ ...workspaceInput(throwIfStopped),
      runtime: { ...workspaceInput(throwIfStopped).runtime, chatTurnId: 'turn' },
    }, {} as CanonicalAgentExecutorContext['db'])).toBe('surface denied')
    expect(workspaceReadDispatch).not.toHaveBeenCalled()
    expect(throwIfStopped).toHaveBeenCalledOnce()
  })

  it('keeps cancellation first when both concurrent admission probes reject', async () => {
    vi.spyOn(capabilityTools, 'getCanonicalAgentToolDispatchRefusal').mockRejectedValue(new Error('surface unavailable'))
    workspaceReadDispatch.mockClear()
    const stopped = new CanonicalAgentExecutorRuntimeStoppedError('CHAT_TURN_CANCELLED')
    const throwIfStopped = vi.fn().mockRejectedValue(stopped)
    await expect(executeCanonicalAgentTool({ ...workspaceInput(throwIfStopped),
      runtime: { ...workspaceInput(throwIfStopped).runtime, chatTurnId: 'turn' },
    }, {} as CanonicalAgentExecutorContext['db'])).rejects.toBe(stopped)
    expect(workspaceReadDispatch).not.toHaveBeenCalled()
  })

  it('fences a late workspace handler at entry, dispatch and return without polling name misses', async () => {
    const throwIfStopped = vi.fn()
    workspaceReadDispatch.mockImplementationOnce(async ctx => {
      expect(throwIfStopped).toHaveBeenCalledTimes(2)
      return JSON.stringify({ status: 'success', dispatched: ctx.parsed.data })
    })
    const result = JSON.parse(await executeCanonicalAgentTool(workspaceInput(throwIfStopped),
      {} as CanonicalAgentExecutorContext['db']))
    expect(result).toMatchObject({ status: 'success', dispatched: { domain: 'email', answer_contract: 'fact' } })
    expect(throwIfStopped).toHaveBeenCalledTimes(3)
  })

  it.each(['CHAT_TURN_CANCELLED', 'RUN_LEASE_LOST'])(
    'stops workspace %s arriving after entry before the selected handler runs', async reason => {
      workspaceReadDispatch.mockClear()
      let stopped = false
      const throwIfStopped = vi.fn(async () => {
        if (stopped) throw new CanonicalAgentExecutorRuntimeStoppedError(reason)
        // The entry read passed; cancellation/lease loss arrives before dispatch.
        await Promise.resolve()
        stopped = true
      })
      const result = await executeCanonicalAgentTool(workspaceInput(throwIfStopped),
        {} as CanonicalAgentExecutorContext['db'])
      expect(result).toContain(reason)
      expect(workspaceReadDispatch).not.toHaveBeenCalled()
      expect(throwIfStopped).toHaveBeenCalledTimes(2)
    })

  it.each(['CHAT_TURN_CANCELLED', 'RUN_LEASE_LOST'])(
    'withholds the workspace result when %s arrives during the actual handler', async reason => {
      let stopped = false
      const throwIfStopped = vi.fn(() => {
        if (stopped) throw new CanonicalAgentExecutorRuntimeStoppedError(reason)
      })
      workspaceReadDispatch.mockImplementationOnce(async () => {
        stopped = true
        return JSON.stringify({ status: 'success', should_not_escape: true })
      })
      const result = await executeCanonicalAgentTool(workspaceInput(throwIfStopped),
        {} as CanonicalAgentExecutorContext['db'])
      expect(result).toContain(reason)
      expect(result).not.toContain('should_not_escape')
      expect(throwIfStopped).toHaveBeenCalledTimes(3)
    })

  it('intercepts an actual Chat tool replay before any real persistence or network effect', async () => {
    const execute = vi.spyOn(coreEngine, 'execute')
    const throwIfStopped = vi.fn()
    const fixtureReplay = createCanonicalAgentFixtureReplayContext({
      schema: 'sara.canonical-agent.fixture-replay.v1', fixture_key: 'chat-reply',
      fixture_version: '1', fixture_hash: 'a'.repeat(64), deterministic_input_hash: 'b'.repeat(64),
      tool_name: 'chat_message_create', network_access: 'forbidden', persistence: 'forbidden',
      observation: { terminal_state: 'completed', selected: { capability_id: null,
        capability_version: null, provider: null, adapter_id: null, adapter_version: null },
        semantic_result_keys: ['fixture-only'], coverage: { status: 'complete_for_request', limitations: [] },
        policy: { decision: 'fixture_replay', mutation_allowed: false }, error: null,
        checks: { persistence_forbidden: true, network_forbidden: true }, provider_call_count: 0 },
    })
    const result = JSON.parse(await executeCanonicalAgentTool({ ...dispatchInput(throwIfStopped), fixtureReplay },
      {} as CanonicalAgentExecutorContext['db']))
    expect(result).toMatchObject({ schema: 'sara.canonical-agent.fixture-replay-result.v1',
      tool_name: 'chat_message_create', observation: fixtureReplay.observation })
    expect(execute).not.toHaveBeenCalled()
    expect(throwIfStopped).toHaveBeenCalledTimes(3)
  })

  it('passes general typed choices through the same canonical reply writer', async () => {
    const choices = [{ label: 'Google', value: 'Bitte Google verwenden.' }]
    const payload = { ...serverOwnedRouting, chat_turn_id: '55555555-5555-4555-8555-555555555555',
      content: 'Welches Konto?', response_choices: choices }
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success',
      execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as any)
    await executeCanonicalAgentChatTool({
      input: { tenantId: 'tenant', agentId: 'agent', toolName: 'chat_message_create', payload },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        raw_intent: expect.objectContaining({
          payload: expect.objectContaining({
            content: 'Welches Konto?',
            response_choices: choices,
          }),
        }),
      }),
      expect.anything()
    )
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('refuses only automatic response_choices and delivers the same reply on its same-run plain retry', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'automatic-reply' } }],
    } as any)
    const payload = { ...serverOwnedRouting, chat_turn_id: null,
      content: 'Deine Präsentation wurde erstellt.',
      response_choices: [{ label: 'Mehr Details', value: 'internal-choice-token' },
        { label: 'Vorlage ändern', value: 'another-internal-choice-token' }] }
    const input = { tenantId: 'tenant', agentId: 'agent', toolName: 'chat_message_create' as const, payload }
    const refused = JSON.parse((await executeCanonicalAgentChatTool({ input,
      db: {} as CanonicalAgentExecutorContext['db'], parsed: { data: payload } }))!)
    expect(execute).not.toHaveBeenCalled()
    expect(refused).toMatchObject({ planner_retryable: true, runtime_retryable: false,
      detected: { field: 'response_choices', reply_preserved: true },
      recovery: { tool_name: 'chat_message_create', strategy: 'retry_same_reply_with_plain_text_options' } })
    const retry = { ...serverOwnedRouting, chat_turn_id: null, ...refused.recovery.example }
    expect(retry.content).toBe('Deine Präsentation wurde erstellt.\n\n1. Mehr Details\n2. Vorlage ändern')
    expect(retry).not.toHaveProperty('response_choices')
    await executeCanonicalAgentChatTool({ input: { ...input, payload: retry },
      db: {} as CanonicalAgentExecutorContext['db'], parsed: { data: retry } })
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].raw_intent).toMatchObject({ payload: {
      content: retry.content, chat_turn_id: null, agent_session_run_id: RUN_ID } })
  })

  const JOB_ID = '77777777-7777-4777-8777-777777777777'
  const terminalFacts = buildPresentationCompletionFacts({ job_id: JOB_ID, status: 'done',
    actual_content_slide_count: 3, title_slide_count: 1, actual_slide_count: 4,
    requested_content_slide_count: 3, condensed_content: [], incomplete: [], warnings: [],
    artifact: { title: 'Deck' }, outputs_requested: ['pdf', 'pptx'], render: { state: 'ready' } })
  const french = 'Demandé: 3; Contenu: 3; Couverture: 1; Total: 4. PDF créé; PPTX créé.'
  const annotated = (): PresentationFactMentions[] => [{ job_id: JOB_ID, counts: {
    requested_content: { label: 'Demandé', span: 'Demandé: 3' }, content: { label: 'Contenu', span: 'Contenu: 3' },
    cover: { label: 'Couverture', span: 'Couverture: 1' }, total: { label: 'Total', span: 'Total: 4' } }, disclosures: [],
    outputs: [{ format: 'pdf', state: 'ready', state_word: 'créé', span: 'PDF créé' },
      { format: 'pptx', state: 'ready', state_word: 'créé', span: 'PPTX créé' }], claims: [] }]
  const success = () => vi.spyOn(coreEngine, 'execute').mockResolvedValue({ status: 'success',
    execution: { status: 'success' }, data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }] } as any)
  const contextFor = (payload: Record<string, unknown>): CanonicalAgentExecutorContext => ({
    input: { tenantId: 'tenant', agentId: 'agent', toolName: 'chat_message_create', payload },
    db: {} as CanonicalAgentExecutorContext['db'], parsed: { data: payload },
  })

  it('refuses an unsupported requested count after the one correction without persisting or inventing prose', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({
      facts: [{ ...terminalFacts, counts: { ...terminalFacts.counts, requested_content: null } }],
      correctionUsed: true, plainOptionLabels: null })
    // The separately owned BOX9 count verifier supplies this typed issue; this test owns the
    // exhausted writer's refusal path, including the CoreEngine persistence boundary.
    vi.spyOn(completionCounts, 'checkPresentationCompletionCounts').mockReturnValue({ issues: [
      { job_id: JOB_ID, kind: 'requested_content', expected: null, label: 'Demandé', reason: 'absent_request' },
    ] } as any)
    const execute = success()
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french,
      presentation_fact_mentions: annotated(), reasoning_content: 'Raisonnement conservé.' }
    const refused = JSON.parse((await executeCanonicalAgentChatTool(contextFor(payload)))!)
    expect(execute).not.toHaveBeenCalled()
    expect(refused.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(refused.detected.field).toBe('presentation_fact_mentions')
    expect(refused.detected.authoritative_facts[0].counts.requested_content).toBeNull()
    expect(refused.recovery).not.toHaveProperty('example')
  })

  it('verifies a French model reply and preserves its prose, reasoning and sources exactly', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: false, plainOptionLabels: null })
    const execute = success()
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french,
      presentation_fact_mentions: annotated(), reasoning_content: 'Raisonnement du modèle.',
      sources: [{ title: 'Source vérifiée' }], used_snippets: ['Citation originale'] }
    await executeCanonicalAgentChatTool(contextFor(payload))
    expect((execute.mock.calls[0]![0].raw_intent as any).payload).toMatchObject({ content: french,
      reasoning_content: payload.reasoning_content, sources: payload.sources, used_snippets: payload.used_snippets })
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).not.toContain('Measured:')
  })

  it('combines fact mismatches and unsupported choices in one existing pre-dispatch correction', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: false, plainOptionLabels: null })
    const execute = success()
    const wrong = annotated(); wrong[0]!.counts.content!.span = 'Contenu: 999'
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french.replace('Contenu: 3', 'Contenu: 999'),
      presentation_fact_mentions: wrong, response_choices: [{ label: 'Plus de détails', value: 'internal-choice-id' }],
      reasoning_content: 'Raisonnement original.', sources: [{ title: 'Source' }] }
    const refused = JSON.parse((await executeCanonicalAgentChatTool(contextFor(payload)))!)
    expect(execute).not.toHaveBeenCalled()
    expect(refused).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', planner_retryable: true,
      runtime_retryable: false, detected: { field: 'response_choices', reply_preserved: true },
      recovery: { strategy: 'rewrite_reply_with_verified_presentation_facts' } })
    expect(refused.detected.presentation_fact_mismatches.join(' ')).toContain('content=3')
    expect(refused.detected.authoritative_facts[0].counts.total).toBe(4)
    expect(refused.recovery.example.content).toContain(payload.content)
    expect(refused.recovery.example.content).toContain('Plus de détails')
    expect(refused.recovery.example.content).not.toContain('internal-choice-id')
    expect(refused.recovery.example.reasoning_content).toBe(payload.reasoning_content)
    expect(refused.recovery.example.sources).toEqual(payload.sources)
  })

  it('delivers the corrected model reply after the shared budget without adding measured data', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: true, plainOptionLabels: null })
    const execute = success()
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french,
      presentation_fact_mentions: annotated(), reasoning_content: 'Réponse corrigée.', sources: [{ title: 'Source' }] }
    const result = JSON.parse((await executeCanonicalAgentChatTool(contextFor(payload)))!)
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(french)
    expect(result.presentation_fact_verification.status).toBe('verified')
  })

  it('keeps an incorrect corrected MODEL reply and fields, attaching only its affected own-language count', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: true, plainOptionLabels: '1. Plus de détails' })
    const execute = success()
    const wrong = annotated(); wrong[0]!.counts.content!.span = 'Contenu: 999'
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french.replace('Contenu: 3', 'Contenu: 999'),
      presentation_fact_mentions: wrong, reasoning_content: 'Raisonnement conservé.',
      sources: [{ title: 'Source originale' }], used_snippets: ['Citation'] }
    const result = JSON.parse((await executeCanonicalAgentChatTool(contextFor(payload)))!)
    const written = (execute.mock.calls[0]![0].raw_intent as any).payload
    expect(written.content.startsWith(payload.content)).toBe(true)
    expect(written.content).toContain('1. Plus de détails')
    expect(written.content.split('\n\n').at(-1)).toBe('Contenu=3')
    expect(written.content).not.toMatch(/Measured:|recorded=|full_source_preservation=/u)
    expect(written.reasoning_content).toBe(payload.reasoning_content)
    expect(written.sources).toEqual(payload.sources)
    expect(written.used_snippets).toEqual(payload.used_snippets)
    expect(result.presentation_fact_verification.status).toBe('measured_line_attached')
    expect(execute).toHaveBeenCalledOnce()
  })

  it('shares an earlier choice refusal budget without dumping omitted disclosure annotations', async () => {
    const limited = buildPresentationCompletionFacts({ job_id: JOB_ID, status: 'partial',
      actual_content_slide_count: 3, title_slide_count: 1, actual_slide_count: 4,
      requested_content_slide_count: 3, condensed_content: ['Capacity detail'],
      incomplete: [{ code: 'PRESENTATION_FIELD_SHORTENED', message: 'Slide 2 body excerpt.' },
        { code: 'FACTS_NOT_IN_PRESENTATION', message: 'Six interviewees unverified.' }],
      warnings: [], artifact: { title: 'Deck' }, outputs_requested: ['pdf', 'pptx'], render: { state: 'ready' } })
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [limited],
      correctionUsed: true, plainOptionLabels: '1. Plus de détails' })
    const execute = success()
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french,
      presentation_fact_mentions: annotated(), reasoning_content: 'Raisonnement original.', sources: [{ title: 'Source' }] }
    await executeCanonicalAgentChatTool(contextFor(payload))
    const written = (execute.mock.calls[0]![0].raw_intent as any).payload
    expect(written.content.startsWith(french)).toBe(true)
    expect(written.content).toBe(french + '\n\n1. Plus de détails')
    expect(written.content).not.toMatch(/recorded=|PRESENTATION_FIELD_SHORTENED|FACTS_NOT_IN_PRESENTATION/u)
    expect(written.reasoning_content).toBe(payload.reasoning_content)
    expect(written.sources).toEqual(payload.sources)
    expect(execute).toHaveBeenCalledOnce()
  })

  it('delivers an exhausted-budget reply even when its annotation shape is malformed', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: true, plainOptionLabels: null })
    const execute = success()
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french,
      presentation_fact_mentions: { malformed: 'annotation' }, reasoning_content: 'Raisonnement conservé.',
      sources: [{ title: 'Source originale' }] }
    const result = JSON.parse((await executeCanonicalAgentChatTool(contextFor(payload)))!)
    const written = (execute.mock.calls[0]![0].raw_intent as any).payload
    expect(written.content.startsWith(french)).toBe(true)
    expect(written.content).not.toContain('Measured:')
    expect(written.reasoning_content).toBe(payload.reasoning_content)
    expect(written.sources).toEqual(payload.sources)
    expect(result.presentation_fact_verification.status).toBe('counts_unverified')
    expect(written.content).toBe(french)
    expect(result.presentation_fact_verification.unverified_counts).toHaveLength(4)
    expect(execute).toHaveBeenCalledOnce()
  })

  it('removes exact internal IDs after exhausted correction while retaining source names and model fields', async () => {
    const guarded = { ...terminalFacts, id_labels: { issued_ids: ['N9', 'D4'], source_literal_ids: ['D4'], complete: true } }
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [guarded],
      correctionUsed: true, plainOptionLabels: null })
    const execute = success()
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french + ' Action (N9). Produit D4.',
      presentation_fact_mentions: annotated(), reasoning_content: 'Raisonnement conservé.', sources: [{ title: 'Source' }] }
    await executeCanonicalAgentChatTool(contextFor(payload))
    const written = (execute.mock.calls[0]![0].raw_intent as any).payload
    expect(written.content).not.toContain('(N9)')
    expect(written.content).toContain(french)
    expect(written.content).toContain('Produit D4.')
    expect(written.content).not.toContain('Measured:')
    expect(written.reasoning_content).toBe(payload.reasoning_content)
    expect(written.sources).toEqual(payload.sources)
  })

  it('keeps inline recovered choice labels without appending duplicates', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: true, plainOptionLabels: '1. Plus de détails\n2. Autre modèle' })
    const execute = success()
    const content = french + ' Choisissez: 1. Plus de détails 2. Autre modèle'
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content, presentation_fact_mentions: annotated() }
    await executeCanonicalAgentChatTool(contextFor(payload))
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(content)
  })

  it('attaches only the granted symbol equation after a no-count reply exhausts correction', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: true, plainOptionLabels: null })
    const execute = success()
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: 'Créée.',
      reasoning_content: 'Raisonnement conservé.', sources: [{ title: 'Source' }] }
    await executeCanonicalAgentChatTool(contextFor(payload))
    expect((execute.mock.calls[0]![0].raw_intent as any).payload).toMatchObject({ content: 'Créée.\n\n3+1=4',
      reasoning_content: payload.reasoning_content, sources: payload.sources })
  })

  it('does not spend correction for malformed annotations on a reply with correct marked counts', async () => {
    vi.spyOn(completionWriter, 'loadPresentationCompletionReply').mockResolvedValue({ facts: [terminalFacts],
      correctionUsed: false, plainOptionLabels: null })
    const execute = success()
    const annotations = annotated(); annotations[0]!.claims = 'malformed' as never
    const payload = { ...serverOwnedRouting, chat_turn_id: null, content: french, presentation_fact_mentions: annotations }
    const result = JSON.parse((await executeCanonicalAgentChatTool(contextFor(payload)))!)
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(french)
    expect(result.presentation_fact_verification.status).toBe('verified')
  })

  it('persists a helpful final reply with explicit null reasoning after a provider failure', async () => {
    const execute = vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      action_log_id: 'action-log-1',
      status: 'success',
      execution: { status: 'success' },
      errors: [],
      data: [
        {
          type: 'chat.message.create.result',
          message: { id: 'message-1', role: 'assistant' },
        },
      ],
    } as any)
    const payload = {
      ...serverOwnedRouting,
      content:
        'The provider was unavailable, but I can still confirm the durable result already stored.',
      reasoning_content: null,
      reply_to_user_message_ids: ['22222222-2222-4222-8222-222222222222'],
    }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    expect(result).not.toBeNull()
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        raw_intent: expect.objectContaining({
          intent: 'chat.message.create',
          payload: expect.objectContaining({
            content: payload.content,
            reasoning_content: null,
          }),
        }),
      }),
      expect.objectContaining({ authenticatedTenantId: 'tenant-1' })
    )
  })

  it('reports how long the reply write took on the step result', async () => {
    vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      action_log_id: 'action-log-2',
      status: 'success',
      execution: { status: 'success' },
      errors: [],
      data: [
        {
          type: 'chat.message.create.result',
          message: { id: 'message-2', role: 'assistant' },
        },
      ],
    } as any)
    const payload = {
      ...serverOwnedRouting,
      content: 'A reply whose persistence cost is recorded rather than folded into the turn.',
    }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    const parsed = JSON.parse(result!) as { engine_ms?: unknown }
    expect(typeof parsed.engine_ms).toBe('number')
    expect(parsed.engine_ms as number).toBeGreaterThanOrEqual(0)
  })

  it('reports the same duration when the reply write fails', async () => {
    vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      action_log_id: 'action-log-3',
      trace_id: TRACE_ID,
      status: 'error',
      execution: { status: 'error' },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: 'private raw cause text',
          details: {
            name: 'TransformError',
            message: 'private raw cause text',
            stack: 'private-stack-content.ts:1:1',
          },
        },
      ],
      data: [],
    } as any)
    const payload = {
      ...serverOwnedRouting,
      content: 'A reply that never became visible.',
    }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    const serialized = result!
    const parsed = JSON.parse(serialized) as {
      action_log_id?: string
      detected?: Record<string, unknown>
    }

    // Keep the real journal correlation and safe typed diagnosis on the failed step, but never
    // forward the underlying error message or stack through the canonical tool result.
    expect(parsed.action_log_id).toBe('action-log-3')
    expect(parsed.detected).toMatchObject({
      action_log_id: 'action-log-3',
      core_error_code: 'EXECUTION_ERROR',
      core_failure_kind: 'COREENGINE_EXECUTION_FAILED',
      core_error_class: 'TransformError',
      core_cause_code: null,
      core_trace_id: TRACE_ID,
    })
    expect(parsed.detected?.engine_ms).toEqual(expect.any(Number))
    expect(serialized).not.toContain('private raw cause text')
    expect(serialized).not.toContain('private-stack-content.ts')
  })

  it('projects a fixed cause code for the known stopped esbuild service error', async () => {
    vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      action_log_id: 'action-log-stopped',
      status: 'error',
      execution: { status: 'error' },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: 'The service is no longer running',
          details: { name: 'TransformError' },
        },
      ],
      data: [],
    } as any)
    const payload = { ...serverOwnedRouting, content: 'A reply that could not be written.' }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    expect(JSON.parse(result!).detected?.core_cause_code).toBe('ESBUILD_SERVICE_STOPPED')
    expect(result).not.toContain('The service is no longer running')
  })

  it('keeps an unknown TransformError cause unclassified', async () => {
    vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'error',
      execution: { status: 'error' },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: 'A different transform failure',
          details: { name: 'TransformError' },
        },
      ],
      data: [],
    } as any)
    const payload = { ...serverOwnedRouting, content: 'A reply that could not be written.' }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    expect(JSON.parse(result!).detected?.core_cause_code).toBeNull()
    expect(result).not.toContain('A different transform failure')
  })

  it('does not classify or emit a stopped-service message with an untrusted suffix', async () => {
    const secretSuffix = '; credential=must-not-appear'
    vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      status: 'error',
      execution: { status: 'error' },
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: `The service is no longer running${secretSuffix}`,
          details: { name: 'TransformError' },
        },
      ],
      data: [],
    } as any)
    const payload = { ...serverOwnedRouting, content: 'A reply that could not be written.' }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    expect(JSON.parse(result!).detected?.core_cause_code).toBeNull()
    expect(result).not.toContain(secretSuffix)
  })

  it('does not expose an untrusted CoreEngine error class name', async () => {
    vi.spyOn(coreEngine, 'execute').mockResolvedValue({
      action_log_id: 'action-log-4',
      status: 'error',
      execution: { status: 'error' },
      errors: [{ code: 'EXECUTION_ERROR', details: { name: 'CustomerSecretPathError' } }],
      data: [],
    } as any)
    const payload = { ...serverOwnedRouting, content: 'A reply that failed.' }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    const serialized = result!
    const parsed = JSON.parse(serialized) as { detected?: Record<string, unknown> }
    expect(parsed.detected?.core_error_class).toBe('other')
    expect(serialized).not.toContain('CustomerSecretPathError')
  })

  /**
   * The post-enrichment parse. `chat_message_create` is the one tool whose payload is widened by
   * server-owned injection after the model call, so the write site parses the execution shape
   * rather than casting it. A payload missing the attribution enrichment always supplies means
   * something upstream skipped injection -- that must fail before CoreEngine writes anything, not
   * produce a visible reply the thread cannot be routed back to.
   */
  it('refuses to write a reply whose server-owned attribution is missing', async () => {
    const execute = vi.spyOn(coreEngine, 'execute')
    const payload = { thread_id: THREAD_ID, content: 'An unattributed reply.' }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    expect(execute).not.toHaveBeenCalled()
    expect(result).toContain('SCHEMA_VALIDATION_FAILED')
  })

  it('refuses a payload carrying a field the execution shape does not own', async () => {
    const execute = vi.spyOn(coreEngine, 'execute')
    const payload = { ...serverOwnedRouting, content: 'A reply.', invented_field: 'nope' }

    const result = await executeCanonicalAgentChatTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        toolName: 'chat_message_create',
        payload,
      },
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    expect(execute).not.toHaveBeenCalled()
    expect(result).toContain('SCHEMA_VALIDATION_FAILED')
  })
})


it('rejects memory_commit as not_offered before any main-run handler or database access', async () => {
  const selectFrom = vi.fn(() => { throw new Error('unexpected database access') })
  const execute = vi.spyOn(coreEngine, 'execute')
  const before = execute.mock.calls.length
  const result = JSON.parse(await executeCanonicalAgentTool({ tenantId: 'tenant-1', agentId: 'agent-1',
    toolName: 'memory_commit', payload: { entries: [] },
    runtime: { chatTurnId: 'turn-1', chatThreadId: 'thread-1', runId: 'run-1', sessionId: 'session-1' },
  }, { selectFrom } as any))
  expect(result).toMatchObject({ outcome: 'rejected', reason: 'not_offered', error_code: 'POLICY_DENIED' })
  expect(selectFrom).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledTimes(before)
})


it.each(['knowledge_remember', 'knowledge_correct'] as const)('checks the pinned Chat surface before dispatching %s', async toolName => {
  const db = {} as any
  const surface = vi.spyOn(capabilityTools, 'getCanonicalAgentToolDispatchRefusal').mockResolvedValue('ordinary admission')
  try {
    const input = { tenantId: 'server-tenant', agentId: 'agent', toolName,
      payload: { tenant_id: 'untrusted-other-tenant' },
      runtime: { chatTurnId: 'turn', chatThreadId: 'thread', runId: 'run', sessionId: 'session' },
    }
    expect(await executeCanonicalAgentTool(input, db)).toBe('ordinary admission')
    expect(surface).toHaveBeenCalledTimes(1)
    expect(surface).toHaveBeenCalledWith({ db, input })
  } finally {
    surface.mockRestore()
  }
})
