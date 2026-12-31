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
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  if (!process.env.JWT_SECRET && !process.env.SUPABASE_JWT_SECRET) {
    process.env.JWT_SECRET = 'company-setup-source-detail-test-signing-value'
  }
})

const resolveSetup = vi.hoisted(() => vi.fn())
const getPosition = vi.hoisted(() => vi.fn())
const recordPage = vi.hoisted(() => vi.fn())
const resolveMailboxAccess = vi.hoisted(() => vi.fn())

vi.mock('./companySetupReadContext', () => ({
  resolveCompanySetupTaskContext: resolveSetup,
}))

vi.mock('../../../../services/CompanySetupService', () => ({
  CompanySetupService: class CompanySetupService {
    getTrustedSourcePosition = getPosition
    recordTrustedSourcePage = recordPage
  },
}))

vi.mock('../../../../services/prepared-metadata/PreparedObjectReadService', async (original) => ({
  ...(await original<
    typeof import('../../../../services/prepared-metadata/PreparedObjectReadService')
  >()),
  resolvePreparedObjectMailboxAccess: resolveMailboxAccess,
}))

import { executeCanonicalAgentSourceDetailTool } from './sourceDetailTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const creatorUserId = '33333333-3333-4333-8333-333333333333'
const taskId = '44444444-4444-4444-8444-444444444444'
const companyId = '55555555-5555-4555-8555-555555555555'
const sessionId = '66666666-6666-4666-8666-666666666666'
const runId = '77777777-7777-4777-8777-777777777777'
const assetId = '88888888-8888-4888-8888-888888888888'
const noteId = '99999999-9999-4999-8999-999999999999'

const binding = {
  taskId,
  companyId,
  creatorUserId,
  sessionId,
  runId,
  actorContext: {
    traceId: 'step-1',
    actorType: 'ai_employee',
    actorId: agentId,
    principalUserId: creatorUserId,
    source: 'company_setup_agent_tool',
    tenantId,
  },
}

const position = {
  source: 'asset',
  company_id: companyId,
  creator_user_id: creatorUserId,
  lookback_start: '2025-01-01T00:00:00.000Z',
  input_cursor: null,
  email_contact_id: null,
}

