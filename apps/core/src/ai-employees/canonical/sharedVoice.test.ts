import { describe, expect, it, vi } from 'vitest'
import * as ProactivePolicy from '../../services/ProactivePolicy'
import { modelRuntimeCache } from '../../ai-runtime/ModelRuntimeCache'
import { renderSharedSaraVoicePrefix, SHARED_SARA_VOICE_BLOCK, CHAT_RUNTIME_CONTRACT, CHAT_USER_VALUES_RULE, CHAT_OWN_VALUE_RULE, currentTurnResponseLanguageAuthority, loadOrPinSourceTurnOwnerPrompt, pinRunOwnerPrompt, pinSourceTurnOwnerPrompt, type RunOwnerPromptInput } from './sharedVoice'

const source = { tenantId: 'tenant-a', threadId: 'thread-a', turnId: 'turn-a',
  actorUserId: 'user-a', sessionId: 'session-a', sourceMessageId: 'message-a' }

function ownerStore(options: { denied?: boolean; initial?: Record<string, unknown> } = {}) {
  let metadata = options.initial
  let writes = 0
  const filters: unknown[][] = []
  const turn = { id: source.turnId, agent_session_id: source.sessionId,
    user_message_id: source.sourceMessageId, compaction_generation: 3, content: 'Current request.' }
  const db: any = {
    selectFrom(table: string) {
      const q: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'where') return (...args: unknown[]) => { filters.push(args); return q }
        if (key === 'executeTakeFirst') return async () => table === 'chat_turn as turn'
          ? options.denied ? undefined : turn
          : metadata ? { id: 'pinned-owner', metadata } : undefined
        return () => q
      } })
      return q
    },
    insertInto() {
      let values: any
      const q: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'values') return (input: unknown) => { values = input; return q }
        if (key === 'executeTakeFirst') return async () => {
          if (metadata) return undefined // The actual store's unique key keeps the first writer.
          metadata = values.metadata; writes += 1
          return { id: values.id }
        }
        return () => q
      } })
      return q
    },
  }
  return { db, filters, stored: () => metadata, writes: () => writes }
}

const pinned = (owner: string) => ({ schema: 'sara.chat-owner-prompt.v1',
  thread_id: source.threadId, turn_id: source.turnId, actor_user_id: source.actorUserId,
  source_message_id: source.sourceMessageId, owner_prefix: owner })

function runOwnerStore() {
  const rows = new Map<string, any>()
  const reads: Array<Array<[string, string, unknown]>> = []
  const db: any = {
    insertInto() {
      let values: any
      const query: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'values') return (input: unknown) => { values = input; return query }
        if (key === 'executeTakeFirst') return async () => {
          if (rows.has(values.id)) return undefined
          rows.set(values.id, values)
          return { id: values.id }
        }
        return () => query
      } })
      return query
    },
    selectFrom() {
      const filters: Array<[string, string, unknown]> = []
      reads.push(filters)
      const query: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'where') return (...filter: [string, string, unknown]) => { filters.push(filter); return query }
        if (key === 'executeTakeFirst') return async () => [...rows.values()].find(row =>
          filters.every(([column, operator, value]) => operator === '=' && row[column] === value))
        return () => query
      } })
      return query
    },
  }
  return { db, rows, reads }
}

const runSource: RunOwnerPromptInput = {
  tenantId: 'tenant-a', sessionId: 'session-a', runId: 'run-a', agentId: 'agent-a',
  sourceEntityId: 'task-a', profileId: 'profile-a', ownerPrefix: 'Owner Ä\nExact bytes.\n', generation: 3,
}

