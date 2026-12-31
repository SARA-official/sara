import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../../../config/database'
import { OperationError } from '../../../../utils/errors'

const state = vi.hoisted(() => {
  class MockTenantAccessError extends Error {
    constructor(
      message: string,
      readonly statusCode = 403
    ) {
      super(message)
    }
  }
  return {
    MockTenantAccessError,
    enrichContact: vi.fn(),
    companyList: vi.fn(),
    companyCreate: vi.fn(),
    database: {},
    connection: {} as unknown,
    contactService: { findByEmails: vi.fn() },
    softDelete: vi.fn(),
    previewForPrincipal: vi.fn(),
    confirmForPrincipal: vi.fn(),
    addChannel: vi.fn(),
    addAddress: vi.fn(),
    contactDetail: vi.fn(),
    contactList: vi.fn(),
    channelRead: vi.fn(),
    promptPreferences: vi.fn(),
    admissionRead: vi.fn(),
    resolveTenantContextFresh: vi.fn(),
    create: vi.fn(),
    getDetails: vi.fn(),
    patch: vi.fn(),
    resolveTenantContext: vi.fn(),
    ensureCompanyForPrincipal: vi.fn(),
    updateCompanyLinkForPrincipal: vi.fn(),
    endCompanyLinkForPrincipal: vi.fn(),
  }
})

vi.mock('../../../../config/database', () => ({ getDatabase: () => state.database }))
// Repositories take the connection of the workspace, not the one they were handed. It is the database of the case.
vi.mock('../../../../db/connection', async original => ({ ...await original<object>(), resolveTenantConnection: () => state.connection }))
vi.mock('../../../../services/CompanyService', () => ({ companyService: { list: state.companyList, create: state.companyCreate } }))
vi.mock('../../../../services/ContactService', () => ({ contactService: state.contactService }))
vi.mock('../../promptContext', async importOriginal => ({
  ...await importOriginal<any>(), loadCanonicalPromptPreferences: state.promptPreferences,
}))
vi.mock('../../../../services/contacts/lifecycle/service', () => ({
  ContactLifecycleService: class { softDelete = state.softDelete },
}))
vi.mock('../../../../services/contacts/merge/service', () => ({
  ContactMergeService: class {
    previewForPrincipal = state.previewForPrincipal
    confirmForPrincipal = state.confirmForPrincipal
  },
}))
vi.mock('../../../../services/contacts/channels/service', () => ({
  contactChannelService: { read: state.channelRead },
}))
vi.mock('../../../../services/contacts/channels/writer', () => ({
  contactChannelWriter: { addChannel: state.addChannel, addAddress: state.addAddress },
}))
vi.mock('../../../../services/semantic-memory/admission/SemanticSourceAdmissionService', () => ({
  createSemanticSourceAdmissionService: () => ({ read: state.admissionRead }),
}))
vi.mock('../../../../services/retrieval/ContactReadGatewayService', async original => ({
  parseContactRecordRef: (await original<typeof import('../../../../services/retrieval/ContactReadGatewayService')>()).parseContactRecordRef,
  ContactReadGatewayService: class { detail = state.contactDetail; list = state.contactList },
}))
vi.mock('../../../../services/atomic-units/ContactMailEnrichmentService', () => ({
  createContactMailEnrichmentService: (db: unknown, contacts: unknown) => {
    expect(db).toBe(state.database)
    expect(contacts).toBe(state.contactService)
    return { enrichContact: state.enrichContact }
  },
}))

vi.mock('../../../../services/TenantAccessService', () => ({
  TenantAccessError: state.MockTenantAccessError,
  tenantAccessService: { resolveTenantContext: state.resolveTenantContext, resolveTenantContextFresh: state.resolveTenantContextFresh },
}))

vi.mock('../../../../services/contacts/identity/service', () => ({
  contactsIdentityService: { create: state.create, patch: state.patch, getDetails: state.getDetails },
}))

vi.mock('../../../../services/contacts/relations/ContactRelationWriteService', () => ({
  getContactRelationWriteService: () => ({
    ensureCompanyForPrincipal: state.ensureCompanyForPrincipal,
    updateCompanyLinkForPrincipal: state.updateCompanyLinkForPrincipal,
    endCompanyLinkForPrincipal: state.endCompanyLinkForPrincipal,
  }),
}))

import {
  canonicalCrmContactWriteIdempotencyKey,
  executeCanonicalAgentCrmContactWriteTool,
} from './crmContactWriteTools'
import { enforceRegisteredCanonicalAgentToolResultBudget } from '../../runtime/toolResultBudget'
import { principalMailRefusal } from './principalMailExposure'
import { exposedToolSchemas, compileProviderSafeJsonSchema } from '../schemas'
import { getCanonicalAgentToolRegistryEntry } from '../registry'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const CONTACT_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const COMPANY_LINK_ID = '66666666-6666-4666-8666-666666666666'

function input(
  toolName: string,
  overrides: Partial<CanonicalAgentExecutorInput> = {}
): CanonicalAgentExecutorInput {
  return {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: USER_ID,
    toolName: toolName as CanonicalAgentExecutorInput['toolName'],
    payload: {},
    runtime: { sessionId: 'session-1', runId: 'run-1', stepId: 'step-1', chatThreadId: 'chat-thread-1', chatTurnId: 'turn-current', sourceMessageId: 'message-current' },
    ...overrides,
  }
}

function context(
  toolName: string,
  payload: Record<string, unknown>,
  overrides: Partial<CanonicalAgentExecutorInput> = {},
  sourceAdmitted = true,
): CanonicalAgentExecutorContext {
  const { field_provenance, ...nativePayload } = payload
  // Native-writer fixtures normally start after dispatcher source admission. Source/refusal
  // tests explicitly opt out; the dispatcher's source checks have their own focused tests.
  const link = nativePayload.company_link as Record<string, unknown> | undefined
  const fixtureEvidence = Object.fromEntries(['gender', 'preferred_language', 'company_id', 'company_record', 'role_title', 'department']
    .filter(field => nativePayload[field] != null || link?.[field] != null)
    .map(field => [field, { source_ref: 'https://example.test/contact-evidence', quote_or_reason: 'Explicit TEST source value.' }]))
  const admittedEvidence = field_provenance ?? (sourceAdmitted ? fixtureEvidence : undefined)
  const executorInput = input(toolName, { payload: nativePayload, ...overrides })
  if (admittedEvidence && Object.keys(admittedEvidence as object).length && executorInput.runtime) {
    executorInput.runtime = { ...executorInput.runtime, dataChangeContract:
      { schema: 'sara.data-change-observations.v1', entity: 'contact', fields: nativePayload,
        fieldProvenance: admittedEvidence } as unknown as NonNullable<CanonicalAgentExecutorInput['runtime']>['dataChangeContract'] }
  }
  return {
    input: executorInput,
    db: currentUserDb(typeof payload.notes === 'string' ? `Owner note: ${payload.notes}` : null).db,
    parsed: { data: nativePayload },
  }
}

const applied = { state: 'applied', contact: { id: CONTACT_ID } }

function currentUserDb(content: string | null, objectRefId: string | null = COMPANY_LINK_ID, runOrigin?: 'acceptance' | 'lane_test' | null) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('from "agent_session_run"')) return { rows: runOrigin === null ? [] : [{ tool_scope_snapshot_json: { origin: runOrigin } }] }
      return { rows: query.sql.includes('from \"object_ref\"') ? (objectRefId ? [{ id: objectRefId }] : []) : content === null ? [] : [{ content }] }
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  state.connection = db
  return { db, queries }
}

const currentRuntime = {
  sessionId: 'session-1', runId: 'run-1', stepId: 'step-1',
  chatTurnId: 'turn-current', chatThreadId: 'thread-current', sourceMessageId: 'message-current',
}

function resetContactWrites() {
    state.companyList.mockReset().mockResolvedValue([])
    state.companyCreate.mockReset().mockResolvedValue({ id: COMPANY_ID })
    state.promptPreferences.mockReset().mockResolvedValue({ settings_time_zone: 'Europe/Vienna' })
    state.contactService.findByEmails.mockReset().mockResolvedValue([])
    state.softDelete.mockReset().mockResolvedValue({ id: CONTACT_ID, record_version: 8,
      deleted_at: new Date('2026-10-18T09:20:00.000Z'), purge_at: new Date('2026-11-17T09:20:00.000Z') })
    state.previewForPrincipal.mockReset().mockResolvedValue({ versions: { [CONTACT_ID]: 7, [COMPANY_ID]: 2 },
      field_conflicts: [{ field: 'contacts.email', values: [
        { contact_id: CONTACT_ID, value: 'ada@example.test' }, { contact_id: COMPANY_ID, value: 'ada.other@example.test' },
      ] }], preview_token: 'signed-preview', expires_at: '2026-10-18T09:30:00Z',
      sources: [{ private_source: 'must not escape' }], favourites: [{ user_id: 'foreign user' }],
      target_contact: { notes: 'private full row not necessary for preview' } })
    state.confirmForPrincipal.mockReset().mockResolvedValue({ operation_id: 'operation-1', state: 'complete', groups: [{ state: 'applied',
      target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID] }] })
    state.addChannel.mockReset().mockResolvedValue({ state: 'applied', record_version: 8 })
    state.admissionRead.mockReset().mockResolvedValue({ admitted: true })
    state.resolveTenantContextFresh.mockReset().mockImplementation((...args) => state.resolveTenantContext(...args))
    state.contactDetail.mockReset().mockResolvedValue({ status: 'success' })
    state.contactList.mockReset().mockResolvedValue({ retrieval: { name_match: 'whole_word' },
      contacts: [], continuation: { token: null }, limitations: [],
      coverage: { has_more: false, predicate_exhausted: true, negative_claims_allowed: true } })
    state.channelRead.mockReset().mockResolvedValue({ quality: 'complete', channels: [], postal_addresses: [], record_version: 1 })
    state.addAddress.mockReset().mockResolvedValue({ contact_id: CONTACT_ID, record_version: 2, id: COMPANY_LINK_ID, state: 'added' })
    state.updateCompanyLinkForPrincipal.mockReset()
    state.endCompanyLinkForPrincipal.mockReset()
    state.enrichContact.mockReset()
    state.getDetails.mockReset().mockResolvedValue({ data: { id: CONTACT_ID, record_version: 2, first_name: 'TEST', last_name: '1.78', postal_addresses: ['TEST Straße 1, 1120 Wien'] } })
    state.create.mockReset().mockResolvedValue(applied)
    state.patch.mockReset().mockResolvedValue(applied)
    state.resolveTenantContext
      .mockReset()
      .mockResolvedValue({ tenantId: TENANT_ID, tenantRole: 'user' })
    state.ensureCompanyForPrincipal
      .mockReset()
      .mockResolvedValue({ id: COMPANY_LINK_ID, company_id: COMPANY_ID })
}

