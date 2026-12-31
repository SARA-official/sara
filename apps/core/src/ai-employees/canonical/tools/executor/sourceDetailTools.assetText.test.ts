import { describe, expect, it, vi } from 'vitest'

// Minting an asset text cursor needs a signing secret of at least 32 characters, read when the env
// module loads. CI runners carry none, so a non-secret test value is used only in that case.
vi.hoisted(() => {
  if (!process.env.JWT_SECRET && !process.env.SUPABASE_JWT_SECRET) {
    process.env.JWT_SECRET = 'asset-text-cursor-test-signing-value-not-a-secret'
  }
})
import {
  assetTextContentHashExpression,
  assetTextSubstringExpression,
  executeCanonicalAgentSourceDetailTool,
  executeAssetTextLookupOne,
  reconstructAssetTextRangeFromSegments,
} from './sourceDetailTools'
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

const readRepair = vi.hoisted(() => ({ ensure: vi.fn() }))
vi.mock('../../../../services/AssetService', () => ({
  AssetService: class {
    ensureDocumentTextForRead = readRepair.ensure
  },
}))

describe('asset text exact range reconstruction', () => {
  it('reconstructs an exact range across adjacent source segments', () => {
    expect(
      reconstructAssetTextRangeFromSegments({
        rangeStart: 2,
        rangeEnd: 9,
        segments: [
          { char_start: 0, char_end: 5, text_exact: 'abcde' },
          { char_start: 5, char_end: 10, text_exact: 'fghij' },
        ],
      })
    ).toEqual({
      text: 'cdefghi',
      complete: true,
    })
  })

  it('reports an incomplete reconstruction when persisted segments contain a gap', () => {
    expect(
      reconstructAssetTextRangeFromSegments({
        rangeStart: 0,
        rangeEnd: 8,
        segments: [
          { char_start: 0, char_end: 3, text_exact: 'abc' },
          { char_start: 5, char_end: 8, text_exact: 'fgh' },
        ],
      })
    ).toEqual({
      text: 'abc',
      complete: false,
    })
  })
})

describe('asset text content hashing', () => {
  it('qualifies pgcrypto digest so runtime search_path changes cannot break exact reads', () => {
    const operationNode = assetTextContentHashExpression.toOperationNode()
    expect(operationNode.kind).toBe('RawNode')
    expect(JSON.stringify(operationNode)).toContain('extensions.digest')
  })
})

describe('asset text PostgreSQL substring fallback', () => {
  it('casts bound offset and length parameters to the integer overload', () => {
    const operationNode = assetTextSubstringExpression(
      sql.ref('text_plain'),
      2,
      4
    ).toOperationNode()
    const serialized = JSON.stringify(operationNode)

    expect(serialized).toContain('::integer')
    expect(serialized).toContain('text_plain')
    expect(serialized).toContain('"value":2')
    expect(serialized).toContain('"value":4')
  })
})

const tenantId = '11111111-1111-4111-8111-111111111111'
const actingUserId = '22222222-2222-4222-8222-222222222222'
const assetId = '33333333-3333-4333-8333-333333333333'
const taskId = '88888888-8888-4888-8888-888888888888'
const internalToolBrokerAssetSchema = 'sara.asset.internal-tool-broker-result.v1'

function expectArtifactBackingFence(query: CompiledQuery, assetReference: string) {
  expect(query.sql).toContain(`artifact_version.asset_id = ${assetReference}`)
  expect(query.sql).toContain("artifact_version.metadata ->> 'source'")
  expect(query.parameters).toContain('artifact_render_worker')
  expect(query.sql).toContain(`artifact_source.asset_id = ${assetReference}`)
  expect(query.sql).toContain("artifact_source.source_provider = 'sara'")
  expect(query.sql).toContain(
    "split_part(artifact_source.source_object_id, ':', 1) = 'artifact_render'"
  )
  expect(query.sql).not.toContain('artifact_output')
}