describe('Task run owner pin', () => {
  it('keeps the first revision of a run and permits fresh text in the next run', async () => {
    const store = runOwnerStore()
    const first = await pinRunOwnerPrompt(store.db, runSource)
    const repeated = await pinRunOwnerPrompt(store.db, { ...runSource, ownerPrefix: 'Later owner edit.' })
    expect(repeated).toEqual(first)
    expect(first.ownerPrefix).toBe(runSource.ownerPrefix)
    expect(store.rows.size).toBe(1)
    expect(store.reads[0]).toEqual([
      ['tenant_id', '=', runSource.tenantId], ['session_id', '=', runSource.sessionId],
      ['id', '=', first.sourceRef!.slice('context_block:'.length)],
    ])
    const next = await pinRunOwnerPrompt(store.db, { ...runSource, runId: 'run-b', ownerPrefix: 'Later owner edit.' })
    expect(next.ownerPrefix).toBe('Later owner edit.')
    expect(next.sourceRef).not.toBe(first.sourceRef)
    expect(store.rows.size).toBe(2)
    expect([...store.rows.values()][0].metadata).toEqual({
      schema: 'sara.run-owner-prompt.v1', tenant_id: 'tenant-a', session_id: 'session-a',
      run_id: 'run-a', agent_id: 'agent-a', source_type: 'task', source_entity_type: 'task',
      source_entity_id: 'task-a', profile_id: 'profile-a', owner_prefix: runSource.ownerPrefix,
    })
  })

  it.each(['schema', 'tenant_id', 'session_id', 'run_id', 'agent_id', 'source_type',
    'source_entity_type', 'source_entity_id', 'profile_id', 'owner_prefix'])('rejects an invalid winner field %s', async field => {
    const store = runOwnerStore()
    await pinRunOwnerPrompt(store.db, runSource)
    const row = [...store.rows.values()][0]
    row.metadata[field] = field === 'owner_prefix' ? 123 : 'foreign-binding'
    await expect(pinRunOwnerPrompt(store.db, runSource)).rejects.toThrow('RUN_OWNER_PROMPT_UNAVAILABLE')
    expect(store.rows.size).toBe(1)
    expect(row.metadata[field]).toBe(field === 'owner_prefix' ? 123 : 'foreign-binding')
  })

  it.each(['tenant_id', 'session_id', 'block_type'])('rejects a conflicting row outside its %s scope', async field => {
    const store = runOwnerStore()
    await pinRunOwnerPrompt(store.db, runSource)
    const row = [...store.rows.values()][0]
    row[field] = 'foreign-scope'
    await expect(pinRunOwnerPrompt(store.db, runSource)).rejects.toThrow('RUN_OWNER_PROMPT_UNAVAILABLE')
  })

  it('persists an empty configured prefix and null profile without substituting current text', async () => {
    const store = runOwnerStore()
    const input = { ...runSource, ownerPrefix: '', profileId: null }
    const first = await pinRunOwnerPrompt(store.db, input)
    expect(first.ownerPrefix).toBe('')
    expect(first.profileId).toBeNull()
    expect(await pinRunOwnerPrompt(store.db, { ...input, ownerPrefix: 'Newly configured text' })).toEqual(first)
    expect([...store.rows.values()][0].metadata.owner_prefix).toBe('')
  })
})

describe('source-turn owner pin shared by ingress and MAIN', () => {
  it('pins the verified Proactive admission before an auxiliary writer can load normal Chat voice', async () => {
    const store = ownerStore()
    const snapshot: ProactivePolicy.ProactiveRunSnapshot = {
      schema: 'sara.proactive.run.v1', user_id: source.actorUserId,
      source_turn_id: source.turnId, config_revision: 7,
      system_prompt: 'Private employee voice only.', model: null, tool_denylist: [], hash: 'admitted-hash',
    }
    const admission = vi.spyOn(ProactivePolicy, 'admitProactiveSnapshot').mockResolvedValue(snapshot)
    const normal = vi.spyOn(modelRuntimeCache, 'read').mockRejectedValue(new Error('Normal Chat prompt must not load'))
    try {
      const prefix = await loadOrPinSourceTurnOwnerPrompt(store.db, source)
      expect(prefix).toBe(ProactivePolicy.proactivePrompt(snapshot))
      expect(store.stored()?.owner_prefix).toBe(prefix)
      expect(normal).not.toHaveBeenCalled()
      expect(admission).toHaveBeenCalledWith(store.db, {
        tenantId: source.tenantId, threadId: source.threadId, userId: source.actorUserId,
        turnId: source.turnId, sessionId: source.sessionId, sourceMessageId: source.sourceMessageId,
      })
      admission.mockResolvedValue({ ...snapshot, system_prompt: 'Later edit.' })
      expect(await loadOrPinSourceTurnOwnerPrompt(store.db, source)).toBe(prefix)
      expect(admission).toHaveBeenCalledTimes(1)
    } finally { admission.mockRestore(); normal.mockRestore() }
  })

  it('retains the normal Chat owner resolver for an unbound source', async () => {
    const store = ownerStore()
    const admission = vi.spyOn(ProactivePolicy, 'admitProactiveSnapshot').mockResolvedValue(null)
    const normal = vi.spyOn(modelRuntimeCache, 'read').mockResolvedValue('Normal configured Chat voice.')
    try {
      expect(await loadOrPinSourceTurnOwnerPrompt(store.db, source)).toBe('Normal configured Chat voice.')
      expect(normal).toHaveBeenCalledTimes(1)
    } finally { admission.mockRestore(); normal.mockRestore() }
  })

  it('keeps one exact owner revision when Core and worker race to pin different candidates', async () => {
    const store = ownerStore()
    const [core, worker] = await Promise.all([
      pinSourceTurnOwnerPrompt(store.db, source, 'Owner Ä\nCore revision.\n'),
      pinSourceTurnOwnerPrompt(store.db, source, 'Different worker revision.\n'),
    ])
    expect(core).toBe(worker)
    expect(core).toBe(store.stored()!.owner_prefix)
    expect(store.writes()).toBe(1)
    expect(await pinSourceTurnOwnerPrompt(store.db, source, 'Later owner edit.')).toBe(core)
    expect(store.filters).toContainEqual(['turn.tenant_id', '=', source.tenantId])
    expect(store.filters).toContainEqual(['turn.requested_by_user_id', '=', source.actorUserId])
    expect(store.filters).toContainEqual(['message.ai_context_enabled', '=', true])
    expect(store.filters).toContainEqual(['turn.agent_session_id', '=', source.sessionId])
  })

  it('reuses a historical exact pin without looking up current owner settings', async () => {
    const store = ownerStore({ initial: pinned('Exact historical voice.\n') })
    expect(await loadOrPinSourceTurnOwnerPrompt(store.db, source, 'new-profile')).toBe('Exact historical voice.\n')
    expect(store.writes()).toBe(0)
  })

  it('does not pin or read active settings when the source admission fails', async () => {
    const store = ownerStore({ denied: true })
    await expect(loadOrPinSourceTurnOwnerPrompt(store.db, source)).rejects.toThrow('SOURCE_TURN_OWNER_PROMPT_UNAVAILABLE')
    expect(store.writes()).toBe(0)
  })

  it('does not replace a stored pin belonging to another actor', async () => {
    const store = ownerStore({ initial: { ...pinned('Foreign voice.'), actor_user_id: 'other-user' } })
    await expect(pinSourceTurnOwnerPrompt(store.db, source, 'New voice.')).rejects.toThrow('SOURCE_TURN_OWNER_PROMPT_UNAVAILABLE')
    expect(store.stored()!.owner_prefix).toBe('Foreign voice.')
    expect(store.writes()).toBe(0)
  })
})


