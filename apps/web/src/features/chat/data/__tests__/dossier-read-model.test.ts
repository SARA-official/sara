/**
 * The dossier is built from the backend's result projection and from nothing else.
 *
 * The run below keeps the transitional resolved-source shape used by older run payloads. The
 * canonical entity-source shape is covered separately with sanitized API-equivalent rows. The two
 * "renders smaller" expectations (no summary, no facts) are documented gaps and are asserted so
 * that the day the endpoint publishes them, a test says so instead of the card silently changing.
 */

import { describe, expect, it } from 'vitest'

import type { EvidenceResearchRunDetail } from '@/lib/chat-queries'

import { dossierExportAvailable, toDossierSourceViews, toDossierView } from '../dossier-read-model'

const RUN = {
  id: 'run-7',
  status: 'completed_with_warnings',
  question: 'Welche Fristen nennt der Rahmenvertrag?',
  status_message: null,
  coverage_status: 'partial',
  completed_at: '2026-08-12T09:30:00.000Z',
  report_available: true,
  sources: [
    {
      ref: 'email_message:1',
      kind: 'evidence_ref',
      source_kind: 'email_message',
      title: 'Rahmenvertrag 2024',
      occurred_at: '2026-01-04T08:00:00.000Z',
      sender: 'einkauf@example.test',
      recipients: [],
      parent_ref: null,
    },
    {
      ref: 'email_attachment:2',
      kind: 'evidence_ref',
      source_kind: 'email_attachment',
      title: null,
      resolution_failed: true,
    },
  ],
  coverage: {
    requested_goal: 'sufficient',
    status: 'partial',
    completed: { count: 2, scopes: [] },
    pending: { count: 0, scopes: [] },
    blocked: { count: 1, scopes: ['node:mailbox_sales:BLOCKED'] },
    uncovered: { count: 2, scopes: ['node:archive_2023'] },
    limitations: ['Zwei Postfächer waren nicht erreichbar.'],
  },
  interim_result: {
    schema: 'sara.evidence-research.interim.v2',
    coverage_goal: 'sufficient',
    coverage_status: 'partial',
    counts: { candidates: 5, findings: 2, source_counts: {} },
    findings: [
      {
        finding_key: 'finding-kuendigung',
        finding_kind: 'fact',
        claim_status: 'supported',
        summary: 'Die Kündigungsfrist beträgt drei Monate zum Quartalsende.',
        source_refs: ['email_message:1'],
      },
      {
        finding_key: 'finding-nachtrag',
        finding_kind: 'limitation',
        claim_status: 'unsupported',
        summary: 'Kein Nachtrag gefunden.',
        source_refs: [],
      },
    ],
    finding_count_omitted: 0,
    limitations: ['Zwei Postfächer waren nicht erreichbar.'],
  },
} as unknown as EvidenceResearchRunDetail

describe('dossier availability', () => {
  it('produces no card while the run is still working', () => {
    expect(toDossierView({ ...RUN, status: 'running' } as EvidenceResearchRunDetail)).toBeNull()
    expect(toDossierView({ ...RUN, status: 'failed' } as EvidenceResearchRunDetail)).toBeNull()
  })

  it('produces no card for a missing run', () => {
    expect(toDossierView(null)).toBeNull()
    expect(toDossierView(undefined)).toBeNull()
  })

  it('offers an export only when the backend says a report exists', () => {
    expect(dossierExportAvailable(RUN)).toBe(true)
    expect(
      dossierExportAvailable({ ...RUN, report_available: false } as EvidenceResearchRunDetail)
    ).toBe(false)
  })
})

