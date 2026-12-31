import { describe, expect, it } from 'vitest'
import { assembleEvidenceResearchReport } from '../EvidenceReportService'

import { sanitizeEvidenceResearchFindingMetadata } from '../../workplanner/EvidenceResearchStore'
import {
  boundSynthesisPack,
  EVIDENCE_SYNTHESIS_PACK_CHARACTERS,
  EVIDENCE_SYNTHESIS_PACK_MINIMUM_CHARACTERS,
  evidenceCitationLabel,
  normalizeEvidenceResearchDeliveryText,
  normalizeEvidenceSynthesisCitations,
} from './ResearchSynthesisSelection'

function finding(metadata: Record<string, unknown>) {
  return {
    source_ref: 'email_message:5a09b5c9-4dad-4408-94ba-679e970557a5',
    source_refs: ['email_message:5a09b5c9-4dad-4408-94ba-679e970557a5'],
    summary: 'Matching indexed email message.',
    metadata,
  } as Parameters<typeof evidenceCitationLabel>[0]
}

describe('evidence-research delivery text normalization', () => {
  it('preserves the existing outer trim and 24,000-character projection byte for byte', () => {
    const input = ` \n\t# Überprüfung\r\n\r\n- **Cafe\u0301**\r\n${'x'.repeat(24_500)}\u00a0 `
    const expected = input.trim().slice(0, 24_000)

    const normalized = normalizeEvidenceResearchDeliveryText(input)

    expect(Buffer.from(normalized ?? '', 'utf8')).toEqual(Buffer.from(expected, 'utf8'))
    expect(normalizeEvidenceResearchDeliveryText(normalized)).toBe(normalized)
  })

  it('keeps the existing null result for non-text and whitespace-only values', () => {
    expect(normalizeEvidenceResearchDeliveryText(undefined)).toBeNull()
    expect(normalizeEvidenceResearchDeliveryText(' \r\n\t ')).toBeNull()
  })
})

describe('synthesis pack bounding', () => {
  const pack = (count: number, chars: number) =>
    Array.from({ length: count }, (_, index) => ({
      source_ref: `email_message:${index}`,
      source_refs: [`email_message:${index}`],
      summary: 'x'.repeat(chars),
      metadata: {},
    })) as never

  it('keeps the pack inside what the stage can finish writing about', () => {
    // A run carrying 311 findings failed all four synthesis attempts with
    // "ended before its completion marker": the model ran out of output before
    // finishing, so the reader got nothing at all. A smaller pack that produces
    // an answer beats a complete one that produces none.
    const bounded = boundSynthesisPack(pack(300, 1_000), 60_000)
    expect(bounded.findings.length).toBeLessThan(300)
    expect(bounded.omitted).toBe(300 - bounded.findings.length)
    const used = bounded.findings.reduce((sum, finding) => sum + finding.summary.length + 120, 0)
    expect(used).toBeLessThanOrEqual(60_000)
  })

  it('leaves a pack that already fits completely untouched', () => {
    // The best answer to date used all 791 of its findings; bounding must not
    // degrade a run that was never at risk.
    const bounded = boundSynthesisPack(pack(40, 200), 60_000)
    expect(bounded.findings).toHaveLength(40)
    expect(bounded.omitted).toBe(0)
  })

  it('shrinks toward a floor as truncated attempts accumulate', () => {
    // The 2026-08-01 runs bounded the pack once, outside the retry loop, so all
    // four attempts received the identical 60,000-character pack and failed
    // identically with "ended before its completion marker". Retrying unchanged
    // input cannot converge; halving per truncated attempt can.
    const perAttempt = [0, 1, 2, 3].map((truncations) =>
      Math.max(
        EVIDENCE_SYNTHESIS_PACK_MINIMUM_CHARACTERS,
        Math.floor(EVIDENCE_SYNTHESIS_PACK_CHARACTERS / 2 ** truncations)
      )
    )
    expect(perAttempt).toEqual([60_000, 30_000, 15_000, 7_500])

    // Each step must actually hand the model less to write about, or the retry
    // is wasted.
    const sizes = perAttempt.map(
      (limit) => boundSynthesisPack(pack(400, 1_000), limit).findings.length
    )
    for (let index = 1; index < sizes.length; index += 1) {
      expect(sizes[index]!).toBeLessThan(sizes[index - 1]!)
    }

    // And the floor holds: never zero findings, however many truncations.
    expect(
      boundSynthesisPack(pack(400, 1_000), perAttempt.at(-1)!).findings.length
    ).toBeGreaterThan(0)
  })

  it('always keeps at least one finding, however large', () => {
    // Returning nothing would turn a large finding into an empty dossier.
    const bounded = boundSynthesisPack(pack(3, 500_000), 60_000)
    expect(bounded.findings).toHaveLength(1)
    expect(bounded.omitted).toBe(2)
  })
})

