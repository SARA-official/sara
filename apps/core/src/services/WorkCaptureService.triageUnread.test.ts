/**
 * Triage must no longer fail as a whole when one attachment has no complete text: the proposal is
 * built from what IS readable and every attachment that contributed nothing is named in the saved
 * `triage_result.unread_attachments` with a plain reason. Only when NOTHING is readable (no typed
 * text and no attachment text) does the triage still fail with `media_unavailable`.
 *
 * Harness: no database, no AI provider, no AssetService. The Kysely surface `analyze` touches
 * (transaction, `work_capture` select/update, and the three raw media-link/lock queries) is faked,
 * AssetService contexts and the model gateway are injected per scenario, and the assertions read
 * the `triage_status` / `triage_result` / `triage_error_code` patch the service persists.
 * `toCaptureDtos` (the read-model projection, not the behaviour under test) is stubbed on the
 * instance so the assertions stay on the persisted columns.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { WorkCaptureTriageResultSchema } from '@sara/contracts'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '22222222-2222-4222-8222-222222222222'
const CAPTURE_ID = '33333333-3333-4333-8333-333333333333'
const ASSET_ID = '44444444-4444-4444-8444-444444444444'
const VERSION_ID = '55555555-5555-4555-8555-555555555555'
const SLOT_ID = '66666666-6666-4666-8666-666666666666'
const REQUEST_ID = 'triage-request-1'

const state = vi.hoisted(() => ({
  linkRows: [] as Array<Record<string, unknown>>,
  mediaContexts: new Map<string, Record<string, unknown>>(),
  gatewayResponse: { stop_reason: 'final', final_text: '{}' },
  gatewayCalls: 0,
  gatewayInputs: [] as any[],
  promptContexts: [] as any[],
  authorizeCalls: 0,
}))

vi.mock('../ai-employees/canonical/promptContext', async () => {
  const actual = await vi.importActual<any>('../ai-employees/canonical/promptContext')
  return { ...actual, loadCanonicalPromptContext: vi.fn(async (_db, actor) => {
    state.promptContexts.push(actor)
    return { user_language: { primary_language: 'de', ui_locale: 'en' }, temporal_context: { time_zone: 'Europe/Vienna', source: 'settings' }, workspace_identity_block: '<workspace_identity>verified capture owner</workspace_identity>' }
  }) }
})

vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('./DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (_context: unknown, work: () => unknown) => work(),
}))
vi.mock('./AssetService', () => ({
  assetService: {
    authorizeWorkCaptureProcessing: vi.fn(async () => {
      state.authorizeCalls += 1
    }),
    getWorkCaptureMediaContext: vi.fn(async ({ assetId }: { assetId: string }) => {
      const context = state.mediaContexts.get(assetId)
      if (!context) throw new Error(`No media context configured for ${assetId}`)
      return context
    }),
  },
}))
vi.mock('../ai-runtime/profiles/RuntimeProfileResolver', () => ({
  runtimeProfileResolver: {
    resolve: vi.fn(async () => ({
      profile: { max_tokens: 1_024, thinking_enabled: true, reasoning_enabled: true,
        reasoning_effort: 'max', thinking_config: { thinking_budget: 262144 } },
      capability: { contextWindow: 200_000 },
    })),
  },
}))
vi.mock('../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class {
    async generate(input: any) {
      state.gatewayInputs.push(input)
      state.gatewayCalls += 1
      return state.gatewayResponse
    }
  },
}))
vi.mock('./providerEgress', () => ({ providerCompletionTimeoutMs: () => 60_000 }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: { logMutation: vi.fn() } }))
vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn() }),
}))
vi.mock('./NoteService', async (importOriginal) => ({
  ...await importOriginal<typeof import('./NoteService')>(),
  noteService: {},
}))
vi.mock('./TaskService', () => ({ taskService: {} }))
vi.mock('./prepared-work/WorkCaptureJobCancellation', () => ({
  cancelWorkCaptureAssetJobs: vi.fn(),
}))

import { WorkCaptureService } from './WorkCaptureService'

type AttachmentContext = {
  state: string
  coverage?: string
  text?: string | null
  mime?: string | null
}

type Scenario = {
  rawText: string
  filename: string
  context: AttachmentContext
}

function makeFixture(scenario: Scenario) {
  state.linkRows = [
    {
      capture_id: CAPTURE_ID,
      id: ASSET_ID,
      slot_id: SLOT_ID,
      asset_status: 'ready',
      asset_deleted_at: null,
      version_id: VERSION_ID,
      version_status: 'ready',
      version_deleted_at: null,
      filename: scenario.filename,
    },
  ]
  state.mediaContexts = new Map([
    [
      ASSET_ID,
      {
        captureId: CAPTURE_ID,
        assetId: ASSET_ID,
        assetVersionId: VERSION_ID,
        state: scenario.context.state,
        coverage: scenario.context.coverage ?? null,
        text: scenario.context.text ?? null,
        mime: scenario.context.mime ?? null,
      },
    ],
  ])

  let current: Record<string, unknown> = {
    id: CAPTURE_ID,
    tenant_id: TENANT_ID,
    owner_user_id: OWNER_ID,
    state: 'in_box',
    deleted_at: null,
    source_kind: 'media',
    raw_text: scenario.rawText,
    media_manifest: [{ slot_id: SLOT_ID, filename: scenario.filename }],
    triage_status: 'pending',
    triage_request_id: null,
    triage_requested_at: null,
    triage_result: null,
    triage_error_code: null,
    triage_decision_at: null,
  }
  const updates: Array<Record<string, unknown>> = []

  const rawRows = (text: string) => {
    if (text.includes('FOR UPDATE OF v')) {
      return state.linkRows
        .filter((row) => row.version_id !== null)
        .map((row) => ({ version_id: row.version_id }))
    }
    if (text.includes('FOR UPDATE OF a')) return [{ id: ASSET_ID }]
    if (text.includes('work_capture_slot_id IS NOT NULL')) return state.linkRows
    return []
  }

  const executor: any = {
    transformQuery: (node: unknown) => node,
    compileQuery: (node: any) => ({
      sql: (node.sqlFragments ?? []).join(' '),
      parameters: node.parameters ?? [],
      query: node,
    }),
    executeQuery: async (compiled: any) => ({ rows: rawRows(compiled.sql) }),
    withPlugins: () => executor,
  }

  const selectFrom = (table: string) => {
    const query: any = {}
    for (const method of [
      'select',
      'selectAll',
      'where',
      'whereRef',
      'forUpdate',
      'orderBy',
      'limit',
      'offset',
      'innerJoin',
    ]) {
      query[method] = () => query
    }
    query.executeTakeFirst = async () => (table === 'work_capture' ? current : undefined)
    query.execute = async () => (table === 'work_capture' ? [current] : [])
    return query
  }

  const updateTable = (table: string) => {
    if (table !== 'work_capture') throw new Error(`Unexpected update table ${table}`)
    let patch: Record<string, unknown> = {}
    const query: any = {}
    for (const method of ['where', 'whereRef', 'returningAll']) {
      query[method] = () => query
    }
    query.set = (values: Record<string, unknown>) => {
      patch = values
      return query
    }
    query.executeTakeFirst = async () => {
      updates.push(patch)
      current = { ...current, ...patch }
      return current
    }
    return query
  }

  const db: any = {
    getExecutor: () => executor,
    transaction: () => ({ execute: async (work: (trx: any) => unknown) => work(db) }),
    selectFrom,
    updateTable,
    insertInto: () => {
      throw new Error('Triage must not insert rows')
    },
  }

  const service = new WorkCaptureService(db, {} as never, {} as never, (async () => {
    throw new Error('Presentation is not part of triage')
  }) as never)
  // Read-model projection only: the assertions below read the persisted columns instead.
  ;(service as any).toCaptureDtos = async (_executor: unknown, _identity: unknown, rows: any[]) =>
    rows.map((row) => ({
      id: row.id,
      triage_status: row.triage_status,
      triage_result: row.triage_result,
      triage_error_code: row.triage_error_code,
    }))

  return { service, updates }
}

async function runTriage(scenario: Scenario) {
  const { service, updates } = makeFixture(scenario)
  const capture = await service.analyze(
    { tenantId: TENANT_ID, ownerUserId: OWNER_ID },
    CAPTURE_ID,
    { request_id: REQUEST_ID } as never,
    { actorType: 'user', actorId: OWNER_ID, tenantId: TENANT_ID } as never
  )
  const persisted = updates.at(-1)
  if (!persisted) throw new Error('No triage result was persisted')
  return { capture: capture as any, persisted }
}

beforeEach(() => {
  state.gatewayCalls = 0
  state.gatewayInputs = []
  state.promptContexts = []
  state.authorizeCalls = 0
  state.gatewayResponse = {
    stop_reason: 'final',
    final_text: JSON.stringify({
      kind: 'one_off',
      summary: 'Angebot prüfen und Termin vorschlagen.',
      first_step: 'Rückfrage an den Anbieter senden.',
    }),
  }
})

describe('WorkCaptureService.analyze — attachments without complete text', () => {
  it('proposes from the typed text and names an image attachment as image_without_text', async () => {
    const { capture, persisted } = await runTriage({
      rawText: 'Angebot vom Fotografen prüfen',
      filename: 'angebot-foto.png',
      context: { state: 'unavailable', mime: 'image/png' },
    })

    // The success patch writes no error code; the row still carries the null the claim wrote.
    expect(capture.triage_error_code).toBeNull()
    expect(persisted.triage_status).toBe('proposed')
    expect(state.promptContexts).toEqual([{ tenantId: TENANT_ID, userId: OWNER_ID }])
    expect(state.gatewayCalls).toBe(1)
    expect(state.gatewayInputs[0].resolved_profile.profile).toMatchObject({
      max_tokens: 1_024, thinking_enabled: false, reasoning_enabled: false,
      reasoning_effort: null, thinking_config: {},
    })
    const system = state.gatewayInputs[0].messages[0].content[0].text
    expect(system).toContain('<primary_language>de</primary_language>')
    expect(system).toContain('<time_zone>Europe/Vienna</time_zone>')
    expect(system).toContain('<workspace_identity>verified capture owner</workspace_identity>')
    expect(system).toContain('Choose exactly one kind: one_off, project, or routine.')
    expect(system).toContain('fresh-message language, else primary_language then ui_locale')
    const result = WorkCaptureTriageResultSchema.parse(persisted.triage_result)
    expect(result.unread_attachments).toEqual([
      { slot_id: SLOT_ID, filename: 'angebot-foto.png', reason: 'image_without_text' },
    ])
  })

  it('names an attachment whose extraction is still owed as text_pending', async () => {
    const { persisted } = await runTriage({
      rawText: 'Vertrag durchlesen',
      filename: 'vertrag.pdf',
      context: { state: 'not_ready', mime: 'application/pdf' },
    })

    expect(persisted.triage_status).toBe('proposed')
    const result = WorkCaptureTriageResultSchema.parse(persisted.triage_result)
    expect(result.unread_attachments).toEqual([
      { slot_id: SLOT_ID, filename: 'vertrag.pdf', reason: 'text_pending' },
    ])
  })

  it('names an incomplete extraction as text_unreadable instead of failing with content_incomplete', async () => {
    const { persisted } = await runTriage({
      rawText: 'Notizen zur Besprechung',
      filename: 'mitschnitt.mp3',
      context: { state: 'incomplete', coverage: 'incomplete', text: null, mime: 'audio/mpeg' },
    })

    expect(persisted.triage_status).toBe('proposed')
    const result = WorkCaptureTriageResultSchema.parse(persisted.triage_result)
    expect(result.unread_attachments).toEqual([
      { slot_id: SLOT_ID, filename: 'mitschnitt.mp3', reason: 'text_unreadable' },
    ])
    expect(persisted.triage_error_code).not.toBe('content_incomplete')
  })

  it('still fails with media_unavailable when nothing at all is readable', async () => {
    const { persisted } = await runTriage({
      rawText: '   ',
      filename: 'foto.png',
      context: { state: 'unavailable', mime: 'image/png' },
    })

    expect(persisted.triage_status).toBe('failed')
    expect(persisted.triage_error_code).toBe('media_unavailable')
    expect(persisted.triage_result).toBeNull()
    // The attachment was really read and found unreadable — not an empty manifest by accident.
    expect(state.authorizeCalls).toBe(1)
    expect(state.gatewayCalls).toBe(0)
  })
})

describe('WorkCaptureService.makePresentation', () => {
  it('forwards an explicit transcript choice and returns the canonical no-job choice result', async () => {
    const startPresentation = vi.fn(async () => ({
      status: 'needs_choice' as const,
      asset_id: ASSET_ID,
      transcript: {
        available_since: '2026-10-10T10:00:00.000Z',
        model: 'model-name',
        asset_id: ASSET_ID,
        name: 'aufnahme.mp3',
      },
      options: [
        { id: 'reuse' as const, label: 'Transkript verwenden' },
        { id: 'fresh' as const, label: 'Neu transkribieren' },
      ],
      question: 'Soll ich es verwenden oder neu transkribieren?',
    }))
    const db = {
      selectFrom: () => {
        const query = {
          select: () => query,
          where: () => query,
          executeTakeFirst: async () => ({ id: ASSET_ID }),
        }
        return query
      },
    }
    const service = new WorkCaptureService(db as never, {} as never, {} as never, startPresentation)
    ;(service as any).findById = async () => ({ id: CAPTURE_ID, deleted_at: null })
    ;(service as any).toCaptureDtos = async () => [{ id: CAPTURE_ID }]

    const result = await service.makePresentation(
      { tenantId: TENANT_ID, ownerUserId: OWNER_ID },
      CAPTURE_ID,
      {
        action: 'make_presentation',
        asset_id: ASSET_ID,
        transcript: 'fresh',
      } as never,
      { actorType: 'user', actorId: OWNER_ID, tenantId: TENANT_ID } as never
    )

    expect(startPresentation).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: ASSET_ID,
        transcript: 'fresh',
        origin: { kind: 'work_capture', captureId: CAPTURE_ID },
      })
    )
    expect(result.presentation).toMatchObject({ status: 'needs_choice', asset_id: ASSET_ID })
    expect(result.presentation).not.toHaveProperty('job_id')
  })
})
