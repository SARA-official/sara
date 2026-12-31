import { describe, expect, it, vi } from 'vitest'
const reviseMocks = vi.hoisted(() => ({
  pinForNewArtifact: vi.fn(async () => ({ key: 'business', version: 5, pin: 'business@5' })),
  resolveTemplate: vi.fn(async () => ({
    key: 'business', version: 5, outline_instruction: 'Build a concise deck.',
    record: { name: 'Business', layout_hints: {} },
  })),
  createOutlineModel: vi.fn(() => ({ complete: vi.fn(async () => ({ text: JSON.stringify({ schema: 'presentation.v1', title: 'Handwritten revised', slides: [{ layout: 'title', title: 'Handwritten revised' }] }) })) })),
  buildOutline: vi.fn(async () => ({
    info: { mode: 'facts' },
    spec: { schema: 'presentation.v1', title: 'Revised from source', slides: [{ layout: 'title', title: 'Revised from source', body: 'Summary' }] },
  })),
  gateFit: vi.fn(async (_tenant: string, spec: unknown) => ({ kind: 'fits', spec })),
  renderOperation: vi.fn(async () => undefined),
  persistCard: vi.fn(async () => undefined),
}))
vi.mock('../../../../config/env', () => ({
  env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }),
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))
vi.mock('../../../../artifacts/templates/ArtifactTemplateService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../artifacts/templates/ArtifactTemplateService')>()),
  ArtifactTemplateService: class {
    pinForNewArtifact = reviseMocks.pinForNewArtifact
    resolve = reviseMocks.resolveTemplate
  },
}))
vi.mock('../../../../services/audio-presentation/audioPresentationOutlineModel', () => ({
  createOutlineModel: reviseMocks.createOutlineModel,
}))
vi.mock('../../../../services/AudioPresentationSettingsService', () => ({
  audioPresentationSettingsService: {
    getEffective: async () => ({
      outline_model_profile: { value: 'primary' },
      outline_thinking: { value: 'medium' },
    }),
  },
}))
vi.mock('../../../../services/audio-presentation/audioPresentationOutline', () => ({
  buildPresentationOutline: reviseMocks.buildOutline,
}))
vi.mock('./artifactCreatePresentationFit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./artifactCreatePresentationFit')>()),
  gatePresentationSpecForFit: reviseMocks.gateFit,
}))
vi.mock('../../../../artifacts/worker/renderPersistence', () => ({
  createArtifactRenderOperation: reviseMocks.renderOperation,
}))
vi.mock('./artifactCreate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./artifactCreate')>()),
  persistCanonicalArtifactCard: reviseMocks.persistCard,
}))

import {
  executeCanonicalAgentPresentationReviseTool,
  transcriptFromTrace,
} from './presentationRevise'
import type { CanonicalAgentExecutorContext } from './shared'

const PAYLOAD = { artifact_id: 'art_2kdxj3fmqh8n7bpzq4sw6v', instruction: 'Folie 3 kürzer' }

