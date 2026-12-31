import { randomUUID } from 'node:crypto'

import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { millisecondDiscoveryCursor } from './EmailSemanticSourceDiscoveryCursor'
import { KyselyEmailAttachmentSemanticSourceRepository } from './KyselyEmailAttachmentSemanticSourceRepository'
import { KyselyEmailMessageSemanticSourceRepository } from './KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailThreadSemanticSourceRepository } from './KyselyEmailThreadSemanticSourceRepository'

interface RecordedQuery {
  readonly sql: string
  readonly parameters: readonly unknown[]
}

/**
 * Compiles the repositories' real queries without a database.
 *
 * The defect these tests guard is in the emitted SQL, not in the row mapping: a cursor Postgres
 * evaluates at microsecond precision cannot survive the JavaScript `Date` the checkpoint stores.
 * So the assertion is on the compiled statement, and every row this driver returns is a fixture
 * chosen only to get the repository as far as the query under test.
 */
function createRecordingDb(rowsFor: (index: number) => readonly unknown[]): {
  db: Kysely<Database>
  queries: RecordedQuery[]
} {
  const queries: RecordedQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      queries.push({ sql: compiled.sql, parameters: compiled.parameters })
      return { rows: rowsFor(queries.length - 1) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('Streaming is not part of the discovery read path.')
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

/**
 * Every place the page query names the discovery cursor must name the truncated one.
 *
 * Truncating the projection alone would be worse than not truncating at all: the checkpoint would
 * store a value the keyset predicate never compares against.
 */
function expectEveryCursorTruncated(statement: string, cursorHead: string): void {
  const total = occurrences(statement, cursorHead)
  expect(total).toBeGreaterThan(0)
  expect(occurrences(statement, `date_trunc('milliseconds', ${cursorHead}`)).toBe(total)
}

const tenantId = '11111111-1111-4111-8111-111111111111'
const scanFloorAt = new Date('2026-09-05T01:46:12.809Z')
const cursorAt = new Date('2026-09-05T02:21:20.465Z')
const cursorSourceId = '22222222-2222-4222-8222-222222222222'

/** Shaped like the persisted rule row, so `readCurrentEnabledIncludePolicy` yields a snapshot. */
function currentIncludeRuleRow(sourceFamily: string): Record<string, unknown> {
  return {
    id: randomUUID(),
    tenant_id: tenantId,
    workspace_key: '00000000-0000-0000-0000-000000000000',
    scope_kind: 'tenant',
    owner_user_id: null,
    rule_key: `rule.sha256:${'a'.repeat(64)}`,
    revision: 1,
    is_current: true,
    enabled: true,
    source_family: sourceFamily,
    source_object_ref_id: null,
    source_account_id: null,
    external_container_id: null,
    party_role: 'any',
    party_match_type: null,
    party_match_value_norm: null,
    direction: 'any',
    admission_action: 'include',
    processing_policy: 'inherit',
    history_start_at: null,
    history_end_at: null,
    include_thread_context: null,
    include_attachments: null,
    attachment_mime_allowlist: null,
    max_attachment_bytes: null,
    priority: 0,
    selector_hash: 'b'.repeat(64),
    supersedes_rule_id: null,
    operation_id: randomUUID(),
    created_by: randomUUID(),
    created_at: new Date('2026-09-01T14:02:09.293Z'),
    retired_at: null,
  }
}

describe('email semantic source discovery cursor', () => {
  it('truncates a cursor expression to the precision a checkpoint can store', () => {
    const compiled = sql`SELECT ${millisecondDiscoveryCursor(sql<Date>`GREATEST(a, b)`)}`.compile(
      createRecordingDb(() => []).db
    )

    expect(compiled.sql).toContain("date_trunc('milliseconds', GREATEST(a, b))")
  })

  it('reads the email-message page on the truncated cursor in projection, filter and order', async () => {
    const { db, queries } = createRecordingDb((index) =>
      index === 0 ? [currentIncludeRuleRow('email_message')] : []
    )
    const repository = new KyselyEmailMessageSemanticSourceRepository(db)

    await repository.readCurrentEnabledIncludeCandidates({
      sourceFamily: 'email_message',
      tenantId,
      scanFloorAt,
      cursorAt,
      cursorSourceId,
      orderBy: 'coalesced_message_time_source_id_asc',
      limit: 26,
    })

    const page = queries.at(-1)
    expect(page).toBeDefined()
    expectEveryCursorTruncated(
      page!.sql,
      'GREATEST(\n    COALESCE(message.sent_at, message.received_at, message.ingested_at),'
    )
    // The keyset only stays total if the tie-break column is compared too: two messages can share
    // a millisecond, and the id is the part of the cursor that survives the round trip exactly.
    expect(page!.sql).toContain('"message"."id" >')
  })

  it('reads the email-thread page on the truncated cursor', async () => {
    const { db, queries } = createRecordingDb(() => [])
    const repository = new KyselyEmailThreadSemanticSourceRepository(db)

    await repository.readCurrentThreadCandidates({
      tenantId,
      scanFloorAt,
      cursorAt,
      cursorSourceId,
      limit: 26,
    })

    const page = queries.at(-1)
    expect(page).toBeDefined()
    expectEveryCursorTruncated(page!.sql, 'GREATEST(\n    thread.last_message_at,')
  })

  it('reads the email-attachment page on the truncated cursor', async () => {
    const { db, queries } = createRecordingDb(() => [])
    const repository = new KyselyEmailAttachmentSemanticSourceRepository(db)

    await repository.readCandidates({
      tenantId,
      scanFloorAt,
      cursorAt,
      cursorSourceId,
      limit: 26,
      policyRevision: `rules.sha256:${'c'.repeat(64)}`,
      policyHash: 'c'.repeat(64),
      eligibleRules: [],
    })

    const page = queries.at(-1)
    expect(page).toBeDefined()
    expectEveryCursorTruncated(page!.sql, 'GREATEST(\n    attachment.updated_at,')
  })
})
