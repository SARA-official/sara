import type { WikiChangeReport } from '@sara/contracts'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import { AuthenticatedJsonPayloadCipher } from '../../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../../security/VersionedKeyRing'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { KnowledgeAtomicReadGateway } from '../../read-adapters/KnowledgeAtomicReadGateway'
import { SemanticWikiRevisionPayloadAdapter } from '../security/SemanticWikiRevisionPayloadAdapter'
import { KyselyObjectWikiRevisionHistoryStore } from './KyselyObjectWikiRevisionHistoryStore'
import type { ObjectWikiRevisionDatabase } from './KyselyObjectWikiRevisionPersistence'
import { TENANT_WIDE_WIKI_WORKSPACE_KEY } from './ObjectWikiRevisionContracts'
import { ObjectWikiRevisionRowCodec } from './ObjectWikiRevisionRowCodec'

vi.mock('../../read-adapters/KnowledgeAtomicReadGateway', () => ({
  KnowledgeAtomicReadGateway: class {
    async readUnitVersions() { throw new Error('Unscripted knowledge version read') }
  },
}))

/**
 * The settlement statement and the history read-back, against a scripted driver so the exact SQL
 * is inspectable. `object_wiki_revision` grants nothing to `sara_app` today, so this is the only
 * honest proof available on this host: what the statement says, not what a server accepted.
 */
const TENANT = '11111111-1111-4111-8111-111111111111'
const REVISION = '22222222-2222-4222-8222-222222222222'
const OBJECT_REF = '33333333-3333-4333-8333-333333333333'
const UNIT = '44444444-4444-4444-8444-444444444444'
const EDITOR = '55555555-5555-4555-8555-555555555555'
const GOVERNED_ACTION = '66666666-6666-4666-8666-666666666666'
const GOVERNED_OPERATION = '77777777-7777-4777-8777-777777777777'
const REPLACEMENT_UNIT = '88888888-8888-4888-8888-888888888888'
const CORRECTION = 'Nora handed the rollout over in July.'

function keyRing(): VersionedKeyRing {
  const key = 'wiki-revision-history-store-test-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-wiki-history-v1',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-wiki-history-v1') throw new Error('key unavailable')
      return key
    },
  }
}

function payloadAdapter(): SemanticWikiRevisionPayloadAdapter {
  return new SemanticWikiRevisionPayloadAdapter(
    new AuthenticatedJsonPayloadCipher({ keyRing: keyRing() })
  )
}

class ScriptedConnection implements DatabaseConnection {
  readonly queries: CompiledQuery[] = []

  constructor(private readonly rowsForQuery: (query: CompiledQuery) => readonly unknown[]) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    this.queries.push(compiledQuery)
    return { rows: [...this.rowsForQuery(compiledQuery)] as R[] }
  }

  async *streamQuery<R>(
    _compiledQuery: CompiledQuery,
    _chunkSize?: number
  ): AsyncIterableIterator<QueryResult<R>> {}
}

class ScriptedDriver implements Driver {
  constructor(readonly connection: ScriptedConnection) {}
  async init(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection
  }
  async beginTransaction(
    _connection: DatabaseConnection,
    _settings: TransactionSettings
  ): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {}
}

function scripted(rowsForQuery: (query: CompiledQuery) => readonly unknown[]) {
  const connection = new ScriptedConnection(rowsForQuery)
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new ScriptedDriver(connection),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  return {
    db: new Kysely<ObjectWikiRevisionDatabase>({ dialect }),
    queries: connection.queries,
  }
}

function report(): WikiChangeReport {
  return {
    schema: 'sara.object-wiki-change-report.v1',
    revision_id: REVISION,
    action: 'confirm',
    unit_id: UNIT,
    before: {
      support_state: 'supported',
      confirmation_state: 'unreviewed',
      exposure_state: 'active',
      head_version: 4,
    },
    after: {
      support_state: 'supported',
      confirmation_state: 'user_confirmed',
      exposure_state: 'active',
      head_version: 5,
      superseding_unit_id: null,
    },
    governed_action_id: '66666666-6666-4666-8666-666666666666',
    operation_id: '77777777-7777-4777-8777-777777777777',
    projection_regeneration: 'queued_in_background',
    exact_retry: false,
  }
}

