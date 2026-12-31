import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'
import type {
  MemoryCommitEntryResult,
  MemoryCommitProposal,
  MemoryCommitSource,
} from '../../atomic-units/MemoryCommitService'
import type { ChatMemoryPassAuthority } from '../../chat/memory-pass/ChatMemoryPassAuthority'
const state = vi.hoisted(() => ({
  read: vi.fn(),
  create: vi.fn(),
  company: vi.fn(),
  parse: vi.fn(),
  review: false,
  snapshot: vi.fn(),
  attach: vi.fn(),
  currentVersion: true,
  statements: [] as CompiledQuery[],
  step: {
    run_id: 'run-real',
    tool_key: 'connected_system_read',
    input_json: { capability_id: 'sara.web.research', entity: 'web' },
    agent_id: 'agent-1',
  },
}))
vi.mock('../../chat/memory-pass/ChatMemoryPassExternalSource', () => ({
  readMemoryPassExternalSource: state.read,
}))
vi.mock('../../SentContactIntelligenceService', () => ({
  parseNameFromDisplayOrEmail: state.parse,
}))
vi.mock('./ResearchContactSourceBinding', () => ({
  readResearchContactSourceSnapshot: state.snapshot,
}))
vi.mock('./PublicResearchKnowledgeAttachment', () => ({
  attachPublicResearchKnowledge: state.attach,
}))
vi.mock('./AutoContactCreator', () => ({
  autoContactCreator: { create: state.create, createCompany: state.company },
  isNonHumanAutoContactEmail: (email: string) => email.startsWith('noreply'),
}))
import { capturePublicResearchContacts } from './PublicResearchContactCapture'
const selected: MemoryCommitSource = {
  ref: 'tool-1',
  id: 'step-1',
  type: 'agent_session_step',
  role: 'tool',
  text: 'offered tool source',
}
const authority = {
  source: {
    tenantId: 'tenant-1',
    requestedByUserId: 'user-1',
    sessionId: 'session-1',
    threadId: 'thread-1',
    sourceRunId: 'run-memory',
  },
} as ChatMemoryPassAuthority
const quote = 'Ada Lovelace is a mathematician. https://www.linkedin.com/in/ada-lovelace'
const driver = new DummyDriver()
driver.acquireConnection = async () =>
  ({
    executeQuery: async (query: CompiledQuery) => {
      state.statements.push(query)
      if (query.sql.includes('SELECT version.id FROM public.assets'))
        return {
          rows: state.currentVersion ? [{ id: '00000000-0000-4000-8000-000000000003' }] : [],
        }
      return { rows: [state.step] }
    },
    // eslint-disable-next-line require-yield
    streamQuery: async function* () {
      throw new Error('not used')
    },
  }) as never
const db = new Kysely<Database>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