describe('executeCanonicalAgentCrmContactWriteTool', () => {
  beforeEach(resetContactWrites)

  it('accepts contract demographic enums and rejects mixed isolated relation/channel operations', () => {
    const identity = { contact_id: CONTACT_ID, record_version: 7, gender: 'non-binary', preferred_language: 'it',
      replacement_intent: [{ field: 'gender', user_quote: 'Replace unknown with the stated value.' }] }
    expect(exposedToolSchemas.crm_contact_update.safeParse(identity).success).toBe(true)
    expect(exposedToolSchemas.crm_contact_update.safeParse({ ...identity, gender: 'guessed' }).success).toBe(false)
    expect(exposedToolSchemas.crm_contact_update.safeParse({ ...identity, preferred_language: 'zz' }).success).toBe(false)
    expect(exposedToolSchemas.crm_contact_update.safeParse({ contact_id: CONTACT_ID,
      company_record: { name: 'TEST 1.78 Company' }, role_title: 'Director' }).success).toBe(true)
    expect(exposedToolSchemas.crm_contact_update.safeParse({ contact_id: CONTACT_ID, role_title: 'Director' }).success).toBe(false)
    for (const extra of [{ gender: 'unknown' }, { preferred_language: 'unknown' },
      { company_record: { name: 'TEST 1.78 Company' } }, { role_title: 'Director', company_id: COMPANY_ID }]) {
      expect(exposedToolSchemas.crm_contact_update.safeParse({ contact_id: CONTACT_ID,
        company_link: { action: 'link', company_id: COMPANY_ID }, ...extra }).success).toBe(false)
      expect(exposedToolSchemas.crm_contact_update.safeParse({ contact_id: CONTACT_ID, record_version: 7,
        channel_add: { type: 'email', value_raw: 'test@example.test' }, ...extra }).success).toBe(false)
    }
  })

  it('does not admit source assertions from a forged native payload', async () => {
    const ctx = context('crm_contact_update', { contact_id: CONTACT_ID, record_version: 7, gender: 'male' }, {}, false)
    ;(ctx.parsed.data as Record<string, unknown>).field_provenance = {
      gender: { source_ref: 'email_message:forged', quote_or_reason: 'Caller assertion.' },
    }
    const result = await executeCanonicalAgentCrmContactWriteTool(ctx)
    expect(result).toContain('POLICY_DENIED')
    expect(state.patch).not.toHaveBeenCalled()
    // Native caller assertions never enter the admitted server carrier or write identity.
    expect(canonicalCrmContactWriteIdempotencyKey(ctx.input, 'update', ctx.parsed.data as never)).toEqual(
      canonicalCrmContactWriteIdempotencyKey(ctx.input, 'update',
        { contact_id: CONTACT_ID, record_version: 7, gender: 'male' }))
  })

  it('keeps idempotency stable when only the server source capture version changes', () => {
    const payload = { contact_id: CONTACT_ID, record_version: 7, gender: 'male' as const }
    const key = (sourceVersion: string, quote_or_reason = 'Explicit source statement.') => {
      const ctx = context('crm_contact_update', { ...payload, field_provenance: {
        gender: { source_ref: 'email_message:source', quote_or_reason, sourceVersion },
      } })
      return canonicalCrmContactWriteIdempotencyKey(ctx.input, 'update', payload)
    }
    expect(key('capture-v1')).toEqual(key('capture-v2'))
    expect(key('capture-v1')).not.toEqual(key('capture-v1', 'A different stated source.'))
  })

  it('passes evidence-backed gender and language through the exact ContactsV2 mutation', async () => {
    const evidence = { source_ref: 'email_message:source', quote_or_reason: 'Explicit signature and correspondence language.' }
    state.patch.mockResolvedValue({ state: 'applied', contact: { id: CONTACT_ID, record_version: 8,
      gender: 'female', preferred_language: 'fr' } })
    const result = JSON.parse(await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, record_version: 7, gender: 'female', preferred_language: 'fr',
      field_provenance: { gender: evidence, preferred_language: evidence },
    })) as string)
    expect(state.patch.mock.calls[0][1].changes).toEqual({ gender: 'female', preferred_language: 'fr' })
    expect(result.state_after.contact).toMatchObject({ gender: 'female', preferred_language: 'fr' })
  })

  it('accepts the bound current owner statement and refuses a changed capture before writing', async () => {
    const quote = 'TEST 1.78: Die Person hat die Sprache Deutsch angegeben.'
    const source_ref = 'chat_message:message-current'
    const payload = { contact_id: CONTACT_ID, record_version: 7, preferred_language: 'de',
      field_provenance: { preferred_language: { source_ref, quote_or_reason: quote,
        sourceVersion: `observed_capture:${createHash('sha256').update(quote).digest('hex')}` } } }
    const ctx = context('crm_contact_update', payload)
    ctx.db = currentUserDb(quote).db
    expect(await executeCanonicalAgentCrmContactWriteTool(ctx)).toContain('updated')
    expect(state.patch).toHaveBeenCalledOnce()
    state.patch.mockClear()
    ctx.db = currentUserDb('TEST 1.78: This owner statement has changed.').db
    const refused = await executeCanonicalAgentCrmContactWriteTool(ctx)
    expect(refused).toContain('changed or is no longer active')
    expect(state.patch).not.toHaveBeenCalled()
  })

  it('refuses unsourced demographic guesses before creating any contact', async () => {
    const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'TEST', last_name: '1.78', gender: 'male',
    }, {}, false))
    expect(result).toContain('POLICY_DENIED')
    expect(state.create).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('preserves a known company role while accepting its evidenced company link', async () => {
    const evidence = { source_ref: 'https://test.example/company', quote_or_reason: 'An explicit employer and a later role finding.' }
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST 1.78 Company' }])
    state.ensureCompanyForPrincipal.mockResolvedValue({ id: COMPANY_LINK_ID, company_id: COMPANY_ID,
      role: 'Owner-entered role', version: 'company-link-v1' })
    const result = JSON.parse(await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, company_record: { name: 'TEST 1.78 Company' }, role_title: 'New finding',
      field_provenance: { company_record: evidence, role_title: evidence },
    })) as string)
    expect(state.updateCompanyLinkForPrincipal).not.toHaveBeenCalled()
    expect(result.state_after.company_link.role).toBe('Owner-entered role')
    expect(result.skipped_fields).toEqual(['role_title'])
  })

  it('does not use creation formality as a shortcut around actual correspondence', async () => {
    const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'TEST', last_name: '1.78', formality: 'Sie',
    }))
    expect(result).toContain('existing salutation evidence path')
    expect(state.create).not.toHaveBeenCalled()
  })

  it('reuses an existing evidenced company and updates the primary current relation role idempotently', async () => {
    const evidence = { source_ref: 'web_source:company', quote_or_reason: 'Explicit employer and role.' }
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST 1.78 Company' }])
    state.ensureCompanyForPrincipal.mockResolvedValue({ id: COMPANY_LINK_ID, company_id: COMPANY_ID,
      role: null, version: 'company-link-v1' })
    state.updateCompanyLinkForPrincipal.mockResolvedValue({ id: COMPANY_LINK_ID, company_id: COMPANY_ID,
      role: 'Director', version: 'company-link-v2' })
    const payload = { contact_id: CONTACT_ID,
      company_record: { name: 'TEST 1.78 Company' }, role_title: 'Director',
      field_provenance: { company_record: evidence, role_title: evidence } }
    const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload))
    expect(result).toContain('updated')
    expect(state.companyCreate).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(expect.anything(), CONTACT_ID,
      { company_id: COMPANY_ID, is_primary: true, role: 'Director' }, { preserveOtherPrimary: true })
    expect(state.updateCompanyLinkForPrincipal).toHaveBeenCalledWith(expect.anything(), CONTACT_ID, COMPANY_LINK_ID,
      { role: 'Director', expected_version: 'company-link-v1' })
    state.ensureCompanyForPrincipal.mockResolvedValue({ id: COMPANY_LINK_ID, company_id: COMPANY_ID,
      role: 'Director', version: 'company-link-v2' })
    await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload))
    expect(state.updateCompanyLinkForPrincipal).toHaveBeenCalledTimes(1)
    expect(state.companyCreate).not.toHaveBeenCalled()
  })

  it('creates a company only from supplied facts and keeps its agent provenance outside notes', async () => {
    const evidence = { source_ref: 'web_source:company', quote_or_reason: 'Company legal name, URL and UID.' }
    await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, company_record: { name: 'TEST 1.78 Company', website: 'https://test.example', uid: 'ATU123' },
      field_provenance: { company_record: evidence },
    }))
    expect(state.companyCreate).toHaveBeenCalledWith(expect.objectContaining({
      name: 'TEST 1.78 Company', website: 'https://test.example', vat_id: 'ATU123',
      metadata: expect.objectContaining({ source: 'canonical-agent', run_id: 'run-1', step_id: 'step-1', source_ref: evidence.source_ref }),
    }), expect.objectContaining({ principalUserId: USER_ID }))
    expect(state.patch).not.toHaveBeenCalled()
  })

  it('refuses a conflicting recorded company UID before changing any contact', async () => {
    state.companyList.mockResolvedValue([{id:COMPANY_ID,name:'TEST 1.78 Company',metadata:{vat_id:'ATU111'}}])
    const result=await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update',{
      contact_id:CONTACT_ID,company_record:{name:'TEST 1.78 Company',uid:'ATU222'},
    }))
    expect(result).toContain('UID conflicts')
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.companyCreate).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('denies ambiguous company matches before creating or changing anything', async () => {
    const evidence = { source_ref: 'web_source:company', quote_or_reason: 'Explicit employer.' }
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST 1.78 Company' },
      { id: 'another-company', name: 'TEST 1.78 Company' }])
    const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'TEST', last_name: '1.78', company_record: { name: 'TEST 1.78 Company' },
      field_provenance: { company_record: evidence },
    }))
    expect(result).toContain('multiple existing companies')
    expect(state.create).not.toHaveBeenCalled()
    expect(state.companyCreate).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('creates a contact through ContactsIdentityService and links the tenant company', async () => {
    const result = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', {
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@example.test',
        phone: '+43 1 234',
        notes: 'Met at the conference.',
        company_id: COMPANY_ID,
        tenant_id: 'forged-tenant',
        principal_id: 'forged-user',
      })
    )

    expect(state.resolveTenantContext).toHaveBeenCalledWith({
      userId: USER_ID,
      requestedTenantId: TENANT_ID,
    })
    expect(state.create).toHaveBeenCalledWith(
      expect.objectContaining({
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@example.test',
        phone: '+43 1 234',
        notes: 'Met at the conference.',
        idempotency_key: expect.any(String),
      }),
      TENANT_ID,
      USER_ID,
      expect.objectContaining({ actorType: 'user', actorId: USER_ID, tenantId: TENANT_ID }),
      undefined, expect.objectContaining({ agentId: AGENT_ID, runId: 'run-1', stepId: 'step-1' })
    )
    expect(state.create.mock.calls[0]?.[0]).not.toHaveProperty('company_id')
    expect(state.create.mock.calls[0]?.[0]).not.toHaveProperty('tenant_id')
    expect(state.create.mock.calls[0]?.[0]).not.toHaveProperty('principal_id')
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        principalId: USER_ID,
        tenantRole: 'user',
      }),
      CONTACT_ID,
      { company_id: COMPANY_ID, is_primary: true },
      { preserveOtherPrimary: true }
    )
    expect(JSON.parse(result as string)).toMatchObject({
      status: 'created',
      contact_id: CONTACT_ID,
      record_ref: `contact:${CONTACT_ID}`,
      company_link: { id: COMPANY_LINK_ID, company_id: COMPANY_ID },
      state_after: { company_link: { id: COMPANY_LINK_ID, company_id: COMPANY_ID } },
    })
  })

  it.each(['create', 'update'] as const)('carries actual %s identity state without using the operation as lifecycle', async operation => {
    const persisted = { id: CONTACT_ID, record_version: 8, first_name: 'Ada', last_name: 'Lovelace',
      notes: 'Recorded note', formality: 'Sie', channels: [{ id: COMPANY_LINK_ID, value: 'recorded@example.test' }],
      lifecycle: { state: 'active', deleted_at: null }, updated_at: '2026-11-06T21:00:00Z' }
    state.create.mockResolvedValueOnce({ state: 'applied', contact: persisted })
    state.patch.mockResolvedValueOnce({ state: 'applied', contact: persisted })
    const payload = operation === 'create' ? { first_name: 'Ada', last_name: 'Lovelace' }
      : { contact_id: CONTACT_ID, record_version: 7, notes: 'Recorded note' }
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context(`crm_contact_${operation}`, payload)))!)
    expect(result.status).toBe(operation === 'create' ? 'created' : 'updated')
    expect(result.state_after).toEqual({ contact: persisted })
    expect(result.state_after.contact.lifecycle.state).toBe('active')
    expect(state.contactDetail).not.toHaveBeenCalled()
  })

  it('leaves state explicitly unknown if the mutation returned only its identity', async () => {
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, record_version: 7, notes: 'Recorded note',
    })))!)
    expect(result.status).toBe('updated')
    expect(result.state_after).toBeNull()
  })

  it('updates the contact identity fields and can add a company without a second contact write', async () => {
    const result = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_update', {
        contact_id: CONTACT_ID,
        record_version: 7,
        email: 'ada+work@example.test',
        phone: null,
        notes: 'Now at the London office.',
        company_id: COMPANY_ID,
      })
    )

    expect(state.patch).toHaveBeenCalledWith(
      CONTACT_ID,
      expect.objectContaining({
        expected_version: 7,
        changes: {
          email: 'ada+work@example.test',
          phone: null,
          notes: 'Now at the London office.',
        },
        idempotency_key: expect.any(String),
      }),
      TENANT_ID,
      USER_ID,
      expect.objectContaining({ actorType: 'user', actorId: USER_ID }),
      { replacementFields: [] }
    )
    expect(state.create).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, principalId: USER_ID }),
      CONTACT_ID,
      { company_id: COMPANY_ID, is_primary: true },
      { preserveOtherPrimary: true }
    )
    expect(JSON.parse(result as string)).toMatchObject({
      status: 'updated',
      contact_id: CONTACT_ID,
      record_ref: `contact:${CONTACT_ID}`,
    })
  })

  it('does not send omitted notes to the identity patch, preserving the existing note', async () => {
    await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_update', {
        contact_id: CONTACT_ID,
        record_version: 7,
        email: 'ada+work@example.test',
      })
    )

    expect(state.patch).toHaveBeenCalledWith(
      CONTACT_ID,
      expect.objectContaining({
        changes: { email: 'ada+work@example.test' },
      }),
      TENANT_ID,
      USER_ID,
      expect.anything(),
      { replacementFields: [] }
    )
    expect(state.patch.mock.calls[0]?.[1].changes).not.toHaveProperty('notes')
  })

  it('allows a company-only update through the relation writer', async () => {
    const result = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_update', {
        contact_id: CONTACT_ID,
        record_version: 7,
        company_id: COMPANY_ID,
      })
    )

    expect(state.patch).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledTimes(1)
    expect(JSON.parse(result as string)).toMatchObject({
      status: 'updated',
      contact_id: CONTACT_ID,
    })
  })

  it('passes no replacement authority for the observed missing-only composite phone attempt and returns a clear refusal', async () => {
    state.patch.mockRejectedValueOnce(new OperationError(
      'Replacing filled contact field phone requires explicit replacement intent in the current user request.',
      'CONTACT_REPLACEMENT_INTENT_REQUIRED', 403
    ))
    const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, record_version: 7,
      phone: '+43 664 555 01 86 (Mobil); 02253/55 501/12 DW (Büro)',
      company_id: COMPANY_ID,
    }, { runtime: currentRuntime }))
    expect(state.patch.mock.calls[0]?.[5]).toEqual({ replacementFields: [] })
    expect(JSON.parse(result!)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('binds a literal current-user replacement instruction to only its supplied field and exact contact/version', async () => {
    const quote = 'Replace Ada’s primary phone with +43 2.'
    const source = currentUserDb(`Please do this: ${quote} New note`)
    const ctx = context('crm_contact_update', {
      contact_id: CONTACT_ID, record_version: 7, phone: '+43 2', notes: 'New note',
      replacement_intent: [{ field: 'phone', user_quote: quote }],
    }, { runtime: currentRuntime })
    expect(exposedToolSchemas.crm_contact_update.safeParse(ctx.parsed.data).success).toBe(true)
    ctx.db = source.db
    await executeCanonicalAgentCrmContactWriteTool(ctx)
    expect(state.patch).toHaveBeenCalledWith(CONTACT_ID,
      expect.objectContaining({ expected_version: 7, changes: { phone: '+43 2', notes: 'New note' } }),
      TENANT_ID, USER_ID, expect.anything(), { replacementFields: ['phone'] })
    const query = source.queries[0]!
    for (const predicate of [
      '"turn"."tenant_id"', '"thread"."tenant_id"', '"turn"."requested_by_user_id"',
      '"turn"."user_message_id"', '"turn"."active_run_id"', '"turn"."agent_session_id"',
      '"turn"."status"', '"turn"."cancel_requested_at" is null', '"message"."role"',
      '"message"."superseded_by_message_id" is null', '"message"."thread_id"',
    ]) expect(query.sql).toContain(predicate)
    expect(query.parameters).toEqual([
      'turn-current', TENANT_ID, TENANT_ID, 'tenant', USER_ID, 'thread-current', 'thread-current',
      'message-current', USER_ID, 'session-1', 'run-1', 'running', 'user',
    ])
  })

  it.each([
    ['prior-turn instruction', 'Fill only missing fields from mail.', 'Replace the phone.'],
    ['model-only assertion', 'Fill only missing fields from mail.', 'The user authorized replacing the phone.'],
    ['nonliteral paraphrase', 'Change the phone to +43 2.', 'Replace the phone with +43 2.'],
    ['stale, foreign or inactive current-turn binding', null, 'Replace the phone.'],
  ])('denies %s before either writer', async (_name, content, quote) => {
    const source = currentUserDb(content)
    const ctx = context('crm_contact_update', {
      contact_id: CONTACT_ID, record_version: 7, phone: '+43 2', company_id: COMPANY_ID,
      replacement_intent: [{ field: 'phone', user_quote: quote }],
    }, { runtime: currentRuntime })
    ctx.db = source.db
    const result = await executeCanonicalAgentCrmContactWriteTool(ctx)
    expect(JSON.parse(result!)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('denies a quote for an omitted field and a replacement claim without trusted current-turn identity', async () => {
    const payload = { contact_id: CONTACT_ID, record_version: 7, phone: '+43 2',
      replacement_intent: [{ field: 'email', user_quote: 'Replace the email.' }] }
    const ctx = context('crm_contact_update', payload, { runtime: currentRuntime })
    ctx.db = currentUserDb('Replace the email.').db
    for (const candidate of [ctx, context('crm_contact_update', payload)]) {
      const result = await executeCanonicalAgentCrmContactWriteTool(candidate)
      expect(JSON.parse(result!)).toMatchObject({ error_code: 'POLICY_DENIED' })
    }
    expect(state.patch).not.toHaveBeenCalled()
  })

  it('rejects a free authorization boolean, replacement company scope, and unsupported role instead of silently changing them', () => {
    const base = { contact_id: CONTACT_ID, record_version: 7, phone: '+43 2' }
    for (const extra of [
      { replacement_authorized: true }, { role: 'New role' },
      { replacement_intent: [{ field: 'company_id', user_quote: 'Replace the company.' }] },
    ]) expect(exposedToolSchemas.crm_contact_update.safeParse({ ...base, ...extra }).success).toBe(false)
  })

  it('denies missing principal, missing step, viewer role, and foreign active tenant before writes', async () => {
    const payload = { first_name: 'Ada', last_name: 'Lovelace' }
    const noUser = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', payload, { userId: null })
    )
    const noStep = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', payload, {
        runtime: { sessionId: 'session-1', runId: 'run-1' },
      })
    )
    state.resolveTenantContext.mockResolvedValueOnce({ tenantId: TENANT_ID, tenantRole: 'viewer' })
    const viewer = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', payload)
    )
    state.resolveTenantContext.mockResolvedValueOnce({
      tenantId: '77777777-7777-4777-8777-777777777777',
      tenantRole: 'admin',
    })
    const foreign = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', payload)
    )

    for (const result of [noUser, viewer, foreign]) {
      expect(JSON.parse(result as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    }
    expect(JSON.parse(noStep as string)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
    })
    expect(state.create).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('fails closed when membership cannot be verified', async () => {
    state.resolveTenantContext.mockRejectedValueOnce(new state.MockTenantAccessError('denied'))
    const denied = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', { first_name: 'Ada', last_name: 'Lovelace' })
    )
    state.resolveTenantContext.mockRejectedValueOnce(new Error('database unavailable'))
    const unavailable = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', { first_name: 'Ada', last_name: 'Lovelace' })
    )

    expect(JSON.parse(denied as string)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(JSON.parse(unavailable as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      detected: { authority_check: 'tenant_membership_unavailable' },
    })
    expect(state.create).not.toHaveBeenCalled()
  })

  it('does not call the company writer when the identity mutation failed', async () => {
    state.create.mockRejectedValueOnce(new Error('Identity service unavailable.'))
    const result = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', {
        first_name: 'Ada',
        last_name: 'Lovelace',
        company_id: COMPANY_ID,
      })
    )

    expect(JSON.parse(result as string)).toMatchObject({ error_code: 'EXECUTION_ERROR' })
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('reports the partial contact write if company linking fails instead of claiming full success', async () => {
    state.ensureCompanyForPrincipal.mockRejectedValueOnce(
      Object.assign(new Error('Company not found.'), { code: 'not_found' })
    )
    const result = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', {
        first_name: 'Ada',
        last_name: 'Lovelace',
        company_id: COMPANY_ID,
      })
    )

    expect(JSON.parse(result as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      detected: {
        outcome: 'contact_saved_company_link_failed',
        contact_ref: `contact:${CONTACT_ID}`,
        committed_fields: { first_name: 'Ada', last_name: 'Lovelace' },
        company_id: COMPANY_ID,
        failure_code: 'not_found',
      },
    })
    expect(JSON.parse(result as string).message).toContain('do not create a second contact')
  })

  it('reports only applied identity and the successful address subset on partial address failure', async () => {
    const first = { value_raw: 'TEST address 1' }
    const second = { value_raw: 'TEST address 2' }
    state.channelRead.mockResolvedValueOnce({ record_version: 1, channels: [], postal_addresses: [] })
      .mockResolvedValueOnce({ record_version: 2, channels: [], postal_addresses: [] })
    state.addAddress.mockResolvedValueOnce({ state: 'added', record_version: 2 })
      .mockRejectedValueOnce(new Error('second address refused'))
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'TEST', last_name: '1.78', postal_addresses: [first, second], company_id: COMPANY_ID,
    })))!)
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(result.detected).toMatchObject({ outcome: 'contact_partially_saved_address_write_failed',
      contact_ref: `contact:${CONTACT_ID}`, committed_fields: {
        first_name: 'TEST', last_name: '1.78', postal_addresses: [first],
      } })
    expect(result.detected.committed_fields).not.toHaveProperty('company_id')
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('reports the confirmed employer link but not an unapplied role when role update fails', async () => {
    state.ensureCompanyForPrincipal.mockResolvedValueOnce({ id: COMPANY_LINK_ID, company_id: COMPANY_ID,
      role: 'Existing role', version: 'link-v1' })
    state.updateCompanyLinkForPrincipal.mockRejectedValueOnce(new Error('role update refused'))
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, company_id: COMPANY_ID, role_title: 'Requested role',
    })))!)
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(result.detected).toMatchObject({ outcome: 'contact_saved_company_link_failed',
      contact_ref: `contact:${CONTACT_ID}`, committed_fields: { company_id: COMPANY_ID } })
    expect(result.detected.committed_fields).not.toHaveProperty('role_title')
  })

  it('retains applied fields in an error receipt when final relation readback fails', async () => {
    state.companyList.mockResolvedValue([{ id: COMPANY_ID, name: 'TEST 1.78 Company' }])
    state.getDetails.mockRejectedValueOnce(new Error('readback unavailable'))
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, record_version: 7, first_name: 'TEST',
      company_record: { name: 'TEST 1.78 Company' },
    })))!)
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(result.detected).toMatchObject({ outcome: 'contact_saved_readback_unavailable',
      contact_ref: `contact:${CONTACT_ID}`, committed_fields: { first_name: 'TEST', company_id: COMPANY_ID },
      unrecorded_additional_commits: true })
    expect(result.detected.committed_fields).not.toHaveProperty('company_record')
  })

  it('does not claim creation unless the identity service confirms a persisted contact', async () => {
    state.create.mockResolvedValueOnce({ state: 'failed', contact: null })
    const result = await executeCanonicalAgentCrmContactWriteTool(
      context('crm_contact_create', { first_name: 'Ada', last_name: 'Lovelace' })
    )

    expect(JSON.parse(result as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'The contact service did not confirm an applied contact mutation.',
    })
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('deduplicates a retry of one exact step but not a separate user turn', () => {
    const payload = { first_name: 'Ada', last_name: 'Lovelace', company_id: COMPANY_ID }
    const first = input('crm_contact_create')
    const retry = input('crm_contact_create', { runtime: { ...first.runtime! } })
    const separateTurn = input('crm_contact_create', {
      runtime: { ...first.runtime!, runId: 'run-2' },
    })
    expect(canonicalCrmContactWriteIdempotencyKey(first, 'create', payload)).toBe(
      canonicalCrmContactWriteIdempotencyKey(retry, 'create', payload)
    )
    expect(canonicalCrmContactWriteIdempotencyKey(first, 'create', payload)).not.toBe(
      canonicalCrmContactWriteIdempotencyKey(separateTurn, 'create', payload)
    )
    expect(
      canonicalCrmContactWriteIdempotencyKey(
        input('crm_contact_create', { runtime: { sessionId: 'session-1', runId: 'run-1' } }),
        'create',
        payload
      )
    ).toBeNull()
  })

  it('reuses the identity receipt request id on an exact step retry', async () => {
    const payload = {
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.test',
      company_id: COMPANY_ID,
    }
    const retryContext = context('crm_contact_create', payload)
    await executeCanonicalAgentCrmContactWriteTool(retryContext)
    await executeCanonicalAgentCrmContactWriteTool(retryContext)

    expect(state.create).toHaveBeenCalledTimes(2)
    expect(state.create.mock.calls[1]?.[0].idempotency_key).toBe(
      state.create.mock.calls[0]?.[0].idempotency_key
    )
    expect(state.create.mock.calls[1]?.[0].request_id).toBe(
      state.create.mock.calls[0]?.[0].request_id
    )
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledTimes(2)
  })
})


