import { randomUUID } from 'node:crypto'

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
import { describe, expect, it } from 'vitest'

import { AuthenticatedJsonPayloadCipher } from '../../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../../security/VersionedKeyRing'
import { SemanticWikiRevisionPayloadAdapter } from '../security/SemanticWikiRevisionPayloadAdapter'
import {
  OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
  TENANT_WIDE_WIKI_WORKSPACE_KEY,
  buildInitialObjectWikiRevision,
  deriveObjectWikiRevisionSourceHash,
  parseInitialObjectWikiRevisionRequest,
  type InitialObjectWikiRevision,
  type InitialObjectWikiRevisionRequest,
  type ObjectWikiRevisionAuthority,
} from './ObjectWikiRevisionContracts'
import {
  KyselyObjectWikiRevisionPersistence,
  type ObjectWikiRevisionDatabase,
} from './KyselyObjectWikiRevisionPersistence'
import { ObjectWikiRevisionRowCodec } from './ObjectWikiRevisionRowCodec'

const TENANT = '11111111-1111-4111-8111-111111111111'
const PRIVATE_MARKDOWN = '# Private persisted Wiki revision'
const PRIVATE_VALUE = 'private persisted Wiki value'

function keyRing(): VersionedKeyRing {
  const key = 'wiki-revision-persistence-test-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-wiki-store-v1',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-wiki-store-v1') throw new Error('key unavailable')
      return key
    },
  }
}

function payloadAdapter(): SemanticWikiRevisionPayloadAdapter {
  return new SemanticWikiRevisionPayloadAdapter(
    new AuthenticatedJsonPayloadCipher({ keyRing: keyRing() })
  )
}

function authority(
  overrides: Partial<ObjectWikiRevisionAuthority> = {}
): ObjectWikiRevisionAuthority {
  return {
    tenantId: TENANT,
    editorUserId: randomUUID(),
    ...overrides,
  }
}

function revisionRequest(
  overrides: Partial<InitialObjectWikiRevisionRequest> = {}
): InitialObjectWikiRevisionRequest {
  return parseInitialObjectWikiRevisionRequest({
    revisionId: randomUUID(),
    workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
    targetObjectRefId: randomUUID(),
    sourceObjectRefId: randomUUID(),
    objectType: 'initiative',
    objectId: randomUUID(),
    clientRevisionId: `wiki-test:${randomUUID()}`,
    baseProjectionId: randomUUID(),
    baseHeadVersion: '7',
    baseUnitSetHash: 'a1'.repeat(32),
    operationKind: 'semantic_item',
    contentSensitivity: 'internal',
    itemKey: 'initiative.summary.0',
    atomicUnitId: null,
    domainBindingJson: null,
    editMode: 'structured',
    submitted: {
      contentJson: { statement: PRIVATE_VALUE },
      markdown: PRIVATE_MARKDOWN,
    },
    revertsRevisionId: null,
    ...overrides,
  })
}

function revision(
  revisionAuthority: ObjectWikiRevisionAuthority,
  request: InitialObjectWikiRevisionRequest
): InitialObjectWikiRevision {
  return buildInitialObjectWikiRevision(revisionAuthority, request)
}

interface ScriptedDatabase {
  readonly db: Kysely<ObjectWikiRevisionDatabase>
  readonly queries: readonly CompiledQuery[]
  readonly transactionSettings: readonly TransactionSettings[]
}

class ScriptedConnection implements DatabaseConnection {
  readonly queries: CompiledQuery[] = []

  constructor(private readonly rowsForQuery: (query: CompiledQuery) => readonly unknown[]) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    this.queries.push(compiledQuery)
    return {
      rows: [...this.rowsForQuery(compiledQuery)] as R[],
    }
  }

  async *streamQuery<R>(
    _compiledQuery: CompiledQuery,
    _chunkSize?: number
  ): AsyncIterableIterator<QueryResult<R>> {}
}

class ScriptedDriver implements Driver {
  readonly transactionSettings: TransactionSettings[] = []

  constructor(readonly connection: ScriptedConnection) {}

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection
  }

  async beginTransaction(
    _connection: DatabaseConnection,
    settings: TransactionSettings
  ): Promise<void> {
    this.transactionSettings.push(settings)
  }

  async commitTransaction(_connection: DatabaseConnection): Promise<void> {}

  async rollbackTransaction(_connection: DatabaseConnection): Promise<void> {}

  async releaseConnection(_connection: DatabaseConnection): Promise<void> {}

  async destroy(): Promise<void> {}
}

