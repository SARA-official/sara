import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import { executeCanonicalAgentPreparedObjectTool } from './preparedObjectTools'
import { PreparedObjectReadService } from '../../../../services/prepared-metadata/PreparedObjectReadService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const actingUserId = '22222222-2222-4222-8222-222222222222'
const objectRefId = '33333333-3333-4333-8333-333333333333'
const emailMessageId = '44444444-4444-4444-8444-444444444444'
const taskId = '55555555-5555-4555-8555-555555555555'
const assetId = '66666666-6666-4666-8666-666666666666'

type Responder = (query: CompiledQuery) => unknown[]

/**
 * A real Kysely over a driver that records every compiled statement and answers from a responder,
 * so the tests assert on the SQL and parameters the tools actually send.
 */
function capturingDb(respond: Responder) {
  const statements: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      return { rows: respond(query) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by the prepared object tools')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

const isMailboxLookup = (query: CompiledQuery) =>
  query.sql.includes('FROM public.integration_account ia')
const isObjectResolve = (query: CompiledQuery) => query.sql.includes('from "object_ref" as "ref"')
const isContentRead = (query: CompiledQuery) =>
  /from "(prepared_object_metadata|prepared_object_projection|prepared_object_question|prepared_object_item|prepared_memory_candidate|source_text_segment|verified_snippet|prepared_object_field)"/.test(
    query.sql
  )
const hasMailAttachmentAssetScope = (query: CompiledQuery) =>
  query.sql.includes('FROM public.email_attachment mail_attachment') &&
  query.sql.includes('FROM public.asset_sources mail_asset_source') &&
  query.sql.includes(
    "mail_asset_source.source_parent_type IN ('email_message', 'email_attachment')"
  ) &&
  query.sql.includes('FROM public.asset_versions scoped_version')
const hasMailAttachmentAssetOwnership = (query: CompiledQuery) =>
  query.sql.includes('FROM public.email_attachment owned_attachment') &&
  query.sql.includes("owned_source.source_parent_type = 'email_message'") &&
  query.sql.includes("owned_source.source_parent_type = 'email_attachment'") &&
  query.sql.includes('owned_message.user_id = $') &&
  query.parameters.includes(actingUserId)
const hasEmailOwnerPredicate = (query: CompiledQuery) =>
  query.sql.includes('"public"."email_message" AS owned_source') &&
  query.sql.includes('owned_source.user_id = $') &&
  query.sql.includes("owned_mailbox.status = 'active'") &&
  query.parameters.includes(actingUserId)

function objectRefRow(objectType: string, objectId: string) {
  return {
    id: objectRefId,
    tenant_id: tenantId,
    object_type: objectType,
    object_id: objectId,
    source_kind: 'provider_synced',
    source_provider: 'gmail',
    source_version: 1,
    source_hash: 'hash-1',
    no_ai_usage: false,
    ai_enrichment_state: 'completed',
    last_enriched_at: null,
    next_enrichment_after: null,
    updated_at: new Date('2026-09-25T00:00:00.000Z'),
    deleted_at: null,
  }
}

function context(
  toolName: string,
  data: Record<string, unknown>,
  options: {
    userId?: string | null
    hasMailbox?: boolean
    /** The row the owner-scoped resolve answers with; undefined means the database filtered it. */
    resolvedRef?: ReturnType<typeof objectRefRow>
    /** How the asset visibility probe answers for a resolved asset. */
    mailAttachment?: boolean
  } = {}
) {
  const { db, statements } = capturingDb((query) => {
    if (isMailboxLookup(query)) {
      return options.hasMailbox === false ? [] : [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }]
    }
    if (isObjectResolve(query)) {
      return options.resolvedRef
        ? [{ ...options.resolvedRef, mail_attachment_asset: options.mailAttachment ?? null }]
        : []
    }
    if (query.sql.includes('from "object_ref"') && options.resolvedRef) {
      return [options.resolvedRef]
    }
    return []
  })
  const ctx = {
    input: {
      tenantId,
      agentId: 'agent-1',
      userId: options.userId === undefined ? actingUserId : options.userId,
      toolName,
      payload: data,
    },
    db,
    parsed: { data },
  } as any
  return { ctx, statements }
}

describe('prepared object tools under the acting user mailbox scope', () => {
  it('resolves an email-derived object only through the acting user own active mailboxes', async () => {
    const { ctx, statements } = context(
      'known_item_lookup_one',
      { selector: { object_ref_id: objectRefId } },
      { resolvedRef: objectRefRow('email_message', emailMessageId) }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.prepared_object.object_ref.id).toBe(objectRefId)
    const resolve = statements.find(isObjectResolve)
    expect(resolve).toBeDefined()
    expect(hasEmailOwnerPredicate(resolve!)).toBe(true)
    expect(resolve!.sql).toContain('"public"."email_thread" AS owned_source')
    expect(resolve!.sql).toContain('"public"."email_attachment" AS owned_source')
    expect(resolve!.sql).toContain('owned_source.source_account_id IN (')
    expect(resolve!.parameters).toContain(tenantId)
  })

  it('answers another user email object as NOT_FOUND and reads none of its prepared content', async () => {
    const { ctx, statements } = context('known_item_lookup_one', {
      selector: { object_type: 'email_message', object_id: emailMessageId },
    })

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.error_code).toBe('NOT_FOUND')
    expect(result.message).not.toContain('not evidence')
    const resolve = statements.find(isObjectResolve)
    expect(hasEmailOwnerPredicate(resolve!)).toBe(true)
    expect(statements.some(isContentRead)).toBe(false)
  })

  it('answers a named email object as insufficient when the actor has no active mailbox', async () => {
    const { ctx, statements } = context(
      'item_facts_read',
      { selector: { object_type: 'email_thread', object_id: emailMessageId } },
      { hasMailbox: false }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.status).toBe('insufficient')
    expect(result.insufficient_reason).toBe('no_active_mailbox')
    expect(result.limitations[0]).toContain('not evidence that no such object exists')
    expect(statements).toHaveLength(1)
    expect(isMailboxLookup(statements[0])).toBe(true)
    expect(statements[0].parameters).toEqual([tenantId, actingUserId])
  })

  it('excludes every email-derived object from an object_ref_id read when the actor has no mailbox', async () => {
    const { ctx, statements } = context(
      'document_facts_read',
      { selector: { object_ref_id: objectRefId } },
      { hasMailbox: false }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.error_code).toBe('NOT_FOUND')
    expect(result.message).toContain('no active connected mailbox')
    const resolve = statements.find(isObjectResolve)
    expect(resolve!.sql).toContain(
      `NOT IN ('email_message', 'email_thread', 'email_attachment', 'asset', 'asset_version')`
    )
    expect(resolve!.sql).not.toContain('owned_source')
    expect(resolve!.sql).not.toContain('owned_attachment')
    // Mail-attachment assets are still recognised, and then excluded, not read as tenant content.
    expect(hasMailAttachmentAssetScope(resolve!)).toBe(true)
    expect(statements.some((query) => query.sql.includes('"email_message"'))).toBe(false)
  })

  it('refuses a named email object before any SQL when the run has no acting user', async () => {
    for (const userId of [null, 'not-a-user-id']) {
      const { ctx, statements } = context(
        'item_relationships_read',
        { selector: { object_type: 'email_message', object_id: emailMessageId } },
        { userId }
      )

      const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

      expect(result.error_code).toBe('POLICY_DENIED')
      expect(statements).toHaveLength(0)
    }
  })

  it('keeps non-email objects readable with and without an acting user', async () => {
    for (const userId of [actingUserId, null]) {
      const { ctx, statements } = context(
        'known_item_lookup_one',
        { selector: { object_type: 'task', object_id: taskId } },
        { userId, resolvedRef: objectRefRow('task', taskId) }
      )

      const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

      expect(result.prepared_object.object_ref.object_type).toBe('task')
      const resolve = statements.find(isObjectResolve)
      expect(resolve!.parameters).toEqual(expect.arrayContaining([tenantId, 'task', taskId]))
    }
  })

  it('answers each selector of lookup_many on its own under a run without an acting user', async () => {
    const { ctx, statements } = context(
      'known_item_lookup_many',
      {
        selectors: [
          { object_type: 'email_message', object_id: emailMessageId },
          { object_type: 'task', object_id: taskId },
        ],
      },
      { userId: null, resolvedRef: objectRefRow('task', taskId) }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.results.map((entry: any) => entry.status)).toEqual(['policy_denied', 'success'])
    expect(result.results[0].prepared_object).toBeNull()
    expect(result.limitations[0]).toContain('no acting user')
    const resolves = statements.filter(isObjectResolve)
    expect(resolves).toHaveLength(1)
    expect(resolves[0].parameters).toContain(taskId)
    expect(resolves[0].parameters).not.toContain(emailMessageId)
  })

  it('reports refused selectors of a context bundle apart from missing ones', async () => {
    const { ctx } = context(
      'known_item_bundle_read',
      { selectors: [{ object_type: 'email_attachment', object_id: emailMessageId }] },
      { hasMailbox: false }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.object_count).toBe(0)
    expect(result.not_found).toEqual([])
    expect(result.not_read).toEqual([
      expect.objectContaining({
        index: 0,
        status: 'insufficient',
        refusal_reason: 'no_active_mailbox',
      }),
    ])
  })

  it('scopes the relationship graph root, both edge ends and candidate targets', async () => {
    const { ctx, statements } = context(
      'item_relationships_read',
      { selector: { object_ref_id: objectRefId } },
      { resolvedRef: objectRefRow('task', taskId) }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.relationship_graph.object_ref.id).toBe(objectRefId)
    expect(hasEmailOwnerPredicate(statements.find(isObjectResolve)!)).toBe(true)
    const edges = statements.find((query) =>
      query.sql.includes('from "object_relationship" as "rel"')
    )
    expect(edges!.sql).toContain('"source"."object_type" NOT IN')
    expect(edges!.sql).toContain('"target"."object_type" NOT IN')
    expect(hasEmailOwnerPredicate(edges!)).toBe(true)
    const candidates = statements.find((query) =>
      query.sql.includes('from "prepared_object_relation_candidate"')
    )
    expect(candidates!.sql).toContain('"prepared_object_relation_candidate"."target_object_type"')
    expect(candidates!.sql).toContain('FROM public.object_ref target_ref')
    expect(hasEmailOwnerPredicate(candidates!)).toBe(true)
  })

  it('carries the scope into the context pack an object_ref_id names directly', async () => {
    const { ctx, statements } = context('item_facts_read', {
      selector: { object_ref_id: objectRefId },
    })

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.error_code).toBe('NOT_FOUND')
    const resolves = statements.filter(isObjectResolve)
    expect(resolves.length).toBeGreaterThan(0)
    expect(resolves.every(hasEmailOwnerPredicate)).toBe(true)
    expect(statements.some(isContentRead)).toBe(false)
  })

  it('scopes an asset to its parent email mailbox when it was ingested from an attachment', async () => {
    const { ctx, statements } = context(
      'known_item_lookup_one',
      { selector: { object_type: 'asset', object_id: assetId } },
      { resolvedRef: objectRefRow('asset', assetId), mailAttachment: true }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    const resolve = statements.find(isObjectResolve)!
    expect(hasMailAttachmentAssetScope(resolve)).toBe(true)
    expect(hasMailAttachmentAssetOwnership(resolve)).toBe(true)
    expect(resolve.sql).toContain('COALESCE(')
    // Correlated EXISTS probes keyed on the row's asset, never a tenant-wide IN list.
    expect(resolve.sql).toContain('AND mail_attachment.asset_id = "ref"."object_id"')
    expect(resolve.sql).toContain('AND owned_attachment.asset_id = "ref"."object_id"')
    expect(resolve.sql).toContain(
      'JOIN public.email_message owned_message ON owned_message.id = owned_attachment.email_message_id'
    )
    expect(resolve.sql).not.toMatch(/IN \(\s*SELECT (mail|owned)_attachment\.asset_id/)
    // The marker is selected by the resolving statement itself: no second round trip.
    expect(resolve.sql).toContain('as "mail_attachment_asset"')
    expect(
      statements.filter((query) => query.sql.includes('mail_attachment.asset_id'))
    ).toHaveLength(1)
    // The owner of a resolved mail attachment sees it marked private, not silently scoped.
    expect(result.prepared_object.visibility).toMatchObject({
      scope: 'private_mail_attachment',
      label: 'Private mail attachment',
      shareable: false,
    })
  })

  it('marks an asset without mail provenance as a workspace document', async () => {
    const { ctx } = context(
      'known_item_lookup_one',
      { selector: { object_ref_id: objectRefId } },
      { resolvedRef: objectRefRow('asset', assetId), mailAttachment: false }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.prepared_object.visibility.scope).toBe('workspace')
  })

  it('excludes every mail-attachment asset and reads no mailbox when the run has no acting user', async () => {
    const { ctx, statements } = context(
      'known_item_lookup_one',
      { selector: { object_type: 'asset', object_id: assetId } },
      { userId: null }
    )

    const result = JSON.parse((await executeCanonicalAgentPreparedObjectTool(ctx)) as string)

    expect(result.error_code).toBe('NOT_FOUND')
    expect(result.message).toContain('document ingested from an email attachment')
    const resolve = statements.find(isObjectResolve)!
    expect(hasMailAttachmentAssetScope(resolve)).toBe(true)
    expect(hasMailAttachmentAssetOwnership(resolve)).toBe(false)
    expect(statements.some(isMailboxLookup)).toBe(false)
  })

  it('leaves an internal tenant-wide read (no mailbox access) without any scope predicate', async () => {
    const { db, statements } = capturingDb(() => [])

    await new PreparedObjectReadService(db).lookupOne(tenantId, { objectRefId })

    const resolve = statements.find(isObjectResolve)
    expect(resolve!.sql).not.toContain('owned_source')
    expect(resolve!.sql).not.toContain('email_attachment')
    expect(resolve!.sql).toContain('NULL::boolean as "mail_attachment_asset"')
    expect(resolve!.sql).not.toContain('NOT IN')
  })

  it.each(['known_item_lookup_one', 'item_facts_read', 'item_relationships_read'])('keeps private calendar events out of %s, and out of its relations', async (tool) => {
    const { ctx, statements } = context(tool, { selector: { object_ref_id: objectRefId } }, { resolvedRef: objectRefRow('asset', assetId) })
    await executeCanonicalAgentPreparedObjectTool(ctx)
    const resolve = statements.filter(isObjectResolve)
    expect(resolve.length).toBeGreaterThan(0)
    for (const statement of resolve) expect(statement.sql).toContain('private_event')
    for (const statement of statements.filter(({ sql }) => /from "(prepared_object_relation_candidate|object_relationship)"/.test(sql)))
      expect(statement.sql).toContain('private_event')
    if (tool === 'item_relationships_read') expect(statements.filter(({ sql }) => sql.includes('private_event')).length).toBeGreaterThan(2)
    // The user's own workbench reads the same objects without this rule.
    const plain = capturingDb(() => [])
    await new PreparedObjectReadService(plain.db).lookupOne(tenantId, { objectRefId })
    expect(plain.statements.some(({ sql }) => sql.includes('private_event'))).toBe(false)
  })
})
