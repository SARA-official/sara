import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { bindDataChangeOwnerStatement } from './dataChangeOwnerStatement'
import { resolveDataChangeHandles } from './dataChangeHandles'
import { bindDataChangeObservationContract } from './dataChangeProvenance'
import { DataChangeRefusal } from './dataChange'
import { getReferenceStore } from '../tools/executor/references'
import { resolveRecordChangeReference } from '../tools/executor/recordChangeReferences'
import type { CanonicalAgentExecutorInput, Db } from '../tools/executor/shared'

const alias = 'current_owner_statement'
const messageId = '33333333-3333-4333-8333-333333333333'
const body = 'Bitte ergänze: TEST spricht Deutsch. Zeichen wie .* bleiben wörtlich.'
const change = (quote: unknown = 'TEST spricht Deutsch') => ({
  entity: 'contact', fields: { preferred_language: 'de' },
  field_provenance: { preferred_language: { source_ref: alias, quote_or_reason: quote } },
})
function fixture(row: { id: string; content: string | null } | undefined = { id: messageId, content: body }) {
  const input: CanonicalAgentExecutorInput = {
    tenantId: 'tenant', userId: 'owner', agentId: 'agent', toolName: 'workspace_read', payload: {},
    runtime: { sessionId: 'session', runId: 'run', chatTurnId: 'turn', chatThreadId: 'thread', sourceMessageId: messageId },
  }
  const predicates: unknown[][] = []
  const expression = Object.assign((...args: unknown[]) => args, { or: (args: unknown[]) => ['or', args] })
  const query = {
    innerJoin: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
    where: vi.fn(function(this: unknown, ...args: unknown[]) {
      predicates.push(typeof args[0] === 'function' ? [args[0](expression)] : args)
      return this
    }),
    executeTakeFirst: vi.fn().mockResolvedValue(row),
  }
  const db = { selectFrom: vi.fn(() => query) }
  return { input, db: db as unknown as Db, selectFrom: db.selectFrom, query, predicates }
}

