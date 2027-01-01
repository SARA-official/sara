import { env } from '../../config/env'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { CHAT_MESSAGE_SEMANTIC_TYPES, workspaceRecordSourceTitle } from '@sara/contracts'
import { createHash } from 'node:crypto'
import { currentTurnResponseLanguageAuthority, renderSharedSaraVoicePrefix, SHARED_SARA_VOICE_BLOCK } from '../../ai-employees/canonical/sharedVoice'
import {
  unlinkedChatSourceNames,
  chatSourceOmissionLabel,
  recordChatSourceOmission,
  generateChatCalendarCoverageHint,
  generateChatTurnUnderstanding,
  resolveChatUtilityDispatch,
  generateChatTurnFeedback,
  chatFeedbackReceiptSchema,
  chatUnderstandingOutputSchema,
  buildChatTurnFeedbackRequest,
  renderChatFeedbackTapeMessages,
  renderChatFeedbackContinuation,
  collectStoppedChatReply,
  completedWriteInterruptionNotice,
  generateChatToolIntentAdvisory,
  CHAT_TOOL_INTENT_JEV_ADVISORY,
  backgroundHandoffSemanticFields,
  capabilityHandoffSemanticFields,
  capabilityUnverifiedSemanticFields,
  capabilityWithheldUnverifiedSemanticFields,
  CHAT_MESSAGE_KEYS,
  discloseUnverifiedChatCapabilities,
  CHAT_RUN_FAILURE_REASONS,
  CHAT_TERMINAL_RUNTIME_STATUSES,
  evidenceResearchHandoffSemanticFields,
  persistChatSemanticNotice,
  runFailedSemanticFields,
  runStoppedSemanticFields,
  runtimeStatusSemanticFields,
  supersedeBackgroundHandoff,
} from './chatSemanticMessages'

/**
 * The catalogue the backend addresses.
 *
 * Every key here must exist verbatim in `apps/web/messages/{en,de}/chat.json`, because the backend
 * never sends copy — it sends this key and its parameters, and the frontend renders whatever it
 * names. A key introduced without copy renders as its own name, so the two files are read here
 * rather than trusted.
 */
const MESSAGES_ROOT = join(__dirname, '../../../../../apps/web/messages')

function catalogueValue(locale: 'en' | 'de', key: string): unknown {
  const catalogue = JSON.parse(
    readFileSync(join(MESSAGES_ROOT, locale, 'chat.json'), 'utf8')
  ) as Record<string, unknown>
  /* Keys are fully qualified against the `chat` namespace, which is the file itself. */
  const path = key.split('.').slice(1)
  return path.reduce<unknown>(
    (node, segment) =>
      node && typeof node === 'object' ? (node as Record<string, unknown>)[segment] : undefined,
    catalogue
  )
}

describe('chat source omission names', () => {
  const cases = [
    { language: 'de', names: ['Mail: TEST Betreff', 'Dokument: TEST Datei.pdf', 'Aufgabe: TEST Aufgabe'], unnamed: '2 Mails ohne Betreff' },
    { language: 'en', names: ['Mail: TEST Betreff', 'Document: TEST Datei.pdf', 'Task: TEST Aufgabe'], unnamed: '2 emails without a subject' },
  ] as const

  it.each(cases)('keeps all names in $language', ({ language, names }) => {
    const sources = [
      { family: 'email_message', title: 'TEST Betreff' },
      { family: 'asset', title: 'TEST Datei.pdf' },
      { family: 'task', title: 'TEST Aufgabe' },
    ]
    const omissions = sources.map(({ family, title }) => recordChatSourceOmission(family, 'no_match', title))
    const labels = new Map(omissions.map((omission, index) => [
      omission, chatSourceOmissionLabel(sources[index]!.title, omission.family, language)!,
    ] as const))
    expect(unlinkedChatSourceNames(language, { omissions: [], labels })).toEqual([])
    expect(unlinkedChatSourceNames(language, { omissions, labels })).toEqual(names)
  })

  it.each(cases)('groups raw titles by family in $language', ({ language, unnamed }) => {
    const refs = ['email_message:a00a0000-0000-4000-8000-000000000001', 'record_email_message_34']
    const omissions = refs.map(ref => recordChatSourceOmission('email_message', 'no_match', ref))
    for (const ref of [...refs, 'Quelle 1']) expect(chatSourceOmissionLabel(ref, 'email_message', language)).toBeNull()
    expect(unlinkedChatSourceNames(language, { omissions: [...omissions, omissions[0]!] })).toEqual([unnamed])
  })

  it('uses the available date from the authorized source title and preserves it when another omission is added', () => {
    const ref = 'email_message:a00a0000-0000-4000-8000-000000000001'
    const mail = recordChatSourceOmission('email_message', 'ambiguous', ref)
    const title = workspaceRecordSourceTitle({ ref, subject: ref, timestamp: '2026-12-09T23:30:00Z' })
    const label = chatSourceOmissionLabel(ref, mail.family, 'de', [title])
    expect(label).toBe('Mail (10.12.2026)')
    const names = unlinkedChatSourceNames('de', { omissions: [mail], labels: new Map([[mail, label!]]) })
    expect(unlinkedChatSourceNames('de', {
      omissions: [recordChatSourceOmission('task', 'no_match', 'task:b'), mail], previous: { names, omissions: [mail] },
    })).toEqual(['Mail (10.12.2026)', '1 Aufgabe ohne Titel'])
  })
})

describe('chat semantic message vocabulary', () => {
  it('freezes every catalogue key the backend addresses', () => {
    expect(CHAT_MESSAGE_KEYS).toEqual({
      artifactCard: 'chat.artifact.card.label',
      backgroundHandoff: 'chat.runtime.backgroundHandoff',
      capabilityUnverified: 'chat.notice.capabilityUnverified',
      capabilityWithheldUnverified: 'chat.notice.capabilityWithheldUnverified',
      capabilityHandoff: 'chat.runtime.capabilityHandoff',
      evidenceResearchHandoff: 'chat.runtime.evidenceResearchHandoff',
      runFailed: 'chat.notice.runFailed',
      providerFailed: 'chat.notice.providerFailed',
      preparationFailed: 'chat.notice.preparationFailed',
      writeInterrupted: 'chat.notice.writeInterrupted',
      writeInterruptedTask: 'chat.notice.writeInterruptedTask',
      webSearchFailed: 'chat.notice.webSearchFailed',
      preparationAborted: 'chat.runtime.preparationAborted',
      stopped: 'chat.runtime.stopped',
      terminalStatus: 'chat.runtime.terminalStatus',
    })
  })

  it.each(Object.values(CHAT_MESSAGE_KEYS))('carries English and German copy for %s', (key) => {
    expect(typeof catalogueValue('en', key), `${key} missing from messages/en/chat.json`).toBe(
      'string'
    )
    expect(typeof catalogueValue('de', key), `${key} missing from messages/de/chat.json`).toBe(
      'string'
    )
  })

  it('names the unverified capabilities and does not claim they are gone', () => {
    const fields = capabilityUnverifiedSemanticFields(['source_summary_create', 'tool_broker_harness'])

    expect(fields.semantic_type).toBe('system_notice')
    expect(fields.message_key).toBe(CHAT_MESSAGE_KEYS.capabilityUnverified)
    /* Sorted, so the same degradation produces the same row rather than a params permutation. */
    expect(fields.message_params.capabilities).toBe('source_summary_create, tool_broker_harness')
    expect(fields.message_params.count).toBe(2)
  })

  it('withholds an unverified internal capability without putting its identity in payload', () => {
    expect(capabilityWithheldUnverifiedSemanticFields()).toEqual({
      semantic_type: 'system_notice',
      message_key: CHAT_MESSAGE_KEYS.capabilityWithheldUnverified,
      message_params: {},
      superseded_by_message_id: null,
    })
  })

  it('branches the closed reason and status vocabularies in both locales', () => {
    for (const locale of ['en', 'de'] as const) {
      const runFailed = String(catalogueValue(locale, CHAT_MESSAGE_KEYS.runFailed))
      for (const reason of CHAT_RUN_FAILURE_REASONS) {
        expect(runFailed, `${locale}: ${reason}`).toContain(`${reason} {`)
      }
      expect(runFailed).toContain('other {')

      const terminal = String(catalogueValue(locale, CHAT_MESSAGE_KEYS.terminalStatus))
      for (const status of CHAT_TERMINAL_RUNTIME_STATUSES.filter(
        (candidate) => candidate !== 'failed'
      )) {
        expect(terminal, `${locale}: ${status}`).toContain(`${status} {`)
      }
      /* `failed` is the fall-through, so it is answered by `other` rather than by its own branch. */
      expect(terminal).toContain('other {')
    }
  })

  it('emits only semantic types the frozen contract allows', () => {
    const emitted = [
      backgroundHandoffSemanticFields('run-1'),
      capabilityHandoffSemanticFields('run-1'),
      evidenceResearchHandoffSemanticFields('run-1'),
      runFailedSemanticFields('worker_failed'),
      runStoppedSemanticFields('run-1'),
      runtimeStatusSemanticFields('failed', 'run-1'),
    ]
    for (const fields of emitted) {
      expect(CHAT_MESSAGE_SEMANTIC_TYPES).toContain(fields.semantic_type)
      expect(fields.superseded_by_message_id).toBeNull()
    }
  })
})

describe('chat semantic message emitters', () => {
  it('marks a background handoff with its run', () => {
    expect(backgroundHandoffSemanticFields('run-42')).toEqual({
      semantic_type: 'background_handoff',
      message_key: 'chat.runtime.backgroundHandoff',
      message_params: { runId: 'run-42' },
      superseded_by_message_id: null,
    })
  })

  it('omits a run parameter it does not have rather than interpolating an empty one', () => {
    expect(backgroundHandoffSemanticFields(null).message_params).toEqual({})
    expect(runStoppedSemanticFields('').message_params).toEqual({})
  })

  it('marks a reader-stopped run as a system notice, not an error', () => {
    expect(runStoppedSemanticFields('run-7')).toEqual({
      semantic_type: 'system_notice',
      message_key: 'chat.runtime.stopped',
      message_params: { runId: 'run-7' },
      superseded_by_message_id: null,
    })
  })

  it.each([
    ['failed', 'failed'],
    ['escalated', 'escalated'],
    ['blocked', 'blocked'],
    ['something_new', 'failed'],
  ])('carries the terminal runtime status %s as %s', (status, expected) => {
    expect(runtimeStatusSemanticFields(status, 'run-9')).toEqual({
      semantic_type: 'runtime_status',
      message_key: 'chat.runtime.terminalStatus',
      message_params: { statusKey: expected, runId: 'run-9' },
      superseded_by_message_id: null,
    })
  })

  it.each(CHAT_RUN_FAILURE_REASONS)('carries the failure reason %s verbatim', (reason) => {
    expect(runFailedSemanticFields(reason)).toEqual({
      semantic_type: 'error_notice',
      message_key: 'chat.notice.runFailed',
      message_params: { reason, ...(reason === 'context_capacity' ? { hasPartialReply: 'no', partialReply: '' } : {}) },
      superseded_by_message_id: null,
    })
  })

  it('keeps a retained capacity partial exact and explicitly incomplete without changing other failures', () => {
    const partial = '  Bereits erzeugt: **Befund**\n[S1](https://example.test/source)\n'
    expect(runFailedSemanticFields('context_capacity', undefined, partial).message_params).toEqual({
      reason: 'context_capacity', hasPartialReply: 'yes', partialReply: partial,
    })
    expect(runFailedSemanticFields('worker_failed', undefined, partial).message_params).toEqual({ reason: 'worker_failed' })
  })

  it('narrows a reason outside the closed vocabulary to the branch the catalogue answers', () => {
    expect(runFailedSemanticFields('invented_reason').message_params).toEqual({ reason: 'other' })
  })
})

/** A Kysely stand-in that records what a writer asked the database to do. */
function fakeDb(options: {
  existingNotice?: { id: string }
  turnFinalMessageId?: string | null
  turn?: Record<string, unknown> | null
  session?: Record<string, unknown> | null
  run?: Record<string, unknown> | null
  beforeLock?: () => Promise<void>
  beforeInsert?: () => Promise<void>
} = {}) {
  const inserted: Record<string, unknown>[] = []
  const updates: Record<string, unknown>[] = []
  const filters: [string, string, unknown][] = []
  const events: string[] = []
  const turn = options.turn === null ? null : {
    final_message_id: options.turnFinalMessageId ?? null,
    status: 'running', cancel_requested_at: null,
    agent_session_id: 'session-1', active_run_id: 'run-1', ...options.turn,
  }

  const selectChain = (row: unknown) => {
    const chain: Record<string, unknown> = {
      select: () => chain,
      where: (column: string, operator: string, value?: unknown) => {
        filters.push([column, operator, value])
        return chain
      },
      forUpdate: () => {
        events.push('turn-lock')
        return chain
      },
      forNoKeyUpdate: () => {
        events.push('turn-lock')
        return chain
      },
      executeTakeFirst: async () => {
        if (row === turn && options.beforeLock) await options.beforeLock()
        return row
      },
    }
    return chain
  }

  const db = {
    transaction: () => ({ execute: async (callback: (trx: unknown) => Promise<unknown>) => {
      events.push('transaction-start')
      try {
        const result = await callback(db)
        events.push('transaction-commit')
        return result
      } catch (error) {
        inserted.length = 0
        events.push('transaction-rollback')
        throw error
      }
    } }),
    selectFrom: (table: string) => {
      events.push(`select:${table}`)
      return selectChain(table === 'chat_turn' ? turn
        : table === 'agent_session' ? options.session === null ? null : {
          id: 'session-1', active_run_id: 'run-1', status: 'active', decision_state: null, ...options.session,
        }
        : table === 'agent_session_run' ? options.run === null ? null : {
          id: 'run-1', session_id: 'session-1', chat_turn_id: 'turn-1', finished_at: null,
          stop_reason: null, decision_state_after: null, ...options.run,
        }
        : options.existingNotice)
    },
    insertInto: () => {
      const chain: Record<string, unknown> = {
        values: (row: Record<string, unknown>) => {
          inserted.push(row)
          return chain
        },
        returning: () => chain,
        executeTakeFirst: async () => {
          events.push('insert')
          await options.beforeInsert?.()
          return { id: 'inserted-message' }
        },
      }
      return chain
    },
    updateTable: () => {
      const chain: Record<string, unknown> = {
        set: (row: Record<string, unknown>) => {
          updates.push(row)
          return chain
        },
        where: (columnOrBuilder: unknown, operator?: string, value?: unknown) => {
          if (typeof columnOrBuilder === 'string') {
            filters.push([columnOrBuilder, operator ?? '', value])
          }
          return chain
        },
        execute: async () => [],
      }
      return chain
    },
  }

  return { db: db as never, inserted, updates, filters, events, turn }
}