describe('mail-backed contact enrichment chat boundary', () => {
  const selections = [{ field: 'phone', value: '+43 1 234',
    sourceMailId: COMPANY_ID, excerpt: 'Phone +43 1 234', proof: 'Person signature', kind: 'person_signature' }]
  beforeEach(() => {
    state.enrichContact.mockReset()
    state.resolveTenantContext.mockReset().mockResolvedValue({ tenantId: TENANT_ID, tenantRole: 'user' })
  })

  it('exposes one evidence-only chat mutation with strict server-owned authority', () => {
    const schema = exposedToolSchemas.crm_contact_enrich_from_mail
    const payload = {contact_id: CONTACT_ID, selections}
    expect(schema.safeParse(payload).success).toBe(true)
    expect(schema.safeParse({...payload, tenant_id: TENANT_ID}).success).toBe(false)
    expect(schema.safeParse({...payload, selections: [{...selections[0], sourceHash: 'a'.repeat(64)}]}).success).toBe(false)
    const entry = getCanonicalAgentToolRegistryEntry('crm_contact_enrich_from_mail')
    expect(entry.scopes).toEqual(['chat'])
    expect(entry.metadata.side_effects).toBe(true)
    expect(entry.metadata.concurrency_class).toBe('mutation')
  })

  it('calls the canonical writer once with server authority and preserves all partial results', async () => {
    const result = { contactId: CONTACT_ID,
      filled: [{field: 'phone', value: '+43 1 234', auditLogId: COMPANY_LINK_ID}],
      skipped: [{field: 'role', reason: 'already_filled'}, {field: 'formality', reason: 'source_direction_or_contact_mismatch'}],
      examinedMailIds: [COMPANY_ID] }
    state.enrichContact.mockResolvedValue(result)
    const output = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_enrich_from_mail', {
      contact_id: CONTACT_ID, selections,
      tenant_id: 'forged-tenant', principalUserId: 'forged-user',
    }))
    expect(JSON.parse(output!)).toEqual({status: 'completed', ...result})
    expect(state.enrichContact).toHaveBeenCalledTimes(1)
    expect(state.enrichContact).toHaveBeenCalledWith({ tenantId: TENANT_ID, contactId: CONTACT_ID, selections,
      formalityCursor: undefined, evidenceContext: {threadId: 'chat-thread-1', runId: 'run-1', references: expect.any(Map)},
      actorContext: expect.objectContaining({ tenantId: TENANT_ID, actorId: USER_ID, actorType: 'user', principalUserId: USER_ID }) })
  })

  it.each([
    ['missing actor', {userId: null}, {tenantId: TENANT_ID, tenantRole: 'user'}],
    ['read-only role', {}, {tenantId: TENANT_ID, tenantRole: 'viewer'}],
    ['foreign tenant', {}, {tenantId: COMPANY_ID, tenantRole: 'admin'}],
  ])('denies %s before invoking the writer', async (_label, overrides, access) => {
    state.resolveTenantContext.mockResolvedValue(access)
    const output = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_enrich_from_mail',
      { contact_id: CONTACT_ID, selections }, overrides))
    expect(output).toContain('POLICY_DENIED')
    expect(state.enrichContact).not.toHaveBeenCalled()
  })

  it('starts model-owned formality discovery and returns pending evidence with the existing runtime registry', async () => {
    const result = {contactId: CONTACT_ID, filled: [], skipped: [], examinedMailIds: [COMPANY_ID],
      formalityEvidence: {status: 'formality selection pending', sources: [{evidenceRef: 'server-ref'}]}}
    state.enrichContact.mockResolvedValue(result)
    expect(exposedToolSchemas.crm_contact_enrich_from_mail.safeParse({contact_id: CONTACT_ID, selections: []}).success).toBe(true)
    const request = context('crm_contact_enrich_from_mail', {contact_id: CONTACT_ID, selections: []})
    const output = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(request))!)
    expect(output.status).toBe('formality_selection_pending')
    expect(request.input.referenceStore?.principalMailRead).toEqual({authUserId: USER_ID})
    expect(state.enrichContact.mock.calls[0]![0].evidenceContext.references).toBe(request.input.referenceStore?.contactMailEvidence)
  })

  it('preserves legacy explicit selection calls without trusted chat context', async () => {
    const result = {contactId: CONTACT_ID, filled: [{field: 'role', value: 'Literal role'}], skipped: [], examinedMailIds: [COMPANY_ID],
      formalityEvidence: {status: 'unavailable', sources: [], limitations: ['Trusted chat context unavailable']}}
    state.enrichContact.mockResolvedValue(result)
    const request = context('crm_contact_enrich_from_mail', {contact_id: CONTACT_ID, selections},
      {runtime: {sessionId: 'session-1', runId: 'run-1', stepId: 'step-1'}})
    const output = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(request))!)
    expect(output.filled).toEqual(result.filled)
    expect(output.formalityEvidence.status).toBe('unavailable')
    expect(state.enrichContact.mock.calls[0]![0].evidenceContext).toBeUndefined()
  })

  it('keeps bounded head/tail evidence references and continuation in the canonical tool result budget', async () => {
    const sources = Array.from({length: 3}, (_, i) => ({sourceMailId: COMPANY_ID,
      evidenceRef: 'email_message:' + COMPANY_ID + '#' + i + ':' + 'a'.repeat(64),
      mailDate: '2026-10-18T00:00:00.000Z', recipientAddresses: ['kurt@example.invalid', 'rainer@example.invalid'],
      excerpt: '😀'.repeat(1000), closingExcerpt: '😀'.repeat(600), excerptIsBounded: true,
      completeBodyRef: 'email_message:' + COMPANY_ID, hasMoreBody: true, omittedBodyCharacters: 2000}))
    const result = {contactId: CONTACT_ID, filled: [], skipped: [], examinedMailIds: [COMPANY_ID],
      formalityEvidence: {status: 'formality selection pending', sources, hasMore: true,
        nextCursor: 'contact_sent_page:issued', limitations: ['Opening and closing excerpts are bounded. Full current mail remains reachable through completeBodyRef and existing detail continuation.']}}
    state.enrichContact.mockResolvedValue(result)
    const raw = (await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_enrich_from_mail',
      {contact_id: CONTACT_ID, selections: []})))!
    const packed = enforceRegisteredCanonicalAgentToolResultBudget('crm_contact_enrich_from_mail', raw)
    expect(packed).toBe(raw)
    expect(JSON.parse(packed).formalityEvidence).toEqual(result.formalityEvidence)
  })

  it('requires durable runtime identity before calling the writer', async () => {
    const output = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_enrich_from_mail',
      {contact_id: CONTACT_ID, selections}, {runtime: undefined}))
    expect(output).toContain('SCHEMA_VALIDATION_FAILED')
    expect(state.enrichContact).not.toHaveBeenCalled()
  })
})