/** A real Kysely whose driver records each compiled statement and answers from `respond`. */
function capturingDb(respond: (query: CompiledQuery) => unknown[]) {
  const statements: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      return { rows: respond(query) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by the asset tools')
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

describe('asset text read repair page provenance', () => {
  const versionId = '77777777-7777-4777-8777-777777777777'

  async function readAfterRepair(available: boolean, reason: string, reasonCode?: 'ASSET_TEXT_UNAVAILABLE' | 'PERMISSION_DENIED') {
    let repaired = false
    const signal = new AbortController().signal
    readRepair.ensure.mockReset().mockImplementation(async () => {
      repaired = available
      return { available, reason, reasonCode }
    })
    const { db, statements } = capturingDb(query => {
      if (query.sql.includes('from "assets"')) return [{
        id: assetId, tenant_id: tenantId, title: 'Attachment', original_filename: 'attachment.pdf',
        mime: 'application/pdf', status: 'ready', current_version: 1, no_ai_usage: false,
        mail_attachment_asset: true,
      }]
      if (query.sql.includes('from "asset_versions"')) return [{
        id: versionId, asset_id: assetId, version_number: 1, status: 'ready',
      }]
      if (query.sql.includes('from "asset_text"')) return repaired ? [{
        asset_version_id: versionId, text_source: 'native', confidence: 1,
        coverage_status: 'complete', extraction_version: 'fixture', metadata_json: {},
        resolved_char_count: 10, normalized_char_count: 10, resolved_content_hash: 'repaired-hash',
      }] : []
      if (query.sql.includes('from "asset_text_segment"')) return [
        { segment_index: 0, segment_kind: 'page', char_start: 0, char_end: 5,
          page_number: 1, text_exact: 'first', extraction_version: 'fixture', content_hash: 'page-one' },
        { segment_index: 1, segment_kind: 'page', char_start: 5, char_end: 10,
          page_number: 2, text_exact: 'other', extraction_version: 'fixture', content_hash: 'page-two' },
      ]
      return []
    })
    try {
      const raw = await executeAssetTextLookupOne({
        db,
        input: { tenantId, userId: actingUserId, signal },
      }, { asset_id: assetId }, {
        tenantId, mailboxOwnerUserId: actingUserId, hasActiveMailbox: true,
      })
      return { result: JSON.parse(raw), statements, signal }
    } finally {
      await db.destroy()
    }
  }

  it('returns repaired exact text with the existing page-bounded source segments in the same read', async () => {
    const { result, statements, signal } = await readAfterRepair(true, 'text_available')
    expect(readRepair.ensure).toHaveBeenCalledTimes(1)
    expect(readRepair.ensure).toHaveBeenCalledWith({
      tenantId, userId: actingUserId, assetId, assetVersionId: versionId, signal,
    })
    expect(result.text_exact).toBe('firstother')
    expect(result.access).toMatchObject({
      reconstructed_from_segments: true, range_start: 0, range_end: 10, has_more: false,
      source_segments: [
        expect.objectContaining({ index: 0, char_start: 0, char_end: 5, page_number: 1 }),
        expect.objectContaining({ index: 1, char_start: 5, char_end: 10, page_number: 2 }),
      ],
    })
    const segments = statements.find(query => query.sql.includes('from "asset_text_segment"'))!
    expect(segments.parameters).toEqual(expect.arrayContaining([tenantId, versionId, 0, 10]))
    expect(segments.sql).toContain('"tenant_id" =')
    expect(segments.sql).toContain('"asset_version_id" =')
    expect(statements.filter(query => query.sql.includes('from "asset_text"'))).toHaveLength(2)
  })

  it('names a textless generated file without implying permission denial or searchable absence', async () => {
    const reason = 'no readable text for this file (generated document / render output) - content not searchable'
    const { result } = await readAfterRepair(false, reason, 'ASSET_TEXT_UNAVAILABLE')
    expect(result).toMatchObject({ error_code: 'ASSET_TEXT_UNAVAILABLE',
      message: `attachment.pdf: ${reason}`, runtime_retryable: false, planner_retryable: false })
  })

  it('preserves an actual authorization withdrawal as permission denied', async () => {
    const { result } = await readAfterRepair(false, 'Asset text access is no longer authorized.', 'PERMISSION_DENIED')
    expect(result.error_code).toBe('PERMISSION_DENIED')
  })

  it.each(['source_provider_not_found', 'source_access_denied'])(
    'preserves the precise unavailable repair reason %s without a second read', async reason => {
      const { result, statements } = await readAfterRepair(false, reason)
      expect(result).toMatchObject({
        error_code: 'ASSET_TEXT_UNAVAILABLE', message: `attachment.pdf: ${reason}`,
        runtime_retryable: false, planner_retryable: false,
      })
      expect(statements.filter(query => query.sql.includes('from "asset_text"'))).toHaveLength(1)
      expect(statements.some(query => query.sql.includes('from "asset_text_segment"'))).toBe(false)
    }
  )
})

describe('Task lookup exact team-work release tokens', () => {
  const exactUpdatedAt = '2026-10-07T10:00:00.123456Z'

  async function lookup(assignmentVersion: string) {
    const taskRow = {
      id: taskId,
      tenant_id: tenantId,
      title: 'Fixture Task',
      description: 'Internal test content',
      status: 'review',
      ai_assignment_mode: 'team_queue',
      ai_assignment_source: 'self_claim',
      ai_assignment_version: assignmentVersion,
      assigned_agent_id: 'agent-a',
      updated_at: new Date('2026-10-07T10:00:00.123Z'),
      updated_at_exact: exactUpdatedAt,
      due_date: null,
      completed_at: null,
      created_at: new Date('2026-10-07T09:00:00.000Z'),
      deleted_at: null,
    }
    const { db, statements } = capturingDb((query) => {
      if (query.sql.includes('from "task_subtask"')) return []
      if (query.sql.includes('from "task"')) return [taskRow]
      return []
    })
    const payload = { task_id: taskId }
    const result = await executeCanonicalAgentSourceDetailTool({
      input: { tenantId, agentId: 'agent-a', toolName: 'task_lookup_one', payload },
      db,
      parsed: { data: payload },
    } as any)
    await db.destroy()
    return {
      result: JSON.parse(result as string),
      taskRead: statements.find((query) => query.sql.includes('from "task"'))!,
    }
  }

  it('preserves database microseconds and exposes a safe numeric version token', async () => {
    const { result, taskRead } = await lookup('42')

    expect(taskRead.sql).toContain('to_char(task.updated_at AT TIME ZONE')
    expect(taskRead.sql).toContain('SS.US')
    expect(taskRead.parameters).toEqual(expect.arrayContaining([tenantId, taskId]))
    expect(result.task.updated_at).toBe('2026-10-07T10:00:00.123Z')
    expect(result.task.ai_assignment_version).toBe('42')
    expect(result.task.updated_at_exact).toBe(exactUpdatedAt)
    expect(result.task.shared_work_release_tokens).toEqual({
      status: 'available',
      candidate_updated_at: exactUpdatedAt,
      candidate_assignment_version: 42,
      unavailable_reason: null,
    })
  })

  it('keeps Task content reachable but marks a rounded int8 version token unavailable', async () => {
    const { result } = await lookup('9007199254740993')

    expect(result.task.title).toBe('Fixture Task')
    expect(result.task.ai_assignment_version).toBe('9007199254740993')
    expect(result.task.shared_work_release_tokens).toEqual({
      status: 'unavailable',
      candidate_updated_at: exactUpdatedAt,
      candidate_assignment_version: null,
      unavailable_reason: 'assignment_version_not_safe_integer',
    })
  })
})

describe('asset tools under the attachment owner scope', () => {
  const isAssetRead = (query: CompiledQuery) => query.sql.includes('from "assets"')
  const isTextRead = (query: CompiledQuery) => /from "asset_text(_segment)?"/.test(query.sql)

  async function run(toolName: string, userId: string | null) {
    // The database filtered the asset out: another member's mail attachment, or none at all.
    const { db, statements } = capturingDb((query) =>
      query.sql.includes('FROM public.integration_account ia') ? [{ id: 'mailbox' }] : []
    )
    const payload = { asset_id: assetId }
    const result = await executeCanonicalAgentSourceDetailTool({
      input: { tenantId, agentId: 'agent-1', userId, toolName, payload },
      db,
      parsed: { data: payload },
    } as any)
    return { result: JSON.parse(result as string), statements }
  }

  it('reads an asset and its text only through the parent email mailbox of a mail attachment', async () => {
    for (const toolName of [
      'document_text_read',
      'document_lookup_one',
      'document_text_extract',
    ]) {
      const { result, statements } = await run(toolName, actingUserId)

      expect(result).toMatchObject({ error_code: 'NOT_FOUND', message: 'Asset not found' })
      const assetRead = statements.find(isAssetRead)!
      expect(assetRead.sql).toContain('FROM public.email_attachment mail_attachment')
      expect(assetRead.sql).toContain('FROM public.asset_sources mail_asset_source')
      expect(assetRead.sql).toContain('FROM public.email_attachment owned_attachment')
      expect(assetRead.parameters).toEqual(expect.arrayContaining([tenantId, actingUserId]))
      expect(statements.some(isTextRead)).toBe(false)
    }
  })

  it('excludes every mail attachment without an acting user and says so (negative check)', async () => {
    const { result, statements } = await run('document_text_read', null)

    expect(result.error_code).toBe('NOT_FOUND')
    expect(result.message).toContain('This is not evidence that no such object exists.')
    const assetRead = statements.find(isAssetRead)!
    expect(assetRead.sql).toContain('FROM public.email_attachment mail_attachment')
    expect(assetRead.sql).not.toContain('owned_attachment')
    expect(statements.some((query) => query.sql.includes('integration_account'))).toBe(false)
  })
})

describe('asset tool statements under the attachment owner scope (#1294 follow-up)', () => {
  const contactId = '44444444-4444-4444-8444-444444444444'
  const companyId = '55555555-5555-4555-8555-555555555555'
  const messageId = '66666666-6666-4666-8666-666666666666'
  const versionId = '77777777-7777-4777-8777-777777777777'

  function respondWith(options: { hasMailbox: boolean; asset?: Record<string, unknown> }) {
    return (query: CompiledQuery): unknown[] => {
      if (query.sql.includes('FROM public.integration_account ia')) {
        return options.hasMailbox ? [{ id: 'mailbox' }] : []
      }
      if (query.sql.includes('from "contact" as "p"')) {
        return [{ id: contactId, first_name: 'Ada', last_name: null, contacts: {} }]
      }
      if (query.sql.includes('from "company"')) return [{ id: companyId, name: 'Acme' }]
      if (query.sql.includes('from "contact_company" as "cc"')) {
        return [{ contact_id: contactId, company_id: companyId, company_link_email: 'a@acme.test' }]
      }
      if (options.asset && query.sql.includes('from "assets" where')) return [options.asset]
      if (options.asset && query.sql.includes('from "asset_versions"')) {
        return [{ id: versionId, asset_id: assetId, version_number: 1, status: 'ready' }]
      }
      return []
    }
  }

  async function run(
    toolName: string,
    payload: Record<string, unknown>,
    options: { userId?: string | null; hasMailbox?: boolean; asset?: Record<string, unknown> } = {}
  ) {
    const { db, statements } = capturingDb(
      respondWith({ hasMailbox: options.hasMailbox ?? true, asset: options.asset })
    )
    const result = await executeCanonicalAgentSourceDetailTool({
      input: {
        tenantId,
        agentId: 'agent-1',
        userId: options.userId === undefined ? actingUserId : options.userId,
        toolName,
        payload,
      },
      db,
      parsed: { data: payload },
    } as any)
    return { result: JSON.parse(result as string), statements }
  }

  it('probes mail provenance with correlated EXISTS on the asset row, not tenant-wide lists', async () => {
    const { statements } = await run('document_lookup_one', { asset_id: assetId })

    const assetRead = statements.find((query) => query.sql.includes('from "assets" where'))!
    expect(assetRead.sql).toContain('internal_version.asset_id = "assets"."id"')
    expect(assetRead.sql).toContain("internal_version.metadata ->> 'schema'")
    expect(assetRead.parameters).toContain(internalToolBrokerAssetSchema)
    expect(assetRead.sql).toContain('EXISTS (')
    expect(assetRead.sql).toContain('AND mail_attachment.asset_id = "assets"."id"')
    expect(assetRead.sql).toContain('WHERE mail_asset_source.asset_id = "assets"."id"')
    expect(assetRead.sql).toContain('AND owned_attachment.asset_id = "assets"."id"')
    expect(assetRead.sql).toContain('WHERE owned_source.asset_id = "assets"."id"')
    expect(assetRead.sql).not.toMatch(/IN \(\s*SELECT (mail|owned)_attachment\.asset_id/)
  })

  it('selects the private marker in the statement that applies the access filter', async () => {
    const { result, statements } = await run(
      'document_lookup_one',
      { asset_id: assetId },
      {
        asset: {
          id: assetId,
          tenant_id: tenantId,
          current_version: 1,
          status: 'ready',
          mail_attachment_asset: true,
        },
      }
    )

    expect(result.asset.visibility).toMatchObject({
      scope: 'private_mail_attachment',
      shareable: false,
    })
    const flagged = statements.filter((query) => query.sql.includes('mail_attachment.asset_id'))
    expect(flagged).toHaveLength(1)
    expect(flagged[0].sql).toContain('as "mail_attachment_asset"')
  })

  it('filters every document-search discovery query before its limit, so foreign attachments cannot crowd it', async () => {
    const { statements } = await run('document_find', {
      query: 'invoice',
      document_type: 'any',
      selectors: [
        { selector_type: 'asset_id', asset_id: assetId },
        { selector_type: 'filename_or_title', text: 'invoice' },
        { selector_type: 'text_contains', text: 'invoice' },
        { selector_type: 'email_message', message_id: messageId },
        { selector_type: 'email_thread', thread_id: messageId },
        { selector_type: 'contact', contact_id: contactId },
        { selector_type: 'company', company_id: companyId },
        { selector_type: 'entity_link', entity_type: 'contact', entity_id: contactId },
        {
          selector_type: 'source',
          source_parent_type: 'email_message',
          source_parent_id: messageId,
        },
      ],
    })

    const discovery = statements.filter((query) => query.sql.includes('"assets" as "a"'))
    // query text, asset id, title, text, message (attachment, entity link, source), thread (three
    // likewise), contact (entity link, attachment, address), company (two entity links,
    // attachment, address), entity link, source.
    expect(discovery.length).toBeGreaterThanOrEqual(16)
    for (const query of discovery) {
      expectArtifactBackingFence(query, '"a"."id"')
      expect(query.sql).toContain('internal_version.asset_id = "a"."id"')
      expect(query.sql).toContain("internal_version.metadata ->> 'schema'")
      expect(query.parameters).toContain(internalToolBrokerAssetSchema)
      expect(query.sql).toContain('AND mail_attachment.asset_id = "a"."id"')
      expect(query.sql).toContain('AND owned_attachment.asset_id = "a"."id"')
      expect(query.sql.indexOf('mail_attachment.asset_id')).toBeLessThan(
        query.sql.lastIndexOf('limit')
      )
      expect(query.sql.indexOf('artifact_version.asset_id')).toBeLessThan(
        query.sql.lastIndexOf('limit')
      )
    }
  })

  it('hides an internal Broker backing asset from exact lookup without reading its versions', async () => {
    const { result, statements } = await run('document_lookup_one', { asset_id: assetId })

    expect(result).toMatchObject({ error_code: 'NOT_FOUND', message: 'Asset not found' })
    const assetRead = statements.find((query) => query.sql.includes('from "assets" where'))!
    expect(assetRead.sql).toContain('internal_version.asset_id = "assets"."id"')
    expect(assetRead.parameters).toContain(internalToolBrokerAssetSchema)
    expect(statements.some((query) => query.sql.includes('from "asset_versions"'))).toBe(false)
  })

  it('hides internal Broker backing titles from discovery before ranking and limiting', async () => {
    const { result, statements } = await run('document_find', {
      query: 'Internal Tool Broker Result',
      document_type: 'any',
    })

    expect(result.results).toEqual([])
    expect(result.search.candidate_count).toBe(0)
    const titleDiscovery = statements.find(
      (query) =>
        query.sql.includes('from "assets" as "a"') && query.sql.includes('"a"."title" ilike')
    )!
    expect(titleDiscovery.sql).toContain('internal_version.asset_id = "a"."id"')
    expect(titleDiscovery.parameters).toContain(internalToolBrokerAssetSchema)
    expect(titleDiscovery.sql.indexOf('internal_version.asset_id')).toBeLessThan(
      titleDiscovery.sql.lastIndexOf('limit')
    )
  })

  it('hides an internal Broker backing asset from direct text lookup before any text read', async () => {
    const { result, statements } = await run('document_text_read', { asset_id: assetId })

    expect(result).toMatchObject({ error_code: 'NOT_FOUND', message: 'Asset not found' })
    const assetRead = statements.find((query) => query.sql.includes('from "assets" where'))!
    expect(assetRead.sql).toContain('internal_version.asset_id = "assets"."id"')
    expect(assetRead.parameters).toContain(internalToolBrokerAssetSchema)
    expect(statements.some((query) => /from "asset_text(_segment)?"/.test(query.sql))).toBe(false)
  })

  it('rechecks the internal marker while materializing a batch text search', async () => {
    const inaccessibleId = '88888888-8888-4888-8888-888888888888'
    const { result, statements } = await run(
      'document_text_search',
      {
        assets: [{ asset_id: assetId, asset_version_id: versionId }, { asset_id: inaccessibleId }],
        query: 'invoice',
      },
      {
        asset: {
          id: assetId,
          tenant_id: tenantId,
          current_version: 1,
          status: 'ready',
          no_ai_usage: false,
          mail_attachment_asset: false,
        },
      }
    )

    const selectedAssetRead = statements.find((query) => query.sql.includes('from "assets" where'))!
    expectArtifactBackingFence(selectedAssetRead, '"assets"."id"')
    expect(selectedAssetRead.sql).toContain('internal_version.asset_id = "assets"."id"')
    expect(selectedAssetRead.parameters).toContain(internalToolBrokerAssetSchema)

    const versionRead = statements.find((query) => query.sql.includes('from "asset_versions"'))!
    expect(versionRead.parameters).toContain(assetId)
    expect(versionRead.parameters).not.toContain(inaccessibleId)
    expect(result.coverage.excluded_assets).toEqual([
      { asset_id: inaccessibleId, reason: 'not_found' },
    ])

    const materialization = statements.find((query) =>
      query.sql.includes('from "asset_text_segment" as "segment"')
    )!
    expectArtifactBackingFence(materialization, '"asset"."id"')
    expect(materialization.sql).toContain('internal_version.asset_id = "asset"."id"')
    expect(materialization.parameters).toContain(internalToolBrokerAssetSchema)
  })

  it.each(['document_lookup_one', 'document_text_read', 'document_text_extract'])(
    'fences private renderer backing in %s before versions, text or extraction work',
    async (toolName) => {
      // The existing controlled driver returns a missing row; assert the real SQL that must
      // exclude backing, and the handler's neutral response after that database boundary.
      const { result, statements } = await run(toolName, { asset_id: assetId })

      expect(result).toMatchObject({ error_code: 'NOT_FOUND', message: 'Asset not found' })
      const assetRead = statements.find((query) => query.sql.includes('from "assets" where'))!
      expectArtifactBackingFence(assetRead, '"assets"."id"')
      expect(statements.some((query) => query.sql.includes('from "asset_versions"'))).toBe(false)
      expect(statements.some((query) => /from "asset_text(_segment)?"/.test(query.sql))).toBe(false)
      expect(statements.some((query) => query.sql.includes('asset_processing_jobs'))).toBe(false)
    }
  )

  it('loads batch versions only for assets returned by the authorized asset query', async () => {
    const { result, statements } = await run('document_text_search', {
      assets: [{ asset_id: assetId, asset_version_id: versionId }],
      query: 'invoice',
    })

    expect(result.error_code).toBe('NOT_FOUND')
    expect(result.detected.excluded_assets).toEqual([{ asset_id: assetId, reason: 'not_found' }])
    expect(statements.some((query) => query.sql.includes('from "asset_versions"'))).toBe(false)
    expect(statements.some((query) => query.sql.includes('from "asset_text_segment"'))).toBe(false)
    expect(statements.some((query) => query.sql.includes('asset_processing_jobs'))).toBe(false)
  })

  it('keeps an ordinary DAM metadata lookup available through the same fenced query', async () => {
    const { result, statements } = await run(
      'document_lookup_one',
      { asset_id: assetId },
      {
        asset: {
          id: assetId,
          title: 'Workspace document',
          original_filename: 'workspace.pdf',
          tenant_id: tenantId,
          current_version: 1,
          status: 'ready',
          no_ai_usage: false,
          mail_attachment_asset: false,
        },
      }
    )

    expect(result.asset).toMatchObject({
      id: assetId,
      title: 'Workspace document',
      original_filename: 'workspace.pdf',
    })
    expect(result.current_version).toMatchObject({ id: versionId, version_number: 1 })
    const assetRead = statements.find((query) => query.sql.includes('from "assets" where'))!
    expectArtifactBackingFence(assetRead, '"assets"."id"')
  })

  it('states the limitation whenever the run cannot read mail, and never for a mailbox owner', async () => {
    for (const options of [{ userId: null }, { hasMailbox: false }]) {
      const search = await run('document_find', { query: 'invoice' }, options)
      expect(search.result.results).toEqual([])
      expect(search.result.limitations).toEqual([
        expect.stringContaining('This is not evidence that no such object exists.'),
      ])
      expect(search.result.limitations[0]).toContain('document ingested from an email attachment')
    }

    const owner = await run('document_find', { query: 'invoice' })
    expect(owner.result.limitations).toEqual([])
  })
})

describe('asset tools under the private work-capture owner scope', () => {
  const captureOwnerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const foreignUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const captureId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const captureVersionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const captureRow = {
    id: assetId,
    asset_id: assetId,
    tenant_id: tenantId,
    owner_id: captureOwnerId,
    work_capture_id: captureId,
    title: 'Private capture',
    description: 'Owner-only document',
    original_filename: 'private.pdf',
    mime: 'application/pdf',
    size_bytes: 1024,
    read_only: true,
    no_ai_usage: false,
    current_version: 1,
    status: 'ready',
    created_at: new Date('2026-10-08T12:00:00.000Z'),
    updated_at: new Date('2026-10-08T12:00:00.000Z'),
    mail_attachment_asset: false,
  }
  const captureVersionRow = {
    id: captureVersionId,
    asset_id: assetId,
    version_number: 1,
    filename: 'private.pdf',
    mime: 'application/pdf',
    size_bytes: 1024,
    status: 'ready',
  }

  function captureReader(userId: string | null) {
    return capturingDb((query) => {
      const normalizedSql = query.sql.toLowerCase()
      if (normalizedSql.includes('from "assets"')) {
        const explicitCaptureOwnerFence =
          normalizedSql.includes('"work_capture_id" is null') &&
          normalizedSql.includes('"owner_id" =')
        if (
          explicitCaptureOwnerFence &&
          userId === captureOwnerId &&
          query.parameters.includes(captureOwnerId)
        ) {
          return [captureRow]
        }
        // The real RLS policy allows consented private captures to internal userless processing.
        // Model that exception so the null-actor case proves the tool SQL adds its own owner fence.
        if (!explicitCaptureOwnerFence && userId === null) return [captureRow]
        return []
      }
      if (normalizedSql.includes('from "asset_versions"')) return [captureVersionRow]
      if (normalizedSql.includes('from public.integration_account ia')) return [{ id: 'mailbox' }]
      return []
    })
  }

  async function runCaptureTool(
    toolName: string,
    userId: string | null,
    payload: Record<string, unknown>
  ) {
    const { db, statements } = captureReader(userId)
    const result = await executeCanonicalAgentSourceDetailTool({
      input: { tenantId, agentId: 'agent-1', userId, toolName, payload },
      db,
      parsed: { data: payload },
    } as any)
    return { result: JSON.parse(result as string), statements }
  }

  function expectCaptureOwnerFence(query: CompiledQuery, actorId: string | null) {
    expect(query.sql).toMatch(/"(?:assets|a)"\."work_capture_id"\s+is null/i)
    expect(query.sql).toMatch(/"(?:assets|a)"\."owner_id"\s*=/i)
    expect(query.parameters).toContain(actorId)
  }

  it.each([
    ['owner', captureOwnerId, true],
    ['foreign user', foreignUserId, false],
    ['missing user', null, false],
  ] as const)('keeps exact lookup owner-scoped for %s', async (_case, userId, allowed) => {
    const { result, statements } = await runCaptureTool('document_lookup_one', userId, {
      asset_id: assetId,
    })
    const assetRead = statements.find((query) => query.sql.includes('from "assets"'))!

    expectCaptureOwnerFence(assetRead, userId)
    if (allowed) {
      expect(result.asset).toMatchObject({ id: assetId, title: 'Private capture' })
    } else {
      expect(result.error_code).toBe('NOT_FOUND')
      expect(result.message).toMatch(/^Asset not found(?:\.|$)/)
      if (userId === null) expect(result.message).toContain('no acting user')
      expect(statements.some((query) => query.sql.includes('from "asset_versions"'))).toBe(false)
      expect(statements.some((query) => /from "asset_text(_segment)?"/.test(query.sql))).toBe(false)
    }
  })

  it('applies the capture-owner fence to document candidates before the search limit', async () => {
    const { result, statements } = await runCaptureTool('document_find', captureOwnerId, {
      query: 'Private capture',
      document_type: 'any',
      limit: 1,
    })
    const candidateRead = statements.find(
      (query) => query.sql.includes('from "assets" as "a"') && query.sql.includes('left join')
    )!

    expectCaptureOwnerFence(candidateRead, captureOwnerId)
    expect(candidateRead.sql.indexOf('"a"."owner_id"')).toBeLessThan(
      candidateRead.sql.toLowerCase().lastIndexOf('limit')
    )
    expect(result.results).toHaveLength(1)

    const userless = await runCaptureTool('document_find', null, {
      query: 'Private capture',
      document_type: 'any',
      limit: 1,
    })
    expect(userless.result.results).toEqual([])
  })

  it('keeps batch text materialization behind the capture-owner query predicate', async () => {
    const { result, statements } = await runCaptureTool('document_text_search', null, {
      assets: [{ asset_id: assetId, asset_version_id: captureVersionId }],
      query: 'private',
    })
    const assetRead = statements.find((query) => query.sql.includes('from "assets"'))!

    expectCaptureOwnerFence(assetRead, null)
    expect(result.detected.excluded_assets).toEqual([{ asset_id: assetId, reason: 'not_found' }])
    expect(statements.some((query) => query.sql.includes('from "asset_versions"'))).toBe(false)
    expect(statements.some((query) => /from "asset_text(_segment)?"/.test(query.sql))).toBe(false)
  })

  it('leaves ordinary DAM assets reachable without an acting user', async () => {
    const ordinaryRow = {
      ...captureRow,
      work_capture_id: null,
      title: 'Ordinary workspace document',
    }
    const { db, statements } = capturingDb((query) => {
      const normalizedSql = query.sql.toLowerCase()
      if (normalizedSql.includes('from "assets"')) {
        return normalizedSql.includes('"work_capture_id" is null') ? [ordinaryRow] : []
      }
      if (normalizedSql.includes('from "asset_versions"')) return [captureVersionRow]
      return []
    })
    const payload = { asset_id: assetId }
    const rawResult = await executeCanonicalAgentSourceDetailTool({
      input: { tenantId, agentId: 'agent-1', userId: null, toolName: 'document_lookup_one', payload },
      db,
      parsed: { data: payload },
    } as any)
    const result = JSON.parse(rawResult as string)
    const assetRead = statements.find((query) => query.sql.includes('from "assets"'))!

    expectCaptureOwnerFence(assetRead, null)
    expect(result.asset).toMatchObject({ id: assetId, title: 'Ordinary workspace document' })
  })
})