function historyRow(overrides: Record<string, unknown> = {}) {
  const codec = new ObjectWikiRevisionRowCodec(payloadAdapter())
  const context = {
    tenantId: TENANT,
    workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
    revisionId: REVISION,
    sensitivity: 'internal',
    payloadSchemaVersion: 'v1',
  } as const
  return {
    id: REVISION,
    tenant_id: TENANT,
    workspace_key: TENANT_WIDE_WIKI_WORKSPACE_KEY,
    object_ref_id: OBJECT_REF,
    item_key: 'wi_0123456789abcdef01234567',
    atomic_unit_id: UNIT,
    edit_mode: 'structured',
    content_sensitivity: 'internal',
    status: 'applied',
    editor_user_id: EDITOR,
    reverts_revision_id: null,
    created_at: new Date('2026-08-29T10:00:00.000Z'),
    applied_at: new Date('2026-08-29T10:00:01.000Z'),
    ...codec.encodeSubmitted(context, {
      contentJson: {
        schema: 'sara.object-wiki-item-action.v1',
        action: 'confirm',
        unit_id: UNIT,
        unit_head: { head_key_hash: 'ab'.repeat(32), head_version: 4 },
        reason_code: 'USER_CONFIRM',
      },
      markdown: null,
    }),
    ...codec.encodeResult(context, report() as never),
    ...overrides,
  }
}

function governedCorrectionRow(overrides: Record<string, unknown> = {}) {
  const payloadColumns = (prefix: 'prior' | 'replacement', quote: string) => ({
    [`${prefix}_schema_version`]: 1,
    [`${prefix}_qualifier_schema_version`]: 1,
    [`${prefix}_value_type`]: 'structured',
    [`${prefix}_sensitivity`]: 'internal',
    [`${prefix}_value_json`]: {
      type: 'structured',
      schema_id: 'source_literal.v1',
      fields: { quote },
    },
    [`${prefix}_value_ciphertext`]: null,
    [`${prefix}_value_nonce`]: null,
    [`${prefix}_value_tag`]: null,
    [`${prefix}_value_key_version`]: null,
    [`${prefix}_qualifiers_json`]: {},
    [`${prefix}_qualifiers_ciphertext`]: null,
    [`${prefix}_qualifiers_nonce`]: null,
    [`${prefix}_qualifiers_tag`]: null,
    [`${prefix}_qualifiers_key_version`]: null,
  })
  return {
    action_id: GOVERNED_ACTION,
    operation_id: GOVERNED_OPERATION,
    tenant_id: TENANT,
    prior_unit_id: UNIT,
    replacement_unit_id: REPLACEMENT_UNIT,
    editor_user_id: EDITOR,
    actor_type: 'human_user',
    agent_origin: null,
    created_at: new Date('2026-08-30T10:00:00.000Z'),
    applied_at: new Date('2026-08-30T10:00:02.000Z'),
    ...payloadColumns('prior', 'Nora owned the rollout in June.'),
    ...payloadColumns('replacement', CORRECTION),
    ...overrides,
  }
}

