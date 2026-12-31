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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getTrustedSourcePosition = vi.hoisted(() => vi.fn())
const recordTrustedSourcePage = vi.hoisted(() => vi.fn())
const readContact = vi.hoisted(() => vi.fn())

vi.mock('../../../../services/CompanySetupService', () => ({
  CompanySetupService: class CompanySetupService {
    getTrustedSourcePosition = getTrustedSourcePosition
    recordTrustedSourcePage = recordTrustedSourcePage
  },
}))

vi.mock('../../../../services/contacts/communication/ContactCommunicationReadService', () => ({
  ContactCommunicationReadService: class ContactCommunicationReadService {
    read = readContact
  },
}))

import { executeCanonicalAgentEmailTool } from './emailTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const creatorUserId = '33333333-3333-4333-8333-333333333333'
const foreignUserId = '99999999-9999-4999-8999-999999999999'
const taskId = '44444444-4444-4444-8444-444444444444'
const companyId = '55555555-5555-4555-8555-555555555555'
const contactId = '66666666-6666-4666-8666-666666666666'
const sessionId = '77777777-7777-4777-8777-777777777777'
const runId = '88888888-8888-4888-8888-888888888888'

type Responder = (query: CompiledQuery) => unknown[]

function setupDb() {
  const statements: CompiledQuery[] = []
  const session = {
    session_type: 'task',
    source_entity_type: 'task',
    source_entity_id: taskId,
    agent_id: agentId,
    active_run_id: runId,
    run_id: runId,
  }
  const task = {
    id: taskId,
    company_id: companyId,
    assigned_agent_id: agentId,
    creator_user_id: creatorUserId,
  }
  const result = {
    metadata_json: {
      schema: 'company_setup_run.v1',
      company_id: companyId,
      started_by_user_id: creatorUserId,
    },
  }
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      const rows = respond(query, { session, task, result })
      return { rows: rows as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by the Company Setup reader test')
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

function respond(
  query: CompiledQuery,
  rows: { session: unknown; task: unknown; result: unknown }
): unknown[] {
  if (query.sql.includes('from "agent_session" as "session"')) return [rows.session]
  if (query.sql.includes('from "agent_session_run" as "run"')) return [{ id: runId }]
  if (query.sql.includes('from "task" as "task"')) return [rows.task]
  if (query.sql.includes('from "task_result" as "result"')) return [rows.result]
  return []
}

function context(db: unknown, userId = creatorUserId) {
  return {
    input: {
      tenantId,
      agentId,
      userId,
      toolName: 'email_message_lookup_many',
      payload: { selector_type: 'company_setup_next_contact' },
      runtime: { sessionId, runId, stepId: 'step-1' },
    },
    parsed: { data: { selector_type: 'company_setup_next_contact' } },
    db,
  } as any
}

function validPosition(overrides: Record<string, unknown> = {}) {
  return {
    source: 'email',
    company_id: companyId,
    creator_user_id: creatorUserId,
    lookback_start: '2025-01-01T00:00:00.000Z',
    input_cursor: 'server-signed-cursor',
    email_contact_id: contactId,
    ...overrides,
  }
}

function completeRead(overrides: Record<string, unknown> = {}) {
  return {
    coverage: {
      quality: 'complete',
      reason_codes: [],
      sources: [{ source: 'email_message', quality: 'complete' }],
      mail: {
        quality: 'complete_since',
        since: '2024-01-01T00:00:00.000Z',
        reason_code: null,
        accounts: [],
      },
    },
    data: {
      items: [
        {
          id: '99999999-9999-4999-8999-111111111111',
          kind: 'messages',
          occurred_at: '2025-02-01T00:00:00.000Z',
          subject: 'Company update',
          direction: 'inbound',
          message_count_in_scope: 1,
          message_count_total: 1,
          metric_scope: 'filtered',
          latest_message_id: '99999999-9999-4999-8999-111111111111',
        },
      ],
      count: { value: 1, relation: 'exact' },
      page_info: {
        mode: 'cursor',
        page: null,
        page_size: 100,
        dataset_revision: 'revision-1',
        has_more: false,
        next_cursor: null,
        full_view_href: null,
      },
    },
    ...overrides,
  }
}

describe('Company Setup email next-contact selector', () => {
  beforeEach(() => {
    vi.stubEnv('CONTACTS_CURSOR_SECRET', 'company-setup-reader-test-secret-material')
    getTrustedSourcePosition.mockReset()
    recordTrustedSourcePage.mockReset()
    readContact.mockReset()
    getTrustedSourcePosition.mockResolvedValue(validPosition())
    recordTrustedSourcePage.mockResolvedValue(validPosition({ input_cursor: null }))
    readContact.mockResolvedValue(completeRead())
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('reads only the server-selected contact and records the canonical reader receipt', async () => {
    const fixture = setupDb()
    const output = await executeCanonicalAgentEmailTool(context(fixture.db))
    const parsed = JSON.parse(output!)

    expect(getTrustedSourcePosition).toHaveBeenCalledWith(tenantId, taskId, 'email', {
      traceId: 'step-1',
      actorType: 'ai_employee',
      actorId: agentId,
      principalUserId: creatorUserId,
      source: 'company_setup_agent_tool',
      tenantId,
    })
    expect(readContact).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, user: { id: creatorUserId } }),
      contactId,
      {
        section: 'messages',
        limit: 100,
        cursor: 'server-signed-cursor',
        from: '2025-01-01T00:00:00.000Z',
      }
    )
    expect(recordTrustedSourcePage).toHaveBeenCalledWith(
      tenantId,
      taskId,
      expect.objectContaining({
        source: 'email',
        input_cursor: 'server-signed-cursor',
        page_item_count: 1,
        known_total: 1,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'complete',
        email_contact_id: contactId,
        observed_source_refs: [{ id: '99999999-9999-4999-8999-111111111111' }],
      }),
      expect.objectContaining({ actorType: 'ai_employee', actorId: agentId })
    )
    expect(parsed.effective_scope).toEqual({
      mode: 'company_setup_next_contact',
      company_id: companyId,
      principal_binding: 'company_setup_task_creator',
      lookback_start: '2025-01-01T00:00:00.000Z',
      contact_id: contactId,
      model_query_applied: false,
    })
    expect(parsed.source_page.items).toHaveLength(1)
    expect(JSON.stringify(parsed)).not.toContain('server-signed-cursor')
  })

  it('refuses a different acting user before initializing or reading Setup email progress', async () => {
    const fixture = setupDb()
    const output = await executeCanonicalAgentEmailTool(context(fixture.db, foreignUserId))

    expect(JSON.parse(output!).error_code).toBe('POLICY_DENIED')
    expect(getTrustedSourcePosition).not.toHaveBeenCalled()
    expect(readContact).not.toHaveBeenCalled()
    expect(recordTrustedSourcePage).not.toHaveBeenCalled()
  })

  it('does not invent a page when the trusted Setup position has no current contact', async () => {
    const fixture = setupDb()
    getTrustedSourcePosition.mockResolvedValue(validPosition({ email_contact_id: null }))

    const output = await executeCanonicalAgentEmailTool(context(fixture.db))
    const parsed = JSON.parse(output!)

    expect(parsed.source_page).toMatchObject({
      items: [],
      returned_count: 0,
      has_more: false,
      coverage_quality: 'unknown',
      reason_codes: ['no_current_contact_position'],
    })
    expect(readContact).not.toHaveBeenCalled()
    expect(recordTrustedSourcePage).not.toHaveBeenCalled()
    expect(parsed.progress_recorded).toBe(false)
  })

  it('does not claim full requested-window coverage when mailbox history starts later', async () => {
    const fixture = setupDb()
    readContact.mockResolvedValue(
      completeRead({
        coverage: {
          ...completeRead().coverage,
          mail: {
            quality: 'complete_since',
            since: '2025-03-01T00:00:00.000Z',
            reason_code: null,
            accounts: [],
          },
        },
      })
    )

    await executeCanonicalAgentEmailTool(context(fixture.db))

    expect(recordTrustedSourcePage).toHaveBeenCalledWith(
      tenantId,
      taskId,
      expect.objectContaining({
        coverage_quality: 'partial',
        known_total: null,
        reason_codes: expect.arrayContaining(['mail_coverage_does_not_reach_lookback']),
      }),
      expect.anything()
    )
  })

  it('keeps page continuation separate from source coverage across two Setup reads', async () => {
    const fixture = setupDb()
    const pageOne = completeRead()
    const pageTwo = completeRead()
    getTrustedSourcePosition
      .mockResolvedValueOnce(validPosition({ input_cursor: null }))
      .mockResolvedValueOnce(validPosition({ input_cursor: 'reader-cursor-2' }))
    readContact
      .mockResolvedValueOnce({
        ...pageOne,
        coverage: { ...pageOne.coverage, quality: 'partial' },
        data: {
          ...pageOne.data,
          page_info: {
            ...pageOne.data.page_info,
            has_more: true,
            next_cursor: 'reader-cursor-2',
          },
        },
      })
      .mockResolvedValueOnce(pageTwo)

    await executeCanonicalAgentEmailTool(context(fixture.db))
    await executeCanonicalAgentEmailTool(context(fixture.db))

    expect(recordTrustedSourcePage).toHaveBeenNthCalledWith(
      1,
      tenantId,
      taskId,
      expect.objectContaining({
        input_cursor: null,
        next_cursor: 'reader-cursor-2',
        has_more: true,
        coverage_quality: 'complete',
      }),
      expect.anything()
    )
    expect(recordTrustedSourcePage).toHaveBeenNthCalledWith(
      2,
      tenantId,
      taskId,
      expect.objectContaining({
        input_cursor: 'reader-cursor-2',
        next_cursor: null,
        has_more: false,
        coverage_quality: 'complete',
      }),
      expect.anything()
    )
  })

  it('keeps genuinely partial reader coverage partial', async () => {
    const fixture = setupDb()
    const partial = completeRead()
    readContact.mockResolvedValue({
      ...partial,
      coverage: {
        ...partial.coverage,
        quality: 'partial',
        sources: [{ source: 'email_message', quality: 'partial' }],
        mail: {
          quality: 'partial',
          since: null,
          reason_code: 'mail_sync_behind',
          accounts: [],
        },
      },
    })

    await executeCanonicalAgentEmailTool(context(fixture.db))

    expect(recordTrustedSourcePage).toHaveBeenCalledWith(
      tenantId,
      taskId,
      expect.objectContaining({
        coverage_quality: 'partial',
        known_total: null,
        reason_codes: expect.arrayContaining(['mail_coverage_partial']),
      }),
      expect.anything()
    )
  })
})