// Authored for Demo-first deployment; no tests or database calls run before owner Demo.
describe('current owner statement provenance binding', () => {
  it('pins the actual current message hash and exact authenticated active scope through existing provenance', async () => {
    const { input, db, query, predicates } = fixture()
    await bindDataChangeOwnerStatement(JSON.stringify(change()), input, db)
    expect(query.innerJoin.mock.calls).toEqual([
      ['chat_messages as message', 'message.id', 'turn.user_message_id'],
      ['chat_threads as thread', 'thread.id', 'turn.thread_id'],
    ])
    expect(query.select).toHaveBeenCalledWith(['message.id', 'message.content'])
    expect(predicates).toEqual([
      ['turn.id', '=', 'turn'], ['turn.tenant_id', '=', 'tenant'], ['thread.tenant_id', '=', 'tenant'],
      [['or', [['thread.visibility', '=', 'tenant'], ['thread.owner_user_id', '=', 'owner']]]],
      ['thread.is_archived', '=', false], ['turn.thread_id', '=', 'thread'], ['message.thread_id', '=', 'thread'],
      ['turn.user_message_id', '=', messageId], ['turn.requested_by_user_id', '=', 'owner'],
      ['turn.agent_session_id', '=', 'session'], ['turn.active_run_id', '=', 'run'],
      ['turn.status', '=', 'running'], ['turn.cancel_requested_at', 'is', null],
      ['message.role', '=', 'user'], ['message.ai_context_enabled', '=', true],
      ['message.superseded_by_message_id', 'is', null], ['message.deleted_at', 'is', null],
    ])
    const version = `observed_capture:${createHash('sha256').update(body).digest('hex')}`
    const binding = getReferenceStore(input).recordChangeReferences!.get(alias)!
    expect(binding).toEqual({ id: messageId, canonical_ref: `chat_message:${messageId}`,
      handle: 'record_owner_statement_1', kind: 'owner_statement', read: true, source_version: version,
      tenantId: 'tenant', actorId: 'owner', runId: 'run', turnId: 'turn', source_tool: alias })
    expect(JSON.stringify(binding)).not.toContain(body)
    // The private generated handle cannot bypass fresh alias quotation admission.
    expect(resolveRecordChangeReference(input, binding.handle)).toBeNull()
    const resolved = resolveDataChangeHandles(change(), input)
    expect(resolved.sourceVersions).toEqual({ [`chat_message:${messageId}`]: version })
    const contract = bindDataChangeObservationContract(resolved.change, [], resolved.sourceVersions)
    expect(contract.fieldProvenance?.preferred_language).toEqual({
      source_ref: `chat_message:${messageId}`, quote_or_reason: 'TEST spricht Deutsch', sourceVersion: version,
    })
  })

  it('does no database read or reference-store initialization without the exact alias', async () => {
    const { input, db, selectFrom } = fixture()
    for (const value of [null, 'not JSON', {}, { field_provenance: {} },
      { field_provenance: { gender: { source_ref: 'record_asset_1', quote_or_reason: 'literal' } } }])
      await bindDataChangeOwnerStatement(value, input, db)
    expect(selectFrom).not.toHaveBeenCalled()
    expect(input.referenceStore).toBeUndefined()
  })

  it.each(['', '   ', 'TEST.*Deutsch', 'TEST spricht deutsch', 'older message text', null])(
    'refuses a missing or nonliteral quotation: %s', async quote => {
      const { input, db } = fixture()
      await expect(bindDataChangeOwnerStatement(change(quote), input, db)).rejects.toBeInstanceOf(DataChangeRefusal)
      expect(getReferenceStore(input).recordChangeReferences?.has(alias)).not.toBe(true)
    },
  )

  it('requires every alias field to quote the current body and treats regex characters literally', async () => {
    const { input, db } = fixture()
    await bindDataChangeOwnerStatement(change('.*'), input, db)
    const invalid = change()
    Object.assign(invalid.field_provenance, { gender: { source_ref: alias, quote_or_reason: 'not in body' } })
    await expect(bindDataChangeOwnerStatement(invalid, input, db)).rejects.toBeInstanceOf(DataChangeRefusal)
    expect(resolveRecordChangeReference(input, alias)).toBeNull()
  })

  it('does not let a whitespace-padded alias reuse an older binding without checking its quote', async () => {
    const { input, db } = fixture()
    await bindDataChangeOwnerStatement(change(), input, db)
    const padded = change('not in body')
    padded.field_provenance.preferred_language.source_ref = ` ${alias} `
    await expect(bindDataChangeOwnerStatement(padded, input, db)).rejects.toBeInstanceOf(DataChangeRefusal)
    expect(resolveRecordChangeReference(input, alias)).toBeNull()
  })

  it('refuses unavailable/replaced messages and removes any prior binding instead of reusing it', async () => {
    const { input, db, query } = fixture()
    await bindDataChangeOwnerStatement(change(), input, db)
    for (const row of [undefined, { id: messageId, content: null }]) {
      query.executeTakeFirst.mockResolvedValueOnce(row)
      await expect(bindDataChangeOwnerStatement(change(), input, db)).rejects.toBeInstanceOf(DataChangeRefusal)
      expect(resolveRecordChangeReference(input, alias)).toBeNull()
    }
  })

  it.each(['tenantId', 'userId', 'runId', 'chatTurnId'])(
    'never reuses an alias after %s changes and the fresh authenticated read fails', async field => {
      const { input, db, query } = fixture()
      await bindDataChangeOwnerStatement(change(), input, db)
      if (field === 'tenantId' || field === 'userId') input[field] = 'foreign'
      else if (field === 'runId' || field === 'chatTurnId') input.runtime![field] = 'foreign'
      expect(resolveRecordChangeReference(input, alias)).toBeNull()
      query.executeTakeFirst.mockResolvedValueOnce(undefined)
      await expect(bindDataChangeOwnerStatement(change(), input, db)).rejects.toBeInstanceOf(DataChangeRefusal)
      expect(getReferenceStore(input).recordChangeReferences?.has(alias)).toBe(false)
    },
  )

  it('replaces a forged stored alias with the freshly read message identity', async () => {
    const { input, db } = fixture()
    await bindDataChangeOwnerStatement(change(), input, db)
    const binding = getReferenceStore(input).recordChangeReferences!.get(alias)!
    binding.canonical_ref = 'chat_message:forged'
    binding.source_version = 'forged'
    await bindDataChangeOwnerStatement(change(), input, db)
    expect(resolveRecordChangeReference(input, alias)?.canonical_ref).toBe(`chat_message:${messageId}`)
    expect(resolveRecordChangeReference(input, alias)?.source_version).not.toBe('forged')
  })

  it('refuses incomplete runtime identity and use outside contact changes without querying', async () => {
    const { input, db, selectFrom } = fixture()
    await expect(bindDataChangeOwnerStatement({ ...change(), entity: 'task' }, input, db)).rejects.toBeInstanceOf(DataChangeRefusal)
    input.runtime!.sourceMessageId = null
    await expect(bindDataChangeOwnerStatement(change(), input, db)).rejects.toBeInstanceOf(DataChangeRefusal)
    expect(selectFrom).not.toHaveBeenCalled()
  })
})
