import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeCanonicalAgentTool } from '../../../ai-employees/canonical/tools/executor'
import type { CanonicalAgentToolReferenceStore } from '../../../ai-employees/canonical/tools/executor/references'
import {
  EVIDENCE_REPORT_TASK_RESULT_CONTENT,
  evidenceReportService,
  normalizeGeneratedReportMarkdown,
} from '../../../services/EvidenceReportService'
import { contentHash } from '../../../ai-employees/canonical/tools/executor/agentContentProof'

function createReferenceStore(): CanonicalAgentToolReferenceStore {
  return {
    calendarEventRefsById: new Map(),
    calendarEventIdsByRef: new Map(),
    calendarRefsById: new Map(),
    calendarIdsByRef: new Map(),
    calendarSeriesRefsByKey: new Map(),
    calendarSeriesKeysByRef: new Map(),
    webSources: [],
    workspaceSources: [],
    currentTurnWebSources: [],
    currentTurnWorkspaceSources: [],
    latestEvidenceResearch: null,
  }
}

describe('evidence_report_create', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('creates a report from the latest evidence research and remembers clickable sources', async () => {
    const referenceStore = createReferenceStore()
    referenceStore.latestEvidenceResearch = {
      title: 'Contract evidence',
      report_markdown: '# Contract evidence\n\n## Findings\n- Sent by email.',
      sources: [
        {
          title: 'Email: Bitte beachten Sie die Anlage',
          url: '/emails?message=11111111-1111-1111-1111-111111111111&timeframe=all',
          kind: 'email_message',
          entity_type: 'email_message',
          entity_id: '11111111-1111-1111-1111-111111111111',
          evidence_ids: ['ev_1'],
          tool: 'evidence_research_start',
        },
      ],
    }

    const createSpy = vi.spyOn(evidenceReportService, 'create').mockResolvedValue({
      report: {
        title: 'Contract evidence',
        note_id: '22222222-2222-2222-2222-222222222222',
        note_url: '/notes?note=22222222-2222-2222-2222-222222222222',
        pdf_asset_id: null,
        pdf_url: null,
        task_result_id: null,
        formats: ['markdown'],
        source_count: 1,
        note_reused: false,
        pdf_reused: false,
      },
      artifacts: [
        {
          type: 'note',
          title: 'Contract evidence',
          url: '/notes?note=22222222-2222-2222-2222-222222222222',
          created: true,
          reused: false,
          note_id: '22222222-2222-2222-2222-222222222222',
          mime: 'text/markdown',
        },
      ],
      sources: [
        {
          title: 'Report note: Contract evidence',
          url: '/notes?note=22222222-2222-2222-2222-222222222222',
          kind: 'report',
          entity_type: 'note',
          entity_id: '22222222-2222-2222-2222-222222222222',
          evidence_ids: [],
          description: 'Generated Markdown evidence report.',
          purpose: 'result',
        },
      ],
    })

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId: '33333333-3333-3333-3333-333333333333',
        agentId: '44444444-4444-4444-4444-444444444444',
        userId: '55555555-5555-5555-5555-555555555555',
        toolName: 'evidence_report_create',
        payload: { formats: ['markdown'] },
        referenceStore,
      },
      {} as any
    )

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Contract evidence',
        markdown: '# Contract evidence\n\n## Findings\n- Sent by email.',
        formats: ['markdown'],
        sources: [
          expect.objectContaining({
            title: 'Email: Bitte beachten Sie die Anlage',
            url: '/emails?message=11111111-1111-1111-1111-111111111111&timeframe=all',
          }),
        ],
      })
    )
    expect(JSON.parse(resultText).report.note_url).toBe(
      '/notes?note=22222222-2222-2222-2222-222222222222'
    )
    expect(referenceStore.workspaceSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Report note: Contract evidence',
          url: '/notes?note=22222222-2222-2222-2222-222222222222',
          tool: 'evidence_report_create',
          purpose: 'result',
        }),
      ])
    )
  })

  it('attaches proof of the exact task-result content committed by the service', async () => {
    const taskResultId = '66666666-6666-4666-8666-666666666666'
    const committedContent = {
      title: 'Contract evidence',
      content: '# Contract evidence\n\nFinding.',
      content_json: { note_id: '22222222-2222-2222-2222-222222222222' },
    }
    const referenceStore = createReferenceStore()
    referenceStore.latestEvidenceResearch = {
      title: committedContent.title,
      report_markdown: committedContent.content,
      sources: [],
    }
    vi.spyOn(evidenceReportService, 'create').mockResolvedValue({
      report: {
        title: committedContent.title,
        note_id: '22222222-2222-2222-2222-222222222222',
        note_url: '/notes?note=22222222-2222-2222-2222-222222222222',
        pdf_asset_id: null,
        pdf_url: null,
        task_result_id: taskResultId,
        formats: ['markdown'],
        source_count: 0,
        note_reused: false,
        pdf_reused: false,
      },
      artifacts: [],
      sources: [],
      [EVIDENCE_REPORT_TASK_RESULT_CONTENT]: committedContent,
    })

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId: '33333333-3333-3333-3333-333333333333',
        agentId: '44444444-4444-4444-4444-444444444444',
        userId: '55555555-5555-5555-5555-555555555555',
        toolName: 'evidence_report_create',
        payload: { task_id: '77777777-7777-4777-8777-777777777777' },
        referenceStore,
      },
      {} as any
    )
    const result = JSON.parse(resultText)

    expect(result).toMatchObject({
      report: { task_result_id: taskResultId },
      _content_proof: {
        table: 'task_result',
        id: taskResultId,
        before: null,
        after: contentHash('task_result', committedContent),
      },
    })
    expect(Object.getOwnPropertySymbols(result)).toHaveLength(0)
    expect(resultText).not.toContain('evidenceReportTaskResultContent')
  })

  it('refuses implicit research after mail exposure before the report service runs', async () => {
    const referenceStore = createReferenceStore()
    referenceStore.principalMailRead = {
      authUserId: '55555555-5555-5555-5555-555555555555',
    }
    referenceStore.latestEvidenceResearch = {
      title: 'Mail-derived evidence',
      report_markdown: '# Mail-derived evidence\n\nPrivate terms.',
      sources: [],
    }
    const createSpy = vi.spyOn(evidenceReportService, 'create')

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId: '33333333-3333-3333-3333-333333333333',
        agentId: '44444444-4444-4444-4444-444444444444',
        userId: '55555555-5555-5555-5555-555555555555',
        toolName: 'evidence_report_create',
        payload: {
          source: 'latest_evidence_research',
          task_id: '77777777-7777-4777-8777-777777777777',
        },
        referenceStore,
        runtime: {
          sessionId: '66666666-6666-4666-8666-666666666666',
          runId: '77777777-7777-4777-8777-777777777777',
          mailAccessCheck: async () => null,
        },
      },
      {} as any
    )
    const result = JSON.parse(resultText)

    expect(result).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: {
        reason: 'principal_mail_implicit_output_blocked',
        tool_name: 'evidence_report_create',
      },
    })
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('refuses explicit Markdown without an explicit title after mail exposure', async () => {
    const referenceStore = createReferenceStore()
    referenceStore.principalMailRead = {
      authUserId: '55555555-5555-5555-5555-555555555555',
    }
    referenceStore.latestEvidenceResearch = {
      title: 'Mail-derived evidence',
      report_markdown: '# Mail-derived evidence\n\nPrivate terms.',
      sources: [],
    }
    const createSpy = vi.spyOn(evidenceReportService, 'create')

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId: '33333333-3333-3333-3333-333333333333',
        agentId: '44444444-4444-4444-4444-444444444444',
        userId: '55555555-5555-5555-5555-555555555555',
        toolName: 'evidence_report_create',
        payload: {
          source: 'explicit_markdown',
          markdown: '# Explicit report\n\nLabelled before dispatch.',
        },
        referenceStore,
        runtime: {
          sessionId: '66666666-6666-4666-8666-666666666666',
          runId: '77777777-7777-4777-8777-777777777777',
          mailAccessCheck: async () => null,
        },
      },
      {} as any
    )
    const result = JSON.parse(resultText)

    expect(result).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: {
        reason: 'principal_mail_implicit_output_blocked',
        tool_name: 'evidence_report_create',
      },
    })
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('keeps explicit report Markdown available after mail exposure', async () => {
    const referenceStore = createReferenceStore()
    referenceStore.principalMailRead = {
      authUserId: '55555555-5555-5555-5555-555555555555',
    }
    const createSpy = vi.spyOn(evidenceReportService, 'create').mockResolvedValue({
      report: {
        title: 'Explicit report',
        note_id: '22222222-2222-2222-2222-222222222222',
        note_url: '/notes?note=22222222-2222-2222-2222-222222222222',
        pdf_asset_id: null,
        pdf_url: null,
        task_result_id: null,
        formats: ['markdown'],
        source_count: 0,
        note_reused: false,
        pdf_reused: false,
      },
      artifacts: [],
      sources: [],
    })

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId: '33333333-3333-3333-3333-333333333333',
        agentId: '44444444-4444-4444-4444-444444444444',
        userId: '55555555-5555-5555-5555-555555555555',
        toolName: 'evidence_report_create',
        payload: {
          source: 'explicit_markdown',
          title: 'Explicit report',
          markdown: '# Explicit report\n\nLabelled before dispatch.',
        },
        referenceStore,
        runtime: {
          sessionId: '66666666-6666-4666-8666-666666666666',
          runId: '77777777-7777-4777-8777-777777777777',
          mailAccessCheck: async () => null,
        },
      },
      {} as any
    )

    expect(JSON.parse(resultText)).toMatchObject({ report: { title: 'Explicit report' } })
    expect(createSpy).toHaveBeenCalledOnce()
  })

  it('normalizes generated report Markdown without touching fenced content', () => {
    expect(
      normalizeGeneratedReportMarkdown(
        '# Evidence  \n\n\nParagraph with trailing spaces.  \n\n```txt\nkeep\n\nblank\n```\n\n\n## Sources\n'
      )
    ).toBe(
      '# Evidence\n\nParagraph with trailing spaces.\n\n```txt\nkeep\n\nblank\n```\n\n## Sources'
    )
  })

  it('returns a validation error when no report markdown is available', async () => {
    const referenceStore = createReferenceStore()
    const createSpy = vi.spyOn(evidenceReportService, 'create')

    const resultText = await executeCanonicalAgentTool(
      {
        tenantId: '33333333-3333-3333-3333-333333333333',
        agentId: '44444444-4444-4444-4444-444444444444',
        toolName: 'evidence_report_create',
        payload: {},
        referenceStore,
      },
      {} as any
    )

    expect(JSON.parse(resultText)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: expect.stringContaining('Run evidence_research_start first'),
    })
    expect(createSpy).not.toHaveBeenCalled()
  })

  describe('agent session scope', () => {
    const tenantId = '33333333-3333-3333-3333-333333333333'
    const currentSessionId = '66666666-6666-4666-8666-666666666666'
    const currentRunId = '77777777-7777-4777-8777-777777777777'
    const foreignSessionId = '88888888-8888-4888-8888-888888888888'
    const foreignRunId = '99999999-9999-4999-8999-999999999999'

    function recordingStepDb(rows: unknown[] = []) {
      const wheres: unknown[][] = []
      const builder: any = {
        select: () => builder,
        where: (...args: unknown[]) => {
          wheres.push(args)
          return builder
        },
        orderBy: () => builder,
        limit: () => builder,
        execute: async () => rows,
      }
      const db = { selectFrom: vi.fn(() => builder) }
      return { db, wheres }
    }

    function reportResult() {
      return {
        report: {
          title: 'Dossier',
          note_id: '22222222-2222-2222-2222-222222222222',
          note_url: '/notes?note=22222222-2222-2222-2222-222222222222',
          pdf_asset_id: null,
          pdf_url: null,
          task_result_id: null,
          formats: ['markdown'],
          source_count: 0,
          note_reused: false,
          pdf_reused: false,
        },
        artifacts: [],
        sources: [],
      } as any
    }

    async function run(
      payload: Record<string, unknown>,
      options: { runtime?: boolean; rows?: unknown[] } = {}
    ) {
      const { db, wheres } = recordingStepDb(options.rows)
      const createSpy = vi.spyOn(evidenceReportService, 'create').mockResolvedValue(reportResult())
      const resultText = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId: '44444444-4444-4444-4444-444444444444',
          userId: '55555555-5555-5555-5555-555555555555',
          toolName: 'evidence_report_create',
          payload,
          referenceStore: createReferenceStore(),
          ...(options.runtime === false
            ? {}
            : { runtime: { sessionId: currentSessionId, runId: currentRunId } }),
        },
        db as any
      )
      return { result: JSON.parse(resultText), db, wheres, createSpy }
    }

    it('answers another session as NOT_FOUND without reading its steps', async () => {
      const { result, db, createSpy } = await run({
        agent_session_id: foreignSessionId,
        agent_session_run_id: currentRunId,
      })

      expect(result.error_code).toBe('NOT_FOUND')
      expect(db.selectFrom).not.toHaveBeenCalled()
      expect(createSpy).not.toHaveBeenCalled()
    })

    it('answers another run of the current session as NOT_FOUND', async () => {
      const { result, db, createSpy } = await run({
        agent_session_id: currentSessionId,
        agent_session_run_id: foreignRunId,
      })

      expect(result.error_code).toBe('NOT_FOUND')
      expect(db.selectFrom).not.toHaveBeenCalled()
      expect(createSpy).not.toHaveBeenCalled()
    })

    it('answers a named session as NOT_FOUND when the call carries no runtime to compare it to', async () => {
      const { result, db, createSpy } = await run(
        { agent_session_id: currentSessionId, markdown: '# Explicit' },
        { runtime: false }
      )

      expect(result.error_code).toBe('NOT_FOUND')
      expect(db.selectFrom).not.toHaveBeenCalled()
      expect(createSpy).not.toHaveBeenCalled()
    })

    it('hydrates only from the current run of the current session', async () => {
      const { result, db, wheres, createSpy } = await run(
        { agent_session_id: currentSessionId, agent_session_run_id: currentRunId },
        {
          rows: [
            {
              result_json: {
                runtime_references: {
                  latest_evidence_research: {
                    title: 'Dossier',
                    report_markdown: '# Dossier\n\nFinding.',
                    sources: [],
                  },
                },
              },
              normalized_input_json: {},
            },
          ],
        }
      )

      expect(result.report.title).toBe('Dossier')
      expect(db.selectFrom).toHaveBeenCalledWith('agent_session_step')
      expect(wheres).toEqual(
        expect.arrayContaining([
          ['tenant_id', '=', tenantId],
          ['session_id', '=', currentSessionId],
          ['run_id', '=', currentRunId],
        ])
      )
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          markdown: '# Dossier\n\nFinding.',
          agentSessionId: currentSessionId,
          agentSessionRunId: currentRunId,
        })
      )
    })
  })
})
