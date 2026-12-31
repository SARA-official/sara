import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkCaptureDispositionRequestSchema, WorkCaptureResponseSchema, WorkCaptureTriageResultSchema } from '@sara/contracts'
import type { RequestActorContext } from './logging/types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '22222222-2222-4222-8222-222222222222'
const CAPTURE_ID = '33333333-3333-4333-8333-333333333333'
const HOLDER_ID = '44444444-4444-4444-8444-444444444444'
const ROUTINE_ID = '55555555-5555-4555-8555-555555555555'
const REQUEST_ID = '66666666-6666-4666-8666-666666666666'
const NEXT_RUN = '2026-11-23T07:00:00.000Z'
const RAW_TEXT = 'Every Monday at 08:00 check the weekly plan.'
const identity = { tenantId: TENANT_ID, ownerUserId: OWNER_ID }
const actor: RequestActorContext = {
  actorType: 'user', actorId: OWNER_ID, tenantId: TENANT_ID,
  traceId: REQUEST_ID, source: 'api',
}

const model = vi.hoisted(() => ({ response: '{}', calls: [] as unknown[], contextWindow: 200000 }))
const testProvenance = vi.hoisted(() => vi.fn())
vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('../ai-employees/canonical/promptContext', () => ({
  loadCanonicalPromptContext: vi.fn(async () => ({})),
  renderCanonicalPromptContext: () => 'Verified owner prompt context.',
}))
vi.mock('./DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (_context: unknown, work: () => unknown) => work(),
}))
vi.mock('./AssetService', () => ({ assetService: {} }))
vi.mock('../ai-runtime/profiles/RuntimeProfileResolver', () => ({
  runtimeProfileResolver: { resolve: vi.fn(async () => ({
    profile: { max_tokens: 1024 }, capability: { contextWindow: model.contextWindow },
  })) },
}))
vi.mock('../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class {
    async generate(input: unknown) {
      model.calls.push(input)
      return { stop_reason: 'final', final_text: model.response }
    }
  },
}))
vi.mock('./providerEgress', () => ({ providerCompletionTimeoutMs: () => 60000 }))
vi.mock('./logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
  getRunTestProvenance: testProvenance,
}))
vi.mock('./KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({}) }))
vi.mock('./NoteService', () => ({ noteService: {} }))
vi.mock('./TaskService', () => ({ taskService: {} }))
vi.mock('./workflow/RoutineService', () => ({ routineService: {} }))
vi.mock('./prepared-work/WorkCaptureJobCancellation', () => ({
  cancelWorkCaptureAssetJobs: vi.fn(),
}))

import { WorkCaptureService } from './WorkCaptureService'

function routineModel(cadence: unknown = { kind: 'weekly', time: '08:00', weekdays: [1] }) {
  return {
    kind: 'routine', summary: 'This is a weekly routine.', first_step: 'Review the draft.',
    matching_routine_number: null as number | null,
    routine_draft: {
      name: 'Weekly plan review', cadence, cadence_note: null as string | null,
      cadence_suggestion: null as unknown,
      preparation_sentence: 'Prepare on the previous evening at 18:00.',
      question: { text: 'Which items belong in the review?', choices: ['Open items', 'All items', 'Decide later'] },
    },
  }
}

function storedProposal(cadence: unknown = { kind: 'weekly', time: '08:00', weekdays: [1] }) {
  const response = routineModel(cadence)
  return WorkCaptureTriageResultSchema.parse({
    schema_version: 1, kind: response.kind, summary: response.summary,
    first_step: response.first_step, carrier_ref: null,
    overlap: { status: 'not_checked', coverage: 'not_checked_complete_authorized_scope' },
    routine_draft: {
      ...response.routine_draft, holder_agent_id: HOLDER_ID, holder_name: 'SARA',
      signoff_user_id: OWNER_ID, preparation: { kind: 'previous_evening', time: '18:00' },
    },
  })
}

/** Transaction fixture checks the executor passed to the canonical writer and capture mutation.
 * SQL constraints and real rollback remain part of the published database probe.
 */
function fixture(proposed = false, realDto = false) {
  let row: Record<string, any> = {
    id: CAPTURE_ID, tenant_id: TENANT_ID, owner_user_id: OWNER_ID,
    source_kind: 'text', raw_text: RAW_TEXT, media_manifest: [], state: 'in_box',
    deleted_at: null, archived_at: null, destination_task_id: null,
    destination_note_id: null, destination_routine_id: null,
    destination_label: null, disposition_at: null,
    triage_status: proposed ? 'proposed' : 'not_requested',
    triage_request_id: proposed ? REQUEST_ID : null,
    triage_result: proposed ? storedProposal() : null,
    triage_error_code: null, triage_decision_at: null,
    triage_requested_at: proposed ? new Date('2026-11-16T09:00:00.000Z') : null,
    client_request_id: CAPTURE_ID, handover_history: [],
    created_at: new Date('2026-11-16T09:00:00.000Z'),
    updated_at: new Date('2026-11-16T09:00:00.000Z'),
    deleted_by: null, purge_at: null, retained_reason: null,
  }
  let routines: Array<{ id: string; name: string }> = []
  const updatePatches: Record<string, unknown>[] = []
  const agentFilters: unknown[][] = []
  let existingRoutines: Array<{ id: string; name: string; description: string }> = []
  let failRoutineRead = false
  const routineFilters: unknown[][] = []
  let graphVersion = 4
  let routineLocked = false
  let routineMetadata: Record<string, unknown> = {}
  let chatCaptureExists = false
  let failSave = false
  let failCaptureUpdate = false

  const transaction: any = {
    selectFrom(table: string) {
      const query: any = {
        select: () => query,
        orderBy: () => query,
        innerJoin: () => query,
        whereRef: () => query,
        forNoKeyUpdate: () => query,
        where: (...args: unknown[]) => {
          if (table === 'agent') agentFilters.push(args)
          if (table === 'automation as a') routineFilters.push(args)
          return query
        },
        executeTakeFirst: async () => {
          if (table === 'agent') return { id: HOLDER_ID, display_name: 'SARA' }
          if (table === 'automation_trigger') return { next_run_at: new Date(NEXT_RUN), cadence: { kind: 'daily', time: '08:00' } }
          if (table === 'automation_graph as g') return {
            graph_version: graphVersion, graph_json: { metadata: { ...routineMetadata, routine_sara_locked: routineLocked } },
          }
          if (table === 'automation') return { name: 'Existing routine', description: 'Existing instruction.',
            origin: null, write_protected: false, updated_at: NEXT_RUN }
          throw new Error(`Unexpected select ${table}`)
        },
        execute: async () => {
          if (table === 'work_capture_attachment_grant as grant') return []
          if (table === 'automation as a') {
            if (failRoutineRead) throw new Error('Routine list unavailable')
            return existingRoutines
          }
          throw new Error(`Unexpected collection ${table}`)
        },
      }
      return query
    },
    updateTable(table: string) {
      if (table !== 'work_capture') throw new Error(`Unexpected update ${table}`)
      let patch: Record<string, unknown> = {}
      const query: any = {
        set: (value: Record<string, unknown>) => { patch = value; return query },
        where: () => query,
        returning: () => query,
        returningAll: () => query,
        executeTakeFirst: async () => {
          if (failCaptureUpdate && patch.state === 'handed_over') throw new Error('Capture update failed')
          updatePatches.push(patch)
          const storedPatch = Object.fromEntries(Object.entries(patch).map(([key, value]) => [
            key, key.endsWith('_at') && value !== null && !(value instanceof Date)
              ? new Date('2026-11-16T09:00:00.000Z') : value,
          ]))
          row = { ...row, ...storedPatch }
          return row
        },
      }
      return query
    },
  }
  const db: any = {
    ...transaction,
    transaction: () => ({ execute: async (work: (trx: any) => Promise<unknown>) => {
      const before = { ...row }
      const beforeRoutines = [...routines]
      try { return await work(transaction) } catch (error) {
        row = before
        routines = beforeRoutines
        throw error
      }
    } }),
  }
  const save = vi.fn(async (_tenant: string, _owner: string, input: any, _id: unknown, executor: unknown) => {
    expect(executor).toBe(transaction)
    const name = input.name ?? 'Existing routine'
    routines.push({ id: ROUTINE_ID, name })
    if (failSave) throw new Error('Routine save failed')
    return { id: ROUTINE_ID, name }
  })
  const service = new WorkCaptureService(db, {} as never, {} as never, undefined, { save } as never)
  vi.spyOn(service as any, 'findById').mockImplementation(async (_db, owner) =>
    (owner as typeof identity).tenantId === TENANT_ID && (owner as typeof identity).ownerUserId === OWNER_ID ? row : undefined)
  vi.spyOn(service as any, 'findByRequestId').mockImplementation(async () => chatCaptureExists ? row : undefined)
  vi.spyOn(service as any, 'insertCapture').mockImplementation(async () => {
    chatCaptureExists = true
    return { row, created: true }
  })
  vi.spyOn(service as any, 'assertCompleteCaptureInput').mockResolvedValue([])
  if (realDto) {
    vi.spyOn(service as any, 'readCaptureMediaLinks').mockResolvedValue(new Map())
    vi.spyOn(service as any, 'readTransientPurgePendingCaptures').mockResolvedValue(new Set())
  } else {
    vi.spyOn(service as any, 'toCaptureDtos').mockImplementation(async (_db, _identity, rows: any) => rows)
  }
  return {
    service, save, transaction, updatePatches, agentFilters, routineFilters,
    setExistingRoutines: (value: typeof existingRoutines) => { existingRoutines = value },
    failRoutineRead: () => { failRoutineRead = true },
    row: () => row, routines: () => routines,
    changeGraph: () => { graphVersion += 1 },
    lockRoutine: () => { routineLocked = true },
    setRoutineMetadata: (value: Record<string, unknown>) => { routineMetadata = value },
    failSave: () => { failSave = true },
    failCaptureUpdate: () => { failCaptureUpdate = true },
  }
}

beforeEach(() => {
  testProvenance.mockReset().mockReturnValue(null)
  model.contextWindow = 200000
  model.calls = []
  model.response = JSON.stringify(routineModel())
})

describe('Box approval for a routine draft prepared by SARA', () => {
  const fields = { name: 'Plan review', text: 'Read my weekly plan.', cadence: {
    kind: 'weekly', time: '08:00', weekdays: [5, 1, 1],
  } } as const
  const command = { requestId: REQUEST_ID, agentId: HOLDER_ID, source: 'proactive' as const,
    provenance: { run_id: '77777777-7777-4777-8777-777777777777' } }
  const target = { id: ROUTINE_ID, name: 'Existing routine' }

  it('only writes the routine on the first exact click and keeps the approval with the capture', async () => {
    const f = fixture(false, true)
    const input = { ...command, fields: { ...fields, cadence: { ...fields.cadence, weekdays: [...fields.cadence.weekdays] } } }
    const first = await f.service.prepareRoutineDraft(f.transaction, identity, input)
    const repeated = await f.service.prepareRoutineDraft(f.transaction, identity, input)
    expect(repeated).toEqual({ ...first, created: false })
    expect(f.save).not.toHaveBeenCalled()
    const approve = () => f.service.dispose(identity, CAPTURE_ID, 'make_routine', f.row().triage_request_id,
      actor, { fingerprint: first.draft.fingerprint })
    const saved = WorkCaptureResponseSchema.parse(await approve())
    const replay = WorkCaptureResponseSchema.parse(await approve())
    expect(f.save).toHaveBeenCalledOnce()
    expect(f.save).toHaveBeenCalledWith(TENANT_ID, OWNER_ID, {
      name: fields.name, text: fields.text, cadence: { ...fields.cadence, weekdays: [1, 5] },
    }, undefined, f.transaction)
    expect(saved.capture.destination).toMatchObject({ kind: 'routine', id: ROUTINE_ID, label: fields.name })
    expect(saved.capture.triage.result?.routine_draft).toMatchObject({
      source: command.source, provenance: command.provenance, approved_at: expect.any(String),
    })
    expect(replay).toEqual(saved)
  })

  it('uses only the changed fields from a saved update draft', async () => {
    const f = fixture()
    const proposal = await f.service.prepareRoutineDraft(f.transaction, identity, {
      ...command, targetId: target.id, fields: { text: fields.text },
    })
    expect(proposal.draft).toMatchObject({ target: { ...target, graph_version: 4, updated_at: NEXT_RUN },
      name: target.name, text: fields.text, cadence: { kind: 'daily', time: '08:00' }, changes: ['text'] })
    expect(f.save).not.toHaveBeenCalled()
    await f.service.dispose(identity, CAPTURE_ID, 'make_routine', f.row().triage_request_id,
      actor, { fingerprint: proposal.draft.fingerprint })
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.save).toHaveBeenCalledWith(TENANT_ID, OWNER_ID, { text: fields.text }, target.id, f.transaction)
  })

  it('binds class and daily limit to the displayed draft and applies them only on the owner click', async () => {
    const f = fixture()
    const proposal = await f.service.prepareRoutineDraft(f.transaction, identity, {
      ...command, targetId: target.id, fields: { routine_class: 'waechter', routine_daily_limit: 2 },
    })
    expect(proposal.draft).toMatchObject({ routine_class: 'waechter', routine_daily_limit: 2,
      changes: ['routine_class', 'routine_daily_limit'] })
    expect(f.save).not.toHaveBeenCalled()
    const stored = f.row().triage_result.routine_draft
    stored.routine_daily_limit = 3
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', f.row().triage_request_id,
      actor, { fingerprint: proposal.draft.fingerprint })).rejects.toMatchObject({ code: 'ROUTINE_DRAFT_STALE' })
    expect(f.save).not.toHaveBeenCalled()
    stored.routine_daily_limit = 2
    await f.service.dispose(identity, CAPTURE_ID, 'make_routine', f.row().triage_request_id,
      actor, { fingerprint: proposal.draft.fingerprint })
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.save).toHaveBeenCalledWith(TENANT_ID, OWNER_ID,
      { routine_class: 'waechter', routine_daily_limit: 2 }, target.id, f.transaction)
  })

  it('removes a limit explicitly without changing the existing class or routine fields', async () => {
    const f = fixture()
    f.setRoutineMetadata({ routine_class: 'waechter', routine_daily_limit: 2 })
    const proposal = await f.service.prepareRoutineDraft(f.transaction, identity, {
      ...command, targetId: target.id, fields: { routine_daily_limit: null },
    })
    expect(proposal.draft).toMatchObject({ routine_daily_limit: null, changes: ['routine_daily_limit'] })
    await f.service.dispose(identity, CAPTURE_ID, 'make_routine', f.row().triage_request_id,
      actor, { fingerprint: proposal.draft.fingerprint })
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.save).toHaveBeenCalledWith(TENANT_ID, OWNER_ID,
      { routine_daily_limit: null }, target.id, f.transaction)
  })

  it('rejects mismatched revisions, substituted fields, other principals, marked requests and locked or stale routines', async () => {
    const f = fixture()
    const proposal = await f.service.prepareRoutineDraft(f.transaction, identity, {
      ...command, targetId: target.id, fields: { text: fields.text },
    })
    const revision = f.row().triage_request_id
    const approval = { fingerprint: proposal.draft.fingerprint }
    expect(WorkCaptureDispositionRequestSchema.safeParse({ action: 'make_routine',
      expected_triage_request_id: revision, routine_draft: { ...approval, text: 'other text' } }).success).toBe(false)
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', revision, actor))
      .rejects.toMatchObject({ code: 'ROUTINE_DRAFT_STALE' })
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor, approval)).rejects.toThrow()
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', revision, actor, { fingerprint: '0'.repeat(64) }))
      .rejects.toMatchObject({ code: 'ROUTINE_DRAFT_STALE' })
    for (const [otherTenant, otherOwner] of [[TENANT_ID, HOLDER_ID], [HOLDER_ID, OWNER_ID]]) {
      await expect(f.service.dispose({ tenantId: otherTenant!, ownerUserId: otherOwner! }, CAPTURE_ID, 'make_routine', revision,
        { ...actor, tenantId: otherTenant, actorId: otherOwner! }, approval)).rejects.toMatchObject({ statusCode: 404 })
    }
    testProvenance.mockReturnValueOnce({ run_origin: 'lane_test', test_actor: 'lane:kern-c' })
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', revision, actor, approval))
      .rejects.toMatchObject({ statusCode: 403 })
    f.changeGraph()
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', revision, actor, approval))
      .rejects.toMatchObject({ code: 'ROUTINE_DRAFT_STALE' })
    f.lockRoutine()
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', revision, actor, approval))
      .rejects.toMatchObject({ code: 'ROUTINE_DRAFT_STALE' })
    expect(f.save).not.toHaveBeenCalled()
    expect(f.row()).toMatchObject({ state: 'in_box', destination_routine_id: null })
  })
})

