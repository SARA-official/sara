import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  EvidenceDossierService,
  validateEvidenceDossierInput,
} from '../services/evidence/EvidenceDossierService'
import { EvidenceSynthesizerService } from '../services/evidence/EvidenceSynthesizerService'
import { deriveMirroredMessageEdges } from '../services/prepared-metadata/PreparedSourceChainService'
import {
  buildForensicDossierEvalInput,
  buildForensicEvidenceEvalFixture,
} from './fixtures/forensicEvidenceEvalFixture'

function sourceMessage(id: string, messageId: string | null) {
  return {
    id,
    internet_message_id: messageId,
    message_id_header: messageId,
    subject_normalized: 'synthetic contract',
    from_email_norm: 'sender@example.test',
    to_emails_norm: ['recipient@example.test'],
    cc_emails_norm: [],
    body_hash: 'synthetic-body-hash',
    direction: 'outbound' as const,
    sent_at: new Date('2026-01-01T10:00:00.000Z'),
    received_at: null,
    ingested_at: new Date('2026-01-01T10:01:00.000Z'),
    updated_at: new Date('2026-01-01T10:01:00.000Z'),
  }
}

function claimStatuses(
  result: ReturnType<EvidenceSynthesizerService['synthesize']>
): Record<string, 'supported' | 'partially_supported' | 'unknown' | 'contradicted'> {
  return Object.fromEntries(result.claims.map((claim) => [claim.claim_key, claim.status]))
}

function capturePersistenceDb() {
  const rows = new Map<string, unknown[]>()
  const transaction = {
    insertInto(table: string) {
      const builder = {
        values(value: unknown) {
          rows.set(table, Array.isArray(value) ? value : [value])
          return builder
        },
        onConflict() {
          return builder
        },
        returning() {
          return builder
        },
        async executeTakeFirst() {
          return { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'partial' }
        },
        async execute() {
          return undefined
        },
      }
      return builder
    },
  }
  return {
    db: {
      transaction: () => ({
        execute: (callback: (trx: typeof transaction) => Promise<unknown>) => callback(transaction),
      }),
    },
    rows,
  }
}