function scriptedDatabase(
  rowsForQuery: (query: CompiledQuery) => readonly unknown[]
): ScriptedDatabase {
  const connection = new ScriptedConnection(rowsForQuery)
  const driver = new ScriptedDriver(connection)
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  return {
    db: new Kysely<ObjectWikiRevisionDatabase>({ dialect }),
    queries: connection.queries,
    transactionSettings: driver.transactionSettings,
  }
}

function sourceObjectRefRow(input: InitialObjectWikiRevision) {
  return {
    id: input.sourceObjectRefId,
    tenant_id: input.tenantId,
    object_type: 'object_wiki_revision',
    object_id: input.revisionId,
    source_hash: input.sourceHash,
  }
}

function storedRevisionRow(
  input: InitialObjectWikiRevision,
  adapter?: SemanticWikiRevisionPayloadAdapter
) {
  const columns = new ObjectWikiRevisionRowCodec(adapter).encodeSubmitted(
    {
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      revisionId: input.revisionId,
      sensitivity: input.contentSensitivity,
      payloadSchemaVersion: OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
    },
    input.submitted
  )
  return {
    id: input.revisionId,
    tenant_id: input.tenantId,
    workspace_key: input.workspaceKey,
    object_ref_id: input.targetObjectRefId,
    source_object_ref_id: input.sourceObjectRefId,
    object_type: input.objectType,
    object_id: input.objectId,
    client_revision_id: input.clientRevisionId,
    base_projection_id: input.baseProjectionId,
    base_head_version: input.baseHeadVersion,
    base_unit_set_hash: input.baseUnitSetHash,
    editor_user_id: input.editorUserId,
    operation_kind: input.operationKind,
    content_sensitivity: input.contentSensitivity,
    item_key: input.itemKey,
    atomic_unit_id: input.atomicUnitId,
    domain_binding_json: input.domainBindingJson,
    edit_mode: input.editMode,
    ...columns,
    source_hash: input.sourceHash,
    reverts_revision_id: input.revertsRevisionId,
    registered_source_object_ref_id: input.sourceObjectRefId,
    registered_source_object_type: 'object_wiki_revision',
    registered_source_object_id: input.revisionId,
    registered_source_hash: input.sourceHash,
  }
}

function normalizedSql(query: CompiledQuery): string {
  return query.sql.replace(/\s+/g, ' ').trim().toLowerCase()
}