function fixture(changes: Partial<MemoryCommitProposal> = {}) {
  const entry = {
    ref: 'fact-1',
    kind: 'fact',
    subject: { type: 'person', name: 'Ada Lovelace' },
    value: quote,
    sources: [{ ref: selected.ref, quote }],
    derivation: 'tool_result',
    wording: 'literal',
    relation: 'new',
    language: 'en',
    ...changes,
  } as MemoryCommitProposal
  const result = {
    ref: 'fact-1',
    unit_id: 'unit-1',
    action: 'stored',
    outcome: 'executed',
    kind: 'fact',
    value: quote,
    derivation: 'tool_result',
    wording: 'literal',
    relation: 'new',
    target_unit_id: null,
    subject: { type: entry.subject.type, label: entry.subject.name ?? '', resolved: false },
    instruction_message_id: null,
    sources: [
      {
        type: 'agent_session_step',
        id: selected.id,
        thread_id: 'thread-1',
        quote: entry.sources[0]?.quote ?? null,
      },
    ],
  } as MemoryCommitEntryResult
  return { sourceReadDb: db, authority, entry, result, sources: [selected] }
}
function artifact(records: unknown) {
  state.read.mockResolvedValue({
    objectType: 'chat_run',
    objectId: 'run-real',
    source: 'tool',
    text: JSON.stringify({ result: { data: { records } } }),
  })
}
beforeEach(() => {
  vi.clearAllMocks()
  state.currentVersion = true
  state.statements = []
  state.snapshot.mockResolvedValue({ sourceVersion: '3', sourceHash: 'a'.repeat(64) })
  state.attach.mockResolvedValue({
    unitId: 'unit-1',
    status: 'attached',
    objectRefId: 'object-ref-1',
  })
  state.step = {
    run_id: 'run-real',
    tool_key: 'connected_system_read',
    input_json: { capability_id: 'sara.web.research', entity: 'web' },
    agent_id: 'agent-1',
  }
  state.parse.mockReturnValue({
    source: 'display_name',
    firstName: 'Ada',
    lastName: 'Lovelace',
    titleBefore: null,
    titleAfter: null,
    requiresReview: false,
  })
  state.create.mockResolvedValue({
    status: 'created',
    contactId: 'contact-full-id',
    isActive: false,
  })
  state.company.mockResolvedValue({
    status: 'matched',
    companyId: 'company-full-id',
    isActive: true,
  })
  artifact([{ entity: 'web', url: 'https://public.test/ada', text: quote }])
})
describe('public source capture after a canonical memory fact', () => {
  it('uses the admitted source, actual step run and typed name without creating another atomic unit', async () => {
    const input = fixture()
    expect(await capturePublicResearchContacts(input)).toEqual([
      {
        kind: 'contact',
        objectId: 'contact-full-id',
        status: 'created',
        sourceRef: 'agent_session_step:step-1',
        sourceId: 'step-1',
        runId: 'run-real',
        sourceUrl: 'https://public.test/ada',
        knowledge: { unitId: 'unit-1', status: 'attached', objectRefId: 'object-ref-1' },
      },
    ])
    expect(state.read).toHaveBeenCalledWith(db, authority.source, selected, quote)
    expect(state.parse).toHaveBeenCalledWith({ displayName: 'Ada Lovelace', email: '' })
    expect(state.create).toHaveBeenCalledWith(
      expect.objectContaining({
        firstName: 'Ada',
        lastName: 'Lovelace',
        agentId: 'agent-1',
        linkedinUrl: 'https://www.linkedin.com/in/ada-lovelace',
        source: {
          kind: 'research',
          id: 'step-1',
          runId: 'run-real',
          sourceRef: 'agent_session_step:step-1',
          sourceUrl: 'https://public.test/ada',
        },
      })
    )
    expect(input.result.unit_id).toBe('unit-1')
  })
  it('assigns the existing committed unit to the created object without changing its outcome', async () => {
    const input = fixture()
    const receipts = await capturePublicResearchContacts(input)
    expect(state.attach).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      unitId: 'unit-1',
      kind: 'contact',
      objectId: 'contact-full-id',
    })
    expect(receipts[0]?.knowledge).toMatchObject({ unitId: 'unit-1', status: 'attached' })
    expect(input.result).toMatchObject({ unit_id: 'unit-1', outcome: 'executed' })
  })

  it('preserves the created CRM identity and committed memory outcome when attachment fails', async () => {
    state.attach.mockRejectedValue(new Error('private detail'))
    const input = fixture()
    expect((await capturePublicResearchContacts(input))[0]).toMatchObject({
      status: 'created',
      objectId: 'contact-full-id',
      knowledge: { unitId: 'unit-1', status: 'error', reason: 'knowledge_attachment_failed' },
    })
    expect(input.result).toMatchObject({ unit_id: 'unit-1', outcome: 'executed' })
  })

  it('accepts a record whose own URL is an exact LinkedIn profile', async () => {
    const short = 'Ada Lovelace is a mathematician.'
    artifact([{ url: 'https://at.linkedin.com/in/ada', snippet: short }])
    const input = fixture({ sources: [{ ref: selected.ref, quote: short }] })
    expect((await capturePublicResearchContacts(input))[0]).toMatchObject({ status: 'created' })
    expect(state.create).toHaveBeenCalledWith(
      expect.objectContaining({ linkedinUrl: 'https://at.linkedin.com/in/ada' })
    )
  })
  it('requires the quote to be wholly present in one actual web record and rejects report prose', async () => {
    artifact([
      { url: 'https://public.test/a', text: 'Ada Lovelace is a mathematician.' },
      { url: 'https://public.test/b', text: 'https://www.linkedin.com/in/ada-lovelace' },
    ])
    expect((await capturePublicResearchContacts(fixture()))[0]).toMatchObject({
      status: 'skipped',
      reason: 'quote_not_in_single_web_record',
    })
    state.read.mockResolvedValue({
      objectType: 'chat_run',
      objectId: 'run-real',
      source: 'web',
      text: quote,
    })
    expect((await capturePublicResearchContacts(fixture()))[0]).toMatchObject({ status: 'skipped' })
    expect(state.create).not.toHaveBeenCalled()
  })
  it('does not match a typed name as a substring of another person name', async () => {
    const wrong = quote.replace('Ada Lovelace', 'Ada LovelaceSmith')
    artifact([{ url: 'https://public.test/ada', text: wrong }])
    expect(
      (
        await capturePublicResearchContacts(
          fixture({ sources: [{ ref: selected.ref, quote: wrong }] })
        )
      )[0]
    ).toMatchObject({ reason: 'typed_name_not_in_quote' })
    expect(state.create).not.toHaveBeenCalled()
  })
  it('skips names without a strong profile identity and rejects multiple candidate profile URLs', async () => {
    const noProfile = 'Ada Lovelace is a mathematician.'
    artifact([{ url: 'https://public.test/ada', text: noProfile }])
    expect(
      (
        await capturePublicResearchContacts(
          fixture({ sources: [{ ref: selected.ref, quote: noProfile }] })
        )
      )[0]
    ).toMatchObject({ status: 'skipped', reason: 'strong_person_identity_missing_or_ambiguous' })
    const ambiguous = quote + ' https://www.linkedin.com/in/another'
    artifact([{ url: 'https://public.test/ada', text: ambiguous }])
    expect(
      (
        await capturePublicResearchContacts(
          fixture({ sources: [{ ref: selected.ref, quote: ambiguous }] })
        )
      )[0]
    ).toMatchObject({ status: 'skipped' })
    expect(state.create).not.toHaveBeenCalled()
  })
  it('requires an exact typed company label on a formal link and keeps the actual source page as provenance', async () => {
    const companyQuote = '[Example Company](https://company.test/) produces software.'
    artifact([{ url: 'https://public.test/report', text: companyQuote }])
    const input = fixture({
      subject: { type: 'company', name: 'Example Company' },
      sources: [{ ref: selected.ref, quote: companyQuote }],
    })
    expect((await capturePublicResearchContacts(input))[0]).toMatchObject({
      kind: 'company',
      objectId: 'company-full-id',
      status: 'matched',
      sourceUrl: 'https://public.test/report',
    })
    expect(state.company).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Example Company', website: 'https://company.test/' })
    )
    const plain = 'Example Company produces software.'
    artifact([{ url: 'https://company.test/', text: plain }])
    expect(
      (
        await capturePublicResearchContacts(
          fixture({
            subject: { type: 'company', name: 'Example Company' },
            sources: [{ ref: selected.ref, quote: plain }],
          })
        )
      )[0]
    ).toMatchObject({ reason: 'typed_company_link_missing_or_ambiguous' })
  })
  it('refuses denied or non-web sources and facts whose exact quote was not admitted', async () => {
    state.read.mockResolvedValue(null)
    expect((await capturePublicResearchContacts(fixture()))[0]).toMatchObject({
      reason: 'public_source_unavailable',
    })
    artifact([{ url: 'https://public.test/ada', text: quote }])
    state.step.tool_key = 'workspace_read'
    state.step.input_json = { capability_id: 'workspace', entity: 'contact' }
    expect((await capturePublicResearchContacts(fixture()))[0]).toMatchObject({
      reason: 'not_public_web_read',
    })
    const input = fixture()
    input.result.sources[0]!.quote = 'another quote'
    expect(await capturePublicResearchContacts(input)).toEqual([])
    expect(state.create).not.toHaveBeenCalled()
  })
  it('rejects ambiguous name parsing except explicit TEST fixtures', async () => {
    state.parse.mockReturnValue({
      source: 'display_name',
      firstName: 'Ada',
      lastName: 'Lovelace',
      requiresReview: true,
    })
    expect((await capturePublicResearchContacts(fixture()))[0]).toMatchObject({
      reason: 'typed_person_name_requires_review',
    })
    const testQuote = quote.replace('Ada Lovelace', 'TEST 1.78 1512')
    artifact([{ url: 'https://public.test/ada', text: testQuote }])
    expect(
      (
        await capturePublicResearchContacts(
          fixture({
            subject: { type: 'person', name: 'TEST 1.78 1512' },
            sources: [{ ref: selected.ref, quote: testQuote }],
          })
        )
      )[0]
    ).toMatchObject({ status: 'created' })
  })
  it('returns a named error receipt without changing the committed result when a creator fails', async () => {
    const input = fixture()
    state.create.mockRejectedValue(new Error('provider credential detail must not escape'))
    expect((await capturePublicResearchContacts(input))[0]).toMatchObject({
      status: 'error',
      objectId: null,
      reason: 'public_research_capture_failed',
    })
    expect(input.result).toMatchObject({ unit_id: 'unit-1', outcome: 'executed' })
  })
  it('admits document identities only from exact native text and carries current version/hash pins', async () => {
    const document: MemoryCommitSource = {
      ref: 'document-1',
      id: 'asset-1',
      type: 'document',
      role: 'document',
      text: 'offered document',
    }
    const input = fixture({ sources: [{ ref: document.ref, quote }] })
    input.sources = [document]
    input.result.sources = [{ type: 'document', id: document.id, thread_id: 'thread-1', quote }]
    state.read.mockResolvedValue({
      objectType: 'asset',
      objectId: document.id,
      source: 'document',
      text: quote,
    })
    const receipt = (await capturePublicResearchContacts(input))[0]!
    expect(receipt).toMatchObject({
      status: 'created',
      sourceRef: 'asset_version:00000000-0000-4000-8000-000000000003',
      sourceId: 'asset-1',
      sourceVersion: '3',
      sourceHash: 'a'.repeat(64),
      knowledge: { unitId: 'unit-1', status: 'attached' },
    })
    expect(receipt.sourceUrl).toBeUndefined()
    expect(state.snapshot).toHaveBeenCalledWith(db, {
      tenantId: 'tenant-1',
      userId: 'user-1',
      sourceRef: receipt.sourceRef,
      quote,
    })
    expect(state.create).toHaveBeenCalledWith(
      expect.objectContaining({
        source: {
          kind: 'document',
          id: 'asset-1',
          assetId: 'asset-1',
          sourceRef: receipt.sourceRef,
          sourceVersion: '3',
          sourceHash: 'a'.repeat(64),
          evidenceQuote: quote,
        },
      })
    )
    const current = state.statements.find((query) => query.sql.includes('SELECT version.id'))!
    expect(current.sql).toContain('version.version_number = asset.current_version')
    expect(current.sql).toContain('asset.no_ai_usage = false')
    expect(current.sql).toContain('version.deleted_at IS NULL')
  })

  it('refuses missing/changed/denied document native binding before creating or attaching', async () => {
    const document: MemoryCommitSource = {
      ref: 'document-1',
      id: 'asset-1',
      type: 'document',
      role: 'document',
      text: 'offered document',
    }
    const input = fixture({ sources: [{ ref: document.ref, quote }] })
    input.sources = [document]
    input.result.sources = [{ type: 'document', id: document.id, thread_id: 'thread-1', quote }]
    state.read.mockResolvedValue({
      objectType: 'asset',
      objectId: document.id,
      source: 'document',
      text: quote,
    })
    state.snapshot.mockResolvedValue(null)
    expect((await capturePublicResearchContacts(input))[0]).toMatchObject({
      status: 'skipped',
      reason: 'document_quote_not_bound_to_native_source',
    })
    state.currentVersion = false
    expect((await capturePublicResearchContacts(input))[0]).toMatchObject({
      status: 'skipped',
      reason: 'document_current_version_unavailable',
    })
    expect(state.create).not.toHaveBeenCalled()
    expect(state.attach).not.toHaveBeenCalled()
  })

  it('does not attach when the canonical creator refuses a document version changed after admission', async () => {
    const document: MemoryCommitSource = {
      ref: 'document-1',
      id: 'asset-1',
      type: 'document',
      role: 'document',
      text: 'offered document',
    }
    const input = fixture({ sources: [{ ref: document.ref, quote }] })
    input.sources = [document]
    input.result.sources = [{ type: 'document', id: document.id, thread_id: 'thread-1', quote }]
    state.read.mockResolvedValue({
      objectType: 'asset',
      objectId: document.id,
      source: 'document',
      text: quote,
    })
    state.create.mockResolvedValue({
      status: 'suppressed',
      contactId: null,
      reason: 'source_version_changed',
    })
    expect((await capturePublicResearchContacts(input))[0]).toMatchObject({
      status: 'suppressed',
      reason: 'source_version_changed',
    })
    expect(state.attach).not.toHaveBeenCalled()
    expect(input.result).toMatchObject({ unit_id: 'unit-1', outcome: 'executed' })
  })

  it('ignores rejected memory entries and non-person/company facts', async () => {
    const denied = fixture()
    denied.result.outcome = 'rejected'
    expect(await capturePublicResearchContacts(denied)).toEqual([])
    expect(
      await capturePublicResearchContacts(
        fixture({ subject: { type: 'topic', name: 'Mathematics' } })
      )
    ).toEqual([])
    expect(state.read).not.toHaveBeenCalled()
  })
})