describe('M10 generic forensic evidence promotion gate', () => {
  const synthesizer = new EvidenceSynthesizerService()

  it('distinguishes deterministic mirrors from probabilistic candidates', () => {
    const exact = sourceMessage('message-exact', '<synthetic@example.test>')
    const deterministic = deriveMirroredMessageEdges({
      source: exact,
      candidates: [{ ...exact, id: 'message-exact-mirror' }],
    })
    const heuristicSource = sourceMessage('message-heuristic', null)
    const probabilistic = deriveMirroredMessageEdges({
      source: heuristicSource,
      candidates: [
        {
          ...heuristicSource,
          id: 'message-heuristic-mirror',
          sent_at: new Date('2026-01-01T10:02:00.000Z'),
        },
      ],
    })

    expect(deterministic[0]).toMatchObject({
      edge_type: 'mirrored_message',
      confidence_kind: 'deterministic',
      status: 'active',
    })
    expect(probabilistic[0]).toMatchObject({
      edge_type: 'mirrored_message_candidate',
      confidence_kind: 'probabilistic',
      status: 'partial',
      coverage: { attachment_claim_allowed: false },
    })
  })

  it('allows deterministic attachment evidence but never upgrades a probabilistic mirror', () => {
    const deterministic = buildForensicEvidenceEvalFixture({ mirrorConfidence: 'deterministic' })
    const probabilistic = buildForensicEvidenceEvalFixture({
      namespace: 'scenario-beta',
      mirrorConfidence: 'probabilistic',
    })

    const deterministicResult = synthesizer.synthesize({
      traces: [deterministic.trace],
      claims: [deterministic.claims.attachmentSent],
    })
    const probabilisticResult = synthesizer.synthesize({
      traces: [probabilistic.trace],
      claims: [probabilistic.claims.attachmentSent],
    })

    expect(deterministicResult.claims[0].status).toBe('supported')
    expect(probabilisticResult.claims[0].status).toBe('partially_supported')
    expect(probabilisticResult.claims[0].limitations.join(' ')).toContain('probabilistic')
  })

  it('uses source-file metadata as a fallback without converting metadata-only coverage to complete', () => {
    const complete = buildForensicEvidenceEvalFixture({ completeness: 'complete' })
    const metadataOnly = buildForensicEvidenceEvalFixture({
      namespace: 'scenario-metadata',
      completeness: 'metadata_only',
    })

    expect(complete.trace.edges).toContainEqual(
      expect.objectContaining({
        edge_type: 'asset_version_to_source_file_metadata',
        to_ref: complete.refs.sourceFile,
      })
    )
    expect(complete.trace.edges).toContainEqual(
      expect.objectContaining({
        edge_type: 'asset_version_to_extracted_text_state',
        status: 'partial',
      })
    )

    const completeResult = synthesizer.synthesize({
      traces: [complete.trace],
      claims: [complete.claims.sourceFileAvailable],
    })
    const metadataOnlyResult = synthesizer.synthesize({
      traces: [metadataOnly.trace],
      claims: [metadataOnly.claims.sourceFileAvailable],
    })
    expect(completeResult.claims[0].status).toBe('supported')
    expect(metadataOnlyResult.claims[0].status).toBe('partially_supported')
    expect(metadataOnlyResult.claims[0].coverage.source_chain_completeness).toContain(
      'metadata_only'
    )
  })

  it('requires an available rendered page before supporting a visual signature claim', () => {
    const pending = buildForensicEvidenceEvalFixture({ visualStatus: 'queued' })
    const available = buildForensicEvidenceEvalFixture({
      namespace: 'scenario-visual',
      visualStatus: 'available',
    })

    const pendingResult = synthesizer.synthesize({
      traces: [pending.trace],
      claims: [pending.claims.signatureVisible],
    })
    const availableResult = synthesizer.synthesize({
      traces: [available.trace],
      claims: [available.claims.signatureVisible],
      visualVerifications: [
        {
          page_ref: available.refs.visualPage,
          verification_status: 'visibly_signed',
          current: true,
        },
      ],
    })
    expect(pendingResult.claims[0]).toMatchObject({
      status: 'partially_supported',
      visual_page_refs: [],
    })
    expect(availableResult.claims[0]).toMatchObject({
      status: 'supported',
      visual_page_refs: [available.refs.visualPage],
    })
  })

  it('does not turn proof of sending into proof of reading or acceptance', () => {
    const withoutConfirmation = buildForensicEvidenceEvalFixture()
    const withConfirmation = buildForensicEvidenceEvalFixture({
      namespace: 'scenario-confirmed',
      includeIndependentConfirmation: true,
    })

    const unconfirmed = synthesizer.synthesize({
      traces: [withoutConfirmation.trace],
      claims: [withoutConfirmation.claims.attachmentSent, withoutConfirmation.claims.messageRead],
    })
    const confirmed = synthesizer.synthesize({
      traces: [withConfirmation.trace],
      claims: [withConfirmation.claims.messageRead],
    })

    expect(unconfirmed.claims[0].status).toBe('supported')
    expect(unconfirmed.claims[1].status).toBe('partially_supported')
    expect(unconfirmed.claims[1].limitations.join(' ')).toContain('independent')
    expect(confirmed.claims[0].status).toBe('supported')
  })

  it('persists the complete audit inventory and explicit strong false-positive exclusion', async () => {
    const fixture = buildForensicEvidenceEvalFixture({ includeIndependentConfirmation: true })
    const synthesis = synthesizer.synthesize({
      traces: [fixture.trace],
      claims: Object.values(fixture.claims),
      visualVerifications: [
        {
          page_ref: fixture.refs.visualPage,
          verification_status: 'visibly_signed',
          current: true,
        },
      ],
    })
    const input = buildForensicDossierEvalInput(fixture, claimStatuses(synthesis))
    validateEvidenceDossierInput(input)

    const { db, rows } = capturePersistenceDb()
    const result = await new EvidenceDossierService(db as never).create(input)

    expect(result).toMatchObject({ created: true, status: 'partial' })
    expect(rows.get('evidence_dossier_claim')).toHaveLength(4)
    expect(rows.get('evidence_dossier_chain')).toHaveLength(1)
    expect(rows.get('evidence_dossier_file')).toHaveLength(1)
    expect(rows.get('evidence_dossier_person')).toHaveLength(1)
    expect(rows.get('evidence_dossier_false_positive')).toEqual([
      expect.objectContaining({
        disposition: 'excluded',
        strength_score: 0.91,
        exclusion_reason: 'The candidate belongs to a different company and source chain.',
      }),
    ])
    expect(rows.get('evidence_dossier_limitation')).toHaveLength(1)
    expect(rows.get('evidence_dossier_reproduction_step')).toHaveLength(2)
  })

  it('keeps runtime behavior independent from the historical benchmark fixture', () => {
    const runtimeFiles = [
      'services/evidence/EvidenceSynthesizerService.ts',
      'services/evidence/EvidenceDossierService.ts',
      'services/prepared-metadata/PreparedSourceChainService.ts',
      'workplanner/CaseResearchPlanBuilder.ts',
      'workplanner/CaseResearchWorkPlannerNodeExecutors.ts',
      'toolbroker/CaseResearchBrokerService.ts',
    ]
    const forbiddenFixtureTokens = [
      'ormavo',
      'winfred bieger',
      'auftragsbestatigung',
      'auftragsbestätigung',
      'evidence-report-vertrag',
    ]
    const sourceRoot = resolve(process.cwd(), 'src')

    for (const relativePath of runtimeFiles) {
      const source = readFileSync(resolve(sourceRoot, relativePath), 'utf8').toLowerCase()
      for (const token of forbiddenFixtureTokens) expect(source).not.toContain(token)
    }

    const first = buildForensicEvidenceEvalFixture({ namespace: 'fixture-one' })
    const second = buildForensicEvidenceEvalFixture({ namespace: 'unrelated-fixture-two' })
    const statuses = (fixture: typeof first) =>
      synthesizer
        .synthesize({ traces: [fixture.trace], claims: Object.values(fixture.claims) })
        .claims.map((claim) => claim.status)
    expect(statuses(first)).toEqual(statuses(second))
  })
})
