import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CanonicalAgentExecutorInput } from './shared'
import { resolveLegacyWriteRecordHandles } from './index'
import { getReferenceStore, hydrateReferenceStore, serializeReferenceStore } from './references'
import {
  rememberRecordChangeReferences, resolveRecordChangeReference, projectRecordChangeReferenceView,
  type RecordChangeReference,
} from './recordChangeReferences'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const CONTACT = '33333333-3333-4333-8333-333333333333'
const COMPANY = '44444444-4444-4444-8444-444444444444'
const STEP = '55555555-5555-4555-8555-555555555555'
const OTHER = '66666666-6666-4666-8666-666666666666'
function input(tool = 'workspace_read', payload: Record<string, unknown> = { domain: 'contact' }): CanonicalAgentExecutorInput {
  return { tenantId: TENANT, userId: USER, agentId: OTHER, toolName: tool as CanonicalAgentExecutorInput['toolName'], payload,
    runtime: { runId: 'run-1', chatTurnId: 'turn-1', stepId: STEP, sessionId: 'session-1' } }
}
const bindings = (raw: string) => JSON.parse(raw).record_change_references.bindings as Array<RecordChangeReference & { paths: string[] }>

// Authored without running before Demo, per the owner's deployment rule.
describe('record change broker references', () => {
  it('retains canonical originals while projecting structural handles and exact business text', () => {
    const ctx = input()
    const literal = `Owner quoted company:${COMPANY}; record_version=7; email test@example.test`
    const raw = JSON.stringify({ status: 'success', records: [{ id: CONTACT, ref: `person:${CONTACT}`,
      first_name: 'TEST', last_name: '1.78', record_version: 7, company_id: COMPANY,
      notes: literal, metadata: { version: 'business version', quote: literal },
      fields: { version: 'business field', hash: 'business hash' } }],
      coverage: { has_more: false, predicate_exhausted: true }, continuation: { token: 'private-cursor', supported: true } })
    const decorated = rememberRecordChangeReferences(ctx, raw)
    expect(JSON.parse(decorated).records[0].id).toBe(CONTACT)
    const view = JSON.parse(projectRecordChangeReferenceView(decorated))
    const contact = bindings(decorated).find(b => b.kind === 'contact')!
    expect(view.records[0].id).toBe(contact.handle)
    expect(view.records[0].ref).toBe(contact.handle)
    expect(view.records[0].company_id).toMatch(/^record_company_/)
    expect(view.records[0]).not.toHaveProperty('record_version')
    expect(view.records[0].notes).toBe(literal)
    expect(view.records[0].metadata).toEqual({ version: 'business version', quote: literal })
    expect(view.records[0].fields).toEqual({ version: 'business field', hash: 'business hash' })
    expect(view.coverage).toEqual({ has_more: false, predicate_exhausted: true })
    expect(view.continuation).toEqual({ supported: true })
    expect(view).not.toHaveProperty('record_change_references')
    expect(resolveRecordChangeReference(ctx, 'test 1.78', 'contact')).toMatchObject({ id: CONTACT, read: true, version: 7 })
    expect(resolveRecordChangeReference(ctx, CONTACT, 'contact')).toBeNull()
    expect(resolveRecordChangeReference(ctx, `person:${CONTACT}`, 'contact')).toBeNull()
  })

  it('fences tenant, actor, run, turn, expected kind and ambiguity', () => {
    const ctx = input()
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ records: [
      { id: CONTACT, name: 'Same name', record_version: 1 }, { id: OTHER, name: 'Same name', record_version: 1 },
    ] }))
    const handle = bindings(raw).find(b => b.id === CONTACT)!.handle
    expect(resolveRecordChangeReference(ctx, 'Same name', 'contact')).toBeNull()
    expect(resolveRecordChangeReference(ctx, handle, 'company')).toBeNull()
    for (const changed of [{ ...ctx, tenantId: OTHER }, { ...ctx, userId: OTHER },
      { ...ctx, runtime: { ...ctx.runtime!, runId: 'run-2' } },
      { ...ctx, runtime: { ...ctx.runtime!, chatTurnId: 'turn-2' } }])
      expect(resolveRecordChangeReference(changed, handle, 'contact')).toBeNull()
  })

  it('changes read versions and successful writes fence old OCC; writes lend no version', () => {
    const ctx = input('crm_contact_lookup_one')
    const first = rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, record_version: 1 }))
    const old = bindings(first).find(b => b.kind === 'contact')!.handle
    const second = rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, record_version: 2 }))
    const current = bindings(second).find(b => b.kind === 'contact')!.handle
    expect(resolveRecordChangeReference(ctx, old)).toBeNull()
    expect(resolveRecordChangeReference(ctx, current)?.version).toBe(2)
    ctx.toolName = 'crm_contact_update'
    const receipt = rememberRecordChangeReferences(ctx, JSON.stringify({ status: 'updated', contact_id: CONTACT,
      record_ref: `contact:${CONTACT}`, state_after: { contact: { id: CONTACT, record_version: 3 } } }))
    expect(resolveRecordChangeReference(ctx, current)).toBeNull()
    const displays = bindings(receipt).filter(b => b.kind === 'contact')
    expect(displays).toHaveLength(1)
    expect(displays[0]).toMatchObject({ read: false })
    expect(displays[0]).not.toHaveProperty('version')
    expect(resolveRecordChangeReference(ctx, displays[0]!.handle)).toMatchObject({ read: false })
  })

  it('keeps the name of a record through a receipt that prints only its identity, and takes a new one from the change', () => {
    const ctx = input('company_create', { name: 'TEST Birnenhof' })
    const next = (toolName: string, payload: Record<string, unknown>, step: string, receipt: Record<string, unknown>) => {
      const at = { ...ctx, toolName, payload, runtime: { ...ctx.runtime!, stepId: undefined, toolCallId: step } } as CanonicalAgentExecutorInput
      rememberRecordChangeReferences(at, JSON.stringify(receipt)); return at }
    ctx.referenceStore = getReferenceStore(ctx)
    const receipt = { status: 'updated', company_id: COMPANY, record_ref: `company:${COMPANY}` }
    const named = (name: string, kind = 'company') => resolveRecordChangeReference(ctx, name, kind)?.id ?? null
    next('company_create', { name: 'TEST Birnenhof' }, 'one', { ...receipt, status: 'created' })
    expect(named('TEST Birnenhof')).toBe(COMPANY)
    next('company_update', { company_id: COMPANY, industry: 'Obst' }, 'two', receipt)
    expect(named('TEST Birnenhof')).toBe(COMPANY)
    next('company_update', { company_id: COMPANY, name: 'TEST Quittenhof' }, 'three', receipt)
    expect([named('TEST Birnenhof'), named('TEST Quittenhof')]).toEqual([null, COMPANY])
    // The state after the change stands deeper in the receipt. The company it mentions keeps its own name.
    next('crm_contact_create', { first_name: 'Testa', last_name: 'Quitte' }, 'four', { status: 'created', contact_id: CONTACT, company_id: COMPANY,
      record_ref: `contact:${CONTACT}`, state_after: { contact: { id: CONTACT, first_name: 'Testa', last_name: 'Quittenbaum' } } })
    expect([named('Testa Quittenbaum', 'contact'), named('Testa Quitte', 'contact'), named('TEST Quittenhof')]).toEqual([CONTACT, null, COMPANY])
    // The title of a result is not the one of its task.
    next('task_result_create', { task_id: OTHER, title: 'Bericht' }, 'five', { status: 'created', task_id: OTHER })
    expect(named('Bericht', 'task')).toBeNull()
  })

  it('does not let a bare related-company ID erase an earlier company read version', () => {
    const ctx = input('company_lookup_one')
    const first = rememberRecordChangeReferences(ctx, JSON.stringify({ id: COMPANY, name: 'TEST Company', record_version: 4 }))
    const company = bindings(first).find(b => b.kind === 'company')!
    ctx.toolName = 'crm_contact_lookup_one'
    rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, company_id: COMPANY, record_version: 9 }))
    expect(resolveRecordChangeReference(ctx, company.handle, 'company')).toMatchObject({ id: COMPANY, version: 4 })
  })

  it('handles mixed grouped JSON results without lending versions from failed children', () => {
    const ctx = input('workspace_read', { reads: [{ domain: 'contact' }, { domain: 'company' }, { domain: 'task' }] })
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ reads: [
      { status: 'success', result: JSON.stringify({ records: [{ id: CONTACT, record_version: 6 }] }) },
      { status: 'success', result: { records: [{ id: COMPANY, name: 'TEST Company' }] } },
      { status: 'error', result: { id: OTHER, record_version: 77 } },
    ] }))
    expect(bindings(raw).find(b => b.id === CONTACT)).toMatchObject({ kind: 'contact', version: 6 })
    expect(bindings(raw).find(b => b.id === COMPANY)).toMatchObject({ kind: 'company' })
    expect(bindings(raw).some(b => b.id === OTHER)).toBe(false)
    expect(JSON.parse(JSON.parse(projectRecordChangeReferenceView(raw)).reads[0].result).records[0].id).toMatch(/^record_contact_/)
  })

  it('distinguishes a contact company-link row ID from its company and preserves business task status', () => {
    const ctx = input('crm_contact_lookup_one')
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, companies: [
      { id: OTHER, company_id: COMPANY, role: 'TEST role', version: 'link-v1' },
    ] }))
    expect(bindings(raw).find(b => b.id === OTHER)).toMatchObject({ kind: 'contact_company', version: 'link-v1' })
    expect(bindings(raw).find(b => b.id === COMPANY)).toMatchObject({ kind: 'company' })
    expect(bindings(raw).find(b => b.id === CONTACT)).toMatchObject({ kind: 'contact' })
    const task = input('task_lookup_one')
    const result = rememberRecordChangeReferences(task, JSON.stringify({ id: CONTACT, title: 'TEST task', status: 'blocked' }))
    expect(bindings(result).find(b => b.id === CONTACT)).toMatchObject({ kind: 'task', names: ['TEST task'] })
    expect(JSON.parse(projectRecordChangeReferenceView(result)).status).toBe('blocked')
  })

  it('preserves existing document/calendar handles and source prose', () => {
    for (const domain of ['document', 'calendar']) {
      const ctx = input('workspace_read', { domain })
      const raw = JSON.stringify({ records: [{ model_ref: 'datei_1', event_ref: 'termin_1',
        text: `UUID ${CONTACT} is literal source text`, ref: `asset:${CONTACT}` }] })
      const view = JSON.parse(projectRecordChangeReferenceView(rememberRecordChangeReferences(ctx, raw)))
      expect(view.records[0]).toMatchObject({ model_ref: 'datei_1', event_ref: 'termin_1', ref: `asset:${CONTACT}`,
        text: `UUID ${CONTACT} is literal source text` })
    }
  })

  it('aliases a later projection reopen reference without retaining a body/hash in broker bindings', () => {
    const ctx = input()
    const decorated = JSON.parse(rememberRecordChangeReferences(ctx, JSON.stringify({ records: [] })))
    decorated.projection = { reopen: { record_ref: `chat_read_result:${STEP}:${'a'.repeat(64)}` }, count: 1 }
    const view = JSON.parse(projectRecordChangeReferenceView(JSON.stringify(decorated)))
    expect(view.projection.reopen.record_ref).toMatch(/^record_read_result_/)
    const ref = resolveRecordChangeReference(ctx, view.projection.reopen.record_ref, 'read_result')!
    expect(ref).toMatchObject({ id: STEP, canonical_ref: `chat_read_result_step:${STEP}` })
    expect(JSON.stringify(ref)).not.toContain('a'.repeat(64))
  })

  it('aliases actual structured mail and asset identities with capture/native source pins, never prose', () => {
    const ctx = input('workspace_read', { reads: [{ domain: 'email' }, { domain: 'document' }] })
    const text = `Literal source_ref email_message:${CONTACT}; asset:${COMPANY}`
    const raw = JSON.stringify({ reads: [
      { status: 'success', result: { records: [{ id: CONTACT, subject: 'TEST mail', body_text: text }] } },
      { status: 'success', result: { records: [{ ref: `asset:${COMPANY}`, asset_version_id: OTHER, text }] } },
    ] })
    const decorated = rememberRecordChangeReferences(ctx, raw)
    const source = bindings(decorated).find(binding => binding.id === CONTACT)!
    expect(source).toMatchObject({ kind: 'email_message', read: true,
      source_version: `observed_capture:${createHash('sha256').update(raw).digest('hex')}` })
    expect(bindings(decorated).find(binding => binding.id === COMPANY)).toMatchObject({ kind: 'asset', source_version: OTHER })
    expect(JSON.stringify([...getReferenceStore(ctx).recordChangeReferences!.values()])).not.toContain(text)
    const view = JSON.parse(projectRecordChangeReferenceView(decorated))
    expect(view.reads[0].result.records[0].body_text).toBe(text)
    expect(view.reads[1].result.records[0].text).toBe(text)
    expect(view.reads[0].result.records[0].id).toBe(source.handle)
  })

  it('rebases attested structural identities after JSON envelope flattening', () => {
    const ctx = input()
    const literal = `Business quote ${CONTACT}`
    const decorated = JSON.parse(rememberRecordChangeReferences(ctx, JSON.stringify({ status: 'success', result:
      JSON.stringify({ records: [{ id: CONTACT, record_version: 2, notes: literal }] }) })))
    const flattened = { records: [{ id: CONTACT, record_version: 2, notes: literal }],
      record_change_references: decorated.record_change_references,
      projection: { reopen: { arguments: { record_ref: `chat_read_result:${STEP}:${'b'.repeat(64)}` } } } }
    const view = JSON.parse(projectRecordChangeReferenceView(JSON.stringify(flattened)))
    expect(view.records[0].id).toMatch(/^record_contact_/)
    expect(view.records[0].notes).toBe(literal)
    expect(view.projection.reopen.arguments.record_ref).toMatch(/^record_read_result_/)
  })

  it('preserves unsupported numeric tokens exactly without minting record aliases', () => {
    const ctx = input()
    const raw = `{"records":[{"id":"${CONTACT}","amount":9007199254740993}]}`
    expect(rememberRecordChangeReferences(ctx, raw)).toBe(raw)
    expect(getReferenceStore(ctx).recordChangeReferences?.size ?? 0).toBe(0)
    const wrapped = JSON.stringify({ status: 'success', result: raw })
    const decorated = rememberRecordChangeReferences(ctx, wrapped)
    expect(bindings(decorated).some(binding => binding.kind === 'contact')).toBe(false)
    expect(JSON.parse(projectRecordChangeReferenceView(decorated)).result).toBe(raw)
  })

  it('binds schema entity type and parent task IDs without inventing a record from a field definition', () => {
    const ctx = input('workspace_read', { domain: 'board' })
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ fields: [
      { id: OTHER, entity_type_id: COMPANY, field_type: 'text', key: 'test_field' },
    ] }))
    expect(bindings(raw).some(binding => binding.id === OTHER)).toBe(false)
    expect(bindings(raw).find(binding => binding.id === COMPANY)).toMatchObject({ kind: 'entity_type' })
    const task = input('task_lookup_one')
    const result = rememberRecordChangeReferences(task, JSON.stringify({ id: CONTACT, parent_task_id: OTHER }))
    expect(bindings(result).find(binding => binding.id === OTHER)).toMatchObject({ kind: 'task' })
  })

  it('keeps snapshots bounded with omission disclosure and scope-safe hydration', () => {
    const ctx = input()
    const store = getReferenceStore(ctx)
    store.workspaceSources = [{ title: 'Existing source', kind: 'company', entity_id: COMPANY, tool: 'workspace_read' }]
    const baseline = serializeReferenceStore(store)
    store.recordChangeReferences = new Map()
    for (let index = 1; index <= 800; index++) {
      const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`
      const entry: RecordChangeReference = { id, kind: 'contact', canonical_ref: `contact:${id}`,
        handle: `record_contact_${index}`, tenantId: TENANT, actorId: USER, runId: 'run-1', turnId: 'turn-1',
        read: true, version: index, names: [`TEST contact ${index}`], source_tool: 'workspace_read' }
      store.recordChangeReferences.set(entry.handle, entry)
    }
    store.recordChangeReferenceSequence = 800
    const snapshot = serializeReferenceStore(store)
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(65_000)
    expect(snapshot.workspace_sources).toEqual(baseline.workspace_sources)
    expect(snapshot.record_change_references_omitted).toBeGreaterThan(0)
    expect(snapshot.record_change_reference_recovery).toContain('Re-read')
    const fresh = input()
    hydrateReferenceStore(getReferenceStore(fresh), [snapshot])
    expect(getReferenceStore(fresh).recordChangeReferenceSequence).toBe(800)
    expect(resolveRecordChangeReference(fresh, 'record_contact_800', 'contact')?.id).toContain('000000000800')
    expect(resolveRecordChangeReference({ ...fresh, userId: OTHER }, 'record_contact_800', 'contact')).toBeNull()
  })

  it('resolves a read handle from an earlier turn only inside tenant and actor, kind and freshness', () => {
    const earlier = input('workspace_read', { domain: 'email' })
    earlier.runtime = { ...earlier.runtime!, runId: 'run-a', chatTurnId: 'turn-a' }
    const decorated = rememberRecordChangeReferences(earlier, JSON.stringify({ records: [
      { id: CONTACT, name: 'TEST earlier turn', record_version: 3 },
    ] }))
    const handle = bindings(decorated).find(binding => binding.id === CONTACT)!.handle
    const later = input('workspace_read', { domain: 'email' })
    later.runtime = { ...later.runtime!, runId: 'run-b', chatTurnId: 'turn-b' }
    hydrateReferenceStore(getReferenceStore(later), [serializeReferenceStore(getReferenceStore(earlier))])
    expect(resolveRecordChangeReference(later, handle, 'email_message')).toBeNull()
    expect(resolveRecordChangeReference(later, handle, 'email_message', { earlierTurns: true }))
      .toMatchObject({ id: CONTACT, version: 3, read: true })
    expect(resolveRecordChangeReference(later, 'TEST earlier turn', 'email_message', { earlierTurns: true })).toBeNull()
    expect(resolveRecordChangeReference({ ...later, userId: OTHER }, handle, 'email_message', { earlierTurns: true })).toBeNull()
    expect(resolveRecordChangeReference({ ...later, tenantId: OTHER }, handle, 'email_message', { earlierTurns: true })).toBeNull()
    expect(resolveRecordChangeReference(later, handle, 'entity_type', { earlierTurns: true })).toBeNull()
    getReferenceStore(later).recordChangeReferences!.get(handle)!.stale = true
    expect(resolveRecordChangeReference(later, handle, 'email_message', { earlierTurns: true })).toBeNull()
  })
})

// These call the same pre-schema adapter as the executor, with real scoped reference bindings.
describe('legacy write record handles', () => {
  it.each([
    ['task_lookup_one', 'task_delete', 'task_id', 'task'],
    ['email_message_read', 'email_draft_create', 'reply_message_id', 'email_message'],
    ['crm_contact_lookup_one', 'crm_contact_merge', 'target_contact_id', 'contact'],
    ['crm_contact_lookup_one', 'crm_contact_merge', 'source_contact_ids', 'contact'],
  ])('resolves an issued %s identity in %s.%s with source evidence', (reader, writer, field, kind) => {
    const ctx = input(reader)
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, record_version: 1 }))
    const handle = bindings(raw).find(binding => binding.kind === kind)!.handle
    const value = field === 'source_contact_ids' ? [handle, OTHER] : handle
    const write = { ...ctx, toolName: writer as CanonicalAgentExecutorInput['toolName'], payload: { [field]: value } }
    const repairs: { kind: string; detail: string }[] = []
    expect((resolveLegacyWriteRecordHandles(write, repairs) as Record<string, unknown>)[field]).toEqual(field === 'source_contact_ids' ? [CONTACT, OTHER] : CONTACT)
    expect(write.payload[field]).toEqual(value)
    expect(repairs).toEqual([{ kind: 'record_handle_resolved', detail: expect.stringContaining(`${reader} (step ${STEP})`) }])
  })

  it('rejects missing, foreign, wrong-kind and stale task handles before native dispatch', () => {
    const ctx = input('task_lookup_one')
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, record_version: 1 }))
    const handle = bindings(raw).find(binding => binding.kind === 'task')!.handle
    const write = { ...ctx, toolName: 'task_delete' as const, payload: { task_id: handle } }
    for (const denied of [
      { ...write, payload: { task_id: 'record_task_999' } },
      { ...write, tenantId: OTHER }, { ...write, userId: OTHER },
      { ...write, runtime: { ...write.runtime!, runId: 'run-2' } },
      { ...write, runtime: { ...write.runtime!, chatTurnId: 'turn-2' } },
      { ...write, toolName: 'crm_contact_merge' as const, payload: { target_contact_id: handle } },
    ]) expect(() => resolveLegacyWriteRecordHandles(denied, [])).toThrow('Re-read the same authorized selection')
    rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, record_version: 2 }))
    expect(() => resolveLegacyWriteRecordHandles(write, [])).toThrow('Re-read the same authorized selection')
  })

  it('keeps a merge atomic on an unknown source handle and rejects unread mail receipts', () => {
    const ctx = input('crm_contact_lookup_one')
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, record_version: 1 }))
    const handle = bindings(raw).find(binding => binding.kind === 'contact')!.handle
    const merge = { ...ctx, toolName: 'crm_contact_merge' as const,
      payload: { target_contact_id: handle, source_contact_ids: ['record_contact_999'] } }
    const repairs: { kind: string; detail: string }[] = []
    expect(() => resolveLegacyWriteRecordHandles(merge, repairs)).toThrow('Re-read the same authorized selection')
    expect(merge.payload.target_contact_id).toBe(handle)
    expect(repairs).toEqual([])
    const mail = input('email_message_update')
    const receipt = rememberRecordChangeReferences(mail, JSON.stringify({ id: CONTACT }))
    const source = bindings(receipt).find(binding => binding.kind === 'email_message')!
    expect(source.read).toBe(false)
    expect(() => resolveLegacyWriteRecordHandles({ ...mail, toolName: 'email_draft_create',
      payload: { reply_message_id: source.handle } }, [])).toThrow('Re-read the same authorized selection')
  })

  it('leaves names, UUIDs, malformed handles and other tools untouched', () => {
    const ctx = input('task_lookup_one')
    const raw = rememberRecordChangeReferences(ctx, JSON.stringify({ id: CONTACT, title: 'TEST 4.17 S1' }))
    const handle = bindings(raw).find(binding => binding.kind === 'task')!.handle
    for (const value of [CONTACT, 'TEST 4.17 S1', ` ${handle}`, 'record_task_0']) {
      const write = { ...ctx, toolName: 'task_delete' as const, payload: { task_id: value } }
      const repairs: { kind: string; detail: string }[] = []
      expect(resolveLegacyWriteRecordHandles(write, repairs)).toBe(write.payload)
      expect(repairs).toEqual([])
    }
    // Every write takes the handle, also in a list. A read has its own resolver.
    const all = { ...ctx, toolName: 'task_status_move' as const, payload: { task_ids: [handle, OTHER], status: 'done' } }
    expect(resolveLegacyWriteRecordHandles(all, [])).toEqual({ task_ids: [CONTACT, OTHER], status: 'done' })
    const other = { ...ctx, toolName: 'task_lookup_one' as const, payload: { task_id: handle } }
    expect(resolveLegacyWriteRecordHandles(other, [])).toBe(other.payload)
  })
})