describe('evidence citation identity', () => {
  it('names the source a reader can actually find', () => {
    // The delivered answer must let a human locate the document. Every one of
    // the 23,264 findings produced by the 2026-07-27/28 runs carried neither a
    // title nor a date, so every citation collapsed to "Source N" (KNO-004,
    // UI-004). Subject and date now survive the candidate-to-finding hop.
    expect(
      evidenceCitationLabel(
        finding({ subject: 'Bitte beachten Sie die Anlage', sent_at: '2023-03-16T15:22:51.000Z' }),
        2
      )
    ).toBe('Bitte beachten Sie die Anlage · 2023-03-16')

    expect(evidenceCitationLabel(finding({ filename: 'Beratungsvertrag 16.03.2023.doc' }), 0)).toBe(
      'Beratungsvertrag 16.03.2023.doc'
    )
  })

  it('falls back to a positional label only when the source is genuinely unnamed', () => {
    expect(evidenceCitationLabel(finding({}), 4)).toBe('Source 5')
  })

  it('persists every field the citation label reads', () => {
    // The real defect was two contracts disagreeing: evidenceCitationLabel read
    // subject/filename/date, and the store's metadata allowlist did not permit
    // them, so the producer was forbidden to keep what the consumer required.
    // Every finding then cited as "Source N". Asserting the label builder alone
    // would not have caught it — this asserts the round trip through the store.
    const authored = {
      subject: 'Bitte beachten Sie die Anlage',
      filename: 'Beratungsvertrag 16.03.2023.doc',
      document_name: 'Beratungsvertrag',
      sent_at: '2023-03-16T15:22:51.000Z',
      received_at: '2023-03-16T15:22:51.000Z',
      effective_timestamp: '2023-03-16T15:22:51.000Z',
    }
    const persisted = sanitizeEvidenceResearchFindingMetadata(authored)

    for (const key of Object.keys(authored)) {
      expect(persisted).toHaveProperty(key)
    }

    // And the label survives the round trip rather than degrading.
    expect(evidenceCitationLabel(finding(persisted), 0)).toBe(
      'Bitte beachten Sie die Anlage · 2023-03-16'
    )
  })

  it('renders citations as labels and never as raw identifiers', () => {
    const normalized = normalizeEvidenceSynthesisCitations(
      'The contract was sent on 16 March 2023 [S1].',
      ['email_message:5a09b5c9-4dad-4408-94ba-679e970557a5'],
      ['Bitte beachten Sie die Anlage · 2023-03-16']
    )

    expect(normalized.answer).toContain('[Bitte beachten Sie die Anlage · 2023-03-16]')
    expect(normalized.answer).not.toContain('email_message:')
    expect(normalized.citedRefs).toEqual(['email_message:5a09b5c9-4dad-4408-94ba-679e970557a5'])
  })

  it('marks a citation the evidence pack cannot support without deleting the line', () => {
    // Dropping the whole Markdown line used to silently remove content the
    // reviewer had already approved.
    const normalized = normalizeEvidenceSynthesisCitations(
      '| Party | Role |\n| Winfred Bieger | Consultant [S9] |',
      ['email_message:5a09b5c9-4dad-4408-94ba-679e970557a5'],
      ['Bitte beachten Sie die Anlage · 2023-03-16']
    )

    expect(normalized.answer).toContain('| Winfred Bieger | Consultant [unverified source] |')
    expect(normalized.answer).toContain('| Party | Role |')
  })
})