describe('object wiki revision history store', () => {
  it('settles only the columns the database guard leaves mutable, fenced on the interpreting state', async () => {
    const { db, queries } = scripted(() => [{ id: REVISION }])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    const settled = await store.settle({
      tenantId: TENANT,
      revisionId: REVISION,
      status: 'applied',
      operationId: '77777777-7777-4777-8777-777777777777',
      report: report(),
      errorCode: null,
      sensitivity: 'internal',
    })

    expect(settled).toBe(true)
    const sql = queries[0]?.sql ?? ''
    // The guard raises 55000 on any other column, so the statement must never name one.
    for (const immutable of [
      'object_ref_id =',
      'source_object_ref_id =',
      'item_key =',
      'base_projection_id =',
      'base_head_version =',
      'base_unit_set_hash =',
      'submitted_markdown =',
      'submitted_content_json =',
      'source_hash =',
      'atomic_unit_id =',
      'edit_mode =',
      'content_sensitivity =',
    ]) {
      expect(sql).not.toContain(immutable)
    }
    expect(sql).toContain('status =')
    expect(sql).toContain('result_json =')
    expect(sql).toContain('error_json =')
    expect(sql).toContain('applied_at = transaction_timestamp()')
    expect(sql).toContain("status = 'interpreting'")
  })

  it('leaves applied_at null for a conflicted settlement and records the bounded error code', async () => {
    const { db, queries } = scripted(() => [])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    const settled = await store.settle({
      tenantId: TENANT,
      revisionId: REVISION,
      status: 'conflicted',
      operationId: null,
      report: null,
      errorCode: 'AU7_STALE_PRECONDITION',
      sensitivity: 'internal',
    })

    expect(settled).toBe(false)
    expect(queries[0]?.sql).toContain('applied_at = NULL')
    expect(queries[0]?.parameters).toContain('{"code":"AU7_STALE_PRECONDITION"}')
    expect(queries[0]?.parameters).toContain(null)
  })

  it('seals the change report of a restricted revision instead of writing it as readable JSON', async () => {
    const { db, queries } = scripted(() => [{ id: REVISION }])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    await store.settle({
      tenantId: TENANT,
      revisionId: REVISION,
      status: 'applied',
      operationId: '77777777-7777-4777-8777-777777777777',
      report: report(),
      errorCode: null,
      sensitivity: 'restricted',
    })

    const parameters = queries[0]?.parameters ?? []
    expect(parameters.some((value) => Buffer.isBuffer(value))).toBe(true)
    for (const value of parameters) {
      expect(typeof value === 'string' ? value : '').not.toContain('user_confirmed')
    }
  })

  it('reads history newest first and recovers the gesture from the submitted envelope', async () => {
    const { db, queries } = scripted(() => [historyRow()])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    const revisions = await store.listRevisions({
      tenantId: TENANT,
      objectRefId: OBJECT_REF,
      itemKey: 'wi_0123456789abcdef01234567',
      limit: 100,
    })

    expect(queries[0]?.sql).toContain('ORDER BY created_at DESC, id DESC')
    expect(revisions).toHaveLength(1)
    expect(revisions[0]).toMatchObject({
      revision_id: REVISION,
      unit_id: UNIT,
      action: 'confirm',
      status: 'applied',
      editor_user_id: EDITOR,
      created_at: '2026-08-29T10:00:00.000Z',
      applied_at: '2026-08-29T10:00:01.000Z',
    })
    expect(revisions[0]?.report).toMatchObject({ after: { confirmation_state: 'user_confirmed' } })
  })

  it('decodes a sealed correction revision and names it as a correction', async () => {
    const codec = new ObjectWikiRevisionRowCodec(payloadAdapter())
    const context = {
      tenantId: TENANT,
      workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
      revisionId: REVISION,
      sensitivity: 'restricted',
      payloadSchemaVersion: 'v1',
    } as const
    const row = historyRow({
      content_sensitivity: 'restricted',
      ...codec.encodeSubmitted(context, {
        contentJson: {
          schema: 'sara.object-wiki-item-action.v1',
          action: 'correct',
          unit_id: UNIT,
          unit_head: { head_key_hash: 'ab'.repeat(32), head_version: 4 },
          reason_code: 'USER_CORRECT',
        },
        markdown: CORRECTION,
      }),
      ...codec.encodeResult(context, null),
    })
    const { db } = scripted(() => [row])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    const revisions = await store.listRevisions({
      tenantId: TENANT,
      objectRefId: OBJECT_REF,
      itemKey: null,
      limit: 100,
    })

    expect(revisions[0]?.action).toBe('correct')
    expect(revisions[0]?.report).toBeNull()
  })

  it('merges a completed governed source-fact correction with its immutable statement change', async () => {
    const { db, queries } = scripted((query) =>
      query.sql.includes('FROM public.atomic_unit_governed_action AS action')
        ? [governedCorrectionRow()]
        : []
    )
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    const revisions = await store.listRevisions({
      tenantId: TENANT,
      objectRefId: OBJECT_REF,
      itemKey: `atomic_unit:${UNIT}`,
      limit: 100,
    })

    expect(revisions).toEqual([
      {
        revision_id: GOVERNED_ACTION,
        item_key: `atomic_unit:${UNIT}`,
        unit_id: UNIT,
        action: 'correct',
        reverts_revision_id: null,
        status: 'applied',
        editor_user_id: EDITOR,
        created_at: '2026-08-30T10:00:00.000Z',
        applied_at: '2026-08-30T10:00:02.000Z',
        report: null,
        statement_change: {
          before: 'Nora owned the rollout in June.',
          after: CORRECTION,
          replacement_unit_id: REPLACEMENT_UNIT,
        },
        current_state: 'withheld',
        current_reason: 'source_or_privacy_admission',
      },
    ])
    const governedSql = queries.find((query) =>
      query.sql.includes('FROM public.atomic_unit_governed_action AS action')
    )?.sql
    expect(governedSql).toContain("latest.state = 'completed'")
    expect(governedSql).toContain("action.scope_json ->> 'labelKey' = 'chat.source_fact'")
    expect(governedSql).toContain('represented.operation_id = action.operation_id')
  })

  it('attaches the admitted current assertion to both steps of a double correction', async () => {
    const latestUnit = '99999999-9999-4999-8999-999999999999'
    const latestAction = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const latestStatement = 'TEST rollout moved to September.'
    const latestValue = {
      type: 'structured',
      schema_id: 'source_literal.v1',
      fields: { quote: latestStatement },
    }
    const current = {
      ref: `atomic_unit:${latestUnit}`,
      value: latestValue,
      observed_at: '2026-09-01T10:00:00.000Z',
      valid_from: null,
      valid_until: null,
      sources: [{ source_ref: 'chat_message:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
      author: null,
    }
    const { db } = scripted(query => query.sql.includes('FROM public.atomic_unit_governed_action AS action')
      ? [
          governedCorrectionRow(),
          governedCorrectionRow({
            action_id: latestAction,
            prior_unit_id: REPLACEMENT_UNIT,
            replacement_unit_id: latestUnit,
            prior_value_json: { ...latestValue, fields: { quote: CORRECTION } },
            replacement_value_json: latestValue,
            created_at: new Date(current.observed_at),
            applied_at: new Date('2026-09-01T10:00:02.000Z'),
          }),
        ]
      : [])
    const read = vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'readUnitVersions').mockResolvedValue({
      records: [
        { ref: `atomic_unit:${UNIT}`, current: { ...current, hops: 2 } },
        { ref: `atomic_unit:${REPLACEMENT_UNIT}`, current: { ...current, hops: 1 } },
      ],
      revision: 'wiki-correction-chain',
      examinedCount: 2,
      omittedCount: 0,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    })
    try {
      const revisions = await runWithDatabaseTenantContext({ tenantId: TENANT, userId: EDITOR }, () =>
        new KyselyObjectWikiRevisionHistoryStore(db).listRevisions({
          tenantId: TENANT, objectRefId: OBJECT_REF, itemKey: null, limit: 0,
        })
      )
      expect(read).toHaveBeenCalledOnce()
      expect(read).toHaveBeenCalledWith({
        tenantId: TENANT,
        userId: EDITOR,
        unitRefs: [`atomic_unit:${REPLACEMENT_UNIT}`, `atomic_unit:${UNIT}`],
      })
      expect(revisions).toMatchObject([
        {
          revision_id: latestAction,
          statement_change: { before: CORRECTION, after: latestStatement, replacement_unit_id: latestUnit },
          current: { ...current, hops: 1 },
        },
        {
          revision_id: GOVERNED_ACTION,
          statement_change: { after: CORRECTION, replacement_unit_id: REPLACEMENT_UNIT },
          current: { ...current, hops: 2 },
        },
      ])
    } finally {
      read.mockRestore()
    }
  })

  it.each(['agent_on_behalf_of_user', 'human_user'])(
    'uses the persisted transition actor for attribution: %s', async (actorType) => {
      const origin = { agent_label: 'TEST agent', approval_ref: 'TEST 1.21 S1' }
      const { db } = scripted((query) =>
        query.sql.includes('FROM public.atomic_unit_governed_action AS action')
          ? [governedCorrectionRow({ actor_type: actorType, agent_origin: origin })]
          : []
      )
      const revisions = await new KyselyObjectWikiRevisionHistoryStore(db).listRevisions({
        tenantId: TENANT, objectRefId: OBJECT_REF, itemKey: null, limit: 100,
      })
      expect(revisions).toHaveLength(1)
      expect(revisions[0]?.agent_origin).toEqual(
        actorType === 'agent_on_behalf_of_user' ? origin : undefined
      )
      expect(revisions[0]?.editor_user_id).toBe(EDITOR)
    }
  )

  it('binds governed history to the caller tenant and subject and requires current unit and source visibility', async () => {
    const { db, queries } = scripted(() => [])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    await expect(
      store.listRevisions({
        tenantId: TENANT,
        objectRefId: OBJECT_REF,
        itemKey: null,
        limit: 100,
      })
    ).resolves.toEqual([])

    const query = queries.find((entry) =>
      entry.sql.includes('FROM public.atomic_unit_governed_action AS action')
    )
    expect(query?.parameters).toContain(TENANT)
    expect(query?.parameters).toContain(OBJECT_REF)
    expect(query?.sql).toContain('action.tenant_id =')
    expect(query?.sql).toContain('prior.subject_object_ref_id =')
    expect(query?.sql).toContain('replacement.subject_object_ref_id = prior.subject_object_ref_id')
    expect(query?.sql.match(/public\.atomic_unit_visible_v1/g)).toHaveLength(2)
    expect(query?.sql.match(/public\.atomic_unit_object_ref_visible_v1/g)).toHaveLength(2)
  })

  it('skips a governed correction whose immutable source-fact payload is unreadable', async () => {
    const { db } = scripted((query) =>
      query.sql.includes('FROM public.atomic_unit_governed_action AS action')
        ? [governedCorrectionRow({ replacement_value_json: { type: 'structured' } })]
        : []
    )
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    await expect(
      store.listRevisions({
        tenantId: TENANT,
        objectRefId: OBJECT_REF,
        itemKey: `atomic_unit:${UNIT}`,
        limit: 100,
      })
    ).resolves.toEqual([])
  })

  it('skips a row it cannot decode rather than rendering a wrong history', async () => {
    const { db } = scripted(() => [historyRow({ content_sensitivity: 'restricted' })])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    await expect(
      store.listRevisions({
        tenantId: TENANT,
        objectRefId: OBJECT_REF,
        itemKey: null,
        limit: 100,
      })
    ).resolves.toEqual([])
  })

  it('returns the owning object ref so a revert can be refused across objects', async () => {
    const { db } = scripted(() => [historyRow()])
    const store = new KyselyObjectWikiRevisionHistoryStore(db, payloadAdapter())

    const found = await store.findRevision({ tenantId: TENANT, revisionId: REVISION })

    expect(found?.object_ref_id).toBe(OBJECT_REF)
  })
})
