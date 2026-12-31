import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { ContactReadAdapter } from '../read-adapters/ContactReadAdapter'
import { ContactReadGatewayService } from '../retrieval/ContactReadGatewayService'
import { executedMailDetail, selectedKnowledgeSubject } from './ExactMailContextSource'

it('selects the knowledge subject from a unique whole-word contact list match', async () => {
  const contactId = '33333333-3333-4333-8333-333333333333'
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async <Row>({ sql }: { sql: string }) => ({
      rows: (sql.includes('policy_withheld_count')
        ? [{ policy_withheld_count: 0 }]
        : sql.includes('SELECT p.id')
          ? [{ id: contactId, record_version: 1, first_name: 'Erika', last_name: 'Muster',
              nickname: null, contacts: {}, company_name: null }]
          : []) as Row[],
    }),
    async *streamQuery() {
      throw new Error('Contact list reads do not stream rows.')
    },
  })
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  try {
    const name = 'Erika Muster'
    const adapter = new ContactReadAdapter(new ContactReadGatewayService(db))
    const read = await adapter.read({
      tenantId: '00000000-0000-4000-8000-000000000001',
      userId: '10000000-0000-4000-8000-000000000001',
      domain: 'contact', readMode: 'list', answerContract: 'list', name, count: 10,
    })
    expect(read.meta.answerability.resolution).toMatchObject({
      outcome: 'unambiguous', method: 'person_book', matched_person_count: 1,
    })
    expect(selectedKnowledgeSubject({
      toolName: 'workspace_read',
      payload: { domain: 'contact', read_mode: 'list', answer_contract: 'list', name },
      result: { result: { records: read.records, read_adapter_meta: read.meta,
        provenance: { source_refs: read.meta.source_refs } } },
      failed: false,
    })).toEqual({ objectType: 'contact', objectId: contactId })
  } finally {
    await db.destroy()
  }
})

const ref = 'email_message:11111111-1111-4111-8111-111111111111'
const other = 'email_message:22222222-2222-4222-8222-222222222222'
function detail() {
  return { records: [{ ref, message_id: ref.slice(14), body_source: 'body_clean_text', body_preview: 'Actual content.' }],
    provenance: { source_refs: [ref] }, read_adapter_meta: { query_shape: 'email.message_detail',
      disclosure_receipt: { message_ref: ref, source_revision: 'source', content_revision: 'content', attachment_graph_revision: 'attachments' },
      coverage: { complete_for_request: false, negative_claims_allowed: false },
      continuation: { supported: true, token: 'exact-body-cursor' } } }
}
function composite() {
  return { result: { records: [{ ref, latest_message_detail: detail() }, { ref: other }],
    provenance: { source_refs: [ref, other] }, read_adapter_meta: { query_shape: 'email.sender_recency',
      answerability: { resolution: { outcome: 'unambiguous' } } } } }
}
const input = (result: unknown, payload: Record<string, unknown> = {}) => ({ toolName: 'workspace_read', failed: false,
  payload: { domain: 'email', answer_contract: 'fact', read_mode: 'list', include_latest_body: true, ...payload }, result })

describe('exact mail proof from the canonical latest-body subread', () => {
  it('retains the original direct detail proof and accepts only the exact returned nested body', () => {
    const direct = { result: detail() }
    expect(executedMailDetail(input(direct, { read_mode: 'detail' })))
      .toEqual({ record: direct.result.records[0], receipt: direct.result.read_adapter_meta.disclosure_receipt })
    const output = composite(), before = JSON.stringify(output)
    const nested = output.result.records[0]!.latest_message_detail!
    expect(executedMailDetail(input(JSON.stringify(output))))
      .toEqual({ record: nested.records[0], receipt: nested.read_adapter_meta.disclosure_receipt })
    expect(JSON.stringify(output)).toBe(before)
    expect(nested.read_adapter_meta.continuation.token).toBe('exact-body-cursor')
  })
  it.each([
    { include_latest_body: undefined }, { include_latest_body: false }, { answer_contract: 'list' },
    { read_mode: 'thread' }, { email_cursor: 'earlier-metadata-page' }, { order_by: 'oldest_first' },
  ])('does not infer a composite body read without its exact supported request: %j', payload => {
    expect(executedMailDetail(input(composite(), payload))).toBeNull()
  })
  it('never treats metadata alone, ambiguous identity, or another shape as content proof', () => {
    const metadata = composite(); delete metadata.result.records[0]!.latest_message_detail
    expect(executedMailDetail(input(metadata))).toBeNull()
    const ambiguous = composite(); ambiguous.result.read_adapter_meta.answerability.resolution.outcome = 'ambiguous'
    expect(executedMailDetail(input(ambiguous))).toBeNull()
    const wrongShape = composite(); wrongShape.result.read_adapter_meta.query_shape = 'email.ranked_search'
    expect(executedMailDetail(input(wrongShape))).toBeNull()
    expect(executedMailDetail({ ...input(composite()), failed: true })).toBeNull()
  })
  it.each(['ref', 'message_id', 'body_source', 'body_preview'] as const)('refuses altered detail record field %s', field => {
    const output = composite()
    output.result.records[0]!.latest_message_detail!.records[0]![field] = field === 'ref' ? other : ''
    expect(executedMailDetail(input(output))).toBeNull()
  })
  it.each(['message_ref', 'source_revision', 'content_revision', 'attachment_graph_revision'] as const)(
    'requires the existing exact disclosure receipt field %s', field => {
      const output = composite()
      output.result.records[0]!.latest_message_detail!.read_adapter_meta.disclosure_receipt[field] = field === 'message_ref' ? other : ''
      expect(executedMailDetail(input(output))).toBeNull()
    })
  it('checks both nested provenance and the actual first recency record rather than a sibling', () => {
    const nestedSource = composite(); nestedSource.result.records[0]!.latest_message_detail!.provenance.source_refs = []
    expect(executedMailDetail(input(nestedSource))).toBeNull()
    const firstSource = composite(); firstSource.result.provenance.source_refs = [other]
    expect(executedMailDetail(input(firstSource))).toBeNull()
    const swapped = composite(); swapped.result.records.reverse()
    expect(executedMailDetail(input(swapped))).toBeNull()
  })
})