describe('Complete chronological report assembly', () => {
  const entry = (date: string | null, activity: string) => ({
    date, participants: ['A', 'B'], topics: ['Project'], activity,
    service_type: 'Review', relevance: 'Project work', classification: 'Supported',
  })
  const source = (index: number) => ({
    title: `Original source ${index}`, kind: 'email_message' as const, entity_type: 'email_message',
    entity_id: `message-${index}`, evidence_ids: [`email_message:message-${index}`], url: `/emails?message=message-${index}`,
  })
  const finding = (index: number, date: string | null, activity: string) => ({
    source_refs: [`email_message:message-${index}`],
    metadata: { report_entry: entry(date, activity), thread_id: 'same-thread', message_id: `message-${index}`, source_read_complete: true },
  })

  it('preserves a document larger than 300k, every source beyond 128, chronology and separate same-thread events', () => {
    const findings = Array.from({ length: 400 }, (_, index) => finding(index, index % 2 ? '2024-06-01' : '2023-06-01', `Activity ${index} ${'x'.repeat(800)}`)).reverse()
    const duplicate = { ...findings[0]!, source_refs: ['email_message:message-400'] }
    const result = assembleEvidenceResearchReport({ title: 'Report', language: 'en', findings: [...findings, duplicate], sources: Array.from({ length: 401 }, (_, index) => source(index)), limitations: [] })
    expect(result.entry_count).toBe(400)
    expect(result.source_refs).toHaveLength(401)
    expect(result.markdown.length).toBeGreaterThan(300_000)
    for (let index = 0; index <= 400; index++) expect(result.markdown).toContain(`/emails?message=message-${index}`)
    expect(result.markdown.indexOf('2023-06-01')).toBeLessThan(result.markdown.indexOf('2024-06-01'))
    expect(result.markdown).toContain('Activity 399')
    expect(result.thread_ids).toEqual(['same-thread'])
    expect(result.reviewed_thread_ids).toEqual(['same-thread'])
    expect(result.markdown).not.toContain('email_message:message-')
    expect(result.markdown).not.toContain('Thread IDs')
    expect(result.limitations).toEqual([])
    expect(assembleEvidenceResearchReport({ title: 'Report', language: 'en', findings: [duplicate, ...findings].reverse(), sources: Array.from({ length: 401 }, (_, index) => source(index)).reverse(), limitations: [] }).markdown).toBe(result.markdown)
  })

  it('names unknown dates, incomplete reads and unresolved sources, and escapes untrusted content', () => {
    const unproven = finding(0, null, '<script>alert(1)</script> [fake](javascript:evil)')
    unproven.metadata.source_read_complete = false
    const result = assembleEvidenceResearchReport({ title: 'Report', language: 'en', findings: [unproven], sources: [{ ...source(0), url: 'javascript:evil' }], limitations: ['Mailbox unavailable'] })
    expect(result.markdown).not.toContain('<script>')
    expect(result.markdown).not.toContain('](javascript:evil)')
    expect(result.markdown).toContain('source link unavailable')
    expect(result.limitations).toContain('Entry 1: evidence-backed date is unknown.')
    expect(result.limitations).toContain('Entry 1: complete source read is not proven.')
    expect(result.limitations).toContain('Mailbox unavailable')
    expect(result.reviewed_thread_ids).toEqual([])
    const readWithoutLink = assembleEvidenceResearchReport({ title: 'Report', findings: [finding(0, '2023-01-01', 'Read event')], sources: [{ ...source(0), url: undefined }], limitations: [] })
    expect(readWithoutLink.reviewed_thread_ids).toEqual(['same-thread'])
    const withoutIdentity = assembleEvidenceResearchReport({ title: 'Report', findings: [finding(0, '2023-01-01', 'Read event')], sources: [], limitations: [] })
    expect(withoutIdentity.reviewed_thread_ids).toEqual([])
  })
})
