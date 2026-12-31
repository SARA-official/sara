import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import { isDeepStrictEqual } from 'node:util'

import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'

import type { SemanticWikiRevisionPayloadAdapter } from '../security/SemanticWikiRevisionPayloadAdapter'
import {
  OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
  ObjectWikiRevisionSensitivitySchema,
  TENANT_WIDE_WIKI_WORKSPACE_KEY,
  buildInitialObjectWikiRevision,
  deriveObjectWikiRevisionSourceHash,
  parseInitialObjectWikiRevision,
  parseObjectWikiRevisionAuthority,
  parseObjectWikiRevisionClientSelector,
  type InitialObjectWikiRevision,
  type InitialObjectWikiRevisionRequest,
  type PersistedInitialObjectWikiRevision,
} from './ObjectWikiRevisionContracts'
import { ObjectWikiRevisionRowCodec } from './ObjectWikiRevisionRowCodec'

export type ObjectWikiRevisionDatabase = Record<
  'object_ref' | 'object_wiki_revision',
  Record<string, unknown>
>
type ObjectWikiRevisionExecutor =
  | Kysely<ObjectWikiRevisionDatabase>
  | Transaction<ObjectWikiRevisionDatabase>

const RETRYABLE_POSTGRES_CODES = new Set(['40001', '40P01', '55P03'])
const MAX_TRANSACTION_ATTEMPTS = 5

const StoredRevisionRowSchema = z
  .object({
    id: z.string(),
    tenant_id: z.string(),
    workspace_key: z.literal(TENANT_WIDE_WIKI_WORKSPACE_KEY),
    object_ref_id: z.string(),
    source_object_ref_id: z.string(),
    object_type: z.string(),
    object_id: z.string(),
    client_revision_id: z.string(),
    base_projection_id: z.string(),
    base_head_version: z.string(),
    base_unit_set_hash: z.string(),
    editor_user_id: z.string(),
    operation_kind: z.string(),
    content_sensitivity: ObjectWikiRevisionSensitivitySchema,
    item_key: z.string(),
    atomic_unit_id: z.string().nullable(),
    domain_binding_json: z.unknown().nullable(),
    edit_mode: z.string(),
    submitted_content_json: z.unknown().nullable(),
    submitted_markdown: z.string().nullable(),
    submitted_ciphertext: z.unknown().nullable(),
    submitted_nonce: z.unknown().nullable(),
    submitted_tag: z.unknown().nullable(),
    submitted_key_version: z.unknown().nullable(),
    source_hash: z.string(),
    reverts_revision_id: z.string().nullable(),
    registered_source_object_ref_id: z.string().nullable(),
    registered_source_object_type: z.string().nullable(),
    registered_source_object_id: z.string().nullable(),
    registered_source_hash: z.string().nullable(),
  })
  .strict()

const SourceObjectRefRowSchema = z
  .object({
    id: z.string(),
    tenant_id: z.string(),
    object_type: z.string(),
    object_id: z.string(),
    source_hash: z.string(),
  })
  .strict()

export type ObjectWikiRevisionPersistenceErrorCode =
  | 'WIKI_REVISION_IDEMPOTENCY_CONFLICT'
  | 'WIKI_REVISION_PERSISTED_ROW_INVALID'
  | 'WIKI_REVISION_SOURCE_REF_CONFLICT'
  | 'WIKI_REVISION_TRANSACTION_RETRY_EXHAUSTED'

export class ObjectWikiRevisionPersistenceError extends Error {
  constructor(readonly code: ObjectWikiRevisionPersistenceErrorCode) {
    super(code)
    this.name = 'ObjectWikiRevisionPersistenceError'
  }
}

/**
 * Inactive persistence boundary for one immutable submitted Wiki revision.
 *
 * The caller is responsible for supplying tenant and editor identities resolved from authenticated
 * server context. This class grants no authority and owns no status transition, semantic apply,
 * target/projection creation, route, runtime composition, or capability activation.
 */
export class KyselyObjectWikiRevisionPersistence {
  private readonly rowCodec: ObjectWikiRevisionRowCodec

