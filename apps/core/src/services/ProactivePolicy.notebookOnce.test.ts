import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const readCurrent = vi.hoisted(() => vi.fn(async () => ({ status: 'available', complete: true, notes: [] })))
vi.mock('./atomic-units/ChatNoteService', () => ({
  ChatNoteService: class { readCurrent = readCurrent },
}))

const { proactiveWakeReferences } = await import('./ProactivePolicy')
// Load the lazily imported renderers before the timed cases.
await Promise.all([import('./ProactiveWakeText'), import('./ProactiveNotebookReference'),
  import('../ai-employees/canonical/runtime/readWorkingSummary')])

// One wake projection reads the bound notebook once, not once per wake, also on an
// unregistered read-only transaction (the transcript read in context.ts is not a registered snapshot).
describe('Wake projection reads the notebook once per pass', () => {
  const binding = { user_id: 'owner', value: { session_id: 'session', agent_id: 'agent' } }
  const session = { id: 'session', agent_loop_version: 'canonical' }
  const events = [1, 2, 3].map(index => ({
    id: `40000000-0000-4000-8000-00000000000${index}`, message_id: `message-${index}`,
    created_at: new Date('2026-12-18T03:26:00Z'), event_payload: {
      outcome: 'running', message_id: `message-${index}`,
      proactive_format_version: 5, proactive_instruction_text: `Wake ${index}`,
      chat_notebook: { status: 'available', complete: true, notes: [] },
      session_wake_cause: { available_at: '2026-12-18T03:25:00Z' },
    },
  }))
  const wakes = events.map(row => ({ messageId: row.message_id, wakeId: row.id }))
  const check = async () => new Map<string, Record<string, unknown> | null>()
  // The transcript read hands its read-only transaction to the projection; repository reads stay on it.
  const transactionFixture = (rows: unknown[][]) => {
    const fixture = createRecordingKysely(index => rows[index] ?? [])
    Object.defineProperty(fixture.db, 'isTransaction', { value: true })
    return fixture
  }

  it('discloses every wake and reads the notebook once for the whole pass', async () => {
    const rows = [[binding], [session], events, ...events.flatMap(event => [[event], [event]])]
    const { db, queries } = transactionFixture(rows)
    readCurrent.mockClear()
    const result = await proactiveWakeReferences(db, 'tenant', 'thread', 'owner', wakes, check)
    expect(result.size).toBe(3)
    for (const wake of wakes) expect(result.get(wake.messageId)).not.toBeNull()
    expect(readCurrent).toHaveBeenCalledTimes(1)
    expect(readCurrent).toHaveBeenCalledWith({ tenantId: 'tenant', userId: 'owner', threadId: 'thread' })
    expect(queries.every(query => query.sql.startsWith('select '))).toBe(true)
  })

  it('reads again in the next pass', async () => {
    readCurrent.mockClear()
    for (let pass = 0; pass < 2; pass++) {
      const rows = [[binding], [session], events, ...events.flatMap(event => [[event], [event]])]
      const { db, queries } = transactionFixture(rows)
      expect((await proactiveWakeReferences(db, 'tenant', 'thread', 'owner', wakes, check)).size).toBe(3)
      expect(queries.length).toBeGreaterThan(0)
    }
    expect(readCurrent).toHaveBeenCalledTimes(2)
  })
})