function setupDb(respond: (query: CompiledQuery) => unknown[]) {
  const statements: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      return { rows: respond(query) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by Company Setup source-detail tests')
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

function executorContext(
  db: unknown,
  toolName: string,
  payload: Record<string, unknown>,
  userId: string | null = creatorUserId
) {
  return {
    input: {
      tenantId,
      agentId,
      userId,
      toolName,
      payload,
      runtime: { sessionId, runId, stepId: 'step-1' },
    },
    parsed: { data: payload },
    db,
  } as any
}

function noteRow() {
  return {
    id: noteId,
    tenant_id: tenantId,
    title: 'Setup note',
    status: 'active',
    pinned: false,
    owner_id: creatorUserId,
    note_folder_id: null,
    current_asset_id: null,
    current_asset_version_id: null,
    preview_text: 'hidden preview',
    word_count: 3,
    created_at: new Date('2025-02-01T00:00:00.000Z'),
    updated_at: new Date('2025-02-02T00:00:00.000Z'),
  }
}

function assetRow() {
  return {
    id: assetId,
    tenant_id: tenantId,
    title: 'Company evidence',
    description: null,
    original_filename: 'evidence.pdf',
    mime: 'application/pdf',
    size_bytes: 123,
    read_only: false,
    no_ai_usage: false,
    current_version: 1,
    status: 'ready',
    owner_id: creatorUserId,
    work_capture_id: null,
    created_at: new Date('2025-02-01T00:00:00.000Z'),
    updated_at: new Date('2025-02-02T00:00:00.000Z'),
    deleted_at: null,
    mail_attachment_asset: false,
  }
}

beforeEach(() => {
  resolveSetup.mockReset()
  getPosition.mockReset()
  recordPage.mockReset()
  resolveMailboxAccess.mockReset()
  resolveSetup.mockResolvedValue(binding)
  getPosition.mockResolvedValue(position)
  recordPage.mockResolvedValue({ input_cursor: null })
  resolveMailboxAccess.mockResolvedValue({
    tenantId,
    mailboxOwnerUserId: creatorUserId,
    hasActiveMailbox: true,
  })
})

describe('Company Setup source-detail reader observations', () => {
  it('keeps an ordinary note lookup unchanged without initializing Setup progress', async () => {
    resolveSetup.mockResolvedValue(null)
    const { db, statements } = setupDb((query) => {
      if (query.sql.includes('from "notes"')) return [noteRow()]
      return []
    })

    const result = JSON.parse(
      (await executeCanonicalAgentSourceDetailTool(
        executorContext(db, 'note_lookup_one', { note_id: noteId })
      ))!
    )

    expect(result.note.id).toBe(noteId)
    expect(result).not.toHaveProperty('setup_source_observation')
    expect(getPosition).not.toHaveBeenCalled()
    expect(recordPage).not.toHaveBeenCalled()
    expect(statements).toHaveLength(3)
    await db.destroy()
  })

  it('denies a foreign acting user before reading or initializing Setup note progress', async () => {
    const { db, statements } = setupDb(() => [noteRow()])

    const result = JSON.parse(
      (await executeCanonicalAgentSourceDetailTool(
        executorContext(
          db,
          'note_lookup_one',
          { note_id: noteId },
          'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        )
      ))!
    )

    expect(result.error_code).toBe('POLICY_DENIED')
    expect(statements).toHaveLength(0)
    expect(getPosition).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('records an exact selected note as partial rather than claiming a corpus total', async () => {
    const { db, statements } = setupDb((query) => {
      if (query.sql.includes('from "notes"')) return [noteRow()]
      return []
    })

    const result = JSON.parse(
      (await executeCanonicalAgentSourceDetailTool(
        executorContext(db, 'note_lookup_one', { note_id: noteId })
      ))!
    )

    expect(result.effective_setup_scope).toEqual({
      company_id: companyId,
      principal_binding: 'company_setup_task_creator',
      lookback_start: position.lookback_start,
    })
    expect(result.setup_source_observation).toMatchObject({
      returned_count: 1,
      known_total: null,
      coverage_quality: 'partial',
      observed_source_refs: [{ id: noteId }],
    })
    expect(statements[0]?.sql).toContain('"updated_at" >=')
    expect(recordPage).toHaveBeenCalledWith(
      tenantId,
      taskId,
      expect.objectContaining({
        source: 'note',
        page_item_count: 1,
        known_total: null,
        coverage_quality: 'partial',
      }),
      binding.actorContext
    )
    await db.destroy()
  })

  it('bounds asset document candidates to the bound company, creator privacy, and server lookback', async () => {
    const { db, statements } = setupDb((query) => {
      if (query.sql.includes('from "company"')) return [{ id: companyId, name: 'Company' }]
      if (query.sql.includes('from "assets" as "a"')) return [{ asset_id: assetId }]
      if (query.sql.includes('from "assets"')) return [assetRow()]
      return []
    })
    const payload = {
      query: 'evidence',
      selectors: [
        { selector_type: 'asset_id', asset_id: assetId },
        { selector_type: 'company', company_id: companyId },
      ],
      document_type: 'pdf',
    }

    const result = JSON.parse(
      (await executeCanonicalAgentSourceDetailTool(
        executorContext(db, 'document_find', payload)
      ))!
    )

    expect(result.results).toHaveLength(1)
    expect(result.results[0].asset.id).toBe(assetId)
    expect(result.effective_setup_scope).toMatchObject({
      company_id: companyId,
      principal_binding: 'company_setup_task_creator',
      lookback_start: position.lookback_start,
      query_preserved: 'evidence',
      explicit_company_selector_matched: true,
    })
    expect(result.setup_source_observation).toMatchObject({
      returned_count: 1,
      known_total: null,
      coverage_quality: 'partial',
      observed_source_refs: [{ id: assetId }],
    })
    const candidateRead = statements.find((query) => query.sql.includes('from "assets" as "a"'))!
    expect(candidateRead.sql).toContain("company_link.entity_type = 'company'")
    expect(candidateRead.sql).toContain('company_contact.company_id')
    expect(candidateRead.sql).not.toContain('a.id = ANY(')
    expect(candidateRead.sql).toContain('"a"."work_capture_id"')
    expect(candidateRead.sql).toContain('setup_occurrence.occurred_at >=')
    expect(candidateRead.sql.indexOf('company_contact.company_id')).toBeLessThan(
      candidateRead.sql.toLowerCase().lastIndexOf('limit')
    )
    expect(candidateRead.parameters).toContain(creatorUserId)
    expect(candidateRead.parameters).toContain(companyId)
    expect(candidateRead.parameters).toContain(position.lookback_start)
    expect(candidateRead.parameters).toContain('%evidence%')
    expect(recordPage).toHaveBeenCalledWith(
      tenantId,
      taskId,
      expect.objectContaining({
        source: 'asset',
        page_item_count: 1,
        known_total: null,
        coverage_quality: 'partial',
        observed_source_refs: [{ id: assetId }],
      }),
      binding.actorContext
    )
    await db.destroy()
  })

  it('refuses an explicit foreign company selector before mailbox or asset reads', async () => {
    const { db, statements } = setupDb(() => [])

    const result = JSON.parse(
      (await executeCanonicalAgentSourceDetailTool(
        executorContext(db, 'document_find', {
          selectors: [
            { selector_type: 'company', company_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          ],
        })
      ))!
    )

    expect(result.error_code).toBe('POLICY_DENIED')
    expect(statements).toHaveLength(0)
    expect(resolveMailboxAccess).not.toHaveBeenCalled()
    expect(getPosition).not.toHaveBeenCalled()
    await db.destroy()
  })
})