describe('discloseUnverifiedChatCapabilities', () => {
  function recordingDb() {
    const inserted: Array<Record<string, unknown>> = []
    /* `where` chains an unknown number of times, so the stub answers any depth. */
    const query: any = {
      select: () => query,
      where: () => query,
      executeTakeFirst: async () => undefined,
    }
    return {
      inserted,
      db: {
        selectFrom: () => query,
        insertInto: () => ({
          values: (row: Record<string, unknown>) => {
            inserted.push(row)
            return { returning: () => ({ executeTakeFirst: async () => ({ id: 'notice-1' }) }) }
          },
        }),
      } as any,
    }
  }

  it('tells the reader which capabilities it could not verify', async () => {
    const { db, inserted } = recordingDb()
    const disclosed = await discloseUnverifiedChatCapabilities({
      db,
      probes: [
        { capability: 'tool_broker_harness', probe_status: 'undetermined' },
        { capability: 'source_summary_create', probe_status: 'undetermined' },
      ],
      threadId: 'thread-1',
      runId: 'run-1',
    })

    expect(disclosed).toEqual(['tool_broker_harness', 'source_summary_create'])
    expect(inserted).toHaveLength(1)
    expect(inserted[0].message_key).toBe(CHAT_MESSAGE_KEYS.capabilityUnverified)
    expect(inserted[0].semantic_type).toBe('system_notice')
    /* Body is null on purpose: the row is inert in the model context (CHAT-009 / I3). */
    expect(inserted[0].content).toBeNull()
  })

  it('stays silent for a determined answer, however unwelcome', async () => {
    const { db, inserted } = recordingDb()
    const disclosed = await discloseUnverifiedChatCapabilities({
      db,
      probes: [
        { capability: 'tool_broker_harness', probe_status: 'determined', decision: 'withheld' },
      ],
      threadId: 'thread-1',
      runId: 'run-1',
    })

    /* A deliberately disabled capability is a constant of the deployment, not per-turn news. */
    expect(disclosed).toEqual([])
    expect(inserted).toEqual([])
  })

  it.each([undefined, 'public_web_search_provider_readiness'] as const)(
    'uses only the fixed Public Web human label when the probe label is %s',
    async (label) => {
      const rawErrorPayload = 'credential key=raw-secret provider=brave internal_tool=web_search'
      const { db, inserted } = recordingDb()
      const disclosed = await discloseUnverifiedChatCapabilities({
        db,
        probes: [
          {
            capability: 'public_web_search_provider_readiness',
            ...(label === undefined ? {} : { label }),
            probe_status: 'undetermined',
            probe_error: rawErrorPayload,
            decision: 'available_unverified',
          },
        ],
        threadId: 'thread-1',
        runId: 'run-1',
      })

      expect(disclosed).toEqual(['Public Web Search'])
      expect(inserted).toHaveLength(1)
      expect(inserted[0]).toMatchObject({
        content: null,
        semantic_type: 'system_notice',
        message_key: CHAT_MESSAGE_KEYS.capabilityUnverified,
        message_params: { capabilities: 'Public Web Search', count: 1 },
      })
      expect(JSON.stringify(inserted[0])).not.toMatch(
        /public_web_search_provider_readiness|raw-secret|credential|brave|web_search/i
      )
    }
  )

  it.each(['atomic_context_read', 'opportunity_research', 'evidence_dossier_create', 'memory_firewall'])(
    'persists a payload-free notice for a withheld %s probe failure',
    async (capability) => {
      const rawErrorPayload = 'RAW_ATOMIC_ROLLOUT_SECRET_STACKTRACE_0932'
      const { db, inserted } = recordingDb()
      const disclosed = await discloseUnverifiedChatCapabilities({
        db,
        probes: [
          {
            capability,
            probe_status: 'undetermined',
            probe_error: rawErrorPayload,
            decision: 'withheld_unverified',
          },
        ],
        threadId: 'thread-1',
        runId: 'run-1',
      })

      expect(disclosed).toEqual([capability])
      expect(inserted).toHaveLength(1)
      expect(inserted[0]).toMatchObject({
        content: null,
        semantic_type: 'system_notice',
        message_key: CHAT_MESSAGE_KEYS.capabilityWithheldUnverified,
        message_params: {},
      })
      expect(JSON.stringify(inserted[0])).not.toContain(capability)
      expect(JSON.stringify(inserted[0])).not.toContain(rawErrorPayload)
    }
  )

  it('never lets a failed disclosure take down the turn it describes', async () => {
    const failingDb = {
      selectFrom: () => {
        throw new Error('connection terminated unexpectedly')
      },
    } as any
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const disclosed = await discloseUnverifiedChatCapabilities({
      db: failingDb,
      probes: [{ capability: 'tool_broker_harness', probe_status: 'undetermined' }],
      threadId: 'thread-1',
      runId: 'run-1',
    })

    expect(disclosed).toEqual(['tool_broker_harness'])
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})

describe('persistChatSemanticNotice', () => {
  const handoff = (db: never, overrides: Record<string, unknown> = {}) => persistChatSemanticNotice({
    db, tenantId: 'tenant-1', threadId: 'thread-1', turnId: 'turn-1',
    sessionId: 'session-1', runId: 'run-1', fields: backgroundHandoffSemanticFields('run-1'), ...overrides,
  })

  it('compiles the PostgreSQL turn lock and every notice read/write on the same transaction', async () => {
    const queries: CompiledQuery[] = []
    const events: string[] = []
    const driver = new DummyDriver()
    driver.beginTransaction = async () => { events.push('begin') }
    driver.commitTransaction = async () => { events.push('commit') }
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        events.push(query.sql)
        if (query.sql.includes('from "chat_turn"')) return { rows: [{ status: 'running',
          final_message_id: null, cancel_requested_at: null, agent_session_id: 'session-1', active_run_id: 'run-1' }] }
        if (query.sql.includes('from "agent_session"')) return { rows: [{ id: 'session-1',
          status: 'active', decision_state: null, active_run_id: 'run-1' }] }
        if (query.sql.includes('from "agent_session_run"')) return { rows: [{ id: 'run-1',
          finished_at: null, stop_reason: null, decision_state_after: null }] }
        return { rows: query.sql.startsWith('insert into') ? [{ id: 'inserted-message' }] : [] }
      },
      streamQuery: async function* () { throw new Error('unused') },
    })
    const db = new Kysely<any>({ dialect: {
      createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
      createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    expect(await handoff(db as never)).toEqual({ id: 'inserted-message' })
    expect(queries[0].sql).toContain('where "tenant_id" = $1 and "thread_id" = $2 and "id" = $3 for no key update')
    expect(queries[0].parameters).toEqual(['tenant-1', 'thread-1', 'turn-1'])
    expect(queries[2].parameters).toEqual(['tenant-1', 'session-1', 'turn-1', 'run-1'])
    expect(queries[3].sql).toContain('from "chat_messages"')
    expect(queries[4].sql).toContain('insert into "chat_messages"')
    expect(events[0]).toBe('begin')
    expect(events.at(-1)).toBe('commit')
    await db.destroy()
  })

  it('holds the exact tenant/thread/turn lock through duplicate lookup and insertion', async () => {
    const { db, events, filters } = fakeDb()
    await handoff(db)
    expect(filters).toContainEqual(['tenant_id', '=', 'tenant-1'])
    expect(filters).toContainEqual(['thread_id', '=', 'thread-1'])
    expect(filters).toContainEqual(['id', '=', 'turn-1'])
    expect(events[0]).toBe('transaction-start')
    expect(events.indexOf('turn-lock')).toBeLessThan(events.indexOf('select:chat_messages'))
    expect(events.indexOf('turn-lock')).toBeGreaterThan(-1)
    expect(events.indexOf('insert')).toBeLessThan(events.indexOf('transaction-commit'))
  })

  it('observes a finalizer that committed while the notice waited for the turn lock', async () => {
    const fixture = fakeDb({ beforeLock: async () => { fixture.turn!.final_message_id = 'final-1' } })
    expect(await handoff(fixture.db)).toBeNull()
    expect(fixture.inserted).toEqual([])
  })

  it.each([
    { turn: null }, { turn: { status: 'completed' } }, { turn: { status: 'failed' } },
    { turn: { status: 'cancelled' } }, { turn: { status: 'queued' } },
    { turn: { status: 'unknown' } }, { turn: { cancel_requested_at: new Date() } },
    { turn: { active_run_id: 'newer-run' } }, { turn: { agent_session_id: 'other-session' } },
    { session: null }, { run: null }, { session: { status: 'completed' } },
    { session: { decision_state: 'blocked' } }, { session: { active_run_id: 'newer-run' } },
    { run: { finished_at: new Date(), stop_reason: 'done' } },
    { run: { finished_at: undefined } }, { run: { decision_state_after: 'unknown', stop_reason: null } },
    { turn: { status: 'background' }, run: { finished_at: null,
      stop_reason: 'background_tool_handoff', decision_state_after: 'waiting_for_ai' } },
  ])('denies missing, stale, terminal or uncertain liveness: %j', async (options) => {
    const { db, inserted } = fakeDb(options)
    expect(await handoff(db)).toBeNull()
    expect(inserted).toEqual([])
  })

  it.each(['tenantId', 'turnId', 'runId', 'sessionId'])(
    'does not infer current liveness without %s', async (key) => {
      const { db, inserted } = fakeDb()
      expect(await handoff(db, { [key]: null })).toBeNull()
      expect(inserted).toEqual([])
    }
  )

  it('preserves an unfinished Chat run after the session reaches active done_candidate', async () => {
    const { db, inserted } = fakeDb({ session: { status: 'active', decision_state: 'done_candidate' } })
    expect(await handoff(db)).toEqual({ id: 'inserted-message' })
    expect(inserted).toHaveLength(1)
  })

  it.each(['runtime_timeout', 'stale_progress_timeout', 'queue_wait_timeout', 'worker_failed', 'escalate', 'unknown_terminal'])(
    'denies terminal run %s without maintaining another terminal reason vocabulary', async (reason) => {
      const { db, inserted } = fakeDb({ run: { finished_at: new Date(), stop_reason: reason, decision_state_after: reason } })
      expect(await handoff(db)).toBeNull()
      expect(inserted).toEqual([])
    }
  )

  it('preserves a genuine background dependency after its origin run yielded', async () => {
    const { db, inserted } = fakeDb({ turn: { status: 'background' },
      session: { status: 'yielding', decision_state: 'waiting_for_ai' },
      run: { finished_at: new Date(), stop_reason: 'background_tool_handoff', decision_state_after: 'waiting_for_ai' },
    })
    expect(await handoff(db)).toEqual({ id: 'inserted-message' })
    expect(inserted).toHaveLength(1)
  })

  it('does not duplicate an ongoing notice while holding the turn lock', async () => {
    const { db, inserted, events } = fakeDb({ existingNotice: { id: 'existing-handoff' } })
    expect(await handoff(db)).toEqual({ id: 'existing-handoff' })
    expect(inserted).toEqual([])
    expect(events).toContain('turn-lock')
  })

  it('does not persist when the observer disconnects while waiting for the lock', async () => {
    const controller = new AbortController()
    const { db, inserted } = fakeDb({ beforeLock: async () => controller.abort() })
    expect(await handoff(db, { signal: controller.signal })).toBeNull()
    expect(inserted).toEqual([])
  })

  it('rolls back a notice if the observer disconnects while insertion is awaiting', async () => {
    const controller = new AbortController()
    const { db, inserted, events } = fakeDb({ beforeInsert: async () => controller.abort() })
    expect(await handoff(db, { signal: controller.signal })).toBeNull()
    expect(inserted).toEqual([])
    expect(events).toContain('transaction-rollback')
  })

  it('writes a keyed notice with no content and no assistant role', async () => {
    const { db, inserted } = fakeDb({})

    await persistChatSemanticNotice({
      db,
      threadId: 'thread-1',
      sessionId: 'session-1',
      runId: 'run-1',
      turnId: 'turn-1',
      tenantId: 'tenant-1',
      fields: backgroundHandoffSemanticFields('run-1'),
    })

    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({
      thread_id: 'thread-1',
      role: 'system',
      content: null,
      reasoning_content: null,
      agent_session_id: 'session-1',
      agent_session_run_id: 'run-1',
      chat_turn_id: 'turn-1',
      semantic_type: 'background_handoff',
      message_key: 'chat.runtime.backgroundHandoff',
      message_params: { runId: 'run-1' },
      superseded_by_message_id: null,
    })
  })

  it('writes nothing a second time for the same thread, key, and run', async () => {
    const { db, inserted } = fakeDb({ existingNotice: { id: 'already-there' } })

    const result = await persistChatSemanticNotice({
      db,
      threadId: 'thread-1',
      runId: 'run-1',
      fields: runStoppedSemanticFields('run-1'),
    })

    expect(result).toEqual({ id: 'already-there' })
    expect(inserted).toHaveLength(0)
  })

  it('says nothing beside a turn that already finalized a message of its own', async () => {
    const { db, inserted } = fakeDb({ turnFinalMessageId: 'final-message' })

    const result = await persistChatSemanticNotice({
      db,
      threadId: 'thread-1',
      turnId: 'turn-1',
      runId: 'run-1',
      fields: runtimeStatusSemanticFields('failed', 'run-1'),
    })

    expect(result).toBeNull()
    expect(inserted).toHaveLength(0)
  })
})

describe('supersedeBackgroundHandoff', () => {
  it('points the open placeholder at the message that replaced it', async () => {
    const { db, updates, filters } = fakeDb({})

    await supersedeBackgroundHandoff({
      db,
      threadId: 'thread-1',
      turnId: 'turn-1',
      runId: 'run-1',
      supersedingMessageId: 'reply-1',
    })

    expect(updates).toEqual([{ superseded_by_message_id: 'reply-1' }])
    expect(filters).toContainEqual(['semantic_type', '=', 'background_handoff'])
    expect(filters).toContainEqual(['superseded_by_message_id', 'is', null])
    expect(filters).toContainEqual(['id', '!=', 'reply-1'])
  })

  it('supersedes nothing when neither a turn nor a run identifies the placeholder', async () => {
    const { db, updates } = fakeDb({})

    await supersedeBackgroundHandoff({
      db,
      threadId: 'thread-1',
      turnId: null,
      runId: null,
      supersedingMessageId: 'reply-1',
    })

    expect(updates).toHaveLength(0)
  })
})

describe('semantic emitters are wired at their emission points', () => {
  const source = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8')

  it('persists the stopped, terminal-status, and background-handoff notices from the stream route', () => {
    const stream = source('routes/chat/stream.ts')
    expect(stream).toContain('runStoppedSemanticFields(canonicalAgentReply.runId)')
    expect(stream).toContain('runtimeStatusSemanticFields(')
    expect(stream).toContain('backgroundHandoffSemanticFields(handoffRunId)')
  })

  it('stamps the failure rows the lifecycle and recovery services already write', () => {
    expect(source('services/chat/ChatTurnLifecycleService.ts')).toContain(
      ': runFailedSemanticFields(input.reason)'
    )
    expect(source('services/chat/ChatTurnLifecycleService.ts')).toContain('providerFailedSemanticFields(input.providerFailure, recoveredReply?.content)')
    expect(source('services/AiEmployeeChatRunRecoveryService.ts')).toContain(
      'runFailedSemanticFields(params.reason)'
    )
  })

  it('clears the failure stamp when a failed background delivery is repaired into a reply', () => {
    const lifecycle = source('services/chat/ChatTurnLifecycleService.ts')
    const repairSlice = lifecycle.slice(
      lifecycle.indexOf('const repairedMessage = await trx'),
      lifecycle.indexOf('const repairedTurn = await trx')
    )
    expect(repairSlice).toContain("semantic_type: 'plain'")
    expect(repairSlice).toContain('message_key: null')
  })
})


const understandingMocks = vi.hoisted(() => ({
  resolve: vi.fn(), profile: vi.fn(), create: vi.fn(), completion: vi.fn(), native: vi.fn(), lean: vi.fn(), settings: vi.fn(),
}))
vi.mock('../../ai-runtime/workloads', () => ({
  persistentAIWorkloadResolver: { resolve: understandingMocks.resolve },
  getAIWorkloadDefinition: (key: string) => ({ key, runtime_key: key === 'chat.tool_intent_normalizer' ? 'canonical_agent.tool_intent_normalizer' : key === 'chat.utility' ? 'global.default' : 'canonical_agent.chat', default_max_tokens: key === 'chat.tool_intent_normalizer' ? null : 200 }),
}))
vi.mock('../../ai-runtime/RuntimeProfileResolverFacade', () => ({
  resolveRuntimeProfile: understandingMocks.profile,
  resolveOptionalRuntimeProfile: understandingMocks.profile,
}))
vi.mock('./ChatPredecider', () => ({ tryGenerateLeanChatReply: understandingMocks.lean }))
vi.mock('../AIService', () => ({ createProfiledAIService: understandingMocks.create }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: vi.fn(function () { return { generate: understandingMocks.completion, evaluateNativeIntent: understandingMocks.native } }),
}))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: { forDatabase: () => ({ resolveAIRuntimeSettings: understandingMocks.settings }) },
}))