describe('dossier projection', () => {
  const dossier = toDossierView(RUN, { byline: 'Completed 12.08.2026' })

  it('takes the research question as the title, verbatim', () => {
    expect(dossier?.title).toBe('Welche Fristen nennt der Rahmenvertrag?')
  })

  it('renders smaller where the endpoint publishes nothing', () => {
    /* The answer prose lives in `result_json` / `report_markdown`, which the run endpoint reduces
       to `report_available`. No label/value projection exists for the numbers section either. */
    expect(dossier?.summary).toBe('')
    expect(dossier?.facts).toEqual([])
  })

  it('maps one finding to one claim and cites the source it came from', () => {
    expect(dossier?.evidence).toEqual([
      {
        id: 'finding-kuendigung',
        claim: 'Die Kündigungsfrist beträgt drei Monate zum Quartalsende.',
        quote: null,
        attribution: null,
        source: { sourceId: 'email_message:1', ordinal: 1 },
      },
    ])
  })

  it('reports coverage as the backend measured it', () => {
    expect(dossier?.coverage).toEqual({ status: 'partial', sourceCount: 2, gapCount: 3 })
  })

  it('names gaps in the backend sentences and never from run-internal scopes', () => {
    expect(dossier?.gaps).toEqual([
      { id: 'gap-1', missing: 'Zwei Postfächer waren nicht erreichbar.', needed: null },
    ])
  })

  it('carries the byline the caller formatted', () => {
    expect(dossier?.byline).toBe('Completed 12.08.2026')
    expect(toDossierView(RUN)?.byline).toBeNull()
  })

  it('reads complete coverage from either of the backend words for it', () => {
    for (const coverageStatus of ['complete', 'sufficient']) {
      const view = toDossierView({
        ...RUN,
        coverage_status: coverageStatus,
      } as EvidenceResearchRunDetail)
      expect(view?.coverage.status).toBe('complete')
    }
  })

  it('reads the transitional flat coverage buckets too', () => {
    const view = toDossierView({
      ...RUN,
      coverage: { status: 'partial', uncovered_count: 4, blocked_count: 1 },
    } as unknown as EvidenceResearchRunDetail)

    expect(view?.coverage.gapCount).toBe(5)
  })

  it('survives a run with no interim projection at all', () => {
    const view = toDossierView({
      id: 'run-8',
      status: 'completed',
      question: 'Frage',
      sources: [],
    } as unknown as EvidenceResearchRunDetail)

    expect(view).toMatchObject({
      id: 'run-8',
      evidence: [],
      gaps: [],
      coverage: { status: 'unknown', sourceCount: 0, gapCount: 0 },
    })
  })

  it('never projects technical completion with zero sources as evidence completeness', () => {
    const view = toDossierView({
      ...RUN,
      status: 'completed',
      coverage_status: 'complete',
      sources: [],
    } as unknown as EvidenceResearchRunDetail)

    expect(view?.coverage).toEqual({ status: 'unknown', sourceCount: 0, gapCount: 3 })
  })

  it('keeps an explicit partial status when the run has zero resolved sources', () => {
    const view = toDossierView({
      ...RUN,
      status: 'completed_with_warnings',
      coverage_status: 'partial',
      coverage: {
        status: 'partial',
        completed: { count: 0, scopes: [] },
        pending: { count: 0, scopes: [] },
        blocked: { count: 0, scopes: [] },
        uncovered: { count: 0, scopes: [] },
      },
      sources: [],
      interim_result: { findings: [], limitations: [] },
    } as unknown as EvidenceResearchRunDetail)

    expect(view?.coverage).toEqual({ status: 'partial', sourceCount: 0, gapCount: 0 })
  })
})

describe('dossier sources', () => {
  const sources = toDossierSourceViews(RUN)

  it('uses the backend ref as the row identity so a citation opens the same source', () => {
    expect(sources.map((source) => [source.id, source.ordinal])).toEqual([
      ['email_message:1', 1],
      ['email_attachment:2', 2],
    ])
  })

  it('translates the resolved kind into the token the rail segments by', () => {
    expect(sources.map((source) => source.kind)).toEqual(['email', 'attachment'])
  })

  it('keeps a source the backend could not resolve — a source that could not be read is news', () => {
    expect(sources[1]).toMatchObject({ title: '', entityType: 'email_attachment' })
  })

  it('projects all 324 canonical entity sources and resolves their explicit evidence aliases', () => {
    const canonicalSources = Array.from({ length: 324 }, (_, index) => ({
      description: `Source description ${index + 1}`,
      entity_id: `entity-${index + 1}`,
      entity_type: index === 0 ? 'email_message' : 'asset',
      evidence_ids: [`evidence-${index + 1}`],
      kind: index === 0 ? 'email_message' : 'asset',
      title: index === 1 ? null : `Source ${index + 1}`,
      url: `https://example.test/source-${index + 1}`,
    }))
    const canonicalRun = {
      ...RUN,
      id: 'canonical-run',
      sources: canonicalSources,
      interim_result: {
        findings: [
          {
            finding_key: 'finding-canonical-source',
            finding_kind: 'fact',
            summary: 'A sanitized finding.',
            source_refs: ['evidence-1'],
          },
        ],
      },
    } as unknown as EvidenceResearchRunDetail

    const projectedSources = toDossierSourceViews(canonicalRun)
    const view = toDossierView(canonicalRun)

    expect(projectedSources).toHaveLength(324)
    expect(projectedSources[0]).toMatchObject({
      id: 'dossier-source-1',
      ordinal: 1,
      title: 'Source 1',
      url: 'https://example.test/source-1',
      kind: 'email',
      entityType: 'email_message',
      entityId: 'entity-1',
    })
    expect(projectedSources[1]).toMatchObject({
      id: 'dossier-source-2',
      title: '',
      kind: 'document',
      entityType: 'asset',
      entityId: 'entity-2',
    })
    expect(view?.coverage.sourceCount).toBe(324)
    expect(view?.evidence[0]?.source).toEqual({
      sourceId: 'dossier-source-1',
      ordinal: 1,
    })
    expect(
      toDossierSourceViews({
        ...canonicalRun,
        sources: [{}],
      } as unknown as EvidenceResearchRunDetail)
    ).toMatchObject([{ id: 'dossier-source-1', title: '', entityType: null, entityId: null }])
  })
})


