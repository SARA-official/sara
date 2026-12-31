import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
import { createRecordingKysely } from '../tests/recording-kysely'
import { formatProactiveWakeText, pinnedProactiveWakeText } from './ProactiveWakeText'
import {
  proactivePatchSchema,
  proactiveWakeReferences,
  proactiveWakeDisclosure,
  proactivePrompt,
  proactiveToolAllowed,
  readProactiveReplyDeltas,
  type ProactiveRunSnapshot,
} from './ProactivePolicy'

describe('proactive reply coverage authority', () => {
  const input = { tenantId: 'tenant', threadId: 'thread', turnId: 'turn', userId: 'owner' }
  function fixture(rows: unknown[][]) {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: rows[queries.length - 1] ?? [] }
    } }) as never
    const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
    return { db, queries }
  }
  const binding = { user_id: 'owner', value: { session_id: 'session', agent_id: 'agent' } }
  it('reads only the exact source turn and currently bound private owner wake, without writes', async () => {
    const deltas = [{ source: 'mail', status: 'unavailable', count: null }]
    const { db, queries } = fixture([[{ user_message_id: 'wake-message' }], [binding],
      [{ id: 'session', agent_loop_version: 'canonical' }], [{ id: 'wake', event_payload: { deltas } }]])
    expect(await readProactiveReplyDeltas(db, input)).toEqual(deltas)
    expect(queries).toHaveLength(4)
    expect(queries[0].parameters).toEqual(['tenant', 'thread', 'turn', 'owner'])
    expect(queries[2].sql).toContain('"thread"."owner_user_id"')
    expect(queries[2].parameters).toContain('private')
    expect(queries[3].sql).toContain("cause.event_payload->>'execution_principal'")
    expect(queries[3].parameters).toContain('wake-message')
    expect(queries.every(query => /^select /u.test(query.sql))).toBe(true)
  })
  it('does not use another turn or an unverified wake and rejects a foreign owner binding', async () => {
    const absent = fixture([])
    expect(await readProactiveReplyDeltas(absent.db, input)).toBeNull()
    expect(absent.queries).toHaveLength(1)
    const manual = fixture([[{ user_message_id: 'human-message' }], [binding], [{ id: 'session', agent_loop_version: 'canonical' }], []])
    expect(await readProactiveReplyDeltas(manual.db, input)).toBeNull()
    const foreign = fixture([[{ user_message_id: 'wake-message' }], [{ ...binding, user_id: 'foreign' }]])
    await expect(readProactiveReplyDeltas(foreign.db, input)).rejects.toThrow('Thread not found')
    expect(foreign.queries).toHaveLength(2)
    const noActor = fixture([])
    expect(await readProactiveReplyDeltas(noActor.db, { ...input, userId: null })).toBeNull()
    expect(noActor.queries).toHaveLength(0)
  })
})