describe('mail-backed enrichment principal-mail output guard', () => {
  function mailInput(check: () => Promise<string | null>, userId: string | null = USER_ID) {
    return input('crm_contact_enrich_from_mail', {
      userId,
      referenceStore: {principalMailRead: {authUserId: USER_ID}} as CanonicalAgentExecutorInput['referenceStore'],
      runtime: {sessionId: 'session-1', runId: 'run-1', stepId: 'step-1', mailAccessCheck: check},
    })
  }

  it('checks privacy before first own-Sent evidence discovery, without requiring an earlier mail read', async () => {
    const check = vi.fn(async () => 'Foreign-member content blocks this mail read.')
    const request = mailInput(check)
    request.referenceStore = undefined
    expect(await principalMailRefusal(request)).toContain('POLICY_DENIED')
    expect(check).toHaveBeenCalledOnce()
  })

  it('allows the same requesting principal after reading their own mail', async () => {
    const check = vi.fn(async () => null)
    expect(await principalMailRefusal(mailInput(check))).toBeNull()
    expect(check).toHaveBeenCalledTimes(1)
  })

  it('refuses output when the current run loses mail access after foreign content', async () => {
    const request = mailInput(async () => 'Mail access paused: this run read content from other members.')
    const denied = await principalMailRefusal(request)
    expect(JSON.parse(denied!)).toMatchObject({error_code: 'POLICY_DENIED', detected: {
      tool_name: 'crm_contact_enrich_from_mail', reason: 'principal_mail_access_refused',
    }})
    expect(request.referenceStore?.principalMailRefusal).toContain('other members')
  })

  it('refuses another principal and fails closed if the current access check fails', async () => {
    expect(await principalMailRefusal(mailInput(async () => null, COMPANY_ID))).toContain('POLICY_DENIED')
    expect(await principalMailRefusal(mailInput(async () => { throw new Error('unavailable') }))).toContain('POLICY_DENIED')
  })
})