function understandingDatabase(options: { hidden?: boolean; hasContextReferences?: boolean; behaviorUnavailable?: boolean; freshRequest?: string; requestRole?: 'user' | 'system'; ownerPrefix?: string; history: Promise<unknown[]> }) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('/* runtime_configuration_revision */')) return { rows: [{ revision: 'fixture-config-revision', user_revision: null }] }
      if (query.sql.includes('from "user_settings"')) return { rows: [] }
      if (query.sql.includes('from "tenant_settings"') && options.behaviorUnavailable) throw new Error('inert setting read failure')
      if (query.sql.includes('from "tenant_settings"')) return { rows: [{ value: { instruction: 'Shared custom voice for all Chat prose.' }, revision: 2 }] }
      if (query.sql.startsWith('select "message"."id" from "chat_messages" as "message"')) return { rows: [] }
      if (query.sql.includes('from "chat_turn" as "turn"')) return { rows: [{
        id: 'turn-a', agent_session_id: 'session-a', user_message_id: 'message-a',
        compaction_generation: 0, content: options.freshRequest ?? 'Restate this complete request.',
      }] }
      if (query.sql.includes('from "agent_session_context_block"')) return { rows: [{
        id: 'owner-block-a', metadata: { schema: 'sara.chat-owner-prompt.v1', turn_id: 'turn-a',
          thread_id: 'thread-a', actor_user_id: 'user-a', source_message_id: 'message-a', owner_prefix: options.ownerPrefix ?? '' },
      }] }
      if (query.sql.startsWith('select "id" from "chat_turn"')) return { rows: [{ id: 'turn-a' }] }
      if (query.sql.includes('from "chat_turn"')) return { rows: await options.history }
      if (query.sql.includes('user_profiles')) return { rows: [{ primary_language: 'de', ui_locale: 'en', user_id: 'user-a', display_name: 'Authenticated User', full_name: 'Authenticated Full Name' }] }
      if (query.sql.includes('"message"."id" in')) return { rows: [{ role: 'assistant', content: 'Prior complete answer. '.repeat(1000) }] }
      return { rows: options.hidden ? [] : [{ content: options.freshRequest ?? 'Restate this complete request.', has_context_references: options.hasContextReferences ?? false,
        ...(options.requestRole ? { role: options.requestRole } : {}) }] }
    },
    streamQuery: async function* () { throw new Error('unused') },
  })
  return { queries, db: new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } }) }
}
const understandingInput = {
  tenantId: 'tenant-a', threadId: 'thread-a', turnId: 'turn-a', userMessageId: 'message-a',
  userId: 'user-a', agentId: 'agent-a', sessionId: 'session-a', turnCreatedAt: new Date(),
}