describe('readable source coverage mapper', () => {
  it('preserves every human DTO label, reason and next step verbatim without reading internal scopes', () => {
    const searched = ['  E-Mails seit 2024  ', 'Dateien', 'Weitere Notizen']
    const skipped = [{ source: 'Kalender', reason: 'Zugriff fehlt; bitte freigeben.' }]
    const nextStep = 'Bitte das Archiv freigeben; es läuft keine weitere Recherche.'
    const view = toDossierView({ ...RUN, sources: [], searched_sources: searched,
      skipped_sources: skipped, next_step: nextStep, source_coverage_complete: false })
    expect(view?.sourceCoverage).toEqual({ searchedSources: searched, skippedSources: skipped,
      nextStep, complete: false })
    expect(view?.coverage.status).toBe('unknown')
  })

  it('keeps missing legacy coverage unknown and does not derive labels from node scopes', () => {
    expect(toDossierView({ ...RUN, sources: [] })?.sourceCoverage).toBeUndefined()
    expect(toDossierView({ ...RUN, sources: [], searched_sources: ['E-Mails'] })?.sourceCoverage)
      .toEqual({ searchedSources: ['E-Mails'], skippedSources: null, nextStep: null, complete: null })
  })

  it('carries explicit complete and empty arrays without inventing result sources', () => {
    const view = toDossierView({ ...RUN, sources: [], searched_sources: [], skipped_sources: [],
      next_step: 'Die Recherche ist beendet.', source_coverage_complete: true })
    expect(view?.sourceCoverage).toEqual({ searchedSources: [], skippedSources: [],
      nextStep: 'Die Recherche ist beendet.', complete: true })
    expect(view?.coverage.sourceCount).toBe(0)
  })
})

describe('research index audit is not a content claim', () => {
  it('keeps the real finding and combines coverage audit into one numeric German disclosure', () => {
    const input = { ...RUN, interim_result: { ...RUN.interim_result,
      coverage_audit: { messages_checked: 545, messages_with_indexed_participants: 542, messages_without_indexed_participants: 3 },
      findings: [RUN.interim_result!.findings![0], ...Array.from({ length: 50 }, (_, i) => ({
        finding_key: `index-${i}`, finding_kind: 'coverage', claim_status: 'supported',
        summary: 'Verified 4 indexed participant reference(s) for this message.',
      }))],
      limitations: ['Coverage is not complete; absence of a finding is not evidence of absence.'],
    }, coverage: { ...RUN.coverage, completed: { count: 27 }, pending: { count: 1 }, blocked: { count: 2 } } } as EvidenceResearchRunDetail
    const view = toDossierView(input, { includeInterim: true })!
    expect(view.evidence).toHaveLength(1)
    expect(view.evidence[0].claim).toContain('Kündigungsfrist')
    expect(view.coverageAudit).toContain('545 Mailkandidaten geprüft, 542 mit indexierten Beteiligtenverweisen, 3 ohne')
    expect(view.gaps[0].missing).toContain('27 von 30 erfassten Suchbereichen abgeschlossen; 1 offen, 2 blockiert')
    expect(JSON.stringify(view)).not.toContain('Verified')
    expect(JSON.stringify(view)).not.toContain('Coverage is not complete')
  })

  it('does not infer all-run audit totals from a legacy bounded preview', () => {
    const view = toDossierView({ ...RUN, interim_result: { findings: [
      { finding_kind: 'coverage', summary: 'Verified 4 indexed participant reference(s) for this message.' },
    ], finding_count_omitted: 559 } } as unknown as EvidenceResearchRunDetail, { includeInterim: true })!
    expect(view.evidence).toEqual([])
    expect(view.coverageAudit).toContain('1 Prüfvermerke in dieser Ansicht; die Gesamtzahl wurde nicht gemeldet')
    expect(view.omittedFindingCount).toBe(559)
  })
})