describe('contact company relation-only updates', () => {
  const principal = { tenantId: TENANT_ID, principalId: USER_ID, tenantRole: 'user',
    actorContext: expect.objectContaining({ actorId: USER_ID, tenantId: TENANT_ID }) }
  const link = { id: COMPANY_LINK_ID, company_id: COMPANY_ID, contact_id: CONTACT_ID,
    role: 'Chair', department: 'Committee', is_primary: false, is_current: true, version: '20261018060000000000' }
  beforeEach(() => {
    state.create.mockClear(); state.patch.mockClear()
    state.resolveTenantContext.mockReset().mockResolvedValue({ tenantId: TENANT_ID, tenantRole: 'user' })
    state.ensureCompanyForPrincipal.mockReset().mockResolvedValue(link)
    state.updateCompanyLinkForPrincipal.mockReset().mockResolvedValue({ ...link, is_primary: true })
    state.endCompanyLinkForPrincipal.mockReset().mockResolvedValue({ ...link, is_current: false, ended_at: '2026-10-18' })
  })
  it('adds the requested per-company role without touching identity, notes or other links', async () => {
    const payload = { contact_id: CONTACT_ID, company_link: { action: 'link', company_id: COMPANY_ID,
      role_title: 'Chair', department: 'Committee', is_primary: false } }
    expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(true)
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload)))!)
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(principal, CONTACT_ID,
      { company_id: COMPANY_ID, role: 'Chair', department: 'Committee', is_primary: false }, { preserveOtherPrimary: true })
    expect(result.company_link).toEqual(link)
    expect(result.state_after).toEqual({ company_link: link })
    expect(state.updateCompanyLinkForPrincipal).not.toHaveBeenCalled()
    expect(state.create).not.toHaveBeenCalled(); expect(state.patch).not.toHaveBeenCalled()
  })
  it('preserves known role and department values on a later evidence finding', async () => {
    state.ensureCompanyForPrincipal.mockResolvedValue({ ...link, role: 'Former role', department: 'Former department', is_primary: true })
    await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', { contact_id: CONTACT_ID,
      company_link: { action: 'link', company_id: COMPANY_ID, role_title: 'Chair', department: 'Committee', is_primary: true } }))
    expect(state.updateCompanyLinkForPrincipal).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(principal, CONTACT_ID,
      { company_id: COMPANY_ID, role: 'Chair', department: 'Committee', is_primary: true }, { preserveOtherPrimary: true })
    expect(state.patch).not.toHaveBeenCalled()
  })
  it('switches only the selected link primary through the canonical versioned updater', async () => {
    const payload = { contact_id: CONTACT_ID, company_link: { action: 'switch_primary',
      company_link_id: COMPANY_LINK_ID, expected_version: link.version } }
    expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(true)
    await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload))
    expect(state.updateCompanyLinkForPrincipal).toHaveBeenCalledWith(principal, CONTACT_ID, COMPANY_LINK_ID,
      { is_primary: true, expected_version: link.version })
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled(); expect(state.patch).not.toHaveBeenCalled()
  })
  it('ends only the selected link via canonical history handling and exposes the actual result', async () => {
    const payload = { contact_id: CONTACT_ID, company_link: { action: 'end',
      company_link_id: COMPANY_LINK_ID, ended_at: '2026-10-18', expected_version: link.version } }
    expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(true)
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload)))!)
    expect(state.endCompanyLinkForPrincipal).toHaveBeenCalledWith(principal, CONTACT_ID, { linkId: COMPANY_LINK_ID },
      { ended_at: '2026-10-18', expected_version: link.version })
    expect(result.company_link.is_current).toBe(false)
    expect(state.patch).not.toHaveBeenCalled(); expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })
  it.each(['notes', 'first_name', 'company_id', 'record_version', 'replacement_intent'])(
    'rejects mixed %s before any effect, including direct executor invocation', async field => {
      const payload = { contact_id: CONTACT_ID, company_link: { action: 'link', company_id: COMPANY_ID },
        [field]: field === 'record_version' ? 1 : field === 'replacement_intent' ? [] : 'Not authorized here' }
      expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(false)
      const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload))
      expect(result).toContain('relation-only')
      expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled(); expect(state.patch).not.toHaveBeenCalled()
      expect(state.updateCompanyLinkForPrincipal).not.toHaveBeenCalled(); expect(state.endCompanyLinkForPrincipal).not.toHaveBeenCalled()
    })
  it.each([null, { tenantId: TENANT_ID, tenantRole: 'viewer' }, { tenantId: 'foreign', tenantRole: 'user' }])(
    'denies missing/foreign/read-only principal before any relation write', async access => {
      state.resolveTenantContext.mockResolvedValue(access)
      const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', { contact_id: CONTACT_ID,
        company_link: { action: 'end', company_link_id: COMPANY_LINK_ID } }, access === null ? { userId: null } : {}))
      expect(result).toContain('POLICY_DENIED'); expect(state.endCompanyLinkForPrincipal).not.toHaveBeenCalled()
    })
  it('reports canonical stale/denied failures without falling back to notes or another write', async () => {
    state.updateCompanyLinkForPrincipal.mockRejectedValue(Object.assign(new Error('changed'), { code: 'stale' }))
    const result = await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', { contact_id: CONTACT_ID,
      company_link: { action: 'switch_primary', company_link_id: COMPANY_LINK_ID, expected_version: 'older' } }))
    expect(result).toContain('stale'); expect(result).not.toContain('"status":"updated"')
    expect(state.patch).not.toHaveBeenCalled(); expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })
  it('rejects unknown relation fields and invalid end dates, keeping existing identity updates compatible', () => {
    for (const company_link of [ { action: 'end', company_link_id: COMPANY_LINK_ID, ended_at: '2026-02-30' },
      { action: 'link', company_id: COMPANY_ID, notes: 'Not allowed' },
      { action: 'switch_primary', company_id: COMPANY_ID } ]) {
      expect(exposedToolSchemas.crm_contact_update.safeParse({ contact_id: CONTACT_ID, company_link }).success).toBe(false)
    }
    expect(exposedToolSchemas.crm_contact_update.safeParse({contact_id: CONTACT_ID, notes: 'Requested note', record_version: 1}).success).toBe(true)
  })
  it('exposes action-specific relation fields through the actual provider schema and existing Chat write route', () => {
    const entry = getCanonicalAgentToolRegistryEntry('crm_contact_update')
    const provider = compileProviderSafeJsonSchema(exposedToolSchemas.crm_contact_update)
    const relation = (provider.properties as Record<string, any>).company_link
    expect(entry.scopes).toEqual(['chat'])
    expect(entry.metadata).toMatchObject({ idempotent: true, side_effects: true })
    expect(entry.description).toContain('at most one chosen primary')
    expect(JSON.stringify(relation)).toContain('company_link_id')
    expect(JSON.stringify(relation)).toContain('role_title')
    expect(JSON.stringify(relation)).toContain('department')
    expect(JSON.stringify(relation)).toContain('switch_primary')
    expect(JSON.stringify(relation)).toContain('ended_at')
    expect((provider.required as string[])).not.toContain('record_version')
    expect((provider.required as string[])).toContain('contact_id')
  })
  it('binds relation action/selectors into the existing exact-step idempotency key', () => {
    const base = { contact_id: CONTACT_ID, company_link: { action: 'switch_primary', company_link_id: COMPANY_LINK_ID } }
    const first = canonicalCrmContactWriteIdempotencyKey(input('crm_contact_update'), 'update', base)
    expect(first).toBe(canonicalCrmContactWriteIdempotencyKey(input('crm_contact_update'), 'update', base))
    expect(first).not.toBe(canonicalCrmContactWriteIdempotencyKey(input('crm_contact_update'), 'update',
      {...base, company_link: {...base.company_link, action:'end'}}))
  })
})

