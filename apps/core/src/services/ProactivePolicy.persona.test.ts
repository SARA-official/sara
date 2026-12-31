import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
import { admitProactiveSnapshot, proactivePrompt, PROACTIVE_PERSONA_FRAME, type ProactiveRunSnapshot, type ProactiveSettings } from './ProactivePolicy'

const promptPort = vi.hoisted(() => ({ active: vi.fn() }))
vi.mock('./PromptService', () => ({ getPromptService: () => ({ getActiveSystemPrompt: promptPort.active }) }))
// Exercise the real Chat owner-prefix resolver without opening its unrelated cache store.
vi.mock('../ai-runtime/ModelRuntimeCache', () => ({ modelRuntimeCache: { read: (input: { load: () => Promise<string> }) => input.load() } }))

const tenantId = '00000000-0000-4000-8000-000000000301'
const userId = '00000000-0000-4000-8000-000000000302'
const threadId = '00000000-0000-4000-8000-000000000303'
const sessionId = '00000000-0000-4000-8000-000000000304'
const agentId = '00000000-0000-4000-8000-000000000305'
const turnId = '00000000-0000-4000-8000-000000000306'
const profileId = '00000000-0000-4000-8000-000000000307'
// Synthetic revision-17 content: no owner's real prompt is copied into the repository.
const settings: ProactiveSettings = {
  schema: 'sara.proactive.settings.v1', enabled: true, interval_minutes: 30,
  system_prompt: 'Exact independent B instructions.\n  Retain these bytes. ', wake_prompt: '',
  model: 'fixture-model', tool_denylist: ['task_create'],
  delta_sources: { mail: true, tasks: true, knowledge: true, activity: true },
  agent_id: agentId, thread_id: threadId, session_id: sessionId, config_revision: 17,
  last_successful_wake_at: null, last_wake_id: null, delta_started_at: '2026-11-03T10:00:00Z', activated_at: null,
}
const input = { tenantId, userId, threadId, sessionId, turnId }
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value))

function fixture(initial: ProactiveSettings) {
  let current = clone(initial), saved: ProactiveRunSnapshot | undefined
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "user_settings"')) return { rows: [{ user_id: userId, value: clone(current) }] }
    if (query.sql.includes('from "agent_session" as "session"')) return { rows: [{ id: sessionId, agent_loop_version: 'fixture-loop' }] }
    if (query.sql.includes('from "chat_turn"')) return { rows: [{ id: turnId }] }
    if (query.sql.includes('pg_advisory_xact_lock')) return { rows: [] }
    if (query.sql.includes('from "agent_session_pending_event"')) return { rows: saved ? [{ event_payload: clone(saved) }] : [] }
    if (query.sql.includes('from "agent"')) return { rows: [{ personality_profile_id: profileId }] }
    if (query.sql.startsWith('insert into "agent_session_pending_event"')) {
      const value = query.parameters.find(value => typeof value === 'object' && value !== null && 'schema' in value) as ProactiveRunSnapshot | undefined
      if (!value) throw new Error('Expected actual snapshot payload in compiled insert')
      saved = clone(value)
      return { rows: [], numAffectedRows: 1n }
    }
    throw new Error(`Unexpected SQL: ${query.sql}`)
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries, saved: () => saved, change: (next: ProactiveSettings) => { current = clone(next) } }
}

beforeEach(() => {
  promptPort.active.mockReset().mockImplementation(async (_tenantId: string, selected?: string) => ({
    id: selected ? 'selected-prompt' : 'default-prompt', profile_id: selected ?? 'default-profile',
    version: selected ? 3 : 2, content: selected ? 'Selected profile voice.' : 'Tenant default voice.',
  }))
})
afterEach(() => vi.restoreAllMocks())

describe('9.18 persona admission snapshots', () => {
  it.each([undefined, false])('keeps off (%s) content and its hash byte-identical to the old six-field contract', async include => {
    const f = fixture({ ...settings, ...(include === undefined ? {} : { include_sara_persona: include }) })
    try {
      const result = await admitProactiveSnapshot(f.db, input)
      const oldContent = { schema: 'sara.proactive.run.v1', user_id: userId, config_revision: 17,
        system_prompt: settings.system_prompt, model: settings.model, tool_denylist: settings.tool_denylist }
      expect(result).toEqual({ ...oldContent, source_turn_id: turnId,
        hash: createHash('sha256').update(JSON.stringify(oldContent)).digest('hex') })
      const { source_turn_id: _turn, hash: _hash, ...actualContent } = result!
      expect(JSON.stringify(actualContent)).toBe(JSON.stringify(oldContent))
      expect(f.saved()).toEqual(result)
      expect(result).not.toHaveProperty('persona_prefix')
      expect(promptPort.active).not.toHaveBeenCalled()
      expect(f.queries.some(query => query.sql.includes('from "agent"'))).toBe(false)
    } finally { await f.db.destroy() }
  })

  it.each([settings.system_prompt, ''])('resolves the same tenant default and selected B profile for on, with B prompt %j', async systemPrompt => {
    const f = fixture({ ...settings, system_prompt: systemPrompt, include_sara_persona: true })
    try {
      const snapshot = (await admitProactiveSnapshot(f.db, input))!
      expect(promptPort.active.mock.calls).toEqual([[tenantId], [tenantId, profileId]])
      const agentQuery = f.queries.find(query => query.sql.includes('from "agent"'))!
      expect(agentQuery.parameters).toEqual([tenantId, agentId])
      expect(snapshot.persona_prefix).toContain('scope="tenant_default"')
      expect(snapshot.persona_prefix).toContain('Tenant default voice.')
      expect(snapshot.persona_prefix).toContain('scope="selected_profile"')
      expect(snapshot.persona_prefix).toContain('Selected profile voice.')
      const text = proactivePrompt(snapshot)
      expect(text.startsWith(snapshot.persona_prefix! + PROACTIVE_PERSONA_FRAME + '\n\n' + systemPrompt)).toBe(true)
      expect(text).not.toContain('Shared SARA voice')
      expect(f.saved()).toEqual(snapshot)
      const { source_turn_id: _turn, hash, ...content } = snapshot
      expect(hash).toBe(createHash('sha256').update(JSON.stringify(content)).digest('hex'))
      f.change({ ...settings, system_prompt: 'Later owner change', include_sara_persona: true })
      promptPort.active.mockClear()
      expect(await admitProactiveSnapshot(f.db, input)).toEqual(snapshot)
      expect(promptPort.active).not.toHaveBeenCalled()
      expect(f.queries.filter(query => query.sql.startsWith('insert into "agent_session_pending_event"'))).toHaveLength(1)
    } finally { await f.db.destroy() }
  })

  it('rejects an empty off prompt before storing a snapshot or resolving persona', async () => {
    const f = fixture({ ...settings, system_prompt: '  ' })
    try {
      await expect(admitProactiveSnapshot(f.db, input)).rejects.toThrow('PROACTIVE_NEEDS_SETUP')
      expect(f.saved()).toBeUndefined()
      expect(promptPort.active).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })
})