function context(userId: string | null, payload = PAYLOAD): CanonicalAgentExecutorContext {
  return {
    input: {
      tenantId: '11111111-1111-4111-8111-111111111111',
      agentId: '33333333-3333-4333-8333-333333333333',
      userId,
      toolName: 'presentation_revise' as never,
      payload,
      runtime: {
        sessionId: '55555555-5555-4555-8555-555555555555',
        runId: '66666666-6666-4666-8666-666666666666',
        toolCallId: 'call_1',
        chatThreadId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    },
    db: {} as never,
    parsed: { data: payload },
  }
}

function artifactDb(originalSourceKind?: string, originalRevisionNumber: string | number = '1', templatePin = 'business@5') {
  return {
    selectFrom: () => {
      let selected: string[] = []
      return {
        select(columns: string | string[]) { selected = Array.isArray(columns) ? columns : [columns]; return this },
        where() { return this },
        orderBy() { return this },
        limit() { return this },
        executeTakeFirst: async () => selected.includes('template_pin')
          ? { template_pin: templatePin }
          : selected.includes('source_kind')
            ? (originalSourceKind ? { source_kind: originalSourceKind, revision_number: originalRevisionNumber } : undefined)
            : undefined,
      }
    },
  }
}

describe('presentation_revise executor', () => {
  it('applies compound rename through canonical outline assembly and preserves title on template-only revisions', async () => {
    const { buildPresentationOutline } = await vi.importActual<typeof import('../../../../services/audio-presentation/audioPresentationOutline')>(
      '../../../../services/audio-presentation/audioPresentationOutline'
    )
    const oldTitle = 'Immobilien und Steuern: Strategische Vorteile'
    const newTitle = 'Immobilien und Steuern — zehn Folien'
    const instruction = [
      'Drei Änderungen an dieser Präsentation, Vorlage unverändert lassen (minutes weiter verwenden, keine neue Vorlage):',
      '1) Folie 3 kürzen: auf das Wesentliche zusammenfassen, keine neuen Aussagen ergänzen.',
      '2) Die Präsentation soll danach genau 10 Folien umfassen. Bestehende Folien beibehalten und Reihenfolge sinnvoll erhalten; nur durch Kürzen oder Zusammenfassen auf 10 kommen, nicht durch Erfinden neuer Inhalte.',
      '3) Titel der Präsentation ändern in: „Immobilien und Steuern — zehn Folien“.',
      'Alle anderen Folien, Inhalte und Notizen unverändert übernehmen.',
    ].join('\n')
    for (const change of [{ instruction, title: newTitle },
      { instruction: 'Nur die aktuelle Vorlage minutes beibehalten, Titel und Inhalte unverändert übernehmen.', title: oldTitle }]) {
      const oldRevision = '95c95a3c-8f86-4f88-b373-e6ff12aba53b'
      const slides = Array.from({ length: 10 }, (_, i) => ({ layout: 'title' as const,
        title: i === 2 ? 'Steuerliche Komplexität als Chance' : `Bestehende Folie ${i + 1}`,
        notes: `Vollständige Notizen ${i + 1}\n\nQuelle: „Umsatz stieg.“\n\nQuelle: „Umsatz stieg.“` }))
      const source = { schema: 'presentation.v1', spec: { schema: 'presentation.v1', title: oldTitle,
        template: 'minutes', template_version: 1, slides } }
      const original = structuredClone(source)
      const artifact = { id: 'instance-id', public_id: PAYLOAD.artifact_id, artifact_type: 'presentation', title: oldTitle,
        current_revision: { id: oldRevision, source_kind: 'system_created', source_json: source,
          outputs: [{ format: 'pdf' }, { format: 'pptx' }] } }
      const appendRevision = vi.fn(async () => ({ artifact_ref: PAYLOAD.artifact_id,
        revision_ref: 'ee1ebac0-fc33-4939-a12a-35ceb88f5b70', operation_ref: null, state: 'queued', outputs: [], warnings: [] }))
      const resolve = vi.fn(async () => artifact)
      const requests: Array<{ purpose: string; user: string }> = []
      const model = {
        describe: async () => ({ provider: 'fixture', model: 'fixture', context_window: 100_000, profile_source: 'fixture' }),
        complete: async (request: { purpose: string; user: string }) => {
          requests.push(request)
          return { stop_reason: 'final', text: JSON.stringify(request.purpose === 'facts'
            ? { decisions: [], risks: [{ text: 'Umsatz stieg.', quote: 'Umsatz stieg.' }], next_steps: [], numbers: [] }
            : { schema: 'presentation.v1', title: change.title, slides: slides.map((slide, index) => ({ ...slide, sources: index === 0 ? [] : ['S1'], covers: [] })) }) }
        },
      }
      reviseMocks.createOutlineModel.mockReturnValueOnce(model as never)
      reviseMocks.buildOutline.mockImplementationOnce(buildPresentationOutline as never)
      reviseMocks.resolveTemplate.mockResolvedValueOnce({ key: 'minutes', version: 1,
        outline_instruction: 'Build a concise deck.', record: { name: 'Minutes', layout_hints: {} } })
      const result = await executeCanonicalAgentPresentationReviseTool({
        ...context('22222222-2222-4222-8222-222222222222', { ...PAYLOAD, instruction: change.instruction }),
        db: artifactDb('system_created', '1', 'minutes@1') as never,
      }, async () => ({ revisionSource: async () => ({ job_id: 'job-id', template_pin: 'minutes@1',
        trace: { requests: [{ purpose: 'facts', user: '<transcript>\nS1: Umsatz stieg.\n</transcript>' }] },
        source: { kind: 'text' }, recording_name: 'Sitzung', instruction: 'Neue Präsentation',
        outline_model_profile: 'primary', outline_thinking: 'medium',
      }) }) as never, (() => ({ resolve, appendRevision })) as never)
      expect(result).toContain('reused stored source and grounding checks')
      expect(JSON.parse(result!)).toMatchObject({ partial: true, incomplete: [expect.objectContaining({
        code: 'FACTS_NOT_IN_PRESENTATION', message: expect.stringContaining('Umsatz stieg.'),
      })] })
      const outlineRequest = requests.find(request => request.purpose === 'outline')!.user
      expect(outlineRequest).toContain(change.instruction)
      expect(outlineRequest).toContain('Preserve its existing deck title exactly unless the request asks to change it')
      expect(outlineRequest).toContain(oldTitle)
      expect(outlineRequest).not.toContain('Title of the deck (use it as given)')
      expect(appendRevision).toHaveBeenCalledWith(PAYLOAD.artifact_id,
        expect.objectContaining({ spec: expect.objectContaining({ title: change.title, slides: expect.arrayContaining(slides.map(slide => expect.objectContaining(slide))),
          template: 'minutes', template_version: 1 }) }), 'agent_created', 1,
        expect.objectContaining({ tenant_id: '11111111-1111-4111-8111-111111111111',
          owner_user_id: '22222222-2222-4222-8222-222222222222' }),
        expect.objectContaining({ expected_revision_ref: oldRevision, template_pin: 'minutes@1' }))
      expect((appendRevision.mock.calls[0] as unknown[])[1]).toHaveProperty('spec.slides.length', 10)
      expect(((appendRevision.mock.calls[0] as unknown[])[1] as { spec: { slides: unknown[] } }).spec.slides).toEqual(slides)
      expect(source).toEqual(original)
      expect(artifact.title).toBe(oldTitle)
    }
  })

  it('revises the stored audio writer envelope without changing its source or artifact ownership', async () => {
    const oldRevision = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const newRevision = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const artifact = {
      id: 'instance-id', public_id: PAYLOAD.artifact_id, artifact_type: 'presentation', title: 'Original',
      current_revision: {
        id: oldRevision,
        source_json: { schema: 'presentation.v1', spec: { schema: 'presentation.v1', title: 'Original', slides: [{ layout: 'title', title: 'Original', body: 'Summary' }] } },
        source_kind: 'system_created',
        outputs: [{ format: 'pdf' }, { format: 'pptx' }],
      },
    }
    const receipt = {
      artifact_ref: PAYLOAD.artifact_id, revision_ref: newRevision, operation_ref: null,
      state: 'queued', outputs: [], warnings: [],
    }
    const originalSource = structuredClone(artifact.current_revision.source_json)
    const resolve = vi.fn(async () => artifact)
    const appendRevision = vi.fn(async () => receipt)
    const db = artifactDb('system_created')
    reviseMocks.renderOperation.mockClear()
    reviseMocks.persistCard.mockClear()
    reviseMocks.buildOutline.mockClear()
    const result = await executeCanonicalAgentPresentationReviseTool(
      { ...context('22222222-2222-4222-8222-222222222222'), db: db as never },
      async () => ({ revisionSource: async () => ({
        job_id: 'job-id', template_pin: 'business@1',
        trace: { requests: [{ purpose: 'facts', user: '<transcript>\nS1: Umsatz stieg.\n</transcript>' }] },
        source: { kind: 'text' }, transcript: { status: 'complete', language: 'de', duration_seconds: 12, missing_ranges: [] },
        recording_name: 'Sitzung', instruction: 'Neue Präsentation', outline_model_profile: 'primary', outline_thinking: 'medium',
      }) }) as never,
      (() => ({ resolve, appendRevision })) as never
    )
    expect(result).toContain('reused stored source and grounding checks')
    expect(artifact.current_revision.source_json).toEqual(originalSource)
    expect(resolve).toHaveBeenCalledWith(PAYLOAD.artifact_id, expect.objectContaining({
      tenant_id: '11111111-1111-4111-8111-111111111111',
      owner_user_id: '22222222-2222-4222-8222-222222222222',
    }))
    expect(reviseMocks.buildOutline).toHaveBeenCalledWith(expect.objectContaining({
      transcript: expect.objectContaining({ text: 'Umsatz stieg.' }),
      template: expect.objectContaining({ version: 5 }),
    }))
    expect(appendRevision).toHaveBeenCalledWith(
      PAYLOAD.artifact_id,
      expect.objectContaining({ spec: expect.objectContaining({ template_version: 5 }) }),
      'agent_created', 1,
      expect.objectContaining({ owner_user_id: '22222222-2222-4222-8222-222222222222' }),
      expect.objectContaining({ expected_revision_ref: oldRevision, template_pin: 'business@5' })
    )
    expect(reviseMocks.renderOperation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      artifactId: 'instance-id', revisionId: newRevision,
    }))
    expect(reviseMocks.persistCard).toHaveBeenCalledWith(expect.objectContaining({
      receipt: expect.objectContaining({ artifact_ref: PAYLOAD.artifact_id, revision_ref: newRevision }),
    }))
  })

  it('revises an agent-created presentation without claiming stored-source grounding', async () => {
    const oldRevision = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const newRevision = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const resolve = vi.fn(async () => ({
      id: 'instance-id', public_id: PAYLOAD.artifact_id, artifact_type: 'presentation', title: 'Original',
      current_revision: {
        id: oldRevision,
        source_json: { schema: 'presentation.v1', title: 'Original', slides: [{ layout: 'title', title: 'Original', body: 'Summary' }] },
        source_kind: 'agent_created', outputs: [{ format: 'pdf' }, { format: 'pptx' }],
      },
    }))
    const receipt = { artifact_ref: PAYLOAD.artifact_id, revision_ref: newRevision, operation_ref: null, state: 'queued', outputs: [], warnings: [] }
    const appendRevision = vi.fn(async () => receipt)
    const db = artifactDb('agent_created')
    reviseMocks.renderOperation.mockClear()
    reviseMocks.persistCard.mockClear()
    const result = await executeCanonicalAgentPresentationReviseTool(
      { ...context('22222222-2222-4222-8222-222222222222'), db: db as never },
      async () => ({ revisionSource: async () => null }) as never,
      (() => ({ resolve, appendRevision })) as never
    )
    expect(result).toContain('no stored sources; revised without source grounding')
    expect(reviseMocks.createOutlineModel).toHaveBeenCalled()
    expect(appendRevision).toHaveBeenCalledWith(PAYLOAD.artifact_id, expect.anything(), 'agent_created', 1,
      expect.anything(), expect.objectContaining({ expected_revision_ref: oldRevision }))
    expect(reviseMocks.renderOperation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ revisionId: newRevision }))
    expect(reviseMocks.persistCard).toHaveBeenCalledWith(expect.objectContaining({ receipt: expect.objectContaining({ revision_ref: newRevision }) }))
  })

  it.each([
    ['system_created', '1'],
    ['unknown', '1'],
    ['agent_created', '2'],
    [undefined, undefined],
  ] as const)(
    'refuses to treat a later agent revision as source-free when origin row is %s / revision %s',
    async (originalSourceKind, originalRevisionNumber) => {
      const resolve = vi.fn(async () => ({
        id: 'instance-id', public_id: PAYLOAD.artifact_id, artifact_type: 'presentation', title: 'Original',
        current_revision: {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          revision_number: '2',
          source_json: { schema: 'presentation.v1', spec: { schema: 'presentation.v1', title: 'Grounded', slides: [{ layout: 'title', title: 'Grounded' }] } },
          source_kind: 'agent_created', outputs: [{ format: 'pdf' }],
        },
      }))
      const appendRevision = vi.fn()
      reviseMocks.createOutlineModel.mockClear()
      const result = await executeCanonicalAgentPresentationReviseTool(
        { ...context('22222222-2222-4222-8222-222222222222'), db: artifactDb(originalSourceKind, originalRevisionNumber) as never },
        async () => ({ revisionSource: async () => null }) as never,
        (() => ({ resolve, appendRevision })) as never
      )
      expect(result).toContain('revision_source_unavailable')
      expect(reviseMocks.createOutlineModel).not.toHaveBeenCalled()
      expect(appendRevision).not.toHaveBeenCalled()
    }
  )

  it('refuses a found source job whose stored trace is missing instead of treating the revision as source-free', async () => {
    const resolve = vi.fn(async () => ({
      id: 'instance-id', public_id: PAYLOAD.artifact_id, artifact_type: 'presentation', title: 'Original',
      current_revision: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        source_json: { schema: 'presentation.v1', spec: { schema: 'presentation.v1', title: 'Grounded', slides: [{ layout: 'title', title: 'Grounded' }] } },
        source_kind: 'agent_created', outputs: [{ format: 'pdf' }],
      },
    }))
    const appendRevision = vi.fn()
    reviseMocks.createOutlineModel.mockClear()
    const result = await executeCanonicalAgentPresentationReviseTool(
      { ...context('22222222-2222-4222-8222-222222222222'), db: artifactDb('system_created') as never },
      async () => ({ revisionSource: async () => ({
        job_id: 'job-id', template_pin: 'business@1', trace: { requests: [] },
      }) }) as never,
      (() => ({ resolve, appendRevision })) as never
    )
    expect(result).toContain('revision_source_unavailable')
    expect(reviseMocks.createOutlineModel).not.toHaveBeenCalled()
    expect(appendRevision).not.toHaveBeenCalled()
  })

  it('deduplicates repeated complete facts sources and rejects conflicting copies', () => {
    const facts = '<transcript>\nS1: Budget ist 40.000 Euro.\n</transcript>'
    expect(transcriptFromTrace({ requests: [
      { purpose: 'facts', user: facts },
      { purpose: 'facts', user: `previous answer\n\n${facts}` },
    ] })).toBe('Budget ist 40.000 Euro.')
    expect(transcriptFromTrace({ requests: [
      { purpose: 'facts', user: facts },
      { purpose: 'facts', user: '<transcript>\nS2: Termine sind Freitag.\n</transcript>' },
    ] })).toBeNull()
  })

  it('reconstructs complete summary-mode source parts in order and rejects missing parts', () => {
    const first = 'Part 1 of 2 of the source text "Notizen":\n\nS1: Budget ist 40.000 Euro.'
    const second = 'Part 2 of 2 of the source text "Notizen":\n\nS2: Termine sind Freitag.'
    expect(transcriptFromTrace({ requests: [
      { purpose: 'summary', user: second },
      { purpose: 'summary', user: first },
      { purpose: 'summary', user: first },
    ] })).toBe('Budget ist 40.000 Euro.\nTermine sind Freitag.')
    expect(transcriptFromTrace({ requests: [
      { purpose: 'summary', user: first },
    ] })).toBeNull()
  })

  it('refuses a run without an acting user before opening artifact services', async () => {
    const createService = vi.fn()
    const result = await executeCanonicalAgentPresentationReviseTool(
      context(null),
      vi.fn() as never,
      createService as never
    )
    expect(JSON.parse(result!).detected.tool_name).toBe('presentation_revise')
    expect(createService).not.toHaveBeenCalled()
  })

  it('does not expose an artifact that the owner-scoped reader refuses', async () => {
    const resolve = vi.fn(async () => {
      throw Object.assign(new Error('not accessible'), { code: 'REFERENCE_NOT_ACCESSIBLE' })
    })
    const result = await executeCanonicalAgentPresentationReviseTool(
      context('22222222-2222-4222-8222-222222222222'),
      vi.fn() as never,
      (() => ({ resolve, appendRevision: vi.fn() })) as never
    )
    expect(resolve).toHaveBeenCalledWith(
      PAYLOAD.artifact_id,
      expect.objectContaining({ owner_user_id: '22222222-2222-4222-8222-222222222222' })
    )
    expect(JSON.parse(result!).error_code).toBe('NOT_FOUND')
  })
})