describe('contact chat lifecycle, exact-email reuse and additive channels', () => {
  beforeEach(resetContactWrites)

  it('reuses one exact primary or secondary email match without any identity, note or company write', async () => {
    state.contactService.findByEmails.mockResolvedValue([{ id: CONTACT_ID, notes: 'Existing notes' }])
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'Ada', last_name: 'Lovelace', email: 'ADA@example.test', notes: 'Do not overwrite', company_id: COMPANY_ID,
    })))!)
    expect(state.contactService.findByEmails).toHaveBeenCalledWith(TENANT_ID, ['ADA@example.test'])
    expect(state.contactDetail).toHaveBeenCalledWith({ tenantId: TENANT_ID, contactId: CONTACT_ID })
    expect(result).toEqual({ status: 'existing_contact', contact_id: CONTACT_ID, record_ref: `contact:${CONTACT_ID}` })
    expect(state.create).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('Existing notes')
  })

  it('returns every visible exact-email ambiguity candidate and never creates another duplicate', async () => {
    const ids = [CONTACT_ID, COMPANY_ID, COMPANY_LINK_ID]
    state.contactService.findByEmails.mockResolvedValue(ids.map(id => ({ id })))
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.test',
    })))!)
    expect(result.error_code).toBe('AMBIGUOUS_MATCH')
    expect(result.detected.matched_contact_count).toBe(3)
    expect(result.detected.contacts.map((candidate: any) => candidate.contact_id)).toEqual(ids)
    expect(state.create).not.toHaveBeenCalled()
  })

  it('does not reveal or reuse an AI-ineligible email match', async () => {
    state.contactService.findByEmails.mockResolvedValue([{ id: COMPANY_ID }, { id: CONTACT_ID }])
    state.contactDetail.mockResolvedValueOnce({ status: 'not_found' }).mockResolvedValueOnce({ status: 'success' })
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.test',
    })))!)
    expect(result.status).toBe('existing_contact')
    expect(result.contact_id).toBe(CONTACT_ID)
    expect(JSON.stringify(result)).not.toContain(COMPANY_ID)
    expect(state.create).not.toHaveBeenCalled()
  })

  it('fails closed if the exact-email or AI visibility lookup fails', async () => {
    state.contactService.findByEmails.mockRejectedValueOnce(new Error('unavailable'))
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.test',
    })))!)
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(state.create).not.toHaveBeenCalled()
  })

  it('trashes only through the existing lifecycle with exact actor/version and unchanged restore deadline', async () => {
    const quote = 'Trash Ada’s duplicate contact.'
    const source = currentUserDb(quote)
    const ctx = context('crm_contact_trash', { contact_id: CONTACT_ID, record_version: 7, user_quote: quote }, { runtime: currentRuntime })
    ctx.db = source.db
    const first = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)
    const replay = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)
    expect(state.softDelete).toHaveBeenCalledWith(TENANT_ID, CONTACT_ID, expect.objectContaining({
      actorId: USER_ID, tenantId: TENANT_ID, actorType: 'user', source: 'canonical-agent',
    }), 7)
    expect(first).toMatchObject({ status: 'trashed', contact_id: CONTACT_ID,
      record_version: 8, restore_until: '2026-11-17T09:20:00.000Z' })
    expect(replay.restore_until).toBe(first.restore_until)
    expect(state.create).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
    expect(source.queries[0]!.parameters).toEqual([
      'turn-current', TENANT_ID, TENANT_ID, 'tenant', USER_ID, 'thread-current', 'thread-current',
      'message-current', USER_ID, 'session-1', 'run-1', 'running', 'user',
    ])
  })

  it.each(['crm_contact_trash', 'crm_contact_merge'])(
    'denies %s without matching current-user explicit-intent evidence before service effects', async toolName => {
      const payload = toolName === 'crm_contact_trash'
        ? { contact_id: CONTACT_ID, record_version: 7, user_quote: 'Trash this contact.' }
        : { action: 'confirm', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
            preview_token: 'signed-preview', field_choices: {}, user_quote: 'Merge these contacts.' }
      for (const content of ['Fill missing fields from mail.', null]) {
        const ctx = context(toolName, payload, { runtime: currentRuntime })
        ctx.db = currentUserDb(content).db
        expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!).error_code).toBe('POLICY_DENIED')
      }
      const unbound = context(toolName, payload)
      expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(unbound))!).error_code).toBe('POLICY_DENIED')
      expect(state.softDelete).not.toHaveBeenCalled()
      expect(state.confirmForPrincipal).not.toHaveBeenCalled()
      expect(state.contactDetail).not.toHaveBeenCalled()
    }
  )

  it.each(['crm_contact_trash', 'crm_contact_merge'])(
    'denies %s for missing user, viewer, or a foreign tenant before contact reads', async toolName => {
      const payload = toolName === 'crm_contact_trash'
        ? { contact_id: CONTACT_ID, record_version: 7, user_quote: 'Trash it.' }
        : { action: 'preview', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID] }
      const contexts = [context(toolName, payload, { userId: null }), context(toolName, payload), context(toolName, payload)]
      state.resolveTenantContext.mockResolvedValueOnce({ tenantId: TENANT_ID, tenantRole: 'viewer' })
        .mockResolvedValueOnce({ tenantId: COMPANY_ID, tenantRole: 'user' })
      for (const ctx of contexts) expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!).error_code).toBe('POLICY_DENIED')
      expect(state.contactDetail).not.toHaveBeenCalled()
      expect(state.softDelete).not.toHaveBeenCalled()
      expect(state.previewForPrincipal).not.toHaveBeenCalled()
    }
  )

  it('returns a complete canonical merge conflict preview without mutation or private UI provenance', async () => {
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_merge', {
      action: 'preview', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
    })))!)
    expect(result).toEqual({ status: 'preview', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
      versions: { [CONTACT_ID]: 7, [COMPANY_ID]: 2 }, field_conflicts: [{ field: 'contacts.email', values: [
        { contact_id: CONTACT_ID, value: 'ada@example.test' }, { contact_id: COMPANY_ID, value: 'ada.other@example.test' },
      ] }],
      preview_token: 'signed-preview', expires_at: '2026-10-18T09:30:00Z', preserves_all_email_and_phone: true })
    expect(state.previewForPrincipal).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_ID, principalId: USER_ID }), CONTACT_ID, [COMPANY_ID])
    expect(state.confirmForPrincipal).not.toHaveBeenCalled()
    expect(state.softDelete).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('must not escape')
    expect(JSON.stringify(result)).not.toContain('foreign user')
    expect(JSON.stringify(result)).not.toContain('private full row')
  })

  it('confirms the exact signed merge plan through the UI service and binds a retry to one durable operation', async () => {
    const quote = 'Merge these contacts into Ada, preserving Ada’s primary email.'
    const payload = { action: 'confirm', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
      preview_token: 'signed-preview', field_choices: { 'contacts.email': CONTACT_ID }, user_quote: quote }
    const ctx = context('crm_contact_merge', payload, { runtime: currentRuntime })
    const source = currentUserDb(quote, COMPANY_LINK_ID, 'acceptance')
    ctx.db = source.db
    const first = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)
    await executeCanonicalAgentCrmContactWriteTool(ctx)
    const calls = state.confirmForPrincipal.mock.calls
    expect(calls[0]![0]).toMatchObject({ notificationOrigin: 'acceptance' })
    expect(source.queries.find(query => query.sql.includes('from "agent_session_run"'))!.parameters).toEqual([TENANT_ID, currentRuntime.runId])
    expect(calls[0]![1]).toBe(calls[1]![1])
    expect(calls[0]![2]).toEqual([{ target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
      preview_token: 'signed-preview', field_choices: { 'contacts.email': CONTACT_ID } }])
    expect(first.groups[0].state).toBe('applied')
    expect(state.softDelete).not.toHaveBeenCalled()
    expect(state.create).not.toHaveBeenCalled()
  })

  it.each(['crm_contact_trash', 'crm_contact_merge', 'channel_add'])(
    'denies an AI-ineligible or unavailable contact before %s', async operation => {
      state.contactDetail.mockResolvedValue({ status: 'not_found' })
      const quote = 'Trash or merge the selected contact.'
      const payload = operation === 'crm_contact_trash'
        ? { contact_id: CONTACT_ID, record_version: 7, user_quote: quote }
        : operation === 'crm_contact_merge'
          ? { action: 'preview', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID] }
          : { contact_id: CONTACT_ID, record_version: 7, channel_add: { type: 'email', value_raw: 'new@example.test' } }
      const ctx = context(operation === 'channel_add' ? 'crm_contact_update' : operation, payload, { runtime: currentRuntime })
      ctx.db = currentUserDb(quote).db
      expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!).error_code).toBe('POLICY_DENIED')
      expect(state.softDelete).not.toHaveBeenCalled()
      expect(state.previewForPrincipal).not.toHaveBeenCalled()
      expect(state.confirmForPrincipal).not.toHaveBeenCalled()
      expect(state.addChannel).not.toHaveBeenCalled()
    }
  )

  it.each(['email', 'phone'] as const)('adds %s through the canonical channel writer without replacement authority', async type => {
    const channel_add = { type, value_raw: type === 'email' ? 'ada.other@example.test' : '+43 1234', label: 'Work' }
    const payload = { contact_id: CONTACT_ID, record_version: 7, channel_add }
    expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(true)
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload)))!)
    expect(state.addChannel).toHaveBeenCalledWith({ tenantId: TENANT_ID, principalId: USER_ID,
      actor: expect.objectContaining({ actorId: USER_ID, tenantId: TENANT_ID }) }, CONTACT_ID,
      { ...channel_add, primary: false, expected_version: 7 })
    expect(result.status).toBe('updated')
    expect(result.state_after).toEqual({ record_version: 8, channel_id: null })
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('rejects mixed additions, forged primary changes and missing versions before any writer', async () => {
    const base = { contact_id: CONTACT_ID, record_version: 7, channel_add: { type: 'email', value_raw: 'new@example.test' } }
    for (const extra of [{ notes: 'Overwrite' }, { email: 'replace@example.test' }, { company_id: COMPANY_ID },
      { replacement_intent: [] }, { company_link: { action: 'link', company_id: COMPANY_ID } }]) {
      const payload = { ...base, ...extra }
      expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(false)
      expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload)))!).error_code).toBe('SCHEMA_VALIDATION_FAILED')
    }
    for (const payload of [{ ...base, record_version: undefined }, { ...base, channel_add: { ...base.channel_add, primary: true } }]) {
      expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(false)
      expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload)))!).error_code).toBe('SCHEMA_VALIDATION_FAILED')
    }
    expect(state.addChannel).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
  })

  it('requires exact merge choices, distinct ids and literal evidence in the schema; never accepts an authorization boolean', () => {
    const base = { action: 'confirm', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
      preview_token: 'signed-preview', field_choices: {}, user_quote: 'Merge these contacts.' }
    expect(exposedToolSchemas.crm_contact_merge.safeParse(base).success).toBe(true)
    for (const extra of [{ user_quote: undefined }, { preview_token: undefined }, { field_choices: undefined },
      { source_contact_ids: [CONTACT_ID] }, { source_contact_ids: [COMPANY_ID, COMPANY_ID] }, { authorized: true }, { principal_id: USER_ID }]) {
      expect(exposedToolSchemas.crm_contact_merge.safeParse({ ...base, ...extra }).success).toBe(false)
    }
    expect(exposedToolSchemas.crm_contact_trash.safeParse({ contact_id: CONTACT_ID, record_version: 7, user_quote: 'Trash it.', authorized: true }).success).toBe(false)
    for (const name of ['crm_contact_trash', 'crm_contact_merge'] as const) {
      const provider = compileProviderSafeJsonSchema(exposedToolSchemas[name])
      expect(JSON.stringify(provider)).toContain('user_quote')
      expect(getCanonicalAgentToolRegistryEntry(name).scopes).toEqual(['chat'])
      expect(getCanonicalAgentToolRegistryEntry(name).metadata).toMatchObject({ side_effects: true, idempotent: true })
    }
  })


  it('denies an object-admission rejection before even reading contact details or applying effects', async () => {
    state.admissionRead.mockResolvedValue({ admitted: false, reason: 'hard_block' })
    const ctx = context('crm_contact_trash', { contact_id: CONTACT_ID, record_version: 7, user_quote: 'Trash Ada.' }, { runtime: currentRuntime })
    const source = currentUserDb('Trash Ada.')
    ctx.db = source.db
    expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!).error_code).toBe('POLICY_DENIED')
    expect(state.admissionRead).toHaveBeenCalledWith({ tenantId: TENANT_ID, objectRefId: COMPANY_LINK_ID })
    expect(state.contactDetail).not.toHaveBeenCalled()
    expect(state.softDelete).not.toHaveBeenCalled()
    expect(state.resolveTenantContextFresh).toHaveBeenCalledWith({ userId: USER_ID, requestedTenantId: TENANT_ID })
    const selection = source.queries.find(query => query.sql.includes('from "object_ref"'))!
    expect(selection.parameters).toEqual([TENANT_ID, 'contact', CONTACT_ID])
    const intent = source.queries[0]!
    expect(intent.sql).toContain('"thread"."visibility"')
    expect(intent.sql).toContain('"thread"."owner_user_id"')
  })


  it.each(['crm_contact_trash', 'crm_contact_merge', 'channel_add'])(
    'applies existing object admission before %s without requiring prepared content', async operation => {
      state.admissionRead.mockResolvedValue({ admitted: false, reason: 'hard_block' })
      const quote = 'Trash Ada’s duplicate.'
      const payload = operation === 'crm_contact_trash'
        ? { contact_id: CONTACT_ID, record_version: 7, user_quote: quote }
        : operation === 'crm_contact_merge'
          ? { action: 'preview', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID] }
          : { contact_id: CONTACT_ID, record_version: 7, channel_add: { type: 'phone', value_raw: '+43 1234' } }
      const ctx = context(operation === 'channel_add' ? 'crm_contact_update' : operation, payload, { runtime: currentRuntime })
      ctx.db = currentUserDb(quote).db
      expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!).error_code).toBe('POLICY_DENIED')
      expect(state.contactDetail).not.toHaveBeenCalled()
      expect(state.softDelete).not.toHaveBeenCalled()
      expect(state.previewForPrincipal).not.toHaveBeenCalled()
      expect(state.addChannel).not.toHaveBeenCalled()
    }
  )

  it('keeps legacy direct contacts editable when no prepared object reference exists', async () => {
    const ctx = context('crm_contact_update', { contact_id: CONTACT_ID, record_version: 7,
      channel_add: { type: 'email', value_raw: 'legacy@example.test' } })
    ctx.db = currentUserDb(null, null).db
    expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!).status).toBe('updated')
    expect(state.admissionRead).not.toHaveBeenCalled()
    expect(state.contactDetail).toHaveBeenCalledWith({ tenantId: TENANT_ID, contactId: CONTACT_ID })
    expect(state.addChannel).toHaveBeenCalledOnce()
  })

  it('authorizes every merge source and refuses before preview when one is AI-hidden', async () => {
    state.contactDetail.mockResolvedValueOnce({ status: 'success' }).mockResolvedValueOnce({ status: 'not_found' })
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_merge', {
      action: 'preview', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
    })))!)
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(state.contactDetail.mock.calls).toEqual([
      [{ tenantId: TENANT_ID, contactId: CONTACT_ID }], [{ tenantId: TENANT_ID, contactId: COMPANY_ID }],
    ])
    expect(state.previewForPrincipal).not.toHaveBeenCalled()
  })

  it('returns canonical merge conflict refusal without pretending the merge succeeded', async () => {
    const receipt = { state: 'complete', operation_id: 'operation-1', groups: [{ state: 'failed', reason: 'unresolved_conflict',
      target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID] }] }
    state.confirmForPrincipal.mockResolvedValue(receipt)
    const quote = 'Merge these contacts.'
    const ctx = context('crm_contact_merge', { action: 'confirm', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
      preview_token: 'signed-preview', field_choices: {}, user_quote: quote }, { runtime: currentRuntime })
    ctx.db = currentUserDb(quote).db
    expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)).toEqual(receipt)
    expect(state.softDelete).not.toHaveBeenCalled()
  })


  it('returns per-instant trash labels across the November DST change while preserving canonical UTC deadlines', async () => {
    const deletedAt = new Date('2026-10-18T10:21:14.684Z')
    const purgeAt = new Date('2026-11-17T10:21:14.684Z')
    state.softDelete.mockResolvedValue({ id: CONTACT_ID, record_version: 8, deleted_at: deletedAt, purge_at: purgeAt })
    const quote = 'Trash this fictional duplicate.'
    const ctx = context('crm_contact_trash', { contact_id: CONTACT_ID, record_version: 7, user_quote: quote }, { runtime: currentRuntime })
    ctx.db = currentUserDb(quote).db
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)
    expect(result).toMatchObject({ deleted_at: deletedAt.toISOString(), restore_until: purgeAt.toISOString(),
      deleted_at_local: '2026-10-18 12:21 (Europe/Vienna)', restore_until_local: '2026-11-17 11:21 (Europe/Vienna)' })
    expect(purgeAt.getTime() - deletedAt.getTime()).toBe(720 * 60 * 60 * 1000)
  })

  it('keeps absent canonical lifecycle timestamps null in the optional local labels', async () => {
    state.softDelete.mockResolvedValue({ id: CONTACT_ID, record_version: 8, deleted_at: null, purge_at: null })
    const quote = 'Trash this fictional duplicate.'
    const ctx = context('crm_contact_trash', { contact_id: CONTACT_ID, record_version: 7, user_quote: quote }, { runtime: currentRuntime })
    ctx.db = currentUserDb(quote).db
    expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)).toMatchObject({
      deleted_at: null, restore_until: null, deleted_at_local: null, restore_until_local: null,
    })
  })

  it('delivers lookup activation and exact selector guidance through registered schemas without relaxing validation', () => {
    const update = getCanonicalAgentToolRegistryEntry('crm_contact_update')
    const lookup = getCanonicalAgentToolRegistryEntry('crm_contact_lookup_one')
    expect(update.description).toContain('get_my_capabilities with tool_names=["crm_contact_update","crm_contact_lookup_one"]')
    expect(lookup.description).toContain('{selector_type:"contact_id",contact_id}')
    expect(lookup.description).not.toContain('<UUID>')
    expect(lookup.description).toContain('status_message')
    // A change names the contact by the sign of its read. No identity and no version is typed.
    expect(update.description).toContain('First read it, then name it by the sign of that read. The server binds the version you read.')
    expect(update.description).not.toContain('<UUID>')
    const properties = lookup.inputSchema.properties as Record<string, unknown>
    expect(properties).toHaveProperty('selector_type')
    expect(properties).toHaveProperty('contact_id')
    expect(properties).not.toHaveProperty('status_message')
    expect(exposedToolSchemas.crm_contact_lookup_one.safeParse({ selector_type: 'contact_id', contact_id: CONTACT_ID }).success).toBe(true)
    expect(exposedToolSchemas.crm_contact_lookup_one.safeParse({ contact_id: CONTACT_ID }).success).toBe(false)
    expect(exposedToolSchemas.crm_contact_lookup_one.safeParse({ selector_type: 'contact_id', contact_id: CONTACT_ID, status_message: 'Reading contact.' }).success).toBe(false)
  })

})