describe('understanding setup overlap after current-message privacy admission', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    understandingMocks.lean.mockResolvedValue({ kind: 'unavailable' })
    understandingMocks.resolve.mockResolvedValue({ execution: {
      provider: 'qwen', provider_name: 'qwen', model: 'qwen3.8-flash', maxTokens: 200,
    } })
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    understandingMocks.profile.mockResolvedValue(testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash', max_tokens: 120 }))
    understandingMocks.completion.mockResolvedValue({ final_text: JSON.stringify({ kind: 'action', text: 'Ich fasse die Mail zusammen.', research_requested: false, comparison_requested: false }), final_message: { tool_calls: [] }, stop_reason: 'final' })
    understandingMocks.settings.mockResolvedValue({ fallbackModel: 'workspace-fallback', auxiliaryFallbackModel: 'workspace-fallback' })
    understandingMocks.create.mockResolvedValue({ chatCompletionWithTools: understandingMocks.completion })
  })

  it('starts Utility beside Jev but discards its result when Jev admits the lean path', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const request = { content: 'Restate this complete request.', created_at: new Date(), has_context_references: false }
    const lean = { kind: 'lean_ready', conversation_hash: 'a'.repeat(64) }
    let releaseLean!: (value: unknown) => void
    understandingMocks.lean.mockReturnValueOnce(new Promise(resolve => { releaseLean = resolve }))
    const onDecision = vi.fn(async () => {})
    let entered!: () => void
    const dispatched = new Promise<void>(resolve => { entered = resolve })
    const output = understandingMocks.completion.getMockImplementation()!
    understandingMocks.completion.mockImplementationOnce(async (...args) => { entered(); return output(...args) })
    const pending = generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      admittedRequest: request, ownerSystemPromptPrefix: '', onDecision })
    await dispatched
    expect(understandingMocks.lean).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    // Utility has finished, but its line cannot escape before the semantic decision.
    expect(onDecision).not.toHaveBeenCalled()
    releaseLean(lean)
    await expect(pending).resolves.toMatchObject(lean)
    expect(onDecision).toHaveBeenCalledOnce()
    expect(onDecision).toHaveBeenCalledWith({ ...lean, research_requested: false, comparison_requested: false })
    expect(understandingMocks.lean).toHaveBeenCalledWith(db, expect.objectContaining({ admittedRequest: request }))
    await db.destroy()
  })

  it('publishes the broad-source routing flag before the already-running Utility completes', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const request = { content: 'Was ist bei Nora offen?', created_at: new Date(), has_context_references: false }
    understandingMocks.lean.mockResolvedValueOnce({ kind: 'needs_data', read_bundle_required: true })
    let releaseUtility!: (value: unknown) => void
    understandingMocks.completion.mockReturnValueOnce(new Promise(resolve => { releaseUtility = resolve }))
    let decided!: () => void
    const decisionReady = new Promise<void>(resolve => { decided = resolve })
    const onDecision = vi.fn(async () => { decided() })
    const pending = generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      admittedRequest: request, ownerSystemPromptPrefix: '', onDecision })
    let completed = false
    void pending.then(() => { completed = true })
    await decisionReady
    expect(onDecision).toHaveBeenCalledWith({ kind: 'full', read_bundle_required: true })
    expect(completed).toBe(false)
    const feedback = { kind: 'action', text: 'Ich sehe nach.', research_requested: false, comparison_requested: false,
      read_bundle: { purpose: 'open_work', targets: [{ kind: 'person', name: 'Nora' }] } }
    await vi.waitFor(() => expect(understandingMocks.completion).toHaveBeenCalledOnce())
    releaseUtility({ final_text: JSON.stringify(feedback), final_message: {}, stop_reason: 'final' })
    await expect(pending).resolves.toEqual({ kind: 'skip', research_requested: feedback.research_requested,
      comparison_requested: feedback.comparison_requested, read_bundle: feedback.read_bundle })
    expect(understandingMocks.lean).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('does not let completed Utility broaden a narrow Jev decision through its optional bundle', async () => {
    const { db } = understandingDatabase({ freshRequest: 'Zeig die letzte Mail von Nora.', history: Promise.resolve([]) })
    understandingMocks.lean.mockResolvedValueOnce({ kind: 'needs_data' })
    const feedback = { kind: 'action', text: 'Ich hole die letzte Mail von Nora.',
      research_requested: false, comparison_requested: false }
    understandingMocks.completion.mockResolvedValueOnce({ final_text: JSON.stringify({ ...feedback,
      read_bundle: { purpose: 'person', targets: [{ kind: 'person', name: 'Nora' }] } }),
      final_message: {}, stop_reason: 'final' })
    const onDecision = vi.fn(async () => {})
    await expect(generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: '', onDecision })).resolves.toEqual({ kind: 'skip',
        research_requested: feedback.research_requested, comparison_requested: feedback.comparison_requested })
    expect(onDecision).toHaveBeenCalledOnce()
    expect(onDecision).toHaveBeenCalledWith({ kind: 'full' })
    expect(understandingMocks.lean).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('carries Understanding calendar bounds into the named-person status bundle', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const request = { content: 'Was ist der Stand mit Nora und den Terminen vom 18.11. bis 10.12.?',
      created_at: new Date(), has_context_references: false }
    const scope = { purpose: 'open_work', targets: [{ kind: 'person', name: 'Nora' }], person_calendar_status: true }
    const calendarTimeRange = { start: '2026-11-18T00:00:00+01:00', end: '2026-12-11T00:00:00+01:00' }
    understandingMocks.lean.mockResolvedValueOnce({ kind: 'needs_data', read_bundle_required: true, read_bundle: scope })
    understandingMocks.completion.mockResolvedValueOnce({ final_text: JSON.stringify({ kind: 'action', text: 'Ich sehe nach.',
      research_requested: false, comparison_requested: false,
      read_bundle: { ...scope, calendar_time_range: calendarTimeRange } }), final_message: {}, stop_reason: 'final' })
    const onDecision = vi.fn(async () => {})

    await expect(generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      admittedRequest: request, ownerSystemPromptPrefix: '', onDecision })).resolves.toMatchObject({
      read_bundle: { ...scope, calendar_time_range: calendarTimeRange },
    })
    expect(onDecision).toHaveBeenCalledWith({ kind: 'full', read_bundle_required: true })
    expect(understandingMocks.lean).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('keeps a lean decision usable when the overlapping Utility source guard refuses dispatch', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    let releaseLean!: (value: unknown) => void
    understandingMocks.lean.mockReturnValueOnce(new Promise(resolve => { releaseLean = resolve }))
    let entered!: () => void
    const refused = new Promise<void>(resolve => { entered = resolve })
    const beforeDispatch = vi.fn(async () => { entered(); throw new Error('CHAT_FEEDBACK_SOURCE_UNAVAILABLE') })
    const onDecision = vi.fn(async () => {})
    const pending = generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: '', beforeDispatch, onDecision })
    await refused
    expect(beforeDispatch).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    expect(onDecision).not.toHaveBeenCalled()
    releaseLean({ kind: 'lean_ready', conversation_hash: 'b'.repeat(64) })
    await expect(pending).resolves.toMatchObject({ kind: 'lean_ready' })
    expect(onDecision).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it.each([false, true])('releases full admission before Utility even when Jev is skipped (awaiting=%s)', async awaiting => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const decisions: any[] = []
    let release!: (value: any) => void
    const utility = new Promise<any>(resolve => { release = resolve })
    let entered!: () => void
    const dispatched = new Promise<void>(resolve => { entered = resolve })
    understandingMocks.completion.mockImplementationOnce(async () => {
      expect(decisions).toEqual([{ kind: 'full' }])
      entered()
      return utility
    })
    const pending = generateChatTurnFeedback(db, { ...understandingInput,
      ownerSystemPromptPrefix: '', allowSocialReply: awaiting, socialContextPending: awaiting,
      admittedRequest: { content: 'Restate this complete request.', created_at: new Date(), has_context_references: false },
      onDecision: async decision => { decisions.push(decision) } })
    await dispatched
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    expect(understandingMocks.lean).not.toHaveBeenCalled()
    release({ final_text: JSON.stringify({ kind: 'skip', research_requested: false, comparison_requested: false }),
      final_message: { tool_calls: [] }, stop_reason: 'final' })
    await expect(pending).resolves.toEqual({ kind: 'skip', research_requested: false, comparison_requested: false })
    await db.destroy()
  })

  it('turns thinking off for the helper and its rebound fallback without mutating MAIN', async () => {
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    const { rebindResolvedProfileToModel } = await import('../../ai-runtime/gateway/adapterFeatureFlags')
    const main = testResolvedProfile({ model: 'qwen3.8-flash', thinking_enabled: true,
      reasoning_enabled: true, reasoning_effort: 'max', thinking_config: { thinking_budget: 262144 } })
    understandingMocks.profile.mockResolvedValueOnce(main)
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const dispatch = await resolveChatUtilityDispatch(db, understandingInput)
    const off = { thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null, thinking_config: {} }
    expect(dispatch.utilityProfile?.profile).toMatchObject({ model: 'qwen3.8-flash', ...off })
    const fallback = rebindResolvedProfileToModel({ profile: dispatch.utilityProfile!, model: 'deepseek-v4-flash' })
    expect(fallback?.profile).toMatchObject(off)
    expect(main.profile).toMatchObject({ thinking_enabled: true, reasoning_enabled: true,
      reasoning_effort: 'max', thinking_config: { thinking_budget: 262144 } })
    await db.destroy()
  })

  it('cancels speculative Utility and persists an early native lean decision only once', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const candidate = { kind: 'lean_ready' as const, conversation_hash: 'authorized-snapshot' }
    const onDecision = vi.fn(async () => {})
    understandingMocks.lean.mockImplementationOnce(async (_db, input) => {
      await input.onLeanDecisionReady(candidate)
      expect(onDecision).toHaveBeenCalledOnce()
      return candidate
    })
    const result = await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: '', onDecision })
    expect(result).toMatchObject(candidate)
    expect(onDecision).toHaveBeenCalledOnce()
    for (const call of understandingMocks.completion.mock.calls) {
      expect(call[0].signal.aborted).toBe(true)
      expect(call[0].signal.reason.code).toBe('PROVIDER_CANCELLED')
    }
    await db.destroy()
  })

  it('returns only the MAIN-authored lean receipt after the overlapping Utility completes', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const answer = { kind: 'answer', source: 'chat.primary', text: 'Eine kurze Erklärung.',
      traceId: 'writer-trace', model: 'main-model', provider: 'main-provider', usage: { input_tokens: 42, output_tokens: 7 } }
    let releaseLean!: (value: unknown) => void
    understandingMocks.lean.mockReturnValueOnce(new Promise(resolve => { releaseLean = resolve }))
    const onDecision = vi.fn(async () => {})
    let entered!: () => void
    const dispatched = new Promise<void>(resolve => { entered = resolve })
    const output = understandingMocks.completion.getMockImplementation()!
    understandingMocks.completion.mockImplementationOnce(async (...args) => { entered(); return output(...args) })
    const pending = generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: '', onDecision })
    await dispatched
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    releaseLean(answer)
    const feedback = await pending
    expect(feedback).toEqual({ ...answer, kind: 'lean', research_requested: false, comparison_requested: false })
    expect(chatFeedbackReceiptSchema.safeParse(feedback).success).toBe(true)
    expect(onDecision).toHaveBeenCalledOnce()
    expect(onDecision).toHaveBeenCalledWith(feedback)
    await db.destroy()
  })

  it('waits for Jev full admission before consuming an already completed Utility result', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    let releaseLean!: (value: unknown) => void
    understandingMocks.lean.mockReturnValueOnce(new Promise(resolve => { releaseLean = resolve }))
    const onDecision = vi.fn(async () => {})
    let entered!: () => void
    const dispatched = new Promise<void>(resolve => { entered = resolve })
    const output = understandingMocks.completion.getMockImplementation()!
    understandingMocks.completion.mockImplementationOnce(async (...args) => { entered(); return output(...args) })
    const pending = generateChatTurnFeedback(db, { ...understandingInput,
      ownerSystemPromptPrefix: 'Pinned owner voice.\n', allowSocialReply: true, onDecision })
    await dispatched
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    expect(onDecision).not.toHaveBeenCalled()
    releaseLean({ kind: 'needs_data' })
    await expect(pending).resolves.toEqual({ kind: 'skip', research_requested: false, comparison_requested: false })
    expect(onDecision).toHaveBeenCalledOnce()
    expect(onDecision).toHaveBeenCalledWith({ kind: 'full' })
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('keeps pending continuations on the full path before Jev or the lean writer', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    await generateChatTurnFeedback(db, { ...understandingInput, ownerSystemPromptPrefix: 'Pinned owner voice.\n', allowSocialReply: true, socialContextPending: true })
    expect(understandingMocks.lean).not.toHaveBeenCalled()
    await db.destroy()
  })

  it.each([
    ['deepseek-v4-flash', 'deepseek-v4-flash', 80],
    ['qwen3.8-flash', 'tokenplan/deepseek-v4.1-flash', 200],
    [null, null, 80],
  ] as const)('binds the stored auxiliary model independently of MAIN and chooses a distinct fallback (%s)', async (savedFallback, expectedFallback, workloadCap) => {
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    const base = testResolvedProfile({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash',
      protocol: 'openai_chat_completions', max_tokens: 120 }, { provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash', protocol: 'openai_chat_completions' })
    const before = JSON.stringify(base)
    understandingMocks.profile.mockResolvedValue(base)
    understandingMocks.resolve.mockResolvedValue({ execution: { provider: 'qwen', provider_name: 'qwen',
      model: 'qwen3.8-flash', maxTokens: workloadCap } })
    const settings = { fallbackModel: 'qwen3.8-flash', auxiliaryFallbackModel: savedFallback }
    understandingMocks.settings.mockResolvedValue(settings)
    understandingMocks.completion.mockResolvedValue({ final_text: JSON.stringify({ kind: 'action', text: 'Ich lese die Mail.',
      research_requested: false, comparison_requested: false }), final_message: { tool_calls: [] }, stop_reason: 'final' })
    const ownerPrefix = 'Exact owner-selected voice.\n'
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: ownerPrefix })).toEqual({ kind: 'skip', research_requested: false, comparison_requested: false })
    const call = understandingMocks.completion.mock.calls[0][0]
    expect(call).toMatchObject({ workload: 'chat.utility', fallback_model: expectedFallback,
      runtime_context: { runtime_key: 'global.default' }, resolved_profile: { profile: {
        provider: 'qwen', model: 'qwen3.8-flash', max_tokens: Math.min(120, workloadCap),
      } } })
    expect(call.messages[0].content[0].text.startsWith(ownerPrefix + SHARED_SARA_VOICE_BLOCK + '\n')).toBe(true)
    expect(JSON.stringify(base)).toBe(before)
    expect(settings).toEqual({ fallbackModel: 'qwen3.8-flash', auxiliaryFallbackModel: savedFallback })
    expect(understandingMocks.resolve).toHaveBeenCalledWith(expect.objectContaining({ workload: 'chat.utility', legacyRuntimeKey: 'global.default' }))
    expect(understandingMocks.resolve).toHaveBeenCalledTimes(1)
    expect(understandingMocks.profile).toHaveBeenCalledTimes(1)
    expect(understandingMocks.settings).toHaveBeenCalledTimes(1)
    expect(call).not.toHaveProperty('chatWire')
    await db.destroy()
  })

  it('keeps the approved distinct Utility fallback when the generic base profile is also Qwen', async () => {
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    const base = testResolvedProfile({ provider: 'qwen', model: 'qwen3.8-flash', max_tokens: 120 })
    understandingMocks.profile.mockResolvedValue(base)
    const settings = { fallbackModel: 'qwen3.8-flash', auxiliaryFallbackModel: 'qwen3.8-flash' }
    understandingMocks.settings.mockResolvedValue(settings)
    understandingMocks.completion.mockResolvedValueOnce({ final_text: JSON.stringify({ kind: 'action', text: 'Ich lese die Mail.',
      research_requested: false, comparison_requested: false }), final_message: { tool_calls: [] }, stop_reason: 'final' })
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: 'Exact owner-selected voice.\n' })).toEqual({ kind: 'skip', research_requested: false, comparison_requested: false })
    expect(understandingMocks.completion.mock.calls[0][0]).toMatchObject({
      fallback_model: 'tokenplan/deepseek-v4.1-flash', resolved_profile: { profile: { model: 'qwen3.8-flash' } },
    })
    expect(settings).toEqual({ fallbackModel: 'qwen3.8-flash', auxiliaryFallbackModel: 'qwen3.8-flash' })
    expect(base.profile.model).toBe('qwen3.8-flash')
    await db.destroy()
  })

  it('does not substitute MAIN when the selected utility model has no approved adapter capability', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.resolve.mockResolvedValue({ execution: { model: 'unknown-utility-model', maxTokens: 200 } })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: 'Exact owner-selected voice.\n' })).toEqual({ kind: 'unavailable' })
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('prepares exact replay controls with reads only and no workload, profile or provider resolution', async () => {
    const { db, queries } = understandingDatabase({ history: Promise.resolve([]) })
    const prepared = await buildChatTurnFeedbackRequest(db, { ...understandingInput,
      ownerSystemPromptPrefix: 'Exact owner prefix.\n', allowSocialReply: true })
    expect(prepared).not.toBeNull()
    const tape = renderChatFeedbackTapeMessages(prepared!.messages, 'Exact owner prefix.\n')
    expect(tape[0].content).toContain('Shared custom voice for all Chat prose.')
    expect(tape[0].content).not.toContain('Exact owner prefix.')
    expect(JSON.parse(tape[1].content).fresh_request).toBe('Restate this complete request.')
    expect(tape).toHaveLength(3)
    expect(tape[1].content).toBe(prepared!.messages[1].content.map(part => part.type === 'text' ? part.text : '').join(''))
    expect(tape[2]).toEqual({ role: 'user', content: '[SERVER TURN CONTEXT; kind=chat_feedback_output; applies only to the next chat.utility response.] Return exactly one JSON object matching the skip/action/social output schema above, with no extra fields, prose or Markdown. Never call tools.' })
    expect(prepared!.messages).toHaveLength(2)
    const { fromCanonicalAgentMessages } = await import('../../ai-runtime/messages')
    const { getProviderAdapter } = await import('../../ai-runtime/adapters')
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    for (const provider of ['deepseek', 'qwen'] as const) {
      const protocol = provider === 'qwen' ? 'openai_chat_completions' : 'deepseek_chat_completions'
      const profile = testResolvedProfile({ provider, protocol, model: 'fixture-model', tool_mode: 'auto', max_tokens: 600 },
        { provider, protocol, model: 'fixture-model' })
      const adapter = getProviderAdapter({ provider, protocol })
      const nativeRequest = (messages: typeof tape) => adapter.buildInitialRequest({ profile,
        messages: fromCanonicalAgentMessages(messages, { toolReplayMode: 'strict_text_fallback' }).value,
        tools: [], tool_mode: 'auto', response_format: { type: 'json_object' }, runtime_context: { tenant_id: 'fixture' } }).request
      const before = nativeRequest(tape.slice(0, 2))
      const after = nativeRequest(tape)
      const oldMessages = before.messages as unknown[]
      const newMessages = after.messages as unknown[]
      expect(JSON.stringify(newMessages.slice(0, -1))).toBe(JSON.stringify(oldMessages))
      expect({ ...after, messages: newMessages.slice(0, -1) }).toEqual(before)
      expect(newMessages.at(-1)).toEqual({ role: 'user', content: tape[2].content })
      console.info('[utility tail native prefix]', { provider,
        before: createHash('sha256').update(JSON.stringify(oldMessages)).digest('hex'),
        afterRetained: createHash('sha256').update(JSON.stringify(newMessages.slice(0, -1))).digest('hex') })
    }
    expect(renderChatFeedbackContinuation(false)).toContain('Structured feedback is unavailable.')
    expect(renderChatFeedbackContinuation(false)).not.toContain('response is complete')
    expect(understandingMocks.resolve).not.toHaveBeenCalled()
    expect(understandingMocks.profile).not.toHaveBeenCalled()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    expect(queries.every(query => /^select\b/i.test(query.sql.replace(/^\s*\/\* runtime_configuration_revision \*\//, '').trimStart()))).toBe(true)
    await db.destroy()
  })

  it('preserves a typed source overview in the existing one-call understanding receipt', async () => {
    const { db } = understandingDatabase({ freshRequest: 'Was ist bei Nora offen?', history: Promise.resolve([]) })
    const feedback = { kind: 'action', text: 'Ich sehe nach, was bei Nora offen ist.',
      research_requested: false, comparison_requested: false,
      read_bundle: { purpose: 'open_work', targets: [{ kind: 'person', name: 'Nora' }] } }
    const dispatch = vi.fn().mockResolvedValue({ final_text: JSON.stringify(feedback), final_message: {}, stop_reason: 'final' })
    await expect(generateChatTurnFeedback(db, { ...understandingInput, ownerSystemPromptPrefix: '',
      allowSocialReply: true, dispatchOnChatWire: dispatch })).resolves.toEqual({ kind: 'skip',
        research_requested: feedback.research_requested, comparison_requested: feedback.comparison_requested,
        read_bundle: feedback.read_bundle })
    expect(dispatch).toHaveBeenCalledOnce()
    expect(chatFeedbackReceiptSchema.parse(feedback)).toEqual(feedback)
    expect(dispatch.mock.calls[0][0][0].content[0].text).toContain('Never add read_bundle to social')
    await db.destroy()
  })

  it('drops only an action sentence after parsing and preserves all semantic verdict fields byte for byte', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const raw = { kind: 'action', text: 'Ich recherchiere das jetzt.', research_requested: true,
      comparison_requested: false, read_bundle: { purpose: 'document', targets: [{ kind: 'topic', name: 'ASMÖ' }] } }
    const dispatch = vi.fn().mockResolvedValue({ final_text: JSON.stringify(raw), final_message: {}, stop_reason: 'final' })
    const actual = await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      ownerSystemPromptPrefix: '', dispatchOnChatWire: dispatch })
    expect(chatUnderstandingOutputSchema.parse(raw)).toEqual(raw)
    expect(actual).toEqual({ kind: 'skip', research_requested: true, comparison_requested: false,
      read_bundle: raw.read_bundle })
    if (actual.kind !== 'skip') throw new Error('Expected the withdrawn action line to become skip')
    expect(JSON.stringify(actual.research_requested)).toBe(JSON.stringify(raw.research_requested))
    expect(JSON.stringify(actual.comparison_requested)).toBe(JSON.stringify(raw.comparison_requested))
    expect(JSON.stringify(actual.read_bundle)).toBe(JSON.stringify(raw.read_bundle))
    expect(actual).not.toHaveProperty('text')
    expect(dispatch).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('keeps old receipts valid and prevents a social greeting from carrying a source-read bundle', () => {
    const old = { kind: 'skip', research_requested: false, comparison_requested: false }
    expect(chatUnderstandingOutputSchema.parse(old)).toEqual(old)
    const read_bundle = { purpose: 'document', targets: [{ kind: 'topic', name: 'LKV' }, { kind: 'topic', name: 'ASMÖ' }] }
    expect(chatFeedbackReceiptSchema.parse({ ...old, read_bundle })).toEqual({ ...old, read_bundle })
    expect(chatUnderstandingOutputSchema.safeParse({ kind: 'social', text: 'Hallo!',
      research_requested: false, comparison_requested: false, read_bundle }).success).toBe(false)
  })

  it.each([
    { final_text: 'not JSON', final_message: {}, stop_reason: 'final' },
    { final_text: '{"kind":"skip","research_requested":false,"comparison_requested":false,"extra":true}', final_message: {}, stop_reason: 'final' },
    { final_text: '{"kind":"action","text":" ","research_requested":false,"comparison_requested":false}', final_message: {}, stop_reason: 'final' },
    { final_text: '{"kind":"social","text":"Thanks!","research_requested":true,"comparison_requested":false}', final_message: {}, stop_reason: 'final' },
    { final_text: '{"kind":"skip","research_requested":false,"comparison_requested":false}', final_message: {}, stop_reason: 'length' },
    { final_text: '{"kind":"skip","research_requested":false,"comparison_requested":false}', final_message: { tool_calls: [{ id: 'native', name: 'read', arguments_json: {} }] }, stop_reason: 'final' },
  ])('keeps strict utility rejection with an admitted owner prefix: %j', async reply => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const dispatch = vi.fn().mockResolvedValue(reply)
    expect(await generateChatTurnFeedback(db, { ...understandingInput, ownerSystemPromptPrefix: '',
      allowSocialReply: true, dispatchOnChatWire: dispatch })).toEqual({ kind: 'unavailable' })
    expect(dispatch).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('dispatches unchanged utility instructions through the authorized Chat callback without resolving another profile', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const dispatch = vi.fn().mockResolvedValue({ final_text: JSON.stringify({ kind: 'social', text: 'Thanks!',
      research_requested: false, comparison_requested: false }), final_message: {}, stop_reason: 'final' })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      dispatchOnChatWire: dispatch })).toMatchObject({ kind: 'social', text: 'Thanks!' })
    expect(dispatch).toHaveBeenCalledOnce()
    const [messages, limit] = dispatch.mock.calls[0]
    expect(messages[0].content[0].text).toContain('ambiguous/context-dependent one-word reply')
    expect(messages[1].content[0].text).toContain(JSON.stringify(currentTurnResponseLanguageAuthority('de')))
    expect(limit).toBe(200)
    expect(understandingMocks.profile).not.toHaveBeenCalled()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    expect(understandingMocks.resolve).toHaveBeenCalledOnce()
    dispatch.mockResolvedValueOnce({ final_text: JSON.stringify({ kind: 'action', text: 'I will compare the documents.',
      research_requested: true, comparison_requested: true }), final_message: {}, stop_reason: 'final' })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      dispatchOnChatWire: dispatch })).toEqual({ kind: 'skip', research_requested: true, comparison_requested: true })
    await db.destroy()
  })

  it('denies the Chat callback before any configuration or egress when the current message is hidden', async () => {
    const { db } = understandingDatabase({ hidden: true, history: Promise.resolve([]) })
    const dispatch = vi.fn()
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true,
      dispatchOnChatWire: dispatch })).toEqual({ kind: 'unavailable' })
    expect(dispatch).not.toHaveBeenCalled()
    expect(understandingMocks.resolve).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('drains a fresh admission denial after preparation without provider egress', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    let entered!: () => void, release!: () => void
    const admitted = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const beforeDispatch = vi.fn(async () => {
      entered()
      await gate
      throw new Error('turn cancelled during utility preparation')
    })
    const pending = generateChatTurnFeedback(db, { ...understandingInput,
      ownerSystemPromptPrefix: 'Exact owner prefix.\n', allowSocialReply: true, beforeDispatch })
    const observed = expect(pending).rejects.toThrow('turn cancelled during utility preparation')
    await admitted
    expect(understandingMocks.profile).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    release()
    await observed
    expect(beforeDispatch).toHaveBeenCalledOnce()
    expect(beforeDispatch).toHaveBeenCalledWith(expect.objectContaining({ content: 'Restate this complete request.' }))
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('returns a model social final from one small request with explicit history omission and trusted identity', async () => {
    const { db, queries } = understandingDatabase({ history: new Promise(() => {}) })
    const fresh = 'Restate this complete request.'
    understandingMocks.completion.mockResolvedValueOnce({ final_text: JSON.stringify({ kind: 'social', text: 'Hallo!', research_requested: false, comparison_requested: false }), final_message: {}, stop_reason: 'final' })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true })).toEqual({ kind: 'social', text: 'Hallo!', research_requested: false, comparison_requested: false })
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    const call = understandingMocks.completion.mock.calls[0][0]
    const body = JSON.parse(call.messages[1].content[0].text)
    expect(body.fresh_request).toBe(fresh)
    expect(body.authenticated_user).toEqual({ auth_user_id: 'user-a', display_name: 'Authenticated User', full_name: 'Authenticated Full Name' })
    expect(body.language_preferences).toEqual({ primary_language: 'de', ui_locale: 'en' })
    expect(body.history_context).toMatchObject({ loaded: false })
    expect(body).not.toHaveProperty('last_two_turns')
    expect(queries.some(q => q.sql.includes('select "user_message_id", "final_message_id" from "chat_turn"') || q.sql.includes('"message"."id" in'))).toBe(false)
    expect(call.messages[0].content[0].text).toContain('Shared custom voice for all Chat prose.')
    expect(call.messages[0].content[0].text).toContain('ambiguous/context-dependent one-word reply')
    expect(call).not.toHaveProperty('tools')
    await db.destroy()
  })

  it('assembles the current-turn language authority at the end of understanding context without changing the owner/shared prefix', async () => {
    const fresh = 'Answer only in English: What does nordwerk do? Two sentences.'
    const ownerPrefix = '<owner_authored_system_prompts>Use my text exactly.</owner_authored_system_prompts>\n'
    const { db } = understandingDatabase({ freshRequest: fresh, history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce({
      final_text: JSON.stringify({ kind: 'action', text: 'I will check nordwerk.', research_requested: false, comparison_requested: false }),
      final_message: { tool_calls: [] }, stop_reason: 'final',
    })
    await generateChatTurnFeedback(db, { ...understandingInput, ownerSystemPromptPrefix: ownerPrefix })

    const call = understandingMocks.completion.mock.calls[0][0]
    const systemText = call.messages[0].content[0].text
    const stablePrefix = `${ownerPrefix}${SHARED_SARA_VOICE_BLOCK}\n`
    const bodyText = call.messages[1].content[0].text
    const body = JSON.parse(bodyText)
    expect(systemText.startsWith(stablePrefix)).toBe(true)
    expect(createHash('sha256').update(SHARED_SARA_VOICE_BLOCK).digest('hex'))
      .toBe('33b3f34d457fe97a8c146f9f453516ec468b046483fa3dc62f279b9435746b18')
    expect(createHash('sha256').update(stablePrefix).digest('hex'))
      .toBe('0501b985e0f08f517ee7110a3dbaf7406a9e3075255a8dae0ca37b6c56d0e9b4')
    expect(createHash('sha256').update(JSON.stringify(currentTurnResponseLanguageAuthority())).digest('hex'))
      .toBe('c0d62f584228880197328d0b1551a625ba5ef23464115f512982b55d555107d2')
    expect(body.fresh_request).toBe(fresh)
    expect(body.language_preferences).toEqual({ primary_language: 'de', ui_locale: 'en' })
    expect(Object.keys(body).at(-1)).toBe('current_turn_response_language_authority')
    expect(body.current_turn_response_language_authority).toEqual(currentTurnResponseLanguageAuthority('de'))
    expect(bodyText.endsWith(`"current_turn_response_language_authority":${JSON.stringify(currentTurnResponseLanguageAuthority('de'))}}`)).toBe(true)
    expect(body.current_turn_response_language_authority).toMatchObject({
      authoritative_source: 'current_human_message',
      explicit_language_request: 'authoritative_for_this_turn',
      profile_primary_language: 'de',
      ambiguous_message_language: 'profile_primary_language_then_fallback',
      fallback_language: 'de',
      ui_locale: 'not_response_language_authority',
    })
    await db.destroy()
  })

  it.each([
    ['legacy skip without required intent fields', { kind: 'skip' }, 'final', {}, 'unavailable'],
    ['skip', { kind: 'skip', research_requested: false, comparison_requested: false }, 'final', {}, 'skip'],
    ['normal work', { kind: 'action', text: 'I read the requested mail.', research_requested: false, comparison_requested: false }, 'final', {}, 'skip'],
    ['malformed social', { kind: 'social', text: 'Hello', extra: true }, 'final', {}, 'unavailable'],
    ['empty social', { kind: 'social', text: '  ' }, 'final', {}, 'unavailable'],
    ['unfinished social', { kind: 'social', text: 'Hello' }, 'length', {}, 'unavailable'],
    ['tool-bearing social', { kind: 'social', text: 'Hello' }, 'final', { tool_calls: [{}] }, 'unavailable'],
  ])('never promotes %s to a social decision', async (_name, output, stop_reason, final_message, expectedKind) => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce({ final_text: JSON.stringify(output), final_message, stop_reason })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true })).toMatchObject({ kind: expectedKind })
    await db.destroy()
  })

  it('rejects a model social result for a referenced/attached current request', async () => {
    const { db, queries } = understandingDatabase({ hasContextReferences: true, history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce({ final_text: '{"kind":"social","text":"Hello"}', final_message: {}, stop_reason: 'final' })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true })).toEqual({ kind: 'unavailable' })
    const query = queries.find(q => q.sql.includes('has_context_references'))!
    expect(query.sql).toContain('attachment.tenant_id = $')
    expect(query.sql).toContain('upload.consumed_message_id = message.id')
    expect(query.sql).not.toContain('jsonb_array_length')
    expect(query.parameters).toContain(understandingInput.tenantId)
    const body = JSON.parse(understandingMocks.completion.mock.calls[0][0].messages[1].content[0].text)
    expect(body.social_reply_allowed).toBe(false)
    await db.destroy()
  })

  it('retains the normal path for an existing outstanding response context', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce({ final_text: '{"kind":"social","text":"Hello"}', final_message: {}, stop_reason: 'final' })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true, socialContextPending: true })).toEqual({ kind: 'unavailable' })
    const body = JSON.parse(understandingMocks.completion.mock.calls[0][0].messages[1].content[0].text)
    expect(body.social_reply_allowed).toBe(false)
    expect(body.pending_response_context).toBe(true)
    await db.destroy()
  })

  it('does not call the model for a disabled utility profile', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.profile.mockResolvedValueOnce({ profile: null, source: 'disabled' })
    expect(await generateChatTurnFeedback(db, { ...understandingInput, allowSocialReply: true })).toEqual({ kind: 'unavailable' })
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('does not persist an understanding row for the defined model skip signal', async () => {
    const { ChatTurnLifecycleService } = await import('./ChatTurnLifecycleService')
    const { db, queries } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce({ final_text: JSON.stringify({ kind: 'skip' }), final_message: {}, stop_reason: 'final' })
    const service = new ChatTurnLifecycleService(db, null, {} as any, null, false)
    await (service as any).publishUnderstanding({
      tenant_id: understandingInput.tenantId, thread_id: understandingInput.threadId,
      id: understandingInput.turnId, user_message_id: understandingInput.userMessageId,
      requested_by_user_id: understandingInput.userId, agent_id: understandingInput.agentId,
      created_at: understandingInput.turnCreatedAt,
    }, understandingInput.sessionId)
    expect(understandingMocks.completion).toHaveBeenCalledOnce()
    expect(queries.some(query => /^insert|^update|^begin/.test(query.sql))).toBe(false)
    await db.destroy()
  })

  it('overlaps configuration with history but sends only after complete history/preferences load', async () => {
    let release!: (rows: unknown[]) => void
    const history = new Promise<unknown[]>(resolve => { release = resolve })
    const { db, queries } = understandingDatabase({ history })
    const result = generateChatTurnUnderstanding(db, understandingInput)
    await vi.waitFor(() => expect(understandingMocks.resolve).toHaveBeenCalledOnce())
    expect(understandingMocks.profile).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    release([{ user_message_id: 'prior-user', final_message_id: 'prior-answer' }])
    expect(await result).toBeNull()
    const call = understandingMocks.completion.mock.calls[0][0]
    const body = JSON.parse(call.messages[1].content[0].text)
    expect(body.last_two_turns).toEqual([{ role: 'assistant', content: 'Prior complete answer. '.repeat(1000) }])
    expect(body.fresh_request).toBe('Restate this complete request.')
    expect(body.main_work_capabilities).toEqual({ governed_reads: ['user_mail', 'calendar', 'contacts', 'documents'], scope: 'authenticated user permissions', conversation_history_is_not_source_inventory: true })
    expect(call.response_format).toEqual({ type: 'json_object' })
    expect(call.messages[0].content[0].text).toContain('Shared custom voice for all Chat prose.')
    expect(body.language_preferences).toEqual({ primary_language: 'de', ui_locale: 'en' })
    expect(call.runtime_context).toMatchObject({ tenant_id: 'tenant-a', user_id: 'user-a', trace_id: 'turn-a', metadata: { workload: 'chat.utility', utility: 'understanding' } })
    expect(call).toMatchObject({ workload: 'chat.utility', fallback_model: 'workspace-fallback', resolved_profile: { profile: { model: 'qwen3.8-flash', max_tokens: 120 }, source: 'runtime_profile_binding' } })
    expect(understandingMocks.resolve).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'metadata', tenantId: 'tenant-a', userId: 'user-a', requestId: 'turn-a', maxTokens: 200 }))
    expect(understandingMocks.create).not.toHaveBeenCalled()
    const historyQuery = queries.find(q => q.sql.includes('"message"."id" in'))!
    expect(historyQuery.parameters).toEqual(expect.arrayContaining(['tenant-a', 'thread-a', true, 'prior-user', 'prior-answer']))
    expect(queries.find(q => q.sql.includes('from "chat_turn"'))!.parameters).toContain(2)
    await db.destroy()
  })


  it.each([
    'Hallo',
    'Ich kann keine vorherige E-Mail sehen.',
    '  ',
    '{"kind":"action","text":""}',
    '{"kind":"skip","text":"Hallo"}',
    '{"kind":"answer","text":"A free answer"}',
    '{"kind":"action","text":"Action","extra":true}',
  ])('rejects unexpected/free output without publishing it: %s', async finalText => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce({ final_text: finalText, final_message: {}, stop_reason: 'final' })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await generateChatTurnUnderstanding(db, understandingInput)).toBeNull()
    expect(warning).toHaveBeenCalledWith('[Chat understanding]', { turn_id: 'turn-a', reason: expect.stringMatching(/^invalid_(json|schema)$/) })
    warning.mockRestore()
    await db.destroy()
  })

  it('skips understanding generation when the shared source is unavailable', async () => {
    const { db } = understandingDatabase({ behaviorUnavailable: true, history: Promise.resolve([]) })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await generateChatTurnUnderstanding(db, understandingInput)).toBeNull()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    expect(warning).toHaveBeenCalledWith('[Chat behavior]', { event: 'unavailable', utility: 'visible_utility', reason: 'source_unavailable' })
    warning.mockRestore()
    await db.destroy()
  })

  it('uses the shared source and language preferences in stopped partial synthesis', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const completion = vi.fn(async (_input: any) => ({ content: 'Partial result.' }))
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }, 'stopped', [{ tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: true } }] as any)
    expect(completion).toHaveBeenCalledOnce()
    expect(completion.mock.calls[0][0].systemPrompt).toContain('Shared custom voice for all Chat prose.')
    expect(completion.mock.calls[0][0].systemPrompt).toContain('<primary_language>de</primary_language>')
    expect(completion.mock.calls[0][0].systemPrompt).toContain('<ui_locale>en</ui_locale>')
    await db.destroy()
  })

  it('uses the documented maximum for stopped synthesis instead of a fixed reasoning/prose cap', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    const profile = testResolvedProfile({ provider: 'deepseek', model: 'deepseek-v4-flash', max_tokens: null }, { maxOutputTokens: 393_216, contextWindow: 1_000_000, maxInputTokens: 1_000_000 })
    const before = JSON.stringify(profile)
    understandingMocks.profile.mockResolvedValueOnce(profile)
    const completion = vi.fn(async (_input: any) => ({ content: 'A complete partial-result paragraph.', stopReason: 'stop' }))
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    const reply = await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a',
      userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }, 'worker_failed',
      [{ tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: true } }] as any)
    expect(understandingMocks.create.mock.calls[0][0].maxTokens).toBe(393_216)
    expect(completion.mock.calls[0][0]).toMatchObject({ recoverOutputLimit: true })
    expect(reply?.messageParams).toMatchObject({ outputLimitReached: false, outputLimitTokens: 393_216 })
    expect(JSON.stringify(profile)).toBe(before)
    await db.destroy()
  })

  it('never returns a cut stopped reply for final persistence, and reports a successful retry maximum', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const input = { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }
    const steps = [{ tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: true } }] as any
    const completion = vi.fn().mockResolvedValueOnce({ content: 'cut mid-sent', stopReason: 'length', outputLimitReached: { limitTokens: 393_216 } })
      .mockResolvedValueOnce({ content: 'Complete recovered paragraph.', stopReason: 'stop', outputLimitRetry: { limitTokens: 393_216 } })
    understandingMocks.create.mockResolvedValue({ chatCompletionWithTools: completion })
    await expect(collectStoppedChatReply(db, input, 'worker_failed', steps)).rejects.toThrow('CHAT_OUTPUT_LIMIT_EXHAUSTED')
    const reply = await collectStoppedChatReply(db, input, 'worker_failed', steps)
    expect(reply?.content).toBe('Complete recovered paragraph.')
    expect(reply?.messageParams).toMatchObject({ outputLimitReached: false, outputLimitTokens: 393_216 })
    expect(reply?.messageParams).not.toHaveProperty('incomplete')
    await db.destroy()
  })

  it('sends a bounded stopped-run snapshot with original pointers instead of raw history', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    understandingMocks.profile.mockResolvedValueOnce(testResolvedProfile({ max_tokens: 120,
      runtime_flags: { context_budget: { compression_trigger_tokens: 3000 } } },
      { contextWindow: 128_000, maxInputTokens: 128_000 }))
    const completion = vi.fn(async (_input: any) => ({ content: 'Complete partial result.', stopReason: 'stop' }))
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    const steps = [1, 2].map(index => ({ id: `0000000${index}-1111-4111-8111-111111111111`,
      tool_call_id: `call-${index}`, step_index: index, tool_key: 'workspace_read', status: 'completed', result_status: 'success',
      normalized_input_json: { record_ref: `asset:${index}` }, result_json: {
        tool_result: JSON.stringify({ records: [index === 1 ? 'Older TEST source '.repeat(10000) : 'Latest TEST fact'] }),
        runtime_timings: { exact_retained_auxiliary: 'DO_NOT_SEND_RAW_TIMING '.repeat(10000) },
      } }))
    const original = JSON.stringify(steps)
    await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a',
      runId: 'run-a', userId: 'user-a' }, 'worker_failed', steps as any)
    const sent = completion.mock.calls[0][0]
    const packet = JSON.parse(sent.messages[0].content)
    expect(packet).not.toHaveProperty('collected_steps')
    expect(packet.collected_steps_snapshot).toMatchObject({ scope: 'last_run_only', source_step_count: 2,
      originals_location: 'run_details', source_bodies_may_be_replaced_by_pointers: true })
    expect(JSON.stringify(packet)).not.toContain('DO_NOT_SEND_RAW_TIMING')
    expect(JSON.stringify(packet)).toContain('Latest TEST fact')
    // The step stays identifiable by its position. Its internal address is not offered to the writer.
    expect(packet.collected_steps_snapshot.steps.map((step: any) => step.ordinal)).toEqual([1, 2])
    expect(JSON.stringify(packet)).not.toContain('00000001-1111-4111-8111-111111111111')
    expect(sent.runtimeContext.metadata.recovery_wire).toMatchObject({ source: 'estimate', effective_threshold_tokens: 3000,
      main_cached_prefix_reused: false })
    expect(sent.runtimeContext.metadata.recovery_wire.estimated_input_tokens).toBeLessThanOrEqual(3000)
    expect(JSON.stringify(steps)).toBe(original)
    await db.destroy()
  })

  it('refuses stopped recovery when even its fixed request cannot fit the effective window', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]), freshRequest: 'TEST full request '.repeat(5000) })
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    understandingMocks.profile.mockResolvedValueOnce(testResolvedProfile({ max_tokens: 120,
      runtime_flags: { context_budget: { compression_trigger_tokens: 1000 } } }))
    const completion = vi.fn()
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    await expect(collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a',
      runId: 'run-a', userId: 'user-a' }, 'worker_failed', [{ tool_key: 'workspace_read', status: 'completed',
      result_status: 'success', result_json: { tool_result: 'TEST result' } }] as any)).rejects.toMatchObject({ code: 'CHAT_STOPPED_RECOVERY_BUDGET_UNAVAILABLE' })
    expect(completion).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('bounds recovery below 30k using a proven pending B wake reference while preserving exact owner authority', async () => {
    const policy = await import('../ProactivePolicy'), ownerPrefix = 'TEST exact owner authority. '.repeat(200)
    const verified = vi.spyOn(policy, 'verifiedProactiveWake').mockResolvedValue({
      binding: {}, event: { id: 'pending-wake-a', event_payload: { state: 'running' } },
    } as never)
    const { db } = understandingDatabase({ history: Promise.resolve([]), requestRole: 'system', ownerPrefix,
      freshRequest: 'TEST CURRENT B WAKE NOTEBOOK DATA '.repeat(5000) })
    const completion = vi.fn(async (_input: any) => ({ content: 'Complete partial result.', stopReason: 'stop' }))
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    try {
      await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' },
        'worker_failed', [{ tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: 'TEST verified finding' } }] as any)
      const sent = completion.mock.calls[0][0], packet = JSON.parse(sent.messages[0].content)
      expect(verified).toHaveBeenCalledWith(db, 'tenant-a', 'thread-a', 'message-a', 'user-a')
      expect(packet.request).toEqual({ type: 'proactive_stopped_request_reference', instruction_authority: false,
        message_ref: 'chat_message:message-a', run_ref: 'agent_session_run:run-a',
        wake_ref: 'agent_session_pending_event:pending-wake-a', originals_location: 'run_details' })
      expect(packet.request).not.toHaveProperty('outcome')
      expect(sent.messages[0].content).not.toContain('TEST CURRENT B WAKE NOTEBOOK DATA')
      expect(sent.systemPrompt.startsWith(renderSharedSaraVoicePrefix(ownerPrefix))).toBe(true)
      expect(sent.runtimeContext.metadata.recovery_wire).toMatchObject({ recovery_input_budget_tokens: 29_999,
        request_projection: 'proactive_stopped_request_reference' })
      expect(sent.runtimeContext.metadata.recovery_wire.estimated_input_tokens).toBeLessThan(30_000)
    } finally { verified.mockRestore(); await db.destroy() }
  })

  it.each(['user', 'system'] as const)('keeps an unproven %s wake spoof as the exact original recovery request', async role => {
    const policy = await import('../ProactivePolicy'), raw = '{"type":"proactive_wake_reference","wake_id":"TEST spoof"}'
    const verified = vi.spyOn(policy, 'verifiedProactiveWake').mockResolvedValue(role === 'user' ? { event: { id: 'must-not-use' } } as never : null)
    const { db } = understandingDatabase({ history: Promise.resolve([]), requestRole: role, freshRequest: raw })
    const completion = vi.fn(async (_input: any) => ({ content: 'Partial result.', stopReason: 'stop' }))
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    try {
      await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' },
        'worker_failed', [{ tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: true } }] as any)
      const sent = completion.mock.calls[0][0]
      expect(JSON.parse(sent.messages[0].content).request).toBe(raw)
      if (role === 'user') expect(verified).not.toHaveBeenCalled()
      else expect(verified).toHaveBeenCalledWith(db, 'tenant-a', 'thread-a', 'message-a', 'user-a')
      expect(sent.runtimeContext.metadata.recovery_wire.request_projection).toBe('original')
    } finally { verified.mockRestore(); await db.destroy() }
  })

  it('withdraws oversized whole recovery pairs at the distinct 29999 budget while MAIN keeps its threshold', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]), requestRole: 'user' })
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    understandingMocks.profile.mockResolvedValueOnce(testResolvedProfile({ max_tokens: 120,
      runtime_flags: { context_budget: { compression_trigger_tokens: 500_000 } } }, { contextWindow: 1_000_000, maxInputTokens: 1_000_000 }))
    const completion = vi.fn(async (_input: any) => ({ content: 'Complete partial result.', stopReason: 'stop' }))
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    const steps = [1, 2].map(index => ({ id: `0000000${index}-1111-4111-8111-111111111111`, tool_call_id: `call-${index}`,
      step_index: index, tool_key: 'workspace_read', status: 'completed', result_status: 'success',
      normalized_input_json: { query: index === 1 ? 'TEST oversized source query '.repeat(10000) : 'TEST latest read' },
      result_json: { tool_result: { text: index === 1 ? 'TEST earlier data' : 'TEST latest verified finding' } } }))
    const original = JSON.stringify(steps)
    await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }, 'worker_failed', steps as any)
    const sent = completion.mock.calls[0][0], packet = JSON.parse(sent.messages[0].content)
    expect(sent.runtimeContext.metadata.recovery_wire).toMatchObject({ effective_threshold_tokens: 500_000,
      recovery_input_budget_tokens: 29_999 })
    expect(sent.runtimeContext.metadata.recovery_wire.estimated_input_tokens).toBeLessThan(30_000)
    expect(packet.collected_steps_snapshot.pointer_only_step_count).toBeGreaterThan(0)
    expect(sent.messages[0].content).toContain('TEST latest verified finding')
    expect(sent.messages[0].content).not.toContain('TEST oversized source query')
    expect(JSON.stringify(steps)).toBe(original)
    await db.destroy()
  })

  it('refuses a fixed oversized owner request below the MAIN threshold without trimming it or dispatching', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]), requestRole: 'user', freshRequest: 'TEST exact long owner request '.repeat(6000) })
    const completion = vi.fn(); understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    await expect(collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' },
      'worker_failed', [{ tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: true } }] as any))
      .rejects.toMatchObject({ code: 'CHAT_STOPPED_RECOVERY_BUDGET_UNAVAILABLE' })
    expect(completion).not.toHaveBeenCalled(); await db.destroy()
  })

  it.each([false, true])('keeps retained background evidence intact or refuses its fixed oversized envelope (oversize=%s)', async oversize => {
    const { db } = understandingDatabase({ history: Promise.resolve([]), requestRole: 'user' })
    const retained = { content: oversize ? 'TEST exact retained result '.repeat(6000) : 'TEST retained verified background result', limitations: ['TEST incomplete coverage'] }
    const completion = vi.fn(async (_input: any) => ({ content: 'Recovered partial result.', stopReason: 'stop' }))
    understandingMocks.create.mockResolvedValueOnce({ chatCompletionWithTools: completion })
    const pending = collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a', userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' },
      'worker_failed', [], retained, async () => true)
    if (oversize) {
      await expect(pending).rejects.toMatchObject({ code: 'CHAT_STOPPED_RECOVERY_BUDGET_UNAVAILABLE' })
      expect(completion).not.toHaveBeenCalled()
    } else {
      await pending
      expect(JSON.parse(completion.mock.calls[0][0].messages[0].content).retained_background_result).toEqual(retained)
    }
    await db.destroy()
  })

  it.each(['legacy', 'canonical'] as const)('keeps an explicit unavailable-source refusal out of draft recovery and synthesis (%s)', async format => {
    const { db, queries } = understandingDatabase({ history: Promise.resolve([]) })
    const error = { error_code: 'SCHEMA_VALIDATION_FAILED',
      ...(format === 'canonical' ? { schema: 'canonical_agent_tool_error.v1' } : {}),
      message: 'The reply has NOT been sent.',
      detected: { core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM', unavailable_sources: ['mail'] } }
    const result = await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a',
      userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }, 'chat_reply_persistence_failed', [{
      tool_key: 'workspace_read', result_status: 'success', result_json: { evidence: 'Earlier collected evidence' },
    }, {
      tool_key: 'chat_message_create', result_status: 'error',
      normalized_input_json: { content: 'The inbox has no new mail.', details: 'Rejected details.' },
      result_json: { tool_result: JSON.stringify(error) },
    }] as any)
    expect(result).toMatchObject({ refusalNotice: true, sources: [], usedSnippets: [] })
    expect(result?.content).toMatch(/cannot show this answer|kann diese Antwort gerade nicht anzeigen/u)
    expect(result?.content).not.toContain('Posteingang konnte nicht geprüft werden.')
    expect(result?.content).not.toContain('The inbox has no new mail.')
    expect(result?.messageParams).toEqual({
      source_status_notice: JSON.stringify({ lines: ['Posteingang konnte nicht geprüft werden.'] }),
    })
    expect(understandingMocks.create).not.toHaveBeenCalled()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
    await db.destroy()
  })

  it('does not synthesize around a refusal with missing source metadata', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const result = await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a',
      userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }, 'chat_reply_persistence_failed', [{
      tool_key: 'chat_message_create', result_status: 'error',
      normalized_input_json: { content: 'Rejected draft.' },
      result_json: { tool_result: JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED',
        detected: { core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM' } }) },
    }] as any)
    expect(result).toBeNull()
    expect(understandingMocks.create).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('retains the later corrected reply instead of an earlier unavailable-source refusal', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const result = await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a',
      userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }, 'worker_failed', [{
      tool_key: 'chat_message_create', result_status: 'error',
      normalized_input_json: { content: 'Rejected draft.' },
      result_json: { tool_result: JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED',
        detected: { core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM', unavailable_sources: ['mail'] } }) },
    }, {
      tool_key: 'chat_message_create', result_status: 'success',
      normalized_input_json: { content: 'Posteingang konnte nicht geprüft werden. Die Aufgabe ist erledigt.', sources: ['verified-task'] },
    }] as any)
    expect(result).toEqual({ content: 'Posteingang konnte nicht geprüft werden. Die Aufgabe ist erledigt.',
      sources: ['verified-task'], usedSnippets: [] })
    expect(understandingMocks.create).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('does not recover a rejected utility envelope as a stopped final reply', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const result = await collectStoppedChatReply(db, { tenantId: 'tenant-a', threadId: 'thread-a',
      userMessageId: 'message-a', runId: 'run-a', userId: 'user-a' }, 'stopped', [{
      tool_key: 'chat_message_create', result_status: 'error', normalized_input_json: {
        content: 'The earlier model-authored reply.',
      },
    }, {
      tool_key: 'chat_message_create', result_status: 'error', normalized_input_json: { content: JSON.stringify({
        kind: 'action', text: 'I will check.', research_requested: false, comparison_requested: false,
      }) },
    }] as any)
    expect(result?.content).toBe('The earlier model-authored reply.')
    expect(understandingMocks.create).not.toHaveBeenCalled()
    await db.destroy()
  })

  it.each([
    { final_text: 'clipped', final_message: {}, stop_reason: 'length' },
    { final_text: '{"kind":"action","text":"incomplete"}', final_message: {}, stop_reason: 'content_filter' },
    { final_text: '{"kind":"action","text":"unknown"}', final_message: {}, stop_reason: 'unknown' },
    { final_text: 'tool call', final_message: { tool_calls: [{ name: 'forbidden' }] }, stop_reason: 'tool_calls' },
  ])('withholds incomplete or tool-bearing utility output: $stop_reason', async (reply) => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce(reply)
    expect(await generateChatTurnUnderstanding(db, understandingInput)).toBeNull()
    await db.destroy()
  })
  it('does no setup or provider dispatch for a hidden/missing current message', async () => {
    const { db, queries } = understandingDatabase({ hidden: true, history: Promise.resolve([]) })
    expect(await generateChatTurnUnderstanding(db, understandingInput)).toBeNull()
    expect(understandingMocks.resolve).not.toHaveBeenCalled()
    expect(understandingMocks.profile).not.toHaveBeenCalled()
    expect(understandingMocks.settings).not.toHaveBeenCalled()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    expect(queries.some(q => q.sql.includes('tenant_settings'))).toBe(false)
    await db.destroy()
  })

  it('propagates configuration denial without provider egress while history is pending', async () => {
    let release!: (rows: unknown[]) => void
    const history = new Promise<unknown[]>(resolve => { release = resolve })
    const denial = new Error('inert authorization denial')
    understandingMocks.resolve.mockRejectedValueOnce(denial)
    const { db } = understandingDatabase({ history })
    await expect(generateChatTurnUnderstanding(db, understandingInput)).rejects.toBe(denial)
    release([])
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })
})


