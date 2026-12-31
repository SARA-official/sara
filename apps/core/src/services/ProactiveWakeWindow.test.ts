import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
const ports = vi.hoisted(() => ({ snapshot: vi.fn() }))
vi.mock('./ProactiveDelta', () => ({ snapshotProactiveSourceDisclosure: ports.snapshot }))
vi.mock('../ai-employees/canonical/runtime/readWorkingSummary', () => ({ readSummaryHash: (value: unknown) => JSON.stringify(value) }))
// Run the exact production pure marker/parser/renderer functions without loading the unrelated
// worker/provider import graph; source IO remains doubled at its explicit snapshot boundary.
vi.mock('../ai-employees/canonical/runtime/SessionWakeInbox', async () => {
  const { readFileSync } = await import('node:fs')
  const { pinnedProactiveWakeText } = await import('./ProactiveWakeText')
  const source = readFileSync(new URL('../ai-employees/canonical/runtime/SessionWakeInbox.ts', import.meta.url), 'utf8')
  const syntax = ts.createSourceFile('SessionWakeInbox.ts', source, ts.ScriptTarget.Latest, true)
  const names = new Set(['isRecord', 'hasExactKeys', 'markerFromPayload', 'preRunClaimFenceFromPayload',
    'domainPayload', 'parseWakeCause', 'sessionWakeCausesFromRows', 'buildSessionWakeCauseTranscript',
    'SESSION_WAKE_CAUSE_SCHEMA', 'SESSION_WAKE_CAUSE_PAYLOAD_KEY', 'SESSION_WAKE_CAUSE_APPLICATION_KEY',
    'SESSION_WAKE_CAUSE_SUPERSESSION_KEY', 'SESSION_WAKE_CAUSE_PRE_RUN_FENCE_KEY',
    'SESSION_WAKE_CAUSE_PRE_RUN_FENCE_SCHEMA', 'WAKE_REASON_PATTERN'])
  const declarations = syntax.statements.filter(node => (ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text)) ||
    (ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => names.has(declaration.name.getText(syntax)))))
  expect(declarations).toHaveLength(names.size)
  const javascript = ts.transpileModule(declarations.map(node => node.getText(syntax)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  return new Function('exports', 'pinnedProactiveWakeText', `${javascript}; return exports`)({}, pinnedProactiveWakeText)
})
import { createProactiveDisclosureCheck, proactiveWakeDisclosure, projectProactiveRuntimeInstructions, revalidateProactiveInstructions } from './ProactivePolicy'
import { formatProactiveWakeText, parseProactiveWakeHistory } from './ProactiveWakeText'
const stamp = (ref: string) => ({ source_ref: ref, source_revision: 'current' })
function fixture(count: number, currentCauseId?: string) {
  const events = Array.from({ length: count }, (_, index) => {
    // Three successive wakes observe the same 31 sources, older groups have changed sources.
    const refs = Array.from({ length: 31 }, (_, ref) => `atomic_unit:group-${Math.floor(index / 3)}-ref-${ref}`)
    const details = { local_time: '3 November', time_zone: 'UTC', deltas: [{ source: 'knowledge', status: 'partial', count: 31 }],
      information: { mail: [], tasks: [], chats: [], knowledge: refs.map(ref => ({ source_ref: ref, source_refs: [ref], observed_at: '2026-11-03T00:00:00Z',
        subject: `PRIVATE ${ref}`, change: 'recorded', content: `PRIVATE FACT ${ref}` })) },
      recent_actions: refs.slice(0, 10).map(ref => ({ at: '2026-11-03T00:00:00Z', tool: 'task_create', outcome: 'executed',
        object: { ref, title: `PRIVATE ACTION ${ref}` } })),
      source_proofs: refs.map(ref => ({ ref, snapshot: stamp(ref) })),
      recent_action_source_proofs: refs.slice(0, 10).map(ref => ({ ref, snapshot: stamp(ref) })) }
    return { id: `cause-${index}`, event_type: 'proactive.wakeup', created_at: new Date(index * 1000), event_payload: {
      ...details, message_id: `message-${index}`, proactive_format_version: 3,
      proactive_instruction_text: formatProactiveWakeText(details), session_wake_cause: {
        schema: 'sara.session-wake-cause.v1', cause_id: `cause-${index}`, tenant_id: 'tenant', session_id: 'session',
        source_run_id: null, reason: 'proactive.wakeup', available_at: new Date(index * 1000).toISOString(),
      } } }
  })
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "user_settings"')) return { rows: [{ user_id: 'owner', value: { session_id: 'session', agent_id: 'agent', thread_id: 'thread' } }] }
    if (query.sql.includes('from "agent_session" as "session"')) return { rows: [{ id: 'session', agent_loop_version: 'version' }] }
    if (query.sql.includes('from "agent_session_pending_event" as "wake"')) return { rows: events.filter((event, index) => index >= count - 3 || event.id === currentCauseId) }
    if (query.sql.includes('from "agent_session_pending_event" as "cause"')) return { rows: events.filter(event => query.parameters.includes(event.event_payload.message_id)) }
    if (query.sql.includes('from "agent_session_pending_event"')) return { rows: events }
    if (query.sql.includes('from "chat_messages"')) return { rows: events.filter(event => query.parameters.includes(event.event_payload.message_id)).map(event => ({ role: 'system', content: event.event_payload.proactive_instruction_text })) }
    return { rows: [] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const entries = events.map(event => ({ sourceIdentity: `chat_message:${event.event_payload.message_id}`, content: event.event_payload.proactive_instruction_text }))
  return { db, events, queries, entries }
}
const reads = () => ports.snapshot.mock.calls.reduce((n, call) => n + call[2].length, 0)
// Exercise the production context seams without importing its unrelated readiness/provider graph.
async function contextSection(begin: string, end: string, suffix: string, args: Record<string, unknown>) {
  const source = readFileSync(new URL('../ai-employees/canonical/sources/chat/context.ts', import.meta.url), 'utf8')
  const start = source.indexOf(begin), finish = source.indexOf(end, start)
  expect(start).toBeGreaterThan(0)
  expect(finish).toBeGreaterThan(start)
  const javascript = ts.transpileModule(`async function run() { let checkpoint; ${source.slice(start, finish)}; ${suffix} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return new Function(...Object.keys(args), `${javascript}; return run()`)(...Object.values(args))
}
beforeEach(() => { vi.clearAllMocks(); ports.snapshot.mockImplementation(async (_db, _scope, refs: string[]) => new Map(refs.map(ref => [ref, stamp(ref)]))) })
describe('9.15 historical wake source reads', () => {
  it('restores complete wake history only from the authorized reusable B checkpoint, without duplicate carriers', async () => {
    const reference = { type: 'proactive_wake_reference', wake_id: 'wake', at: '2026-11-04T10:00:00Z',
      outcome: 'completed', message_ref: 'chat_message:message', run_ref: 'agent_session_run:run', instruction_authority: false }
    const history = JSON.stringify({ type: 'proactive_wake_history', instruction_authority: false,
      wakes: [reference], originals: 'Original wakes remain available in their runs.' })
    const block = { id: 'summary', content: 'UNCHANGED_ATOMIC_SUMMARY', metadata: { proactive_wake_history: history } }
    const run = (proactiveSnapshot: unknown, reusableCompactionBlock: unknown, messages: Array<{ role: string; content: string }> = []) =>
      contextSection('  const storedProactiveWakeHistory =', '  // Preferences, working hints and search defaults',
        'return { transcript, proactiveWakeHistory }', { proactiveSnapshot, reusableCompactionBlock,
          transcript: { messages, sources: [] }, parseProactiveWakeHistory,
          asCapabilityRecord: (value: unknown) => value && typeof value === 'object' ? value : {} })
    const restored = await run({}, block)
    expect(restored.proactiveWakeHistory).toBe(history)
    expect(restored.transcript.messages).toEqual([{ role: 'system', content: `[System Summary of Prior Evidence]\n${history}` }])
    expect(restored.transcript.sources).toEqual([{ message_index: 0, source_identity: 'context_block:summary',
      origin: 'persisted_compaction_summary', provenance: 'runtime_summary' }])
    expect((await run({}, block, restored.transcript.messages)).transcript.messages).toHaveLength(1)
    expect((await run(null, block)).proactiveWakeHistory).toBeNull()
    expect((await run({}, null)).transcript.messages).toEqual([])
    const malformed = JSON.stringify({ type: 'proactive_wake_history', instruction_authority: false, wakes: [reference, {}] })
    expect(parseProactiveWakeHistory(malformed)).toBeNull()
    await expect(run({}, { ...block, metadata: { proactive_wake_history: malformed } })).rejects.toThrow('PROACTIVE_WAKE_HISTORY_INVALID')
    expect(block.content).toBe('UNCHANGED_ATOMIC_SUMMARY')
  })
  it('counts twelve carriers with 31 delta refs and 10 overlapping action proofs before optimization', async () => {
    const f = fixture(12), check = createProactiveDisclosureCheck(), perCarrier: number[] = []
    for (const event of f.events) {
      const before = reads()
      await proactiveWakeDisclosure(f.db, 'tenant', 'thread', 'owner', event.event_payload.message_id, event.id, (db, scope, refs) => check(db, scope, refs))
      perCarrier.push(reads() - before)
    }
    expect(perCarrier).toEqual([31, 0, 0, 31, 0, 0, 31, 0, 0, 31, 0, 0])
    expect(reads()).toBe(124)
    expect(f.queries.every(query => /^select/i.test(query.sql))).toBe(true)
    console.info('9.15 baseline caller counts', JSON.stringify({ carriers: 12, refsPerCarrier: 31, actionRefsPerCarrier: 10, perCarrier, totalSourceSnapshots: reads() }))
  })
  it('limits stored carrier revalidation and fresh projection to the newest three carriers', async () => {
    const f = fixture(12)
    const stored = { messages: f.entries.map(entry => ({ role: 'system', content: entry.content })),
      message_metadata: f.entries.map(entry => ({ provenance: 'runtime_instruction', source_identity: entry.sourceIdentity })) }
    await revalidateProactiveInstructions(f.db, { tenantId: 'tenant', threadId: 'thread', userId: 'owner', stored, disclosureCheck: createProactiveDisclosureCheck() })
    console.info('9.15 revalidate source snapshots', reads())
    expect(reads()).toBe(31)
    ports.snapshot.mockClear()
    await projectProactiveRuntimeInstructions({ tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread', requestedByUserId: 'owner', phase: 'revalidate', entries: f.entries }, f.db)
    console.info('9.15 project source snapshots', reads())
    expect(reads()).toBe(31)
  })
  it('prepares sixty historical carriers with only 31 fresh source reads and withholds old facts/actions', async () => {
    const f = fixture(60), started = performance.now(), check = createProactiveDisclosureCheck()
    for (const [index, event] of f.events.entries()) {
      const disclosure = await proactiveWakeDisclosure(f.db, 'tenant', 'thread', 'owner', event.event_payload.message_id, event.id, check)
      expect(disclosure?.withheld).toBe(index < 57)
      if (index < 57) {
        expect(disclosure?.text).not.toContain('PRIVATE FACT')
        expect(disclosure?.text).not.toContain('PRIVATE ACTION')
        expect(disclosure?.text).toContain('withheld')
      } else expect(disclosure?.text).toBe(event.event_payload.proactive_instruction_text)
    }
    expect(reads()).toBe(31)
    expect(f.queries.filter(query => query.sql.includes('from "agent_session_pending_event" as "wake"'))).toHaveLength(1)
    console.info('9.15 sixty carrier local fixture', JSON.stringify({ sourceSnapshots: reads(), preparationMs: performance.now() - started, mockedSourceIO: true }))
    expect(performance.now() - started).toBeLessThan(20_000)
  })
  it('performs only 31 total source reads across initial context, append, reload and final provider preparation', async () => {
    const { buildSessionWakeCauseTranscript, sessionWakeCausesFromRows } = await import('../ai-employees/canonical/runtime/SessionWakeInbox')
    const f = fixture(60)
    const input = { tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread', requestedByUserId: 'owner' }
    const apply = (entries: typeof f.entries, projections: ReadonlyMap<string, string>) =>
      entries.map(entry => ({ ...entry, content: projections.get(entry.sourceIdentity) ?? entry.content }))
    const fullInput = (entries: typeof f.entries) => ({ system: 'Stable B prefix', tools: [{ name: 'chat_message_create' }],
      messages: entries.map(entry => ({ role: 'system', content: entry.content })),
      sourceMetadata: entries.map(entry => ({ provenance: 'runtime_instruction', source_identity: entry.sourceIdentity })) })
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const baseline = apply(f.entries, await projectProactiveRuntimeInstructions({ ...input, phase: 'revalidate', entries: f.entries }, f.db))
    expect(reads()).toBe(31)
    ports.snapshot.mockClear()
    const started = performance.now()
    const prepareContext = async () => {
      const check = createProactiveDisclosureCheck({ deferSourceDisclosure: true })
      const projected: typeof f.entries = []
      // Match the production context's sequential carrier loop, including its one assembly checker.
      for (const [index, event] of f.events.entries()) projected.push({ ...f.entries[index], content:
        (await proactiveWakeDisclosure(f.db, 'tenant', 'thread', 'owner', event.event_payload.message_id, event.id, check))!.text })
      return projected
    }
    const initial = await prepareContext()
    expect(initial.every(entry => !entry.content.includes('PRIVATE FACT'))).toBe(true)
    const currentCause = sessionWakeCausesFromRows([f.events[59]], { tenantId: 'tenant', sessionId: 'session' })
    const appendEntries = buildSessionWakeCauseTranscript(currentCause).map(entry => ({ sourceIdentity: entry.sourceIdentity, content: entry.message.content }))
    const appended = await projectProactiveRuntimeInstructions({ ...input, phase: 'append', entries: appendEntries }, f.db)
    expect(appended.get('session_wake_cause:cause-59')).not.toContain('PRIVATE FACT')
    // Both durable carrier forms represent the same current wake; deferral must not duplicate it.
    expect(buildSessionWakeCauseTranscript(currentCause, initial.map(entry => ({
      message: { role: 'system', content: entry.content }, source: { provenance: 'runtime_instruction',
        source_origin: 'persisted_chat_message', source_identity: entry.sourceIdentity },
    })), appended)).toEqual([])
    const reloaded = await prepareContext()
    expect(reads()).toBe(0)
    const final = apply(reloaded, await projectProactiveRuntimeInstructions({ ...input, phase: 'revalidate', entries: reloaded }, f.db))
    expect(reads()).toBe(31)
    expect(hash(fullInput(final))).toBe(hash(fullInput(baseline)))
    expect(f.events[59].event_payload.proactive_instruction_text).toBe(f.entries[59].content)
    console.info('9.15 whole preparation fixture', JSON.stringify({ stageReads: [0, 0, 0, 31], totalSourceSnapshots: reads(),
      elapsedMs: performance.now() - started, logicalProviderInputHash: hash(fullInput(final)), mockedSourceIO: true }))
    expect(performance.now() - started).toBeLessThan(20_000)
    // Later dispatches get a fresh checker, never an earlier permission result.
    ports.snapshot.mockClear()
    ports.snapshot.mockImplementation(async (_db, _scope, refs: string[]) => new Map(refs.map(ref => [ref, null])))
    const later = apply(final, await projectProactiveRuntimeInstructions({ ...input, phase: 'revalidate', entries: final }, f.db))
    expect(reads()).toBe(31)
    expect(later.every(entry => !entry.content.includes('PRIVATE FACT'))).toBe(true)
  })
  it('preserves exact durable replay origins while the cloned preparation bodies are withheld', async () => {
    const { buildSessionWakeCauseTranscript, sessionWakeCausesFromRows } = await import('../ai-employees/canonical/runtime/SessionWakeInbox')
    const f = fixture(6), causes = buildSessionWakeCauseTranscript(sessionWakeCausesFromRows(f.events, { tenantId: 'tenant', sessionId: 'session' }))
    const messages = [...f.entries.map(entry => ({ role: 'system', content: entry.content })), ...causes.map(entry => entry.message)]
    const metadata = [...f.entries.map(entry => ({ provenance: 'runtime_instruction', source_identity: entry.sourceIdentity })),
      ...causes.map(entry => ({ provenance: entry.provenance, source_identity: entry.sourceIdentity }))]
    const retained = { messages, message_metadata: metadata }, before = JSON.stringify(retained)
    const origins = await revalidateProactiveInstructions(f.db, { tenantId: 'tenant', threadId: 'thread', userId: 'owner',
      stored: retained, deferSourceDisclosure: true })
    expect(origins.size).toBe(12)
    expect(reads()).toBe(0)
    const entries = messages.map((message, index) => ({ sourceIdentity: metadata[index].source_identity, content: message.content }))
    const projection = await projectProactiveRuntimeInstructions({ tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread',
      requestedByUserId: 'owner', phase: 'append', entries }, f.db)
    const prepared = { ...retained, messages: retained.messages.map((message, index) => ({ ...message,
      content: projection.get(metadata[index].source_identity) ?? message.content })) }
    expect(prepared.messages.every(message => !message.content.includes('PRIVATE FACT'))).toBe(true)
    expect(prepared.message_metadata).toEqual(metadata)
    expect(JSON.stringify(retained)).toBe(before)
    const preparedOrigins = await revalidateProactiveInstructions(f.db, { tenantId: 'tenant', threadId: 'thread', userId: 'owner',
      stored: prepared, deferSourceDisclosure: true })
    expect(preparedOrigins).toEqual(origins)
    const forged = { ...retained, messages: messages.map(message => ({ ...message, content: message.content + ' INJECTED' })) }
    expect((await revalidateProactiveInstructions(f.db, { tenantId: 'tenant', threadId: 'thread', userId: 'owner',
      stored: forged, deferSourceDisclosure: true })).size).toBe(0)
    expect(reads()).toBe(0)
  })
  it('projects completed wakes as references at a history boundary while retaining their original fingerprints', async () => {
    const f = fixture(2), input = { tenantId: 'tenant', chatThreadId: 'thread', requestedByUserId: 'owner' }
    Object.assign(f.events[0].event_payload, { outcome: 'completed', completed_run_id: 'completed-run' })
    const messages = f.events.map(event => ({ id: event.event_payload.message_id, role: 'system',
      content: event.event_payload.proactive_instruction_text, message_params: { proactive_wake_id: event.id } }))
    const retained = JSON.stringify(messages)
    const context = await contextSection('  const proactiveDisclosureCheck =', '  const compactionRevalidationScope =',
      'return { messages, proactiveOriginRows, proactiveDisclosureBoundary }', {
        createProactiveDisclosureCheck, proactiveWakeDisclosure, db: f.db, input,
        proactiveSnapshot: {}, messages: structuredClone(messages), pendingUserMessages: [],
      })
    const historical = JSON.parse(context.messages[0].content)
    expect(historical).toMatchObject({ type: 'proactive_wake_reference', wake_id: f.events[0].id,
      outcome: 'completed', run_ref: 'agent_session_run:completed-run', instruction_authority: false })
    expect(context.proactiveDisclosureBoundary).toBe(true)
    expect(JSON.stringify(context.proactiveOriginRows)).toBe(retained)
    expect(context.messages[1].content).not.toContain('proactive_wake_reference')
    expect(JSON.stringify(messages)).toBe(retained)
  })
  it('executes the production context and replay seams without invalidating temporary source origins', async () => {
    const f = fixture(3), input = { tenantId: 'tenant', chatThreadId: 'thread', requestedByUserId: 'owner' }
    const messages = f.events.map(event => ({ id: event.event_payload.message_id, role: 'system',
      content: event.event_payload.proactive_instruction_text, message_params: { proactive_wake_id: event.id } }))
    const retained = JSON.stringify(messages)
    const context = await contextSection('  const proactiveDisclosureCheck =', '  const compactionRevalidationScope =',
      'return { messages, proactiveOriginRows, proactiveDisclosureBoundary }', {
        createProactiveDisclosureCheck, proactiveWakeDisclosure, db: f.db, input,
        proactiveSnapshot: {}, messages: structuredClone(messages), pendingUserMessages: [],
      })
    expect(context.messages.every((message: { content: string }) => !message.content.includes('PRIVATE FACT'))).toBe(true)
    expect(context.proactiveDisclosureBoundary).toBe(false)
    expect(JSON.stringify(context.proactiveOriginRows)).toBe(retained)
    const stored = { owner_prefix: 'Stable B prefix', messages: messages.map(({ role, content }) => ({ role, content })),
      message_metadata: f.entries.map(entry => ({ provenance: 'runtime_instruction', source_identity: entry.sourceIdentity })) }
    const saved = JSON.stringify(stored)
    const replay = await contextSection('      const replay = resolved ?? stored', '      if (resolved?.source_resolution_boundary)',
      'return checkpoint', { stored, resolved: null, proactiveSnapshot: {}, input, sessionId: 'session', db: f.db,
        projectProactiveRuntimeInstructions, normalizeOwnerSystemPromptPrefix: (value: string) => value })
    expect(replay.messages.every((message: { content: string }) => !message.content.includes('PRIVATE FACT'))).toBe(true)
    expect(replay.message_metadata).toEqual(stored.message_metadata)
    expect(JSON.stringify(stored)).toBe(saved)
    expect(reads()).toBe(0)
  })
  it('also withholds an older carrier that has no source references', async () => {
    const f = fixture(6), old = f.events[0]
    Object.assign(old.event_payload, { information: undefined, recent_actions: [], source_proofs: [], recent_action_source_proofs: [] })
    const disclosure = await proactiveWakeDisclosure(f.db, 'tenant', 'thread', 'owner', old.event_payload.message_id, old.id, createProactiveDisclosureCheck())
    expect(disclosure?.withheld).toBe(true)
    expect(disclosure?.text).not.toContain('PRIVATE')
    expect(reads()).toBe(0)
  })
  it('also checks the active carrier when it is older than the newest three', async () => {
    const f = fixture(60, 'cause-0'), check = createProactiveDisclosureCheck()
    const current = f.events[0], older = f.events[1]
    const disclosure = await proactiveWakeDisclosure(f.db, 'tenant', 'thread', 'owner', current.event_payload.message_id, current.id, check)
    expect(disclosure).toEqual({ text: current.event_payload.proactive_instruction_text, withheld: false })
    expect(reads()).toBe(31)
    const withheld = await proactiveWakeDisclosure(f.db, 'tenant', 'thread', 'owner', older.event_payload.message_id, older.id, check)
    expect(withheld?.withheld).toBe(true)
    expect(reads()).toBe(31)
    const window = f.queries.find(query => query.sql.includes('from "agent_session_pending_event" as "wake"'))!
    expect(window.sql).toContain('ORDER BY recent.created_at DESC, recent.id DESC LIMIT')
    expect(window.sql).toContain("turn.status='running'")
    expect(window.sql).toContain('turn.active_run_id=session.active_run_id')
    expect(window.parameters).toContain(3)
  })
  it('keeps the prompt prefix before the fourth newest carrier byte-identical as a new wake arrives', async () => {
    const first = fixture(60), next = fixture(61)
    const project = (f: ReturnType<typeof fixture>) => projectProactiveRuntimeInstructions({
      tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread', requestedByUserId: 'owner',
      phase: 'revalidate', entries: f.entries,
    }, f.db)
    const before = await project(first), after = await project(next)
    const prefix = first.entries.slice(0, 57).map(entry => before.get(entry.sourceIdentity) ?? entry.content).join('\n')
    expect(first.entries.slice(0, 57).map(entry => after.get(entry.sourceIdentity) ?? entry.content).join('\n')).toBe(prefix)
  })
  it('checks revocation freshly inside the window and retains the old withheld prompt prefix', async () => {
    const f = fixture(60)
    const input = { tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread', requestedByUserId: 'owner', phase: 'revalidate' as const, entries: f.entries }
    const before = await projectProactiveRuntimeInstructions(input, f.db)
    expect(reads()).toBe(31)
    ports.snapshot.mockClear()
    ports.snapshot.mockImplementation(async (_db, _scope, refs: string[]) => new Map(refs.map(ref => [ref, null])))
    const after = await projectProactiveRuntimeInstructions(input, f.db)
    expect(reads()).toBe(31)
    for (const entry of f.entries.slice(0, 57)) expect(after.get(entry.sourceIdentity)).toBe(before.get(entry.sourceIdentity))
    for (const entry of f.entries.slice(57)) {
      expect(before.has(entry.sourceIdentity)).toBe(false)
      expect(after.get(entry.sourceIdentity)).not.toContain('PRIVATE FACT')
      expect(after.get(entry.sourceIdentity)).not.toContain('PRIVATE ACTION')
    }
    expect(f.events[0].event_payload.proactive_instruction_text).toContain('PRIVATE FACT')
  })
})