it('refuses an unreadable producing run before merge effects', async () => {
  resetContactWrites()
  const quote = 'Merge these contacts into Ada.'
  const payload = { action: 'confirm', target_contact_id: CONTACT_ID, source_contact_ids: [COMPANY_ID],
    preview_token: 'signed-preview', field_choices: { 'contacts.email': CONTACT_ID }, user_quote: quote }
  const ctx = context('crm_contact_merge', payload, { runtime: currentRuntime })
  ctx.db = currentUserDb(quote, COMPANY_LINK_ID, null).db
  const response = await executeCanonicalAgentCrmContactWriteTool(ctx)
  expect(response).toContain('Could not verify the producing run')
  expect(state.confirmForPrincipal).not.toHaveBeenCalled()
})

// Zeilen geprüft auf 7b8c0e6cbff2c057944ec95498f2a7bb4c7ce8c9 (Schritt 7).
describe('1.74 dup same-name contact creation', () => {
  beforeEach(resetContactWrites)
  const candidate = { ref: `person:${CONTACT_ID}`, display_name: 'Ada Lovelace',
    primary_email: 'ada@example.test', emails: ['ada@example.test'], company: 'Analytical Engines' }
  function matches(contacts = [candidate], token: string | null = null) {
    return { retrieval: { name_match: 'whole_word' }, contacts,
      continuation: { token }, limitations: [],
      coverage: { has_more: token !== null, predicate_exhausted: true, negative_claims_allowed: true } }
  }
  async function create(extra = {}) {
    return JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'Ada', last_name: 'Lovelace', ...extra,
    })))!)
  }

  it('1.74 dup returns the active same-name contact and no-effect receipt without creating', async () => {
    state.contactList.mockResolvedValue(matches())
    expect(await create()).toEqual({ status: 'existing_contact_candidates', outcome: 'executed_no_effect',
      candidates: [{ contact_id: CONTACT_ID, name: 'Ada Lovelace', company: 'Analytical Engines',
        email: 'a***@example.test', record_ref: `contact:${CONTACT_ID}` }] })
    expect(state.contactList).toHaveBeenCalledWith({ tenantId: TENANT_ID, userId: USER_ID,
      name: 'Ada Lovelace', activeOnly: true, count: 100 })
    expect(state.create).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })

  it('1.74 dup allows a same-name person distinguished by a new address', async () => {
    state.contactList.mockResolvedValue(matches())
    expect(await create({ email: 'ada.other@example.test' })).toMatchObject({ status: 'created' })
    expect(state.create).toHaveBeenCalledOnce()
  })

  it('1.74 dup checks secondary canonical email channels missing from the preview before claiming a new address', async () => {
    state.contactList.mockResolvedValue(matches())
    state.channelRead.mockResolvedValue({ quality: 'complete', channels: [
      { type: 'email', valid_to: null, value_raw: 'ada.secondary@example.test' },
    ] })
    expect(await create({ email: 'ADA.SECONDARY@example.test' })).toMatchObject({ status: 'existing_contact_candidates' })
    expect(state.create).not.toHaveBeenCalled()
    state.channelRead.mockResolvedValue({ quality: 'partial', channels: [] })
    expect(await create({ email: 'ada.new@example.test' })).toMatchObject({ status: 'existing_contact_candidates' })
    expect(state.create).not.toHaveBeenCalled()
  })

  it('1.74 dup preserves exact-address reuse without another name lookup', async () => {
    state.contactService.findByEmails.mockResolvedValue([{ id: CONTACT_ID }])
    expect(await create({ email: 'ada@example.test' })).toEqual({ status: 'existing_contact',
      contact_id: CONTACT_ID, record_ref: `contact:${CONTACT_ID}` })
    expect(state.contactList).not.toHaveBeenCalled()
    expect(state.create).not.toHaveBeenCalled()
  })

  it('1.74 dup checks later pages and all phone channels before allowing another contact', async () => {
    state.contactList.mockResolvedValueOnce(matches([candidate], 'next-page'))
      .mockResolvedValueOnce({ ...matches([{ ...candidate, ref: `person:${COMPANY_ID}` }]),
        coverage: { has_more: false, predicate_exhausted: false, negative_claims_allowed: false } })
    state.channelRead.mockResolvedValueOnce({ quality: 'complete', channels: [] })
      .mockResolvedValueOnce({ quality: 'complete', channels: [{ type: 'phone', valid_to: null, value_raw: '+43 123' }] })
    const result = await create({ phone: '+43 (123)' })
    expect(result.status).toBe('existing_contact_candidates')
    expect(result.candidates).toHaveLength(2)
    expect(state.contactList.mock.calls[1]?.[0]).toMatchObject({ cursor: 'next-page', activeOnly: true })
    expect(state.create).not.toHaveBeenCalled()
  })

  it('1.74 dup allows a distinct phone only with complete channel coverage', async () => {
    state.contactList.mockResolvedValue(matches())
    state.channelRead.mockResolvedValue({ quality: 'complete', channels: [{ type: 'phone', valid_to: null, value_raw: '+43 111' }] })
    expect(await create({ phone: '+43 222' })).toMatchObject({ status: 'created' })
    expect(state.create).toHaveBeenCalledOnce()
    state.create.mockClear()
    state.channelRead.mockResolvedValue({ quality: 'partial', channels: [] })
    expect(await create({ phone: '+43 222' })).toMatchObject({ status: 'existing_contact_candidates' })
    expect(state.create).not.toHaveBeenCalled()
  })

  it('1.74 dup distinguishes spelling fallback from AI-ineligible names', async () => {
    state.contactList.mockResolvedValue({ ...matches(), retrieval: { name_match: 'similar_spelling' },
      coverage: { has_more: false, predicate_exhausted: true, negative_claims_allowed: false } })
    expect(await create()).toMatchObject({ status: 'created' })
    state.create.mockClear()
    state.contactList.mockResolvedValue(matches())
    state.admissionRead.mockResolvedValue({ admitted: false })
    const result = await create()
    expect(result).toMatchObject({ error_code: 'EXECUTION_ERROR' })
    expect(state.create).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('Ada Lovelace')
  })

  it.each([
    { match: 'whole_word', exhausted: true, limitations: [] },
    { match: 'whole_word', exhausted: false, limitations: [] },
    { match: 'similar_spelling', exhausted: true, limitations: [
      '23 contacts were withheld from this AI read because linked generic sources are unavailable; do not make absence claims over those withheld contacts.',
    ] },
  ])('1.74 dup refuses incomplete or source-withheld coverage without revealing contacts ($match, $exhausted)', async sample => {
    state.contactList.mockResolvedValue({ ...matches([]), retrieval: { name_match: sample.match },
      coverage: { has_more: false, predicate_exhausted: sample.exhausted, negative_claims_allowed: false },
      limitations: sample.limitations })
    const result = await create()
    expect(result).toMatchObject({ error_code: 'EXECUTION_ERROR' })
    expect(state.create).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toMatch(/Ada Lovelace|withheld|23 contacts/)
  })

  it('1.74 dup fails closed when the duplicate reader cannot complete', async () => {
    state.contactList.mockRejectedValue(new Error('unavailable'))
    expect(await create()).toMatchObject({ error_code: 'EXECUTION_ERROR' })
    expect(state.create).not.toHaveBeenCalled()
  })
})