describe('9.15 batched historical wake references', () => {
  const binding = { user_id: 'owner', value: { session_id: 'session', agent_id: 'agent' } }
  const session = { id: 'session', agent_loop_version: 'canonical' }
  const events = ['completed', 'failed', 'running'].map((outcome, index) => ({
    id: `40000000-0000-4000-8000-00000000000${index + 1}`, message_id: `message-${index}`,
    created_at: new Date('2026-11-16T22:00:00Z'), event_payload: {
      outcome, message_id: `message-${index}`, completed_run_id: `run-${index}`,
      proactive_format_version: 5, proactive_instruction_text: 'Exact current wake text',
      session_wake_cause: { available_at: '2026-11-16T21:59:00Z' },
    },
  }))
  const wakes = events.map(row => ({ messageId: row.message_id, wakeId: row.id }))
  const fixture = (rows: unknown[][]) => createRecordingKysely(index => rows[index] ?? [])
  const check = async () => new Map<string, Record<string, unknown> | null>()

  it('matches three single projections byte-for-byte, batching two references and falling back for the current wake', async () => {
    const single = fixture(events.flatMap(event => [[binding], [session], [event],
      ...(event.event_payload.outcome === 'running' ? [[event]] : [])]))
    const expected = new Map()
    for (const wake of wakes) expected.set(wake.messageId, await proactiveWakeDisclosure(single.db,
      'tenant', 'thread', 'owner', wake.messageId, wake.wakeId, check, { historicalReferences: true }))
    const batch = fixture([[binding], [session], events, [events[2]], [events[2]]])
    expect(await proactiveWakeReferences(batch.db, 'tenant', 'thread', 'owner', wakes, check)).toEqual(expected)
    expect(expected.get('message-2')).toEqual({ text: 'Exact current wake text', withheld: false })
    expect(batch.queries).toHaveLength(5)
    // One binding read (settings + session verification), one event query for both terminal references.
    const references = fixture([[binding], [session], events.slice(0, 2)])
    expect((await proactiveWakeReferences(references.db, 'tenant', 'thread', 'owner', wakes.slice(0, 2))).size).toBe(2)
    expect(references.queries).toHaveLength(3)
    const query = references.queries[2]
    expect(query.sql).toContain('cause.id = ANY(')
    expect(query.parameters).toContainEqual(wakes.slice(0, 2).map(wake => wake.wakeId))
    expect(query.sql).not.toMatch(/\blimit\b/i)
    expect(query.sql).not.toContain('"cause"."event_payload"')
    for (const guard of ['"message"."agent_session_id" = "cause"."session_id"',
      '"cause"."tenant_id" =', '"cause"."session_id" =', '"cause"."event_type" =',
      '"message"."id" in', '"message"."thread_id" =', '"message"."role" =',
      '"message"."deleted_at" is null', '"message"."ai_context_enabled" =',
      "cause.event_payload->>'message_id' = message.id::text", "cause.event_payload->>'execution_principal' =",
      "cause.event_payload->'session_wake_cause'->>'cause_id' = cause.id::text",
      "cause.event_payload->'session_wake_cause'->>'session_id' = cause.session_id::text"])
      expect(query.sql).toContain(guard)
    expect(references.queries[1].sql).toContain('"thread"."owner_user_id"')
    expect(references.queries[1].parameters).toContain('private')
    expect(batch.queries.every(query => query.sql.startsWith('select '))).toBe(true)
  })

  it('retains owner/binding denial and never accepts a different wake for the requested message', async () => {
    const foreign = fixture([[binding]])
    await expect(proactiveWakeReferences(foreign.db, 'tenant', 'thread', 'foreign', wakes)).rejects.toThrow('Thread not found')
    expect(foreign.queries).toHaveLength(1)
    const missing = fixture([[]])
    expect(await proactiveWakeReferences(missing.db, 'tenant', 'thread', 'owner', wakes)).toEqual(new Map())
    const unavailable = fixture([[binding], []])
    await expect(proactiveWakeReferences(unavailable.db, 'tenant', 'thread', 'owner', wakes))
      .rejects.toThrow('Proactive binding is unavailable')
    const mismatched = fixture([[binding], [session], [{ ...events[0], id: events[1].id }], []])
    expect(await proactiveWakeReferences(mismatched.db, 'tenant', 'thread', 'owner', [wakes[0]]))
      .toEqual(new Map([[wakes[0].messageId, null]]))
    const empty = fixture([])
    expect(await proactiveWakeReferences(empty.db, 'tenant', 'thread', 'owner', [])).toEqual(new Map())
    expect(empty.queries).toHaveLength(0)
  })
})

