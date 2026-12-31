import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { STATUS_TRANSLATION_KEY } from '@sara/contracts'
import {
  CHAT_TOOL_DISPLAY_KEY_BY_NAME,
  DISPLAY_KEYS,
  type DisplayDescriptor,
  type DisplayKey,
  type DisplayKeyParamMap,
} from '@sara/contracts'
import { hatDiscoveryStageDisplay, hatDiscoverySubstageDisplay } from '../HatDiscoveryService'
import {
  evidenceResearchEventPersistencePayload,
  evidenceResearchHandoffSemanticFields,
  evidenceResearchProgressDisplay as runProgressDisplay,
  withEvidenceResearchRunDisplay,
} from '../EvidenceResearchRunService'
import { buildImportProductStatus } from '../ImportProductStatusService'
import {
  ObjectContextPackService,
  objectFieldDisplay,
} from '../prepared-metadata/ObjectIntelligenceServices'
import {
  evidenceResearchProgressDisplay,
  evidenceResearchInterimOutput,
  evidenceResearchResultReadyDisplay,
  workPlannerEvidenceResearchProgressDisplay,
} from '../../workplanner/EvidenceResearchStore'

const EXPECTED_HAT_STAGES = [
  ['queued', 'Queued', STATUS_TRANSLATION_KEY.queued],
  ['initializing', 'Preparing analysis', 'employees.discovery.stage.preparingAnalysis'],
  [
    'resolving_accounts',
    'Checking connected mailbox accounts',
    'employees.discovery.stage.checkingConnectedMailboxAccounts',
  ],
  [
    'loading_messages',
    'Loading imported messages for this analysis',
    'employees.discovery.stage.loadingImportedMessages',
  ],
  ['bundling', 'Grouping emails into conversations', 'employees.discovery.stage.groupingEmails'],
  [
    'scoring_bundles',
    'Scoring conversations for business relevance',
    'employees.discovery.stage.scoringConversations',
  ],
  [
    'adjudicating_suspicious_bundles',
    'Reviewing borderline conversations',
    'employees.discovery.stage.reviewingBorderlineConversations',
  ],
  [
    'persisting_bundles',
    'Saving retained conversation bundles',
    'employees.discovery.stage.savingConversationBundles',
  ],
  [
    'clustering',
    'Finding communication communities',
    'employees.discovery.stage.findingCommunicationCommunities',
  ],
  [
    'ai_refinement',
    'Refining hat names and ownership',
    'employees.discovery.stage.refiningHatNamesAndOwnership',
  ],
  [
    'persisting_candidates',
    'Saving hat suggestions',
    'employees.discovery.stage.savingHatSuggestions',
  ],
  ['completed', 'Finished', STATUS_TRANSLATION_KEY.completed],
  ['failed', 'Failed', STATUS_TRANSLATION_KEY.failed],
] as const

const EXPECTED_OBJECT_FIELDS = [
  ['object.title', 'Title', 'knowledge.object.field.title'],
  ['asset.filename', 'Filename', 'knowledge.object.field.filename'],
  ['asset.mime_type', 'MIME type', 'knowledge.object.field.mimeType'],
  ['asset.size_bytes', 'Size bytes', 'knowledge.object.field.sizeBytes'],
  ['asset.text_exists', 'Text exists', 'knowledge.object.field.textExists'],
  ['asset.text_quality', 'Text quality', 'knowledge.object.field.textQuality'],
  ['document.has_native_text', 'Has native text', 'knowledge.object.field.hasNativeText'],
  ['document.has_ocr_text', 'Has OCR text', 'knowledge.object.field.hasOcrText'],
  [
    'document.has_noisy_hidden_text',
    'Has noisy hidden text',
    'knowledge.object.field.hasNoisyHiddenText',
  ],
  ['document.type', 'Document type', 'knowledge.object.field.documentType'],
  ['invoice.number', 'Invoice number', 'knowledge.object.field.invoiceNumber'],
  ['invoice.issue_date', 'Invoice issue date', 'knowledge.object.field.invoiceIssueDate'],
  ['invoice.due_date', 'Invoice due date', 'knowledge.object.field.invoiceDueDate'],
  ['refund.amount', 'Refund amount', 'knowledge.object.field.refundAmount'],
  ['invoice.amount_due', 'Amount due', 'knowledge.object.field.amountDue'],
  ['refund.currency', 'Refund currency', 'knowledge.object.field.refundCurrency'],
  ['invoice.currency', 'Invoice currency', 'knowledge.object.field.invoiceCurrency'],
  ['refund.requested', 'Refund requested', 'knowledge.object.field.refundRequested'],
  ['submission.number', 'Submission number', 'knowledge.object.field.submissionNumber'],
  ['bank.iban', 'IBAN', 'knowledge.object.field.iban'],
  ['bank.bic', 'BIC', 'knowledge.object.field.bic'],
  ['signature.present', 'Signature present', 'knowledge.object.field.signaturePresent'],
  ['signature.signer', 'Signer', 'knowledge.object.field.signer'],
  ['invoice.customer_email', 'Customer email', 'knowledge.object.field.customerEmail'],
  ['document.page_count', 'Page count', 'knowledge.object.field.pageCount'],
] as const