describe('1.78 structured contact field regression', () => {
  beforeEach(resetContactWrites)
  it('rejects a generated research block in notes before any create or link', async () => {
    const ctx = context('crm_contact_create', { first_name: 'TEST', last_name: '1.78',
      notes: 'Research summary; company, source URL and invoices.' }, { runtime: currentRuntime })
    ctx.db = currentUserDb('Recherchiere TEST 1.78 und lege den Kontakt an.').db
    expect(JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!).error_code).toBe('POLICY_DENIED')
    expect(state.create).not.toHaveBeenCalled()
    expect(state.ensureCompanyForPrincipal).not.toHaveBeenCalled()
  })
  it('persists titles, profile, addresses and agent provenance as fields, never a generated note', async () => {
    const fields = { first_name: 'TEST', last_name: '1.78', title_before: 'DI Dr.', title_after: 'MBA',
      linkedin_url: 'https://www.linkedin.com/in/test-178', company_id: COMPANY_ID,
      postal_addresses: [{ value_raw: 'TEST Straße 1, 1120 Wien', line_1: 'TEST Straße 1', postal_code: '1120', locality: 'Wien' }] }
    expect(exposedToolSchemas.crm_contact_create.safeParse(fields).success).toBe(true)
    const ctx = context('crm_contact_create', fields, { runtime: currentRuntime })
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)
    expect(result.status).toBe('created')
    expect(result.state_after.contact).toMatchObject({ record_version: 2, postal_addresses: ['TEST Straße 1, 1120 Wien'] })
    expect(state.getDetails).toHaveBeenCalledOnce()
    expect(state.create.mock.calls[0]?.[0]).toMatchObject({ title_before: 'DI Dr.', title_after: 'MBA', linkedin_url: fields.linkedin_url })
    expect(state.create.mock.calls[0]?.[0]).not.toHaveProperty('notes')
    expect(state.create.mock.calls[0]?.[5]).toMatchObject({ agentId: AGENT_ID, runId: 'run-1', stepId: 'step-1', turnId: 'turn-current' })
    expect(state.addAddress).toHaveBeenCalledWith(expect.objectContaining({ observationOrigin: {
      sourceRef: 'agent_run:run-1', authority: 'unknown', confirmation: 'unknown' } }), CONTACT_ID,
      expect.objectContaining({ line_1: 'TEST Straße 1', postal_code: '1120', locality: 'Wien', expected_version: 1 }))
    expect(state.ensureCompanyForPrincipal).toHaveBeenCalledWith(expect.anything(), CONTACT_ID,
      { company_id: COMPANY_ID, is_primary: true }, { preserveOtherPrimary: true })
  })
  it('fills an existing foreground contact with additive addresses under its observed version', async () => {
    const payload = { contact_id: CONTACT_ID, record_version: 1,
      postal_addresses: [{ value_raw: 'TEST Straße 1, 1120 Wien' }] }
    expect(exposedToolSchemas.crm_contact_update.safeParse(payload).success).toBe(true)
    expect(exposedToolSchemas.crm_contact_update.safeParse({ ...payload, record_version: undefined }).success).toBe(false)
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', payload)))!)
    expect(result.status).toBe('updated')
    expect(state.create).not.toHaveBeenCalled()
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.addAddress).toHaveBeenCalledWith(expect.anything(), CONTACT_ID,
      expect.objectContaining({ value_raw: payload.postal_addresses[0]!.value_raw, expected_version: 1 }))
  })
  it('does not claim an address-only update was saved if the writer refused before any commit', async () => {
    state.addAddress.mockRejectedValueOnce(new Error('stale version'))
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_update', {
      contact_id: CONTACT_ID, record_version: 1, postal_addresses: [{ value_raw: 'TEST Straße 1, 1120 Wien' }],
    })))!)
    expect(result.message).toContain('No requested postal address was saved')
    expect(JSON.stringify(result)).toContain('address_write_failed')
    expect(state.patch).not.toHaveBeenCalled()
    expect(state.getDetails).not.toHaveBeenCalled()
  })
  it('appends current observed source provenance to an existing contact without relabeling its creator', async () => {
    const url = 'https://example.test/source'
    const ctx = context('crm_contact_update', { contact_id: CONTACT_ID, record_version: 7, source_urls: [url] })
    ctx.input.referenceStore = { currentTurnWebSources: [{ url, title: 'TEST source', tool: 'web_page_read', evidence_level: 'page_content' }] } as any
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(ctx))!)
    expect(result.status).toBe('updated')
    expect(state.patch.mock.calls[0]?.[1]).toMatchObject({ expected_version: 7, changes: {} })
    expect(state.patch.mock.calls[0]?.[5]).toMatchObject({ sourceEvidence: [{ source_url: url, run_id: 'run-1', write_step_id: 'step-1', evidence_level: 'page_content' }] })
    expect(state.create).not.toHaveBeenCalled()
  })
  it('passes every explicit Contacts V2 create identity field through the internal adapter', async () => {
    const fields = { first_name: 'TEST', last_name: '1.78', nickname: 'TEST', gender: 'unknown',
      formality: 'Sie', preferred_language: 'de', role: 'TEST Rolle', tags: { TEST: ['1.78'] },
      title_before: 'DI Dr.', title_after: 'MBA', linkedin_url: 'https://www.linkedin.com/in/test-178' }
    expect(exposedToolSchemas.crm_contact_create.safeParse(fields).success).toBe(true)
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', fields)))!)
    expect(result.status).toBe('created')
    expect(state.create.mock.calls[0]?.[0]).toMatchObject(fields)
  })
  it('does not accept source URLs invented by the model', async () => {
    const result = JSON.parse((await executeCanonicalAgentCrmContactWriteTool(context('crm_contact_create', {
      first_name: 'TEST', last_name: '1.78', source_urls: ['https://example.test/not-read'],
    })))!)
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(state.create).not.toHaveBeenCalled()
  })
})
