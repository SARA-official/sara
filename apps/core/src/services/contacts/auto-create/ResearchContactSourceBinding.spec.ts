import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'
import type { EvidenceResearchFindingInput } from '../../../workplanner/EvidenceResearchStore'

const state = vi.hoisted(() => ({ resolve: vi.fn() }))
vi.mock('../../../workplanner/EvidenceSourceResolution', () => ({ resolveEvidenceSources: state.resolve }))
import { bindResearchContactFindings, readResearchContactSourceSnapshot } from './ResearchContactSourceBinding'
import { RESEARCH_CONTACT_OBSERVATION_CONTRACT, readStoredResearchContactObservations } from './ResearchContactObservation'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '84485db2-0c69-411a-bb35-39eeb31349f1'
const id = '44444444-4444-4444-8444-444444444444'
const sourceRef = `email_message:${id}`
const quote = 'TEST 1.78 1530 — test178@example.test'
const version = '2026-11-09T15:30:00.000Z'
const mail = { body_clean_text: quote, body_text: quote, subject: 'TEST 1.78', from_name: 'TEST 1.78 1530', updated_at: version }
const observation = { kind: 'person', first_name: 'TEST', last_name: '1.78 1530', email: 'test178@example.test',
  source_ref: sourceRef, source_url: 'https://example.test/test-178', source_quote: quote }

function install(respond: (query: CompiledQuery) => unknown[] = () => [mail]) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      return { rows: respond(query) }
    },
    // eslint-disable-next-line require-yield
    streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, statements }
}
function input(source = sourceRef, sourceQuote = quote) {
  return { tenantId, userId, sourceRef: source, quote: sourceQuote }
}
function finding(): EvidenceResearchFindingInput {
  return { finding_key: 'test-178', finding_kind: 'fact', claim_status: 'supported',
    summary_text: 'Research remains usable.', source_refs: [sourceRef], metadata: {
      crm_entities: [observation], crm_observation_contract: RESEARCH_CONTACT_OBSERVATION_CONTRACT,
    } }
}

beforeEach(() => {
  state.resolve.mockReset()
  state.resolve.mockImplementation(async (_db: unknown, request: { refs: string[] }) => request.refs.map((ref: string) => ({
    ref, revision: version, content_hash: 'a'.repeat(64), backing_state: 'complete',
  })))
})