describe('stable display keys', () => {
  it('publishes a unique typed registry including every shared status key', () => {
    expect(new Set(DISPLAY_KEYS).size).toBe(DISPLAY_KEYS.length)
    expect(DISPLAY_KEYS).toEqual(expect.arrayContaining(Object.values(STATUS_TRANSLATION_KEY)))
    expectTypeOf<DisplayKey>().toEqualTypeOf<keyof DisplayKeyParamMap>()
    expectTypeOf<
      DisplayDescriptor<'chat.research.progress.workPlannerStatus'>['params']
    >().toEqualTypeOf<{ status: string }>()
  })

  it('publishes localized catalogue entries for every chat tool display key', () => {
    const catalogues = ['en', 'de'].map(
      (locale) =>
        JSON.parse(
          readFileSync(join(__dirname, `../../../../web/messages/${locale}/chat.json`), 'utf8')
        ) as Record<string, unknown>
    )

    for (const displayKey of Object.values(CHAT_TOOL_DISPLAY_KEY_BY_NAME)) {
      expect(DISPLAY_KEYS).toContain(displayKey)
      const path = displayKey.replace(/^chat\./, '').split('.')
      for (const catalogue of catalogues) {
        const value = path.reduce<unknown>(
          (current, segment) =>
            current && typeof current === 'object' && !Array.isArray(current)
              ? (current as Record<string, unknown>)[segment]
              : undefined,
          catalogue
        )
        expect(value, displayKey).toEqual(expect.any(String))
      }
    }
  })

  it('preserves every Hat Discovery label and emits stable keys and params', () => {
    for (const [stage, label, key] of EXPECTED_HAT_STAGES) {
      expect(hatDiscoveryStageDisplay(stage)).toEqual({ label, key, params: {} })
      expect(DISPLAY_KEYS).toContain(key)
    }

    const first = hatDiscoveryStageDisplay('provider_scan_alpha')
    const second = hatDiscoveryStageDisplay('provider_scan_beta')
    expect(first.label).toBe('provider_scan_alpha')
    expect(second.label).toBe('provider_scan_beta')
    expect(first.key).toBe(second.key)
    expect(first.params).toEqual({ stage: 'provider_scan_alpha' })
    expect(second.params).toEqual({ stage: 'provider_scan_beta' })
  })

  it('preserves Hat Discovery substage labels without deriving keys from prose', () => {
    expect(hatDiscoverySubstageDisplay('Loading run context')).toEqual({
      label: 'Loading run context',
      key: 'employees.discovery.substage.loadingRunContext',
      params: {},
    })
    expect(hatDiscoverySubstageDisplay('Checking possible tool and system noise').key).toBe(
      'employees.discovery.substage.checkingToolAndSystemNoise'
    )
    expect(hatDiscoverySubstageDisplay('Improving ambiguous candidates').key).toBe(
      'employees.discovery.substage.improvingAmbiguousCandidates'
    )

    const first = hatDiscoverySubstageDisplay('Provider pass one')
    const second = hatDiscoverySubstageDisplay('Provider pass two')
    expect(first.key).toBe(second.key)
    expect(first.params).not.toEqual(second.params)
  })

  it('emits stable import status keys while preserving all legacy labels', () => {
    const cases = [
      [{ status: 'running' as const }, 'Importing', 'operations.import.status.importing'],
      [
        { status: 'partial' as const },
        'Needs continuation',
        'operations.import.status.needsContinuation',
      ],
      [
        { status: 'failed' as const, canContinue: false },
        'Needs support',
        'operations.import.status.needsSupport',
      ],
      [
        { status: 'success' as const, downstreamStale: 1 },
        'Stuck',
        'operations.import.status.stuck',
      ],
      [
        { status: 'success' as const, downstreamFailed: 1 },
        'Needs support',
        'operations.import.status.needsSupport',
      ],
      [
        { status: 'success' as const, downstreamPending: 1, workerFresh: true },
        'Processing',
        'operations.import.status.processing',
      ],
      [
        { status: 'success' as const, downstreamPending: 1, workerFresh: false },
        'Delayed',
        'operations.import.status.delayed',
      ],
      [{ status: 'success' as const }, 'Complete', 'operations.import.status.complete'],
    ] as const

    for (const [input, label, key] of cases) {
      const result = buildImportProductStatus({ accountName: 'Workspace A', ...input })
      expect(result.product_status_label).toBe(label)
      expect(result.product_status_key).toBe(key)
      expect(DISPLAY_KEYS).toContain(key)
      expect(result.product_status_params).toEqual({})
    }

    const first = buildImportProductStatus({ status: 'running', accountName: 'Workspace A' })
    const second = buildImportProductStatus({ status: 'running', accountName: 'Workspace B' })
    expect(first.product_status_key).toBe(second.product_status_key)
    expect(first.product_status_detail).not.toBe(second.product_status_detail)
  })

  it('emits stable Evidence Research keys across dynamic progress values', () => {
    expect(
      runProgressDisplay({ progressKey: 'queued', progressLabel: 'Queued evidence research' })
    ).toEqual({ progress_label_key: STATUS_TRANSLATION_KEY.queued, progress_label_params: {} })
    expect(
      runProgressDisplay({
        progressKey: 'completed',
        progressLabel: 'Research completed',
        status: 'completed_with_warnings',
      })
    ).toEqual({
      progress_label_key: STATUS_TRANSLATION_KEY.completed_with_warnings,
      progress_label_params: {},
    })
    const run = withEvidenceResearchRunDisplay({
      id: 'run-1',
      status: 'running',
      progress_key: 'running',
      progress_label: 'Research is running',
    })
    expect({ ...run }).toEqual({
      id: 'run-1',
      status: 'running',
      progress_key: 'running',
      progress_label: 'Research is running',
      progress_label_key: STATUS_TRANSLATION_KEY.running,
      progress_label_params: {},
    })
    expect(run.progress_label_key).toBe(STATUS_TRANSLATION_KEY.running)
    expect(run.progress_label_params).toEqual({})
    expect(JSON.parse(JSON.stringify(run))).toMatchObject({
      progress_label_key: STATUS_TRANSLATION_KEY.running,
      progress_label_params: {},
    })

    const first = evidenceResearchProgressDisplay({
      coverageStatus: 'in_progress',
      counts: { candidates: 2, findings: 1, source_counts: { document: 1 } },
      coverage: { completed: { count: 1 }, pending: { count: 2 }, blocked: { count: 0 } },
    })
    const second = evidenceResearchProgressDisplay({
      coverageStatus: 'blocked',
      counts: { candidates: 9, findings: 4, source_counts: { document: 3 } },
      coverage: { completed: { count: 2 }, pending: { count: 1 }, blocked: { count: 1 } },
    })
    expect(first.progress_label).toBe(
      'Searching 1 of 3 sources · 2 candidates · 1 findings · 1 documents'
    )
    expect(first.progress_label_key).toBe(second.progress_label_key)
    expect(first.progress_label_params).not.toEqual(second.progress_label_params)

    expect(workPlannerEvidenceResearchProgressDisplay('waiting_for_background')).toEqual({
      progress_label: 'Evidence research waiting for background',
      progress_label_key: 'chat.research.progress.workPlannerStatus',
      progress_label_params: { status: 'waiting_for_background' },
    })
    expect(evidenceResearchResultReadyDisplay()).toEqual({
      progress_label: 'Evidence research result is ready',
      progress_label_key: 'chat.research.progress.resultReady',
      progress_label_params: {},
    })
  })

  it('writes the canonical semantic contract for the durable chat handoff', () => {
    expect(evidenceResearchHandoffSemanticFields('run-123')).toEqual({
      semantic_type: 'evidence_research_handoff',
      message_key: 'chat.runtime.evidenceResearchHandoff',
      message_params: { runId: 'run-123' },
      superseded_by_message_id: null,
    })

    const source = readFileSync(join(__dirname, '../EvidenceResearchRunService.ts'), 'utf8')
    const handoffWriter = source.slice(
      source.indexOf('private async ensureHandoffMessage'),
      source.indexOf('private async finalizeFailedRun')
    )
    expect(handoffWriter).toContain('...evidenceResearchHandoffSemanticFields(input.run.id)')
    expect(handoffWriter).toContain("role: 'system'")
    expect(handoffWriter).toContain('content: null')
    expect(handoffWriter).not.toContain("role: 'assistant'")
    expect(source).not.toContain('buildHandoffContent')
    expect(source).not.toContain('I started structured evidence research')
  })

  it('adds display metadata only to service output and preserves legacy persistence payloads', () => {
    const persistedInterim = {
      schema: 'sara.evidence-research.interim.v2',
      coverage_status: 'in_progress',
      counts: { candidates: 2, findings: 1, source_counts: {} },
      findings: [],
      limitations: [],
    }
    const display = evidenceResearchProgressDisplay({
      coverageStatus: 'in_progress',
      counts: persistedInterim.counts,
      coverage: { completed: { count: 1 }, pending: { count: 1 }, blocked: { count: 0 } },
    })
    const output = evidenceResearchInterimOutput(persistedInterim, display)

    expect(persistedInterim).toEqual({
      schema: 'sara.evidence-research.interim.v2',
      coverage_status: 'in_progress',
      counts: { candidates: 2, findings: 1, source_counts: {} },
      findings: [],
      limitations: [],
    })
    expect(JSON.stringify(persistedInterim)).not.toContain('progress_label_key')
    expect(JSON.parse(JSON.stringify(output))).toMatchObject({
      progress_label_key: 'chat.research.progress.coverage',
      progress_label_params: expect.objectContaining({ candidates: 2, findings: 1 }),
    })

    const eventPayload = { mode: 'standard', source_count: 4 }
    const persistedEventPayload = evidenceResearchEventPersistencePayload(eventPayload)
    expect(persistedEventPayload).toBe(eventPayload)
    expect(persistedEventPayload).toEqual({ mode: 'standard', source_count: 4 })
    expect(JSON.stringify(persistedEventPayload)).not.toContain('label_key')
  })

  it('maps every owned object field and source label without changing legacy prose', () => {
    for (const [fieldKey, fieldLabel, expectedKey] of EXPECTED_OBJECT_FIELDS) {
      const sourceLabel = fieldKey === 'asset.filename' ? 'Asset version' : 'Asset text'
      const display = objectFieldDisplay({ fieldKey, fieldLabel, sourceLabel })
      expect(display.field_label_key).toBe(expectedKey)
      expect(DISPLAY_KEYS).toContain(expectedKey)
      expect(display.field_label_params).toEqual({})
      expect(display.source_label_key).toBe(
        sourceLabel === 'Asset version'
          ? 'knowledge.object.source.assetVersion'
          : 'knowledge.object.source.assetText'
      )
    }

    expect(
      objectFieldDisplay({
        fieldKey: 'asset.text_quality',
        fieldLabel: 'Text quality',
        sourceLabel: 'Latest extraction attempt',
      })
    ).toMatchObject({
      field_label_key: 'knowledge.object.field.textQuality',
      source_label_key: 'knowledge.object.source.latestExtractionAttempt',
    })
    expect(
      objectFieldDisplay({
        fieldKey: 'object.title',
        fieldLabel: 'Title',
        sourceLabel: 'Asset row',
      })
    ).toMatchObject({
      field_label_key: 'knowledge.object.field.title',
      source_label_key: 'knowledge.object.source.assetRow',
    })

    const customOne = objectFieldDisplay({
      fieldKey: 'custom.one',
      fieldLabel: 'First custom label',
      sourceLabel: 'Custom source one',
    })
    const customTwo = objectFieldDisplay({
      fieldKey: 'custom.two',
      fieldLabel: 'Second custom label',
      sourceLabel: 'Custom source two',
    })
    expect(customOne.field_label_key).toBe(customTwo.field_label_key)
    expect(customOne.source_label_key).toBe(customTwo.source_label_key)
    expect(customOne.field_label_params).not.toEqual(customTwo.field_label_params)
    expect(customOne.source_label_params).not.toEqual(customTwo.source_label_params)
  })

  it('attaches object field display metadata at the service read boundary', async () => {
    const row = {
      id: 'field-1',
      field_key: 'object.title',
      field_label: 'Title',
      source_label: 'Asset row',
      value_text: 'Quarterly report',
      value_number: null,
      value_boolean: null,
      value_date: null,
      value_datetime: null,
      value_json: null,
      value_type: 'text',
      field_group: 'identity',
      unit: null,
      currency: null,
      source_method: 'native_metadata',
      confidence: 'high',
      confidence_score: 92,
      evidence_refs: [],
      verified_snippet_ids: [],
      source_path: null,
      source_page: null,
      source_segment_id: null,
      is_verified: false,
      verification_method: null,
      is_sensitive: false,
      is_agent_visible: true,
      created_at: new Date('2026-08-09T00:00:00Z'),
      updated_at: new Date('2026-08-09T00:00:00Z'),
    }
    const builder: any = {
      leftJoin: () => builder,
      select: () => builder,
      where: () => builder,
      orderBy: () => builder,
      limit: () => builder,
      execute: async () => [row],
    }
    const service = new ObjectContextPackService({ selectFrom: () => builder } as any)

    await expect(service.listFields('tenant-1', 'object-1')).resolves.toEqual([
      expect.objectContaining({
        field_label: 'Title',
        field_label_key: 'knowledge.object.field.title',
        field_label_params: {},
        source_label: 'Asset row',
        source_label_key: 'knowledge.object.source.assetRow',
        source_label_params: {},
      }),
    ])
  })
})