describe('nonblocking first-read semantic comparator generation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    understandingMocks.resolve.mockResolvedValue({ execution: { maxTokens: null } })
    understandingMocks.profile.mockResolvedValue({ profile: { model: 'configured-advisory-model', max_tokens: 300 } })
    understandingMocks.settings.mockResolvedValue({ fallbackModel: 'configured-fallback' })
    understandingMocks.completion.mockResolvedValue({ final_text: JSON.stringify({same_target: 'NO', advisory_sentence: 'The selected read changes the requested target.'}), final_message: {}, stop_reason: 'final' })
  })
  const firstRead = { tool: 'workspace_read', arguments: { reads: [
    { domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'Selected subject', answer_contract: 'relationship' },
    { domain: 'email', read_mode: 'list', answer_contract: 'research', question: 'Complete selected question', topic_terms: ['chosen','terms'] },
  ] } }
  it('sends complete authorized request/history and the entire original native array through the declared workload', async () => {
    const { db, queries } = understandingDatabase({ history: Promise.resolve([{ user_message_id: 'prior-user', final_message_id: 'prior-answer' }]) })
    const result = await generateChatToolIntentAdvisory(db, { ...understandingInput, runId: 'origin-run', traceId: 'distinct-utility-trace', firstRead })
    expect(result).toMatchObject({ status: 'checked', sameTarget: 'NO', advisorySentence: 'The selected read changes the requested target.' })
    const call = understandingMocks.completion.mock.calls[0][0]
    expect(call.messages[0].content[0].text).toContain('The tool argument question must itself be grounded in the request/context')
    expect(call.messages[0].content[0].text).toContain('an unsupported candidate or subject assertion is a mismatch even when broad filters are valid')
    expect(call.messages[0].content[0].text).toContain('the unsupported premise and any other material constraint loss in this selected read')
    const body = JSON.parse(call.messages[1].content[0].text)
    expect(body).toEqual({ current_request: 'Restate this complete request.', preceding_context: [{ role: 'assistant', content: 'Prior complete answer. '.repeat(1000) }], first_read: { tool: firstRead.tool, input: firstRead.arguments } })
    expect(call).toMatchObject({ workload: 'chat.tool_intent_normalizer', resolved_profile: { profile: { model: 'configured-advisory-model', max_tokens: 300 } }, fallback_model: 'configured-fallback', runtime_context: {
      trace_id: 'distinct-utility-trace', runtime_key: 'canonical_agent.tool_intent_normalizer', metadata: { workload: 'chat.tool_intent_normalizer', origin_run_id: 'origin-run' },
    } })
    expect(call.runtime_context).not.toHaveProperty('run_id')
    expect(call).not.toHaveProperty('tools')
    expect(understandingMocks.resolve).toHaveBeenCalledWith(expect.objectContaining({ workload: 'chat.tool_intent_normalizer', credentialMode: 'metadata', maxTokens: null }))
    expect(queries.find(q => q.sql.includes('"message"."id" in'))!.parameters).toEqual(expect.arrayContaining(['tenant-a', 'thread-a', true]))
    await db.destroy()
  })
  it('returns explicit OFF before credential resolution, settings fallback or provider dispatch', async () => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.profile.mockResolvedValueOnce({ profile: null, source: 'no_binding', binding_id: null, warnings: [], resolution_trace: [] })
    expect(await generateChatToolIntentAdvisory(db, { ...understandingInput, runId: 'origin', firstRead })).toEqual({ status: 'unavailable', reason: 'disabled' })
    expect(understandingMocks.resolve).not.toHaveBeenCalled()
    expect(understandingMocks.settings).not.toHaveBeenCalled()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })
  it.each([
    ['different', 0.5, 'NO'],
    ['different', 0.99, 'NO'],
    ['fits', 0.98, 'YES'],
  ])('uses one native choice %s at confidence %s with trusted bindings', async (choice, confidence, target) => {
    understandingMocks.profile.mockResolvedValueOnce({ profile: { model: 'jev-latest' }, capability: { protocol: 'typesafe_systemone' } })
    understandingMocks.native.mockResolvedValueOnce({ status: 'completed', trace_id: 'native-trace',
      answers: { target: { type: 'choice', choice, confidence, probabilities: { fits: 0.51, different: 0.49 } } } })
    const { db } = understandingDatabase({ history: Promise.resolve([{ user_message_id: 'prior-user', final_message_id: 'prior-answer' }]) })
    const result = await generateChatToolIntentAdvisory(db, { ...understandingInput, runId: 'origin', firstRead })
    expect(result).toMatchObject({ status: 'checked', sameTarget: target, source: 'jev', confidence, traceId: 'native-trace' })
    if (target === 'NO') expect(result).toHaveProperty('advisorySentence', CHAT_TOOL_INTENT_JEV_ADVISORY)
    const call = understandingMocks.native.mock.calls[0][0]
    expect(Object.keys(call.questions)).toEqual(['target'])
    expect(call.questions.target).toMatchObject({ type: 'choice', criteria: { fits: expect.any(String), different: expect.any(String) } })
    expect(call.state).toEqual({ current_request: 'Restate this complete request.', preceding_context: [{ role: 'assistant', content: 'Prior complete answer. '.repeat(1000) }], first_read: { tool: firstRead.tool, input: firstRead.arguments } })
    expect(call.runtime_context).toMatchObject({ tenant_id: 'tenant-a', user_id: 'user-a', thread_id: 'thread-a',
      runtime_key: 'canonical_agent.tool_intent_normalizer', metadata: { session_id: understandingInput.sessionId,
        source_entity_type: 'chat_thread', source_entity_id: 'thread-a', origin_run_id: 'origin' } })
    expect(understandingMocks.native).toHaveBeenCalledOnce()
    expect(understandingMocks.resolve).not.toHaveBeenCalled()
    expect(understandingMocks.settings).not.toHaveBeenCalled()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })
  it.each([
    [{ status: 'completed', trace_id: 'native', answers: { target: { type: 'choice', choice: 'different', confidence: 0.49 } } }, 'uncertain'],
    [{ status: 'unavailable', reason: 'disabled' }, 'disabled'],
    [{ status: 'completed', answers: { target: { type: 'noul', noul: 0.9 } } }, 'invalid_output'],
  ])('withholds unavailable, low-confidence or mismatched native results', async (reply, reason) => {
    understandingMocks.profile.mockResolvedValueOnce({ profile: { model: 'jev-latest' }, capability: { protocol: 'typesafe_systemone' } })
    understandingMocks.native.mockResolvedValueOnce(reply)
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    expect(await generateChatToolIntentAdvisory(db, { ...understandingInput, runId: 'origin', firstRead })).toEqual({ status: 'unavailable', reason })
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })
  it('does no configuration/provider setup for a privacy-disabled current request', async () => {
    const { db } = understandingDatabase({ hidden: true, history: Promise.resolve([]) })
    expect(await generateChatToolIntentAdvisory(db, { ...understandingInput, runId: 'origin', firstRead })).toEqual({ status: 'unavailable', reason: 'privacy_disabled' })
    expect(understandingMocks.resolve).not.toHaveBeenCalled()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })
  it.each(['not JSON', '{"same_target":"NO"}', '{"same_target":"YES","advisory_sentence":"extra assurance"}', '{"same_target":"NO","advisory_sentence":"line1\\nline2"}'])('withholds invalid advisory output: %s', async text => {
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    understandingMocks.completion.mockResolvedValueOnce({ final_text: text, final_message: {}, stop_reason: 'final' })
    expect(await generateChatToolIntentAdvisory(db, { ...understandingInput, runId: 'origin', firstRead })).toEqual({ status: 'unavailable', reason: 'invalid_output' })
    await db.destroy()
  })
})