describe('native research contact source snapshots', () => {
  it('checks existing source permission before reading any native text', async () => {
    state.resolve.mockResolvedValue([{ ref: sourceRef, backing_state: 'unavailable' }])
    const { db, statements } = install()
    expect(await readResearchContactSourceSnapshot(db, input())).toBeNull()
    expect(state.resolve).toHaveBeenCalledWith(db, { tenantId, userId, refs: [sourceRef] })
    expect(statements).toHaveLength(0)
  })

  it('pins exact authorized native mail fields and the actual message revision', async () => {
    const { db, statements } = install(() => {
      expect(state.resolve).toHaveBeenCalledTimes(1)
      return [mail]
    })
    expect(await readResearchContactSourceSnapshot(db, input())).toEqual({ sourceVersion: version, fieldPath: ['body_clean_text'],
      sourceHash: createHash('sha256').update(JSON.stringify([quote, quote, mail.subject, mail.from_name])).digest('hex') })
    expect(statements[0]!.sql).toContain('message.tenant_id =')
    expect(statements[0]!.sql).toContain('ref.no_ai_usage = false')
    expect(statements[0]!.sql).toContain("ref.visibility_scope NOT IN ('restricted', 'audit_only')")
    expect(statements[0]!.sql).toContain('FOR SHARE OF message, ref')
    expect(statements[0]!.parameters).toContain(tenantId)
  })

  it('rejects a summary-only quote and never fabricates joins between native fields', async () => {
    const { db } = install()
    expect(await readResearchContactSourceSnapshot(db, input(sourceRef, 'Invented model summary'))).toBeNull()
    expect(await readResearchContactSourceSnapshot(db, input(sourceRef, `${mail.subject} ${mail.from_name}`))).toBeNull()
  })

  it('changes the pin when native content changes and denies a revision race', async () => {
    const first = install()
    const before = await readResearchContactSourceSnapshot(first.db, input())
    const changed = install(() => [{ ...mail, body_text: `${quote} Changed native text.` }])
    const after = await readResearchContactSourceSnapshot(changed.db, input())
    expect(after?.sourceHash).not.toBe(before?.sourceHash)
    const raced = install(() => [{ ...mail, updated_at: '2026-11-09T15:31:00.000Z' }])
    expect(await readResearchContactSourceSnapshot(raced.db, input())).toBeNull()
  })

  it('pins the selected native segment and never uses another segment for an exact citation', async () => {
    const ref = `asset_text_segment:${id}`
    state.resolve.mockResolvedValue([{ ref, revision: '3', backing_state: 'complete' }])
    const { db, statements } = install(() => [{ id, segment_index: 2, text_exact: quote, version_number: 3 }])
    const snapshot = await readResearchContactSourceSnapshot(db, input(ref))
    expect(snapshot?.sourceVersion).toBe('3')
    expect(snapshot?.sourceHash).toMatch(/^[a-f0-9]{64}$/)
    expect(statements[0]!.sql).toContain('segment.id =')
    expect(statements[0]!.sql).toContain('FOR SHARE OF segment, version, asset, ref')
    expect(await readResearchContactSourceSnapshot(db, input(ref, 'Text in another segment'))).toBeNull()
  })

  it('uses actual canonical whole-document text when a quote spans segment boundaries', async () => {
    const ref = `asset_version:${id}`
    state.resolve.mockResolvedValue([{ ref, revision: '3', backing_state: 'complete' }])
    const { db } = install((query) => query.sql.includes('public.asset_text extracted')
      ? [{ text_plain: quote, version_number: 3 }]
      : [{ id, segment_index: 1, text_exact: 'Only the first fragment.', version_number: 3 }])
    expect(await readResearchContactSourceSnapshot(db, input(ref))).toEqual({ sourceVersion: '3', fieldPath: ['asset_text', 'text_plain'],
      sourceHash: createHash('sha256').update(JSON.stringify(quote)).digest('hex') })
  })

  it('fails closed for unsupported or unavailable sources', async () => {
    const { db, statements } = install(() => [])
    expect(await readResearchContactSourceSnapshot(db, input('web_url:https://example.test'))).toBeNull()
    expect(statements).toHaveLength(0)
    expect(await readResearchContactSourceSnapshot(db, input())).toBeNull()
  })
})

describe('binding existing evaluated research without new model attempts', () => {
  it('leaves legacy findings identical without making any source/DB call', async () => {
    const { db, statements } = install()
    const legacy: EvidenceResearchFindingInput = { finding_key: 'legacy', finding_kind: 'fact', summary_text: 'Existing fact.' }
    const result = await bindResearchContactFindings(db, { tenantId, userId }, [legacy])
    expect(result[0]).toBe(legacy)
    expect(statements).toHaveLength(0)
    expect(state.resolve).not.toHaveBeenCalled()
  })

  it('stores server-only source pins, including one native read for duplicate observations', async () => {
    const { db, statements } = install()
    const source = finding()
    source.metadata!.crm_entities = [observation, observation]
    const [bound] = await bindResearchContactFindings(db, { tenantId, userId }, [source])
    const stored = readStoredResearchContactObservations(bound!.metadata!.crm_entities)
    expect(stored).toHaveLength(2)
    expect(stored[0]!.source_version).toBe(version)
    expect(stored[0]!.source_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(statements).toHaveLength(1)
  })

  it('keeps research success while dropping a CRM quote absent from native text', async () => {
    const { db } = install(() => [{ ...mail, body_clean_text: 'No such quote.', body_text: 'No such quote.', from_name: 'Someone' }])
    const [bound] = await bindResearchContactFindings(db, { tenantId, userId }, [finding()])
    expect(bound!.summary_text).toBe('Research remains usable.')
    expect(bound!.metadata!.crm_entities).toBeUndefined()
    expect(bound!.metadata!.crm_observation_contract).toBeUndefined()
    expect(bound!.metadata!.crm_entity_rejections).toContain('crm_entity_native_source_unavailable')
  })

  it('does not trust model-provided source pins', async () => {
    const { db, statements } = install()
    const source = finding()
    source.metadata!.crm_entities = [{ ...observation, source_version: version, source_hash: 'a'.repeat(64) }]
    const [bound] = await bindResearchContactFindings(db, { tenantId, userId }, [source])
    expect(bound!.metadata!.crm_entities).toBeUndefined()
    expect(bound!.metadata!.crm_entity_rejections).toContain('crm_entity_native_binding_contract_invalid')
    expect(statements).toHaveLength(0)
  })
})
