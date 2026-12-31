import { describe, expect, it } from 'vitest'
import { withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'
import { createRecordingKysely } from '../tests/recording-kysely'
import { proactiveWakeDisclosure, verifiedProactiveWake, revalidateProactiveInstructions } from './ProactivePolicy'

const tenant = '81000000-0000-4000-8000-000000000001'
const owner = '18000000-0000-4000-8000-000000000001'
const thread = '51000000-0000-4000-8000-000000000001'
const session = 'e4000000-0000-4000-8000-000000000001'
const cause = '4f000000-0000-4000-8000-000000000001'
const message = '8c000000-0000-4000-8000-000000000001'
const binding = { user_id: owner, value: { session_id: session, agent_id: 'agent', thread_id: thread } }
const event = { id: cause, created_at: new Date('2026-11-06T23:25:08.984Z'), event_payload: {
  proactive_format_version: 5, outcome: 'completed', message_id: message,
  execution_principal: owner, completed_run_id: '2c000000-0000-4000-8000-000000000001',
  session_wake_cause: { cause_id: cause, session_id: session, available_at: '2026-11-06T23:25:08.984Z' },
} }
const fixture = (rows: readonly unknown[][] = [[binding], [{ id: session, agent_loop_version: 'canonical' }], [event]]) =>
  createRecordingKysely(index => rows[index] ?? [])

function expectOriginalEventGuards(sql: string) {
  for (const guard of ['"message"."agent_session_id" = "cause"."session_id"',
    '"cause"."tenant_id" =', '"cause"."session_id" =', '"cause"."event_type" =',
    '"message"."id" =', '"message"."thread_id" =', '"message"."role" =',
    '"message"."deleted_at" is null', '"message"."ai_context_enabled" =',
    "cause.event_payload->>'message_id' = message.id::text",
    "cause.event_payload->>'execution_principal' =",
    "cause.event_payload->'session_wake_cause'->>'cause_id' = cause.id::text",
    "cause.event_payload->'session_wake_cause'->>'session_id' = cause.session_id::text"]) expect(sql).toContain(guard)
}

describe('proactive exact cause selection', () => {
  it('narrows the event lookup before payload checks while preserving every original guard and the returned payload', async () => {
    const f = fixture(), before = JSON.stringify(event)
    expect(await verifiedProactiveWake(f.db, tenant, thread, message, owner, cause))
      .toEqual({ binding: { userId: owner, settings: binding.value, agentLoopVersion: 'canonical' }, event })
    const q = f.queries[2]!
    expectOriginalEventGuards(q.sql)
    expect(q.sql).toContain('cause.id = $4::uuid')
    expect(q.sql.indexOf('cause.id =')).toBeLessThan(q.sql.indexOf("cause.event_payload->>'message_id'"))
    expect(q.parameters).toEqual([tenant, session, 'proactive.wakeup', cause, message, thread, 'system', true, owner])
    expect(f.queries).toHaveLength(3)
    expect(f.queries.every(q => q.sql.startsWith('select '))).toBe(true)
    expect(JSON.stringify(event)).toBe(before)
  })

  it.each([undefined, ''])('retains the previous unconstrained lookup when expected ID is %j', async expected => {
    const f = fixture()
    expect(await verifiedProactiveWake(f.db, tenant, thread, message, owner, expected)).not.toBeNull()
    expect(f.queries[2]!.sql).not.toMatch(/cause\.id(?:::text)? = \$\d+/)
    expect(f.queries[2]!.parameters).toEqual([tenant, session, 'proactive.wakeup', message, thread, 'system', true, owner])
  })

  it('forwards the expected cause through historical disclosure without changing the saved data', async () => {
    const f = fixture(), before = JSON.stringify(event)
    const result = await proactiveWakeDisclosure(f.db, tenant, thread, owner, message, cause, undefined, { historicalReferences: true })
    expect(result).toMatchObject({ historical: true, withheld: true })
    expect(f.queries[2]!.sql).toMatch(/cause\.id(?:::text)? = \$\d+/)
    expect(f.queries[2]!.parameters).toContain(cause)
    expect(JSON.stringify(event)).toBe(before)
  })

  it.each(['4f000000-0000-4000-8000-000000000002', 'malformed', cause.toUpperCase(), "' OR true --"])(
    'retains the final mismatch rejection and binds the exact supplied string %j', async expected => {
      const f = fixture()
      // Even a driver returning an unexpected row cannot bypass the existing final ID check.
      expect(await proactiveWakeDisclosure(f.db, tenant, thread, owner, message, expected, undefined, { historicalReferences: true })).toBeNull()
      expect(f.queries[2]!.parameters).toContain(expected)
      if (expected !== '4f000000-0000-4000-8000-000000000002') expect(f.queries[2]!.sql).toContain('cause.id::text =')
      expect(f.queries[2]!.sql).toMatch(/cause\.id(?:::text)? = \$\d+/)
      expect(f.queries[2]!.sql).not.toContain(expected)
    })

  it('still rejects a foreign binding before looking up even a known cause', async () => {
    const f = fixture()
    await expect(verifiedProactiveWake(f.db, tenant, thread, message, 'foreign', cause)).rejects.toThrow('Thread not found')
    expect(f.queries).toHaveLength(1)
  })

  it('still refuses an unavailable current owner session binding', async () => {
    const f = fixture([[binding], []])
    await expect(verifiedProactiveWake(f.db, tenant, thread, message, owner, cause)).rejects.toThrow('Proactive binding is unavailable')
    expect(f.queries).toHaveLength(2)
  })
})


describe('checkpoint wake inventory uses exact referenced causes', () => {
  const saved = 'Exact saved wake text'
  const current = { ...event, event_payload: { ...event.event_payload, proactive_instruction_text: saved } }
  const stored = { messages: [{ role: 'system', content: saved }],
    message_metadata: [{ provenance: 'runtime_instruction', source_identity: `chat_message:${message}` }] }
  function checkpoint(content = saved) {
    return fixture([[binding], [{ id: session, agent_loop_version: 'canonical' }], [current],
      [binding], [{ id: session, agent_loop_version: 'canonical' }], [current],
      [binding], [{ id: session, agent_loop_version: 'canonical' }], [current], [{ role: 'system', content }]])
  }
  it('keeps the pinned verdict and all verification guards while narrowing both repeated checks', async () => {
    const f = checkpoint(), timings: Record<string, number> = {}
    expect(await withStepTimings(timings, () => revalidateProactiveInstructions(f.db,
      { tenantId: tenant, threadId: thread, userId: owner, stored, deferSourceDisclosure: true })))
      .toEqual(new Set([`chat_message:${message}`]))
    const inventory = f.queries[2]!
    expect(inventory.sql).toContain('id::text = ANY(')
    expect(inventory.sql).toContain("event_payload->>'message_id' = ANY(")
    expect(inventory.parameters).toEqual([tenant, session, 'proactive.wakeup', [], [message]])
    expect(inventory.sql).not.toMatch(/\blimit\b/i)
    for (const index of [5, 8]) {
      expectOriginalEventGuards(f.queries[index]!.sql)
      expect(f.queries[index]!.parameters).toContain(cause)
      expect(f.queries[index]!.sql).toContain('cause.id =')
    }
    expect(f.queries.every(q => q.sql.startsWith('select '))).toBe(true)
    expect(timings['context.proactive_policy_ms']).toBeGreaterThanOrEqual(0)
    expect(timings['context.proactive_policy.wake_rows']).toBe(1)
    expect(timings['context.proactive_policy.wake_payload_bytes']).toBe(Buffer.byteLength(JSON.stringify(current.event_payload)))
  })
  it('continues to deny a changed backing message or changed stored pin', async () => {
    for (const [source, pin] of [['changed', saved], [saved, 'changed']]) {
      const f = checkpoint(source)
      expect(await revalidateProactiveInstructions(f.db, { tenantId: tenant, threadId: thread, userId: owner,
        stored: { ...stored, messages: [{ role: 'system', content: pin }] }, deferSourceDisclosure: true })).toEqual(new Set())
    }
  })
  it('does not enumerate wakes for non-runtime or unrelated source identities', async () => {
    const f = fixture()
    expect(await revalidateProactiveInstructions(f.db, { tenantId: tenant, threadId: thread, userId: owner,
      stored: { messages: [{ role: 'system', content: saved }], message_metadata: [
        { provenance: 'tool_result', source_identity: `chat_message:${message}` },
        { provenance: 'runtime_instruction', source_identity: 'unknown:source' }] } })).toEqual(new Set())
    expect(f.queries).toHaveLength(2)
  })
  it('retains foreign-owner denial before loading a checkpoint inventory', async () => {
    const f = fixture()
    await expect(revalidateProactiveInstructions(f.db, { tenantId: tenant, threadId: thread,
      userId: 'foreign', stored })).rejects.toThrow('Thread not found')
    expect(f.queries).toHaveLength(1)
  })
})