describe('nonblocking Jev calendar coverage hint', () => {
  const settledReads = [
    { request: { kind: 'calendar_range', start: '2026-10-01', end: '2026-11-01' },
      coverage: { negative_claims_allowed: false, complete_for_request: false, has_more: true } },
  ]
  const calendarInput = {
    ...understandingInput,
    runId: 'run-a',
    proposed: { content: 'Ich habe keinen passenden Termin gefunden.', details: 'Der gelesene Zeitraum ist unvollständig.' },
    settledReads,
  }
  beforeEach(() => {
    vi.clearAllMocks()
    understandingMocks.native.mockResolvedValue({ status: 'completed', trace_id: 'jev-trace',
      answers: { claims_absence: { type: 'noul', noul: 0.82 } } })
  })

  it('sends the complete current request, proposal and settled coverage facts in one native question', async () => {
    const { db } = understandingDatabase({ freshRequest: 'Wann ist der Notartermin?', history: Promise.resolve([]) })
    const result = await generateChatCalendarCoverageHint(db, calendarInput)
    expect(result).toEqual({ source: 'jev', confidence: 0.82, threshold: 0.7,
      sentence: expect.any(String), coverage_facts: settledReads })
    const call = understandingMocks.native.mock.calls[0][0]
    expect(call.questions).toEqual({ claims_absence: {
      type: 'noul',
      instructions: 'Does the proposed reply claim that something does not exist or was not found?',
      criteria: expect.objectContaining({ true: expect.any(String), false: expect.any(String) }),
    } })
    expect(call.state).toEqual({ current_question: 'Wann ist der Notartermin?',
      proposed_reply: calendarInput.proposed, settled_read_coverage_facts: settledReads })
    expect(call.runtime_context).toMatchObject({ tenant_id: 'tenant-a', user_id: 'user-a', agent_id: 'agent-a',
      thread_id: 'thread-a', runtime_key: 'canonical_agent.tool_intent_normalizer', lane: 'chat',
      trace_id: 'turn-a', metadata: { workload: 'chat.tool_intent_normalizer', session_id: 'session-a',
        source_entity_type: 'chat_thread', source_entity_id: 'thread-a', chat_turn_id: 'turn-a', origin_run_id: 'run-a' } })
    expect(understandingMocks.native).toHaveBeenCalledOnce()
    expect(understandingMocks.completion).not.toHaveBeenCalled()
    await db.destroy()
  })

  it.each([0.69, 0.5, 0])('does not emit a hint below the .7 threshold (%s)', async confidence => {
    understandingMocks.native.mockResolvedValueOnce({ status: 'completed', trace_id: 'jev-trace',
      answers: { claims_absence: { type: 'noul', noul: confidence } } })
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    expect(await generateChatCalendarCoverageHint(db, calendarInput)).toBeNull()
    expect(understandingMocks.native).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('emits the same fixed hint at exactly .7 and preserves all coverage facts', async () => {
    understandingMocks.native.mockResolvedValueOnce({ status: 'completed', trace_id: 'jev-trace',
      answers: { claims_absence: { type: 'noul', noul: 0.7 } } })
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const result = await generateChatCalendarCoverageHint(db, calendarInput)
    expect(result).toMatchObject({ source: 'jev', confidence: 0.7, coverage_facts: settledReads })
    await db.destroy()
  })

  it.each([
    { status: 'unavailable', reason: 'disabled' },
    { status: 'completed', answers: { claims_absence: { type: 'choice', choice: 'different', confidence: 0.9 } } },
    { status: 'completed', answers: { claims_absence: { type: 'noul', noul: 0.69 } } },
  ])('returns no hint for unavailable or mismatched native results: %j', async nativeResult => {
    understandingMocks.native.mockResolvedValueOnce(nativeResult)
    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    expect(await generateChatCalendarCoverageHint(db, calendarInput)).toBeNull()
    await db.destroy()
  })

  it('privacy-gates before native dispatch and checks cancellation after fresh source admission', async () => {
    const hidden = understandingDatabase({ hidden: true, history: Promise.resolve([]) })
    expect(await generateChatCalendarCoverageHint(hidden.db, calendarInput)).toBeNull()
    expect(understandingMocks.native).not.toHaveBeenCalled()
    await hidden.db.destroy()

    const { db } = understandingDatabase({ history: Promise.resolve([]) })
    const stopped = new Error('run stopped')
    await expect(generateChatCalendarCoverageHint(db, { ...calendarInput,
      beforeDispatch: async () => { throw stopped } })).rejects.toBe(stopped)
    expect(understandingMocks.native).not.toHaveBeenCalled()
    await db.destroy()
  })
})


describe('completed-write interruption receipts', () => {
  const step = (title: string) => ({ tool_key: 'task_create', status: 'completed', result_status: 'success',
    result_json: { tool_result: JSON.stringify({ status: 'success', task: { id: 'task-1', title },
      task_create_postconditions: { created: true } }) } })

  it('names only the completed result, never a request input or a resend', () => {
    const notice = completedWriteInterruptionNotice([{ ...step('Confirmed title'),
      input_json: { title: 'Unconfirmed request title' } } as any])!
    expect(notice.fields.message_key).toBe(CHAT_MESSAGE_KEYS.writeInterruptedTask)
    expect(notice.fields.message_params.names).toBe('"Confirmed title"')
    expect(notice.content).toContain('Confirmed title')
    expect(notice.content).toContain('I did not complete the rest of your request.')
    expect(notice.content).not.toContain('Unconfirmed request title')
    expect(notice.content).not.toMatch(/\bask\b|send.*again|retry/i)
  })

  it.each([
    { tool_key: 'task_create', status: 'running', result_status: 'success' },
    { tool_key: 'task_create', status: 'failed', result_status: 'error' },
    { tool_key: 'unknown_tool', status: 'completed', result_status: 'success' },
    { tool_key: 'workspace_read', status: 'completed', result_status: 'success' },
  ])('does not promote an unconfirmed effect or a read (%j)', state => {
    expect(completedWriteInterruptionNotice([{ ...step('No claim'), ...state }])).toBeNull()
  })

  it('keeps every completed receipt and explicitly counts unnameable results', () => {
    const notice = completedWriteInterruptionNotice([step('One'), step('Two'),
      { ...step('Ignored'), result_json: { tool_result: 'not a structured receipt' } }])!
    expect(notice.fields.message_key).toBe(CHAT_MESSAGE_KEYS.writeInterrupted)
    expect(notice.fields.message_params).toMatchObject({ count: 3, names: '"One", "Two"', unnamedCount: 1 })
    expect(notice.content).not.toContain('Ignored')
    expect(notice.content).toContain('I did not complete the rest of your request.')
    expect(notice.content).not.toMatch(/send.*again|retry/i)
  })

  it('provides de/en task and generic notices without a retry invitation', () => {
    for (const locale of ['de', 'en'] as const) {
      for (const key of [CHAT_MESSAGE_KEYS.writeInterruptedTask, CHAT_MESSAGE_KEYS.writeInterrupted]) {
        const text = String(catalogueValue(locale, key))
        expect(text).toContain('{names}')
        expect(text).toMatch(locale === 'de' ? /keine Änderung wiederholt/ : /not repeated any changes/)
        expect(text).not.toMatch(/noch einmal|schick|retry|send.*again/i)
      }
    }
  })
})


it('4.21 uses the configured absence-hint threshold and emits only completed Jev advice', async () => {
  const previous = env.CHAT_READ_ABSENCE_HINT_THRESHOLD
  try {
    env.CHAT_READ_ABSENCE_HINT_THRESHOLD = 0.6
    understandingMocks.native.mockResolvedValue({ status: 'completed', answers: { claims_absence: { type: 'noul', noul: 0.65 } } })
    const { db } = understandingDatabase({ freshRequest: 'When was the TEST company founded?', history: Promise.resolve([]) })
    const input = { ...understandingInput, runId: 'knowledge-run', proposed: { content: 'No founding year was found.' },
      settledReads: [{ request: { domain: 'knowledge', read_mode: 'search' }, coverage: { status: 'unknown', negative_claims_allowed: false },
        read_adapter_meta: { read_outcome: { status: 'deadline' }, answerability: { answerability: 'INSUFFICIENT', reason_code: 'read_deadline_exceeded' } } }] }
    const hint = await generateChatCalendarCoverageHint(db, input)
    expect(hint).toMatchObject({ source: 'jev', threshold: 0.6, confidence: 0.65, coverage_facts: input.settledReads })
    expect(hint?.sentence).not.toContain('Kalendereinträge')
    expect(hint).not.toHaveProperty('blocking')
    expect(hint).not.toHaveProperty('pending')
    env.CHAT_READ_ABSENCE_HINT_THRESHOLD = 0.9
    expect(await generateChatCalendarCoverageHint(db, input)).toBeNull()
    await db.destroy()
  } finally { env.CHAT_READ_ABSENCE_HINT_THRESHOLD = previous }
})