describe('WorkCaptureService routine draft', () => {
  it('gets the routine draft in the existing read call and resolves owner and holder in code', async () => {
    const f = fixture()
    await f.service.analyze(identity, CAPTURE_ID, { request_id: REQUEST_ID }, actor)
    expect(model.calls).toHaveLength(1)
    expect(f.row().triage_status).toBe('proposed')
    expect(f.row().triage_result).toMatchObject({
      schema_version: 1, kind: 'routine', routine_draft: {
        name: 'Weekly plan review', cadence: { kind: 'weekly', time: '08:00', weekdays: [1] },
        holder_agent_id: HOLDER_ID, signoff_user_id: OWNER_ID,
        preparation: { kind: 'previous_evening', time: '18:00' },
      },
    })
    expect(f.agentFilters).toContainEqual(['tenant_id', '=', TENANT_ID])
    expect(f.agentFilters).toContainEqual(['agent_key', '=', 'sara_chief_of_staff'])
    expect(f.row().triage_result.routine_draft.question.choices).toHaveLength(3)
    expect(f.routines()).toHaveLength(0)
  })

  it('sends every routine in the same read call without IDs and maps the last numbered match', async () => {
    const f = fixture()
    const routines = Array.from({ length: 125 }, (_, index) => ({
      id: index === 124 ? ROUTINE_ID : `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `TEST routine ${index + 1}`, description: `TEST assignment ${index + 1}`,
    }))
    f.setExistingRoutines(routines)
    model.response = JSON.stringify({ ...routineModel(), matching_routine_number: 125 })
    await f.service.analyze(identity, CAPTURE_ID, { request_id: REQUEST_ID }, actor)
    expect(model.calls).toHaveLength(1)
    const call = model.calls[0] as any
    const evidence = JSON.parse(call.messages[1].content[0].text)
    expect(evidence.existing_routines).toHaveLength(125)
    expect(evidence.existing_routines[124]).toEqual({ number: 125, name: 'TEST routine 125', assignment: 'TEST assignment 125' })
    expect(JSON.stringify(evidence)).not.toContain(ROUTINE_ID)
    expect(f.routineFilters).toContainEqual(['a.tenant_id', '=', TENANT_ID])
    expect(f.row().triage_result.overlap).toEqual({
      status: 'checked', coverage: 'complete_owner_routines',
      matches: [{ routine_id: ROUTINE_ID, name: 'TEST routine 125' }],
    })
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor))
      .rejects.toMatchObject({ code: 'ROUTINE_ALREADY_EXISTS', statusCode: 409 })
    expect(f.save).not.toHaveBeenCalled()
    expect(f.row().state).toBe('in_box')
  })

  it('records a checked empty scope when no routine matches', async () => {
    const f = fixture()
    await f.service.analyze(identity, CAPTURE_ID, { request_id: REQUEST_ID }, actor)
    expect(f.row().triage_result.overlap).toEqual({
      status: 'checked', coverage: 'complete_owner_routines', matches: [],
    })
  })

  it.each(['context overflow', 'unavailable list'])('does not claim a check after %s', async (reason) => {
    const f = fixture()
    if (reason === 'context overflow') {
      model.contextWindow = 6000
      f.setExistingRoutines([{ id: ROUTINE_ID, name: 'TEST large routine', description: 'TEST assignment '.repeat(10000) }])
    } else f.failRoutineRead()
    await f.service.analyze(identity, CAPTURE_ID, { request_id: REQUEST_ID }, actor)
    expect(f.row().triage_status).toBe('proposed')
    expect(f.row().triage_result.overlap).toEqual({
      status: 'not_checked', coverage: reason === 'context overflow'
        ? 'not_checked_routine_list_exceeds_context' : 'not_checked_routine_list_unavailable',
    })
    const call = model.calls[0] as any
    expect(JSON.parse(call.messages[1].content[0].text).existing_routines).toBeNull()
    expect(model.calls).toHaveLength(1)
  })

  it.each([0, 1, -1, 0.5, '1', undefined])('rejects an invalid or invented routine number: %j', async (number) => {
    const f = fixture()
    model.response = JSON.stringify({ ...routineModel(), matching_routine_number: number })
    await f.service.analyze(identity, CAPTURE_ID, { request_id: REQUEST_ID }, actor)
    expect(f.row().triage_status).toBe('failed')
    expect(f.row().triage_error_code).toBe('invalid_result')
    expect(f.row().triage_result).toBeNull()
  })

  it('keeps one-off proposals valid without a routine draft', async () => {
    model.response = JSON.stringify({ kind: 'one_off', summary: 'Call tomorrow.', first_step: 'Make the call.' })
    const f = fixture()
    await f.service.analyze(identity, CAPTURE_ID, { request_id: REQUEST_ID }, actor)
    expect(f.row().triage_status).toBe('proposed')
    expect(f.row().triage_result).not.toHaveProperty('routine_draft')
    expect(f.save).not.toHaveBeenCalled()
  })

  it.each([
    { kind: 'every_second_tuesday', time: '08:00' },
    { kind: 'weekly', time: '08:00', weekdays: [2], interval: 2 },
  ])('does not silently round an unsupported cadence: %j', async (cadence) => {
    const response = routineModel(cadence)
    response.routine_draft.cadence_note = 'This cadence cannot yet run.'
    response.routine_draft.cadence_suggestion = { kind: 'weekly', time: '08:00', weekdays: [2] }
    model.response = JSON.stringify(response)
    const f = fixture()
    await f.service.analyze(identity, CAPTURE_ID, { request_id: REQUEST_ID }, actor)
    expect(f.row().triage_result.routine_draft).toMatchObject({
      cadence: null, cadence_note: 'This cadence cannot yet run.',
      cadence_suggestion: { kind: 'weekly', time: '08:00', weekdays: [2] },
    })
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor))
      .rejects.toMatchObject({ code: 'CADENCE_UNSUPPORTED', statusCode: 409 })
    expect(f.save).not.toHaveBeenCalled()
  })

  it('creates one routine and returns the same receipt on a repeated disposition', async () => {
    const f = fixture(true)
    const first = await f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor)
    const repeated = await f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor)
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.save).toHaveBeenCalledWith(TENANT_ID, OWNER_ID, expect.objectContaining({
      name: 'Weekly plan review', text: RAW_TEXT, holder_agent_id: HOLDER_ID,
      signoff_user_id: OWNER_ID, report_failures: true,
      preparation: { kind: 'previous_evening', time: '18:00' },
    }), undefined, f.transaction)
    expect(f.routines()).toHaveLength(1)
    expect(f.row()).toMatchObject({ state: 'handed_over', destination_routine_id: ROUTINE_ID, destination_task_id: null })
    expect(first.routine).toEqual({ id: ROUTINE_ID, next_run_at: NEXT_RUN })
    expect(repeated.routine).toEqual(first.routine)
  })

  it('uses explicitly edited supported fields instead of the draft cadence', async () => {
    const f = fixture(true)
    await f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor, {
      name: 'Edited review', cadence: { kind: 'daily', time: '09:30' },
    })
    expect(f.save).toHaveBeenCalledWith(TENANT_ID, OWNER_ID, expect.objectContaining({
      name: 'Edited review', cadence: { kind: 'daily', time: '09:30' },
    }), undefined, f.transaction)
  })

  it('maps a handed-over routine to the public capture destination contract', async () => {
    const f = fixture(true, true)
    const response = WorkCaptureResponseSchema.parse(
      await f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor)
    )
    expect(response.capture.destination).toMatchObject({
      kind: 'routine', id: ROUTINE_ID, label: 'Weekly plan review',
    })
    expect(response.capture.destination?.href).toContain(ROUTINE_ID)
    expect(response.capture.state).toBe('handed_over')
    expect(response.routine).toEqual({ id: ROUTINE_ID, next_run_at: NEXT_RUN })
  })

  it('rejects an unsupported edited cadence without saving anything', async () => {
    const f = fixture(true)
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor, {
      cadence: { kind: 'weekly', time: '08:00', weekdays: [2], interval: 2 },
    })).rejects.toMatchObject({ code: 'CADENCE_UNSUPPORTED', statusCode: 409 })
    expect(f.save).not.toHaveBeenCalled()
    expect(f.routines()).toHaveLength(0)
    expect(f.row().state).toBe('in_box')
  })

  it.each(['save', 'capture update'])('keeps both writes in the same rollback boundary when %s fails', async (failure) => {
    const f = fixture(true)
    if (failure === 'save') f.failSave()
    else f.failCaptureUpdate()
    await expect(f.service.dispose(identity, CAPTURE_ID, 'make_routine', REQUEST_ID, actor)).rejects.toThrow()
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.routines()).toHaveLength(0)
    expect(f.row()).toMatchObject({ state: 'in_box', destination_routine_id: null, destination_task_id: null })
  })
})