describe('Proactive settings and immutable run policy', () => {
  it('9.9 accepts only known autonomy classes and values, a bounded send delay, and no client save timestamp', () => {
    expect(proactivePatchSchema.parse({ autonomy: { H5: 'ask', H13: 'never' }, send_delay_minutes: 10 }))
      .toEqual({ autonomy: { H5: 'ask', H13: 'never' }, send_delay_minutes: 10 })
    for (const patch of [{ autonomy: { H14: 'self' } }, { autonomy: { H5: 'allow' } },
      { autonomy_saved_at: '2026-11-16T12:00:00Z' }, { autonomy: null },
      ...[0, 61, 1.5].map(send_delay_minutes => ({ send_delay_minutes }))])
      expect(proactivePatchSchema.safeParse(patch).success).toBe(false)
    for (const send_delay_minutes of [1, 60])
      expect(proactivePatchSchema.safeParse({ send_delay_minutes }).success).toBe(true)
  })
  it('keeps new mechanisms absent and accepts only explicitly selected cadence, limit and notification choices', () => {
    expect(proactivePatchSchema.parse({ system_prompt: 'unchanged cadence' }))
      .toEqual({ system_prompt: 'unchanged cadence' })
    expect(proactivePatchSchema.parse({ schedule: { mode: 'daily', daily_at: '08:00', working_hours_only: true },
      daily_limit_usd: null, notify: null })).toEqual({ schedule: { mode: 'daily', daily_at: '08:00', working_hours_only: true },
      daily_limit_usd: null, notify: null })
    for (const patch of [{ schedule: { mode: 'interval', working_hours_only: true } },
      { schedule: { mode: 'daily', daily_at: '25:00', working_hours_only: false } },
      { daily_limit_usd: -1 }, { notify: 'autonomous' }])
      expect(proactivePatchSchema.safeParse(patch).success).toBe(false)
  })

  it('renders new wake text without metadata dumps while retaining partial page references and exact owner instruction', () => {
    const wakePrompt = '  My exact optional instruction.\nKeep this second line.  '
    const content = formatProactiveWakeText({ local_time: 'Monday, 2 November 2026 at 10:15:00', preferred_language: 'de', ui_locale: 'fr',
      time_zone: 'Europe/Vienna', time_zone_source: 'must stay structured', execution_principal: 'private-owner-id',
      trigger: 'heartbeat', source_window_start: '2026-11-02T08:00:00.000Z', wake_prompt: wakePrompt, retry_of: 'old-batch',
      deltas: [{ source: 'activity', status: 'partial', count: 25, total: null,
        observed_through: { at: '2026-11-02T08:10:00.000Z', id: 'last-item' },
        refs: [{ source_ref: 'chat_message:source', thread_ref: 'chat_thread:thread' }],
        has_more: true, next_cursor: { at: '2026-11-02T08:10:00.000Z', id: 'last-item' } },
      ...['mail', 'tasks', 'knowledge'].map(source => ({ source, status: 'unavailable', count: null, refs: [], has_more: null }))] })
    expect(content.startsWith('[PROACTIVE WAKE-UP: SYSTEM GENERATED]\n')).toBe(true)
    expect(content).toContain('Preferred language: German.')
    expect(content.split('Preferred language:')).toHaveLength(2)
    expect(content).not.toContain('French')
    expect(content).toContain('Trigger: scheduled')
    expect(content).toContain('25 records on this page; total unknown')
    expect(content).toContain('other activity is not covered')
    expect(content).toContain('Mail, Tasks, Knowledge: change feed unavailable; counts unknown')
    expect(content.split('Original data remain accessible through allowed tools.')).toHaveLength(2)
    expect(content).toContain('chat_message:source → chat_thread:thread')
    expect(content).toContain('workspace_read domain=chat, read_mode=transcript')
    expect(content).toContain('More records remain')
    expect(content).toContain('2026-11-02T08:10:00.000Z / last-item')
    expect(content).toContain('old-batch')
    expect(content.endsWith(wakePrompt)).toBe(true)
    for (const hidden of ['private-owner-id', 'execution_principal', 'time_zone_source', 'wake_prompt', 'null', '{"'])
      expect(content).not.toContain(hidden)
    const empty = formatProactiveWakeText({ local_time: 'Montag', trigger: 'manual', deltas: [], wake_prompt: '' })
    expect(empty).toContain('Selected sources: none')
    expect(empty).not.toContain('Owner wake instruction')
  })

  it('replays persisted versioned bytes without rerendering and leaves unversioned causes legacy', () => {
    const pin = 'Exact old saved text\n  with significant spacing. '
    for (const version of [1, 2]) expect(pinnedProactiveWakeText({ proactive_format_version: version, proactive_instruction_text: pin,
      proactive_instruction: { local_time: 'A later formatter must not rewrite this pin.' } })).toBe(pin)
    expect(pinnedProactiveWakeText({ proactive_instruction: { legacy: true } })).toBeNull()
    expect(() => pinnedProactiveWakeText({ proactive_format_version: 1 })).toThrow('PROACTIVE_WAKE_TEXT_PIN_INVALID')
  })
  it('renders granular fictional source observations without summarizing or reviving withdrawn knowledge', () => {
    const content = formatProactiveWakeText({ local_time: 'Monday, 2 November 2026 at 10:15:00', time_zone: 'Europe/Vienna',
      preferred_language: 'en', trigger: 'manual',
      deltas: ['mail', 'tasks', 'knowledge', 'activity'].map(source => ({ source, status: 'partial', count: 1 })), information: {
        mail: [{ source_ref: 'email_message:mail-a', source_refs: ['email_message:mail-a'], observed_at: '2026-11-02T09:00:00Z',
          sender: 'alex@example.invalid', subject: 'Fictional delivery', received_at: '2026-11-02T09:00:00Z',
          content: 'The fictional delivery is confirmed for Tuesday.', content_truncated: false, thread_ref: 'email_thread:thread-a' }],
        tasks: [{ source_ref: 'task:task-a', source_refs: ['task:task-a'], observed_at: '2026-11-02T09:00:00Z',
          title: 'Review fictional invoice', change: 'record_updated', status: 'in_progress', due_at: null, assignee: null, description: null }],
        knowledge: [{ source_ref: 'atomic_unit:unit-a', source_refs: ['atomic_unit:unit-a'], observed_at: '2026-11-02T09:00:00Z',
          subject: 'Fictional company', change: 'retracted', content: 'WITHDRAWN CONTENT MUST NOT RETURN', superseding_ref: null }],
        chats: [{ source_ref: 'chat_message:message-a', source_refs: ['chat_message:message-a', 'chat_thread:thread-b'],
          observed_at: '2026-11-02T09:00:00Z', thread_ref: 'chat_thread:thread-b', topic: 'Fictional meeting', author: 'user',
          content: 'Please move our fictional meeting to Tuesday.', content_truncated: false }],
      } })
    for (const expected of ['alex@example.invalid', 'Fictional delivery', 'delivery is confirmed for Tuesday',
      'Review fictional invoice', 'record updated', 'in_progress', 'Fictional company', 'retracted',
      'Fictional meeting', 'user at', 'move our fictional meeting to Tuesday', 'email_message:mail-a', 'task:task-a',
      'atomic_unit:unit-a', 'chat_message:message-a', 'chat_thread:thread-b']) expect(content).toContain(expected)
    expect(content).not.toContain('WITHDRAWN CONTENT MUST NOT RETURN')
  })
  it('rejects client authority and unknown config while enforcing byte limits', () => {
    for (const field of [
      'tenant_id',
      'user_id',
      'agent_id',
      'thread_id',
      'session_id',
      'config_revision',
      'last_wake_id',
      'activated_at',
    ]) {
      expect(proactivePatchSchema.safeParse({ [field]: 'untrusted' }).success).toBe(false)
    }
    expect(
      proactivePatchSchema.safeParse({
        system_prompt: '🙂'.repeat(8000),
        wake_prompt: '🙂'.repeat(8000),
      }).success
    ).toBe(true)
    expect(proactivePatchSchema.safeParse({ system_prompt: '🙂'.repeat(8001) }).success).toBe(false)
    expect(proactivePatchSchema.safeParse({ wake_prompt: '🙂'.repeat(8001) }).success).toBe(false)
    expect(proactivePatchSchema.safeParse({ interval_minutes: 1 }).success).toBe(false)
    expect(proactivePatchSchema.safeParse({ interval_minutes: null }).success).toBe(true)
    expect(proactivePatchSchema.safeParse({ delta_sources: { mail: true } }).success).toBe(false)
  })

  it('accepts the former owner-sized copy and returns exact UTF-8 overflow facts without prompt text', () => {
    const priorCopy = 'a'.repeat(15169)
    expect(proactivePatchSchema.parse({ wake_prompt: priorCopy }).wake_prompt).toBe(priorCopy)
    const result = proactivePatchSchema.safeParse({ wake_prompt: '🙂'.repeat(8000) + 'é' })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]).toMatchObject({ path: ['wake_prompt'],
      params: { max_bytes: 32000, actual_bytes: 32002 } })
    expect(JSON.stringify(result)).not.toContain(priorCopy)
  })

  it('intersects the admitted denylist and fresh owner revocations without unblocking a running run', () => {
    const old = { tool_denylist: ['task_create'] },
      fresh = { tool_denylist: [] }
    expect(proactiveToolAllowed('task_create', old, fresh)).toBe(false)
    expect(proactiveToolAllowed('task_create', fresh, old)).toBe(false)
    expect(proactiveToolAllowed('task_create', fresh, fresh)).toBe(true)
    for (const tool of ['note_create', 'note_append']) {
      expect(proactiveToolAllowed(tool, fresh, fresh)).toBe(false)
      expect(proactiveToolAllowed(tool, old, old)).toBe(false)
    }
    for (const tool of ['knowledge_remember', 'planner_report']) {
      expect(proactiveToolAllowed(tool, { tool_denylist: [tool] }, fresh)).toBe(false)
      expect(proactiveToolAllowed(tool, fresh, { tool_denylist: [tool] })).toBe(false)
    }
  })

  it('denies the four document tools from either the run snapshot or fresh owner settings', () => {
    const documentTools = ['artifact_create', 'presentation_create', 'presentation_revise', 'audio_presentation_create']
    const enabled = { tool_denylist: [] }
    const disabled = { tool_denylist: documentTools }
    for (const tool of documentTools) {
      expect(proactiveToolAllowed(tool, enabled, enabled)).toBe(true)
      expect(proactiveToolAllowed(tool, disabled, enabled)).toBe(false)
      expect(proactiveToolAllowed(tool, enabled, disabled)).toBe(false)
      expect(proactiveToolAllowed(tool, disabled, disabled)).toBe(false)
    }
    expect(proactiveToolAllowed('chat_message_create', disabled, disabled)).toBe(true)
  })

  it('keeps the owner identity prefix stable across turns and gives policy changes an explicit existing wire boundary', () => {
    const snapshot: ProactiveRunSnapshot = {
      schema: 'sara.proactive.run.v1',
      user_id: 'owner',
      source_turn_id: 'turn-a',
      config_revision: 7,
      system_prompt: 'You are the independently configured employee.',
      model: null,
      tool_denylist: [],
      hash: 'policy-seven',
    }
    const first = proactivePrompt(snapshot)
    expect(first.startsWith(snapshot.system_prompt)).toBe(true)
    expect(first).not.toContain('# Shared SARA voice')
    expect(proactivePrompt({ ...snapshot, source_turn_id: 'turn-b' })).toBe(first)
    expect(proactivePrompt({ ...snapshot, config_revision: 8, hash: 'policy-eight' })).not.toBe(
      first
    )
  })
})


it('Uses the existing settings form for an explicit idle budget without accepting unbounded work', () => {
  expect(proactivePatchSchema.parse({ idle_reading: { enabled: true, max_items: 3 } })).toEqual({ idle_reading: { enabled: true, max_items: 3 } })
  for (const max_items of [0, 4, 1.5]) expect(proactivePatchSchema.safeParse({ idle_reading: { enabled: true, max_items } }).success).toBe(false)
  expect(proactivePatchSchema.safeParse({ idle_reading: { enabled: false, max_items: 1 } }).success).toBe(true)
})