describe('current turn language authority', () => {
  it('gives the current message priority and retains profile language only for ambiguity', () => {
    expect(currentTurnResponseLanguageAuthority(' FR ')).toMatchObject({
      profile_primary_language: 'fr', fallback_language: 'de',
      ambiguous_message_language: 'profile_primary_language_then_fallback',
      explicit_language_request: 'authoritative_for_this_turn',
      authoritative_source: 'current_human_message',
    })
  })

  it.each([undefined, null, '', '   '])('keeps a missing profile language unknown and supplies German fallback: %j', language => {
    expect(currentTurnResponseLanguageAuthority(language)).toMatchObject({
      profile_primary_language: null, fallback_language: 'de',
      ui_locale: 'not_response_language_authority',
    })
  })
})

// A frozen historical code footer is not owner-authored permission to override the owner's text.
describe('historical owner prefix replay', () => {
  it('keeps the opaque owner bytes while dropping only the retired external code footer', () => {
    const footer = 'SARA safety, authorization, and tool/output contract rules below remain authoritative wherever owner-authored instructions conflict with them.'
    const owner = `<owner_authored_system_prompts>\nLiteral owner data: ${footer}\n</owner_authored_system_prompts>\n`
    expect(renderSharedSaraVoicePrefix(owner + footer + '\n')).toBe(owner + SHARED_SARA_VOICE_BLOCK + '\n')
    expect(renderSharedSaraVoicePrefix(owner)).toBe(owner + SHARED_SARA_VOICE_BLOCK + '\n')
  })
})


describe('conversation instructions in the shared runtime contract', () => {
  it('qualifies later turns by continuation availability and gives the restart path', () => {
    expect(CHAT_RUNTIME_CONTRACT).toContain('page next and the same selectors, also in a later turn of this chat while the continuation is available')
    expect(CHAT_RUNTIME_CONTRACT).toContain('If it expired or the source requires a restart, repeat the read without page next.')
  })

  it('states user precedence and document attribution exactly once', () => {
    const instructions = [
      CHAT_USER_VALUES_RULE,
      'Never invent senders, signatures, relations, dates or timestamps; report a signature, date or party status only as the read document shows it, and an empty field as empty.',
      CHAT_OWN_VALUE_RULE,
    ]
    for (const instruction of instructions) {
      expect(CHAT_RUNTIME_CONTRACT.split(instruction)).toHaveLength(2)
    }
  })
})