describe('KyselyObjectWikiRevisionPersistence', () => {
  it('inserts one lower-sensitivity submitted revision and registered source atomically', async () => {
    const revisionAuthority = authority()
    const request = revisionRequest()
    const input = revision(revisionAuthority, request)
    const scripted = scriptedDatabase((query) => {
      const statement = normalizedSql(query)
      if (statement.startsWith('select id::text, tenant_id::text, object_type')) {
        return [sourceObjectRefRow(input)]
      }
      return []
    })
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

    const result = await persistence.persistInitial(revisionAuthority, request)

    expect(result).toEqual({ revision: input, exactRetry: false })
    expect(scripted.transactionSettings).toEqual([{ isolationLevel: 'serializable' }])
    const statements = scripted.queries.map(normalizedSql)
    expect(statements).toContain("set local lock_timeout = '500ms'")
    expect(statements).toContain("set local statement_timeout = '3000ms'")
    expect(statements.some((statement) => statement.includes('pg_advisory_xact_lock'))).toBe(true)
    expect(
      statements.filter((statement) => statement.startsWith('insert into public.object_ref'))
    ).toHaveLength(1)
    expect(
      statements.find((statement) => statement.startsWith('insert into public.object_ref'))
    ).toContain('on conflict do nothing')
    expect(
      statements.filter((statement) =>
        statement.startsWith('insert into public.object_wiki_revision')
      )
    ).toHaveLength(1)
    const writeParameters = scripted.queries
      .filter((query) => normalizedSql(query).startsWith('insert into public.'))
      .flatMap((query) => query.parameters)
    expect(writeParameters).toContain(revisionAuthority.tenantId)
    expect(writeParameters).toContain(revisionAuthority.editorUserId)
  })

  it.each(['tenantId', 'editorUserId', 'sourceHash'] as const)(
    'rejects request-supplied server field %s before SQL',
    async (field) => {
      const revisionAuthority = authority()
      const request = revisionRequest()
      const scripted = scriptedDatabase(() => [])
      const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

      await expect(
        persistence.persistInitial(revisionAuthority, {
          ...request,
          [field]: field === 'sourceHash' ? 'f1'.repeat(32) : randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'WIKI_REVISION_CONTRACT_INVALID' })
      expect(scripted.queries).toHaveLength(0)
    }
  )

  it('derives a canonical source hash from base and submitted meaning', () => {
    const base = revisionRequest()
    const baseHash = deriveObjectWikiRevisionSourceHash(base)
    const changedBaseHash = deriveObjectWikiRevisionSourceHash(
      revisionRequest({ ...base, baseHeadVersion: '8' })
    )
    const changedSubmittedHash = deriveObjectWikiRevisionSourceHash(
      revisionRequest({
        ...base,
        submitted: {
          contentJson: { statement: 'changed statement' },
          markdown: base.submitted.markdown,
        },
      })
    )
    const changedSensitivityHash = deriveObjectWikiRevisionSourceHash(
      revisionRequest({ ...base, contentSensitivity: 'sensitive' })
    )
    const bindingA = revisionRequest({
      operationKind: 'canonical_domain_binding',
      atomicUnitId: null,
      domainBindingJson: { second: 2, first: 1 },
    })
    const bindingB = revisionRequest({
      ...bindingA,
      domainBindingJson: { first: 1, second: 2 },
    })

    expect(baseHash).toMatch(/^[a-f0-9]{64}$/)
    expect(changedBaseHash).not.toBe(baseHash)
    expect(changedSubmittedHash).not.toBe(baseHash)
    expect(changedSensitivityHash).not.toBe(baseHash)
    expect(deriveObjectWikiRevisionSourceHash(bindingA)).toBe(
      deriveObjectWikiRevisionSourceHash(bindingB)
    )
  })

  it('stores sensitive content only in the injected protected envelope', async () => {
    const adapter = payloadAdapter()
    const revisionAuthority = authority()
    const request = revisionRequest({ contentSensitivity: 'sensitive' })
    const input = revision(revisionAuthority, request)
    const scripted = scriptedDatabase((query) => {
      if (normalizedSql(query).startsWith('select id::text, tenant_id::text, object_type')) {
        return [sourceObjectRefRow(input)]
      }
      return []
    })
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db, adapter)

    await persistence.persistInitial(revisionAuthority, request)

    const insert = scripted.queries.find((query) =>
      normalizedSql(query).startsWith('insert into public.object_wiki_revision')
    )
    const sourceInsert = scripted.queries.find((query) =>
      normalizedSql(query).startsWith('insert into public.object_ref')
    )
    expect(insert).toBeDefined()
    expect(sourceInsert?.parameters).toContain(
      JSON.stringify({ sensitivity: input.contentSensitivity })
    )
    expect(JSON.stringify(sourceInsert?.parameters)).not.toContain(PRIVATE_MARKDOWN)
    expect(JSON.stringify(sourceInsert?.parameters)).not.toContain(PRIVATE_VALUE)
    expect(JSON.stringify(insert?.parameters)).not.toContain(PRIVATE_MARKDOWN)
    expect(JSON.stringify(insert?.parameters)).not.toContain(PRIVATE_VALUE)
    expect(insert?.parameters.some((value) => Buffer.isBuffer(value))).toBe(true)
  })

  it('returns the same revision for an exact idempotent retry', async () => {
    const adapter = payloadAdapter()
    const revisionAuthority = authority()
    const request = revisionRequest({ contentSensitivity: 'restricted' })
    const input = revision(revisionAuthority, request)
    const existing = storedRevisionRow(input, adapter)
    const scripted = scriptedDatabase((query) =>
      normalizedSql(query).includes('from public.object_wiki_revision') ? [existing] : []
    )
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db, adapter)

    await expect(persistence.persistInitial(revisionAuthority, request)).resolves.toEqual({
      revision: input,
      exactRetry: true,
    })
    expect(
      scripted.queries.some((query) =>
        normalizedSql(query).startsWith('insert into public.object_wiki_revision')
      )
    ).toBe(false)
  })

  it('rejects a conflicting immutable identity for the same client revision', async () => {
    const revisionAuthority = authority()
    const existingRequest = revisionRequest()
    const existing = revision(revisionAuthority, existingRequest)
    const conflictRequest = revisionRequest({
      ...existingRequest,
      itemKey: 'initiative.summary.changed',
    })
    const scripted = scriptedDatabase((query) =>
      normalizedSql(query).includes('from public.object_wiki_revision')
        ? [storedRevisionRow(existing)]
        : []
    )
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

    await expect(
      persistence.persistInitial(revisionAuthority, conflictRequest)
    ).rejects.toMatchObject({
      code: 'WIKI_REVISION_IDEMPOTENCY_CONFLICT',
    })
  })

  it('rejects a persisted source hash that does not match hydrated meaning', async () => {
    const revisionAuthority = authority()
    const request = revisionRequest()
    const input = revision(revisionAuthority, request)
    const existing = {
      ...storedRevisionRow(input),
      source_hash: 'f3'.repeat(32),
    }
    const scripted = scriptedDatabase((query) =>
      normalizedSql(query).includes('from public.object_wiki_revision') ? [existing] : []
    )
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

    await expect(persistence.persistInitial(revisionAuthority, request)).rejects.toMatchObject({
      code: 'WIKI_REVISION_PERSISTED_ROW_INVALID',
    })
  })

  it('rejects a registered source object that does not match the revision lineage', async () => {
    const revisionAuthority = authority()
    const request = revisionRequest()
    const input = revision(revisionAuthority, request)
    const existing = {
      ...storedRevisionRow(input),
      registered_source_object_id: randomUUID(),
    }
    const scripted = scriptedDatabase((query) =>
      normalizedSql(query).includes('from public.object_wiki_revision') ? [existing] : []
    )
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

    await expect(
      persistence.readSubmittedRevision(revisionAuthority, {
        workspaceKey: request.workspaceKey,
        clientRevisionId: request.clientRevisionId,
      })
    ).rejects.toMatchObject({
      code: 'WIKI_REVISION_PERSISTED_ROW_INVALID',
    })
  })

  it('fails when a revision source identity is already registered differently', async () => {
    const revisionAuthority = authority()
    const request = revisionRequest()
    const input = revision(revisionAuthority, request)
    const scripted = scriptedDatabase((query) => {
      if (normalizedSql(query).startsWith('select id::text, tenant_id::text, object_type')) {
        return [{ ...sourceObjectRefRow(input), id: randomUUID() }]
      }
      return []
    })
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

    await expect(persistence.persistInitial(revisionAuthority, request)).rejects.toMatchObject({
      code: 'WIKI_REVISION_SOURCE_REF_CONFLICT',
    })
  })

  it('uses exact tenant/workspace predicates and owns no update or transition SQL', async () => {
    const revisionAuthority = authority()
    const request = revisionRequest()
    const input = revision(revisionAuthority, request)
    const scripted = scriptedDatabase((query) => {
      if (normalizedSql(query).startsWith('select id::text, tenant_id::text, object_type')) {
        return [sourceObjectRefRow(input)]
      }
      return []
    })
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

    await persistence.persistInitial(revisionAuthority, request)

    const idempotencyLookup = scripted.queries.find((query) =>
      normalizedSql(query).includes('from public.object_wiki_revision')
    )
    expect(idempotencyLookup).toBeDefined()
    expect(normalizedSql(idempotencyLookup as CompiledQuery)).toMatch(
      /where tenant_id = \$\d+::uuid and workspace_key = \$\d+::uuid and client_revision_id = \$\d+ for update/
    )
    expect(idempotencyLookup?.parameters).toEqual(
      expect.arrayContaining([input.tenantId, input.workspaceKey, input.clientRevisionId])
    )

    const allSql = scripted.queries.map(normalizedSql).join('\n')
    expect(allSql).not.toContain('update public.object_wiki_revision')
    expect(allSql).not.toContain('object_wiki_revision_transition')
    expect(allSql).not.toContain('insert into public.object_projection')
    expect(allSql).not.toContain('insert into public.atomic_unit')
    expect(allSql).toContain("'interpreting'")
    expect(allSql).not.toContain("'applying'")
    expect(allSql).not.toContain("'applied'")
  })

  it('reads one immutable submitted revision through exact authority scope and selector', async () => {
    const revisionAuthority = authority()
    const request = revisionRequest()
    const input = revision(revisionAuthority, request)
    const scripted = scriptedDatabase((query) =>
      normalizedSql(query).includes('from public.object_wiki_revision')
        ? [storedRevisionRow(input)]
        : []
    )
    const persistence = new KyselyObjectWikiRevisionPersistence(scripted.db)

    await expect(
      persistence.readSubmittedRevision(revisionAuthority, {
        workspaceKey: request.workspaceKey,
        clientRevisionId: request.clientRevisionId,
      })
    ).resolves.toEqual(input)

    const lookup = scripted.queries.find((query) =>
      normalizedSql(query).includes('from public.object_wiki_revision')
    )
    expect(lookup).toBeDefined()
    expect(normalizedSql(lookup as CompiledQuery)).toMatch(
      /where tenant_id = \$\d+::uuid and workspace_key = \$\d+::uuid and client_revision_id = \$\d+/
    )
    expect(normalizedSql(lookup as CompiledQuery)).toContain(
      'left join public.object_ref as source_ref'
    )
    expect(normalizedSql(lookup as CompiledQuery)).not.toContain('for update')
    expect(lookup?.parameters).toEqual([
      revisionAuthority.tenantId,
      request.workspaceKey,
      request.clientRevisionId,
    ])
    expect(scripted.transactionSettings).toEqual([
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    ])
    expect(scripted.queries.map(normalizedSql)).toContain("set local statement_timeout = '3000ms'")
    expect(scripted.queries.map(normalizedSql).join('\n')).not.toContain('insert into')
  })
})