  constructor(
    private readonly db: Kysely<ObjectWikiRevisionDatabase>,
    payloadAdapter?: SemanticWikiRevisionPayloadAdapter
  ) {
    this.rowCodec = new ObjectWikiRevisionRowCodec(payloadAdapter)
  }

  async persistInitial(
    authorityInput: unknown,
    requestInput: unknown
  ): Promise<PersistedInitialObjectWikiRevision> {
    const revision = buildInitialObjectWikiRevision(authorityInput, requestInput)
    for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
      try {
        return await this.db
          .transaction()
          .setIsolationLevel('serializable')
          .execute((transaction) => this.persistInTransaction(transaction, revision))
      } catch (error) {
        if (
          attempt === MAX_TRANSACTION_ATTEMPTS - 1 ||
          !RETRYABLE_POSTGRES_CODES.has(postgresErrorCode(error) ?? '')
        ) {
          if (
            attempt === MAX_TRANSACTION_ATTEMPTS - 1 &&
            RETRYABLE_POSTGRES_CODES.has(postgresErrorCode(error) ?? '')
          ) {
            throw new ObjectWikiRevisionPersistenceError(
              'WIKI_REVISION_TRANSACTION_RETRY_EXHAUSTED'
            )
          }
          throw error
        }
        await waitForRetry(attempt)
      }
    }
    throw new ObjectWikiRevisionPersistenceError('WIKI_REVISION_TRANSACTION_RETRY_EXHAUSTED')
  }

  /** Latest revision id per wiki item (`last_revision_id`); read-only, reached from routes/object-wiki.ts. */
  async findLatestRevisionIdsByItemKey(input: {
    readonly tenantId: string
    readonly objectRefId: string
    readonly itemKeys: readonly string[]
  }): Promise<ReadonlyMap<string, string>> {
    const itemKeys = [...new Set(input.itemKeys)].filter(Boolean)
    if (itemKeys.length === 0) return new Map()
    const result = await sql<{ item_key: string; id: string }>`
      SELECT DISTINCT ON (item_key) item_key, id::text AS id ${readKnowledge('revision').from}
      WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WIDE_WIKI_WORKSPACE_KEY}::uuid
        AND object_ref_id = ${input.objectRefId}::uuid AND item_key = ANY(${itemKeys}::text[])
      ORDER BY item_key, created_at DESC, id DESC
    `.execute(this.db)
    return new Map(result.rows.map((row) => [row.item_key, row.id]))
  }

  async readSubmittedRevision(
    authorityInput: unknown,
    selectorInput: unknown
  ): Promise<InitialObjectWikiRevision | null> {
    const authority = parseObjectWikiRevisionAuthority(authorityInput)
    const selector = parseObjectWikiRevisionClientSelector(selectorInput)
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (transaction) => {
        await sql.raw("SET LOCAL statement_timeout = '3000ms'").execute(transaction)
        const row = await readByClientRevision(
          transaction,
          authority.tenantId,
          selector.workspaceKey,
          selector.clientRevisionId
        )
        return row ? rowToRevision(row, this.rowCodec) : null
      })
  }

  private async persistInTransaction(
    transaction: Transaction<ObjectWikiRevisionDatabase>,
    revision: InitialObjectWikiRevision
  ): Promise<PersistedInitialObjectWikiRevision> {
    await sql.raw("SET LOCAL lock_timeout = '500ms'").execute(transaction)
    await sql.raw("SET LOCAL statement_timeout = '3000ms'").execute(transaction)
    await sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(
          ${`object-wiki-revision:${revision.tenantId}:${revision.clientRevisionId}`},
          0
        )
      )
    `.execute(transaction)

    const existing = await findByClientRevision(transaction, revision)
    if (existing) {
      const persisted = rowToRevision(existing, this.rowCodec)
      if (!isDeepStrictEqual(persisted, revision)) {
        failPersistence('WIKI_REVISION_IDEMPOTENCY_CONFLICT')
      }
      return { revision: persisted, exactRetry: true }
    }

    await registerSourceObjectRef(transaction, revision)
    await assertSourceObjectRef(transaction, revision)
    await insertInitialRevision(transaction, revision, this.rowCodec)
    return { revision, exactRetry: false }
  }
}

async function findByClientRevision(
  db: Transaction<ObjectWikiRevisionDatabase>,
  revision: InitialObjectWikiRevision
): Promise<unknown | null> {
  const result = await sql<unknown>`
    SELECT
      revision_row.*,
      source_ref.id::text AS registered_source_object_ref_id,
      source_ref.object_type AS registered_source_object_type,
      source_ref.object_id::text AS registered_source_object_id,
      source_ref.source_hash AS registered_source_hash
    FROM (
    SELECT
      id::text,
      tenant_id::text,
      workspace_key::text,
      object_ref_id::text,
      source_object_ref_id::text,
      object_type,
      object_id::text,
      client_revision_id,
      base_projection_id::text,
      base_head_version,
      base_unit_set_hash,
      editor_user_id::text,
      operation_kind,
      content_sensitivity,
      item_key,
      atomic_unit_id::text,
      domain_binding_json,
      edit_mode,
      submitted_content_json,
      submitted_markdown,
      submitted_ciphertext,
      submitted_nonce,
      submitted_tag,
      submitted_key_version,
      source_hash,
      reverts_revision_id::text
    ${readKnowledge('revision').from}
    WHERE tenant_id = ${revision.tenantId}::uuid
      AND workspace_key = ${revision.workspaceKey}::uuid
      AND client_revision_id = ${revision.clientRevisionId}
    FOR UPDATE
    ) AS revision_row
    LEFT JOIN public.object_ref AS source_ref
      ON source_ref.tenant_id = revision_row.tenant_id::uuid
     AND source_ref.id = revision_row.source_object_ref_id::uuid
  `.execute(db)
  return result.rows[0] ?? null
}

async function readByClientRevision(
  db: ObjectWikiRevisionExecutor,
  tenantId: string,
  workspaceKey: string,
  clientRevisionId: string
): Promise<unknown | null> {
  const result = await sql<unknown>`
    SELECT
      revision_row.*,
      source_ref.id::text AS registered_source_object_ref_id,
      source_ref.object_type AS registered_source_object_type,
      source_ref.object_id::text AS registered_source_object_id,
      source_ref.source_hash AS registered_source_hash
    FROM (
    SELECT
      id::text,
      tenant_id::text,
      workspace_key::text,
      object_ref_id::text,
      source_object_ref_id::text,
      object_type,
      object_id::text,
      client_revision_id,
      base_projection_id::text,
      base_head_version,
      base_unit_set_hash,
      editor_user_id::text,
      operation_kind,
      content_sensitivity,
      item_key,
      atomic_unit_id::text,
      domain_binding_json,
      edit_mode,
      submitted_content_json,
      submitted_markdown,
      submitted_ciphertext,
      submitted_nonce,
      submitted_tag,
      submitted_key_version,
      source_hash,
      reverts_revision_id::text
    ${readKnowledge('revision').from}
    WHERE tenant_id = ${tenantId}::uuid
      AND workspace_key = ${workspaceKey}::uuid
      AND client_revision_id = ${clientRevisionId}
    ) AS revision_row
    LEFT JOIN public.object_ref AS source_ref
      ON source_ref.tenant_id = revision_row.tenant_id::uuid
     AND source_ref.id = revision_row.source_object_ref_id::uuid
  `.execute(db)
  return result.rows[0] ?? null
}

async function registerSourceObjectRef(
  db: Transaction<ObjectWikiRevisionDatabase>,
  revision: InitialObjectWikiRevision
): Promise<void> {
  await sql`
    INSERT INTO public.object_ref (
      id,
      tenant_id,
      workspace_id,
      object_type,
      object_id,
      source_kind,
      source_provider,
      source_external_id,
      source_account_id,
      owner_user_id,
      creator_user_id,
      active_hat_id,
      source_hash,
      source_version,
      visibility_scope,
      privacy_flags,
      no_ai_usage,
      ai_enrichment_state,
      enrichment_error,
      deleted_at,
      created_at,
      updated_at
    ) VALUES (
      ${revision.sourceObjectRefId}::uuid,
      ${revision.tenantId}::uuid,
      NULL,
      'object_wiki_revision',
      ${revision.revisionId}::uuid,
      'user_created',
      'semantic-memory-wiki',
      NULL,
      NULL,
      NULL,
      ${revision.editorUserId}::uuid,
      NULL,
      ${revision.sourceHash},
      1,
      'tenant',
      ${jsonParameter({ sensitivity: revision.contentSensitivity })}::jsonb,
      FALSE,
      'pending',
      NULL,
      NULL,
      transaction_timestamp(),
      transaction_timestamp()
    )
    ON CONFLICT DO NOTHING
  `.execute(db)
}

async function assertSourceObjectRef(
  db: Transaction<ObjectWikiRevisionDatabase>,
  revision: InitialObjectWikiRevision
): Promise<void> {
  const result = await sql<unknown>`
    SELECT id::text, tenant_id::text, object_type, object_id::text, source_hash
    FROM public.object_ref
    WHERE tenant_id = ${revision.tenantId}::uuid
      AND object_type = 'object_wiki_revision'
      AND object_id = ${revision.revisionId}::uuid
    FOR UPDATE
  `.execute(db)
  const parsed = SourceObjectRefRowSchema.safeParse(result.rows[0])
  if (
    !parsed.success ||
    parsed.data.id !== revision.sourceObjectRefId ||
    parsed.data.tenant_id !== revision.tenantId ||
    parsed.data.object_type !== 'object_wiki_revision' ||
    parsed.data.object_id !== revision.revisionId ||
    parsed.data.source_hash !== revision.sourceHash
  ) {
    failPersistence('WIKI_REVISION_SOURCE_REF_CONFLICT')
  }
}

async function insertInitialRevision(
  db: Transaction<ObjectWikiRevisionDatabase>,
  revision: InitialObjectWikiRevision,
  rowCodec: ObjectWikiRevisionRowCodec
): Promise<void> {
  const submitted = rowCodec.encodeSubmitted(
    {
      tenantId: revision.tenantId,
      workspaceKey: revision.workspaceKey,
      revisionId: revision.revisionId,
      sensitivity: revision.contentSensitivity,
      payloadSchemaVersion: OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
    },
    revision.submitted
  )
  await sql`
    INSERT INTO public.object_wiki_revision (
      id,
      tenant_id,
      workspace_key,
      object_ref_id,
      source_object_ref_id,
      object_type,
      object_id,
      client_revision_id,
      base_projection_id,
      base_head_version,
      base_unit_set_hash,
      editor_user_id,
      operation_kind,
      content_sensitivity,
      item_key,
      atomic_unit_id,
      domain_binding_json,
      edit_mode,
      submitted_content_json,
      submitted_markdown,
      submitted_ciphertext,
      submitted_nonce,
      submitted_tag,
      submitted_key_version,
      semantic_diff_json,
      semantic_diff_ciphertext,
      semantic_diff_nonce,
      semantic_diff_tag,
      semantic_diff_key_version,
      operation_id,
      status,
      result_json,
      result_ciphertext,
      result_nonce,
      result_tag,
      result_key_version,
      error_json,
      source_hash,
      reverts_revision_id,
      created_at,
      applied_at
    ) VALUES (
      ${revision.revisionId}::uuid,
      ${revision.tenantId}::uuid,
      ${revision.workspaceKey}::uuid,
      ${revision.targetObjectRefId}::uuid,
      ${revision.sourceObjectRefId}::uuid,
      ${revision.objectType},
      ${revision.objectId}::uuid,
      ${revision.clientRevisionId},
      ${revision.baseProjectionId}::uuid,
      ${revision.baseHeadVersion},
      ${revision.baseUnitSetHash},
      ${revision.editorUserId}::uuid,
      ${revision.operationKind},
      ${revision.contentSensitivity},
      ${revision.itemKey},
      ${revision.atomicUnitId}::uuid,
      ${jsonParameter(revision.domainBindingJson)}::jsonb,
      ${revision.editMode},
      ${jsonParameter(submitted.submitted_content_json)}::jsonb,
      ${submitted.submitted_markdown},
      ${submitted.submitted_ciphertext},
      ${submitted.submitted_nonce},
      ${submitted.submitted_tag},
      ${submitted.submitted_key_version},
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      'interpreting',
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      '{}'::jsonb,
      ${revision.sourceHash},
      ${revision.revertsRevisionId}::uuid,
      transaction_timestamp(),
      NULL
    )
  `.execute(db)
}

function rowToRevision(
  row: unknown,
  rowCodec: ObjectWikiRevisionRowCodec
): InitialObjectWikiRevision {
  const parsed = StoredRevisionRowSchema.safeParse(row)
  if (!parsed.success) {
    failPersistence('WIKI_REVISION_PERSISTED_ROW_INVALID')
  }
  const submitted = rowCodec.decodeSubmitted(
    {
      tenantId: parsed.data.tenant_id,
      workspaceKey: parsed.data.workspace_key,
      revisionId: parsed.data.id,
      sensitivity: parsed.data.content_sensitivity,
      payloadSchemaVersion: OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
    },
    parsed.data
  )
  try {
    const revision = parseInitialObjectWikiRevision({
      revisionId: parsed.data.id,
      tenantId: parsed.data.tenant_id,
      workspaceKey: parsed.data.workspace_key,
      targetObjectRefId: parsed.data.object_ref_id,
      sourceObjectRefId: parsed.data.source_object_ref_id,
      objectType: parsed.data.object_type,
      objectId: parsed.data.object_id,
      clientRevisionId: parsed.data.client_revision_id,
      baseProjectionId: parsed.data.base_projection_id,
      baseHeadVersion: parsed.data.base_head_version,
      baseUnitSetHash: parsed.data.base_unit_set_hash,
      editorUserId: parsed.data.editor_user_id,
      operationKind: parsed.data.operation_kind,
      contentSensitivity: parsed.data.content_sensitivity,
      itemKey: parsed.data.item_key,
      atomicUnitId: parsed.data.atomic_unit_id,
      domainBindingJson: parsed.data.domain_binding_json,
      editMode: parsed.data.edit_mode,
      submitted,
      sourceHash: parsed.data.source_hash,
      revertsRevisionId: parsed.data.reverts_revision_id,
    })
    if (
      revision.sourceHash !== deriveObjectWikiRevisionSourceHash(requestFromRevision(revision)) ||
      parsed.data.registered_source_object_ref_id !== revision.sourceObjectRefId ||
      parsed.data.registered_source_object_type !== 'object_wiki_revision' ||
      parsed.data.registered_source_object_id !== revision.revisionId ||
      parsed.data.registered_source_hash !== revision.sourceHash
    ) {
      failPersistence('WIKI_REVISION_PERSISTED_ROW_INVALID')
    }
    return revision
  } catch {
    failPersistence('WIKI_REVISION_PERSISTED_ROW_INVALID')
  }
}

function requestFromRevision(
  revision: InitialObjectWikiRevision
): InitialObjectWikiRevisionRequest {
  return {
    revisionId: revision.revisionId,
    workspaceKey: revision.workspaceKey,
    targetObjectRefId: revision.targetObjectRefId,
    sourceObjectRefId: revision.sourceObjectRefId,
    objectType: revision.objectType,
    objectId: revision.objectId,
    clientRevisionId: revision.clientRevisionId,
    baseProjectionId: revision.baseProjectionId,
    baseHeadVersion: revision.baseHeadVersion,
    baseUnitSetHash: revision.baseUnitSetHash,
    operationKind: revision.operationKind,
    contentSensitivity: revision.contentSensitivity,
    itemKey: revision.itemKey,
    atomicUnitId: revision.atomicUnitId,
    domainBindingJson: revision.domainBindingJson,
    editMode: revision.editMode,
    submitted: revision.submitted,
    revertsRevisionId: revision.revertsRevisionId,
  }
}

function jsonParameter(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value)
}

function postgresErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null
  return typeof error.code === 'string' ? error.code : null
}

async function waitForRetry(attempt: number): Promise<void> {
  const baseDelayMs = Math.min(25 * 2 ** attempt, 250)
  const jitterMs = Math.floor(Math.random() * 20)
  await new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitterMs))
}

function failPersistence(code: ObjectWikiRevisionPersistenceErrorCode): never {
  throw new ObjectWikiRevisionPersistenceError(code)
}
