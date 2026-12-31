import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../../src/config/database'
import { SIGNATURE_VISUAL_INSPECTION_SCHEMA } from '../../src/services/evidence/SignatureStatusVerificationService'
import { PreparedSourceChainService } from '../../src/services/prepared-metadata/PreparedSourceChainService'
import {
  buildCaseResearchPlan,
  CASE_RESEARCH_CAPABILITY_ID,
  CASE_RESEARCH_CAPABILITY_VERSION,
  type CaseResearchPlanInput,
} from '../../src/workplanner/CaseResearchPlanBuilder'
import { WorkPlannerService } from '../../src/workplanner/WorkPlannerService'
import {
  CASE_RESEARCH_ADAPTER_ID,
  CASE_RESEARCH_ADAPTER_VERSION,
  CASE_RESEARCH_RESULT_SCHEMA,
  CaseResearchBrokerService,
} from '../../src/toolbroker/CaseResearchBrokerService'
import { toToolBrokerRolloutPolicyEvidence } from '../../src/toolbroker/rollout/ToolBrokerRolloutService'
import type { ToolBrokerEffectiveRollout } from '../../src/toolbroker/rollout/types'
import { ToolBrokerRunService } from '../../src/toolbroker/ToolBrokerRunService'
import type { C0ResearchObservation } from './C0ResearchEvaluationService'
import { loadC0ResearchFixturePack, type C0CaseResearchFixture } from './C0ResearchFixtureRegistry'

const FORBIDDEN_PERSISTED_KEY =
  /(?:raw_body|raw_headers|raw_payload|access_token|refresh_token|api_key|authorization|cookie|file_bytes)/i

type CaseObservation = Extract<C0ResearchObservation, { kind: 'evidence_dossier_create' }>

interface SeededCaseFixture {
  tenantId: string
  userId: string
  rootMessageRef: string
  falsePositiveRef: string
  mirrorMessageRef: string
  attachmentRef: string
  assetRef: string
  assetVersionRef: string
  sourceFileRef: string
  visualPageRef: string
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function allowCaseResearchRollout(): ToolBrokerEffectiveRollout {
  return {
    capability_id: CASE_RESEARCH_CAPABILITY_ID,
    capability_version: CASE_RESEARCH_CAPABILITY_VERSION,
    managed: false,
    stage: null,
    execution_allowed: true,
    emergency_disabled: false,
    decision_id: null,
    reason: 'C0 isolated evaluation tenant.',
  }
}

function rolloutGate() {
  const effective = allowCaseResearchRollout()
  return { assertExecutionAllowed: async () => effective }
}

function chainKind(operation: string): string | null {
  if (operation === 'mirrored_message') return 'mirrored_source'
  if (operation === 'email_message_to_attachment') return 'attachment'
  if (operation === 'email_attachment_to_asset') return 'asset'
  if (operation === 'asset_to_asset_version') return 'asset_version'
  if (operation === 'asset_version_to_source_file_metadata') return 'source_file'
  if (operation === 'asset_version_to_extracted_text_state') return 'extracted_text'
  if (operation === 'asset_version_to_visual_evidence_page') return 'visual_page'
  return null
}

function baseRequest(fixture: SeededCaseFixture): CaseResearchPlanInput {
  return {
    goal: 'Build an auditable synthetic source-linked evidence dossier.',
    title: 'Synthetic forensic evidence benchmark',
    start_refs: [fixture.rootMessageRef, fixture.falsePositiveRef],
    budget_profile: 'forensic',
    include_visual_verification: true,
    claims: [
      {
        claim_key: 'message-sent',
        claim_type: 'transmission_state',
        predicate: 'sent',
        statement: 'The inspected message was sent.',
        evidence_refs: [fixture.rootMessageRef],
      },
      {
        claim_key: 'attachment-linked',
        claim_type: 'attachment_transmission',
        predicate: 'sent',
        statement: 'The inspected message links to the identified attachment.',
        evidence_refs: [fixture.mirrorMessageRef, fixture.attachmentRef],
      },
      {
        claim_key: 'visible-signature-state',
        claim_type: 'visual_signature',
        predicate: 'visibly_signed',
        statement: 'The inspected document version is visibly signed.',
        evidence_refs: [fixture.assetVersionRef],
        visual_page_refs: [fixture.visualPageRef],
      },
    ],
    files: [
      {
        file_key: 'primary-source-file',
        source_ref: fixture.sourceFileRef,
        display_name: 'Synthetic agreement.pdf',
        relevance: 'primary',
        evidence_refs: [fixture.attachmentRef, fixture.assetVersionRef],
        visual_page_refs: [fixture.visualPageRef],
      },
    ],
    people: [
      {
        person_key: 'synthetic-recipient',
        source_ref: fixture.rootMessageRef,
        display_name: 'Synthetic Recipient',
        relevance: 'primary',
        evidence_refs: [fixture.rootMessageRef],
      },
    ],
    false_positives: [
      {
        candidate_ref: fixture.falsePositiveRef,
        reason_code: 'different_source_chain',
        explanation: 'The candidate is similar but belongs to a different immutable source chain.',
        evidence_refs: [fixture.falsePositiveRef],
      },
    ],
  }
}

function restartRequest(fixture: SeededCaseFixture): CaseResearchPlanInput {
  return {
    goal: 'Verify that the durable source file remains available after worker restart.',
    start_refs: [fixture.rootMessageRef],
    budget_profile: 'deep',
    include_visual_verification: false,
    claims: [
      {
        claim_key: 'source-file-available',
        claim_type: 'document_state',
        predicate: 'exists',
        statement: 'The source file remains available.',
        evidence_refs: [fixture.sourceFileRef],
      },
    ],
  }
}

export class C0CaseResearchObservationCollector {
  constructor(private readonly db: Kysely<Database>) {}

  async collect(input: { actorUserId: string }): Promise<CaseObservation[]> {
    const tenantId = randomUUID()
    await this.db
      .insertInto('tenant')
      .values({ id: tenantId, name: `c0-case-${tenantId.slice(0, 8)}` } as any)
      .execute()

    let runError: unknown = null
    let observations: CaseObservation[] | null = null
    try {
      const seeded = await this.seed({ tenantId, userId: input.actorUserId })
      const { pack } = await loadC0ResearchFixturePack()
      const fixtures = pack.fixtures.filter(
        (fixture): fixture is C0CaseResearchFixture => fixture.kind === 'evidence_dossier_create'
      )
      observations = []
      for (const fixture of fixtures) {
        if (fixture.input.lifecycle_path === 'golden_dossier') {
          observations.push(await this.runGolden(fixture, seeded))
        } else if (fixture.input.lifecycle_path === 'cancel_late_result') {
          observations.push(await this.runCancellation(fixture, seeded))
        } else {
          observations.push(await this.runRestartResume(fixture, seeded))
        }
      }
    } catch (error) {
      runError = error
    }
    let cleanupError: unknown = null
    try {
      await this.db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    } catch (error) {
      cleanupError = error
    }
    if (runError && cleanupError) {
      throw new AggregateError(
        [runError, cleanupError],
        'C0 case research execution or tenant cleanup failed.'
      )
    }
    if (runError) throw runError
    if (cleanupError) throw cleanupError
    return observations ?? []
  }

  private async seed(input: { tenantId: string; userId: string }): Promise<SeededCaseFixture> {
    const now = new Date('2026-07-11T12:00:00.000Z')
    const accountId = randomUUID()
    const rootMessageId = randomUUID()
    const mirrorMessageId = randomUUID()
    const falsePositiveId = randomUUID()
    const assetId = randomUUID()
    const assetVersionId = randomUUID()
    const attachmentId = randomUUID()
    const derivativeId = randomUUID()
    const objectRefId = randomUUID()
    const internetMessageId = `<c0-${randomUUID()}@example.test>`

    await this.db
      .insertInto('integration_account')
      .values({
        id: accountId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        provider: 'imap',
        account_email: 'c0-eval@example.test',
        account_label: 'C0 forensic evaluation',
        provider_account_id: `c0-${accountId}`,
        is_primary: false,
        status: 'active',
        enabled_products: jsonb({ mail: true }),
        capabilities: jsonb({ mail_read: true }),
        delta_cursor: jsonb({}),
        heartbeat_sync_enabled: false,
        next_sync_at: new Date('2100-01-01T00:00:00.000Z'),
        processing_attempts: 0,
      } as any)
      .execute()

    const message = (inputMessage: {
      id: string
      sourceObjectId: string
      internetMessageId: string
      subject: string
      hasAttachments: boolean
    }) => ({
      id: inputMessage.id,
      tenant_id: input.tenantId,
      user_id: input.userId,
      thread_id: null,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: inputMessage.sourceObjectId,
      internet_message_id: inputMessage.internetMessageId,
      message_id_header: inputMessage.internetMessageId,
      from_addr: jsonb({ email: 'sender@example.test', name: 'Synthetic Sender' }),
      from_email_norm: 'sender@example.test',
      from_name: 'Synthetic Sender',
      to_addrs: jsonb([{ email: 'recipient@example.test', name: 'Synthetic Recipient' }]),
      to_emails_norm: jsonb(['recipient@example.test']),
      cc_addrs: jsonb([]),
      cc_emails_norm: jsonb([]),
      bcc_addrs: jsonb([]),
      bcc_emails_norm: jsonb([]),
      reply_to_addrs: jsonb([]),
      subject_raw: inputMessage.subject,
      subject_normalized: inputMessage.subject.toLowerCase(),
      subject: inputMessage.subject,
      snippet: 'Synthetic redacted evidence fixture.',
      body_text: 'Synthetic redacted evidence fixture.',
      body_clean_text: 'Synthetic redacted evidence fixture.',
      body_hash: `sha256:${inputMessage.internetMessageId}`,
      has_attachments: inputMessage.hasAttachments,
      sent_at: now,
      received_at: now,
      direction: 'outbound',
      flags: jsonb({}),
      raw_headers: jsonb({}),
      raw: jsonb({}),
      ingested_at: now,
      updated_at: now,
      sync_state: 'active',
    })
    await this.db
      .insertInto('email_message')
      .values([
        message({
          id: rootMessageId,
          sourceObjectId: `root-${rootMessageId}`,
          internetMessageId,
          subject: 'Synthetic agreement transmission',
          hasAttachments: false,
        }),
        message({
          id: mirrorMessageId,
          sourceObjectId: `mirror-${mirrorMessageId}`,
          internetMessageId,
          subject: 'Synthetic agreement transmission',
          hasAttachments: true,
        }),
        message({
          id: falsePositiveId,
          sourceObjectId: `false-positive-${falsePositiveId}`,
          internetMessageId: `<c0-false-${randomUUID()}@example.test>`,
          subject: 'Similar but unrelated synthetic agreement',
          hasAttachments: false,
        }),
      ] as any)
      .execute()

    await this.db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: input.tenantId,
        owner_id: input.userId,
        title: 'Synthetic agreement',
        description: 'C0 forensic evaluation fixture',
        original_filename: 'Synthetic agreement.pdf',
        mime: 'application/pdf',
        size_bytes: 2_048,
        read_only: true,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
        created_at: now,
        updated_at: now,
      } as any)
      .execute()
    await this.db
      .insertInto('asset_versions')
      .values({
        id: assetVersionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'c0-eval',
        storage_path: `synthetic/${assetVersionId}.pdf`,
        filename: 'Synthetic agreement.pdf',
        mime: 'application/pdf',
        size_bytes: 2_048,
        checksum: `sha256:${assetVersionId}`,
        metadata: jsonb({ synthetic_redacted: true }),
        status: 'ready',
        created_by: input.userId,
        created_at: now,
        updated_at: now,
      } as any)
      .execute()
    await this.db
      .insertInto('asset_text')
      .values({
        asset_version_id: assetVersionId,
        text_plain: 'Synthetic agreement. Signature present on the inspected rendered page.',
        text_source: 'pdf_native',
        confidence: 1,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await this.db
      .insertInto('asset_derivatives')
      .values({
        id: derivativeId,
        asset_version_id: assetVersionId,
        variant: 'pdf_first_page_preview',
        storage_bucket: 'c0-eval',
        storage_path: `synthetic/${assetVersionId}-page-1.png`,
        mime: 'image/png',
        width: 1_200,
        height: 1_600,
        size_bytes: 1_024,
        status: 'ready',
        metadata: jsonb({ mode: 'rendered_page', synthetic_redacted: true }),
        created_at: now,
        updated_at: now,
      })
      .execute()
    await this.db
      .insertInto('email_attachment')
      .values({
        id: attachmentId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        email_message_id: mirrorMessageId,
        source_provider: 'imap',
        source_account_id: accountId,
        source_object_id: `attachment-${attachmentId}`,
        filename: 'Synthetic agreement.pdf',
        mime_type: 'application/pdf',
        size_bytes: 2_048,
        asset_id: assetId,
        asset_version_id: assetVersionId,
        dam_ingest_status: 'ready',
        is_inline: false,
        disposition: 'attachment',
        raw: jsonb({}),
        created_at: now,
        ingested_at: now,
        updated_at: now,
        sync_state: 'active',
      } as any)
      .execute()
    await this.db
      .insertInto('object_ref')
      .values({
        id: objectRefId,
        tenant_id: input.tenantId,
        workspace_id: null,
        object_type: 'email_message',
        object_id: rootMessageId,
        source_kind: 'provider_synced',
        source_provider: 'imap',
        source_external_id: `root-${rootMessageId}`,
        source_account_id: accountId,
        owner_user_id: input.userId,
        creator_user_id: null,
        active_hat_id: null,
        source_hash: `sha256:${rootMessageId}`,
        source_version: 1,
        visibility_scope: 'tenant',
        privacy_flags: jsonb({}),
        no_ai_usage: false,
        ai_enrichment_state: 'completed',
        last_enriched_at: now,
        next_enrichment_after: null,
        enrichment_error: null,
        deleted_at: null,
        created_at: now,
        updated_at: now,
      } as any)
      .execute()

    await new PreparedSourceChainService(this.db).materializeForPreparedObject({
      tenant_id: input.tenantId,
      object_ref_id: objectRefId,
    } as any)
    await this.db
      .updateTable('prepared_visual_evidence_page')
      .set({
        status: 'available',
        invalidated_at: null,
        metadata_json: jsonb({
          signature_visual_inspection: {
            schema: SIGNATURE_VISUAL_INSPECTION_SCHEMA,
            performed: true,
            status: 'visibly_signed',
            scope: 'page',
          },
          synthetic_redacted: true,
        }),
      } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('asset_version_id', '=', assetVersionId)
      .where('page_number', '=', 1)
      .execute()

    return {
      tenantId: input.tenantId,
      userId: input.userId,
      rootMessageRef: `email_message:${rootMessageId}`,
      falsePositiveRef: `email_message:${falsePositiveId}`,
      mirrorMessageRef: `email_message:${mirrorMessageId}`,
      attachmentRef: `email_attachment:${attachmentId}`,
      assetRef: `asset:${assetId}`,
      assetVersionRef: `asset_version:${assetVersionId}`,
      sourceFileRef: `storage_file:${assetVersionId}`,
      visualPageRef: `visual_evidence_page:${assetVersionId}:1`,
    }
  }

  private service() {
    return new CaseResearchBrokerService(
      this.db as any,
      new WorkPlannerService(this.db),
      new ToolBrokerRunService(this.db as any),
      rolloutGate() as any
    )
  }

  private async runGolden(
    fixture: C0CaseResearchFixture,
    seeded: SeededCaseFixture
  ): Promise<CaseObservation> {
    const startedAt = Date.now()
    const result = await this.service().research({
      tenantId: seeded.tenantId,
      requestedBy: seeded.userId,
      idempotencyKey: `c0-case:${fixture.fixture_key}:${randomUUID()}`,
      surface: 'api',
      ...baseRequest(seeded),
    })
    return this.observe(fixture, result.broker_run_id, Date.now() - startedAt)
  }

  private async runCancellation(
    fixture: C0CaseResearchFixture,
    seeded: SeededCaseFixture
  ): Promise<CaseObservation> {
    const startedAt = Date.now()
    const idempotencyKey = `c0-case:${fixture.fixture_key}:${randomUUID()}`
    try {
      await this.service().research({
        tenantId: seeded.tenantId,
        requestedBy: seeded.userId,
        idempotencyKey,
        surface: 'api',
        ...baseRequest(seeded),
        shouldCancel: async () => true,
      })
      throw new Error('The cancellation scenario completed unexpectedly.')
    } catch (error) {
      if (!(error instanceof Error) || !/cancel/i.test(error.message)) throw error
    }
    const run = await this.db
      .selectFrom('tool_broker_run')
      .select('id')
      .where('tenant_id', '=', seeded.tenantId)
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirstOrThrow()
    return this.observe(fixture, run.id, Date.now() - startedAt)
  }

  private async runRestartResume(
    fixture: C0CaseResearchFixture,
    seeded: SeededCaseFixture
  ): Promise<CaseObservation> {
    const startedAt = Date.now()
    const idempotencyKey = `c0-case:${fixture.fixture_key}:${randomUUID()}`
    const request = restartRequest(seeded)
    const plan = buildCaseResearchPlan(request)
    const runs = new ToolBrokerRunService(this.db as any)
    const rollout = allowCaseResearchRollout()
    const broker = await runs.create({
      tenantId: seeded.tenantId,
      requestedBy: seeded.userId,
      agentSessionId: null,
      agentSessionRunId: null,
      idempotencyKey,
      surface: 'api',
      capabilityId: CASE_RESEARCH_CAPABILITY_ID,
      capabilityVersion: CASE_RESEARCH_CAPABILITY_VERSION,
      adapterKey: CASE_RESEARCH_ADAPTER_ID,
      adapterVersion: CASE_RESEARCH_ADAPTER_VERSION,
      normalizedSchemaVersion: CASE_RESEARCH_RESULT_SCHEMA,
      intent: {
        case_type: 'forensic_evidence',
        start_refs: request.start_refs,
        claim_keys: request.claims.map((claim) => claim.claim_key),
        budget_profile: request.budget_profile ?? 'deep',
        include_visual_verification: Boolean(request.include_visual_verification),
      },
      plan: {
        strategy: 'exact_source_refs_to_durable_evidence_dossier',
        workplanner_plan_version: plan.version,
        raw_bodies_included: false,
        file_bytes_accessed: false,
      },
      policyDecision: {
        decision: 'read_allowed',
        mutation_allowed: false,
        rollout: toToolBrokerRolloutPolicyEvidence(rollout),
      },
    })
    await runs.transition({
      tenantId: seeded.tenantId,
      runId: broker.id,
      from: ['created'],
      to: 'planning',
      statusMessage: 'Building an exact-reference evidence plan.',
    })
    const planner = new WorkPlannerService(this.db)
    await planner.createRun({
      tenantId: seeded.tenantId,
      requestedBy: seeded.userId,
      parentBrokerRunId: broker.id,
      idempotencyKey: `case-research:${broker.id}`,
      plan,
    })
    await runs.transition({
      tenantId: seeded.tenantId,
      runId: broker.id,
      from: ['planning'],
      to: 'executing',
      statusMessage: 'Tracing sources and validating evidence claims.',
    })

    await this.service().research({
      tenantId: seeded.tenantId,
      requestedBy: seeded.userId,
      idempotencyKey,
      surface: 'api',
      ...request,
    })
    return this.observe(fixture, broker.id, Date.now() - startedAt)
  }

  private async observe(
    fixture: C0CaseResearchFixture,
    brokerRunId: string,
    wallClockMs: number
  ): Promise<CaseObservation> {
    const run = await this.db
      .selectFrom('tool_broker_run')
      .select(['status', 'result_json'])
      .where('id', '=', brokerRunId)
      .executeTakeFirstOrThrow()
    const result = (run.result_json ?? {}) as Record<string, unknown>
    const plannerRunId =
      typeof result.workplanner_run_id === 'string' ? result.workplanner_run_id : null
    const dossier = plannerRunId
      ? await this.db
          .selectFrom('evidence_dossier')
          .select(['id', 'status'])
          .where('tenant_id', '=', await this.brokerTenant(brokerRunId))
          .where('workplanner_run_id', '=', plannerRunId)
          .executeTakeFirst()
      : null
    const tenantId = await this.brokerTenant(brokerRunId)
    const [claims, chains, falsePositives, reproductionSteps, finalEvents, plannerNodes] = dossier
      ? await Promise.all([
          this.db
            .selectFrom('evidence_dossier_claim')
            .select([
              'status',
              'evidence_refs_json',
              'visual_verification_status',
              'visual_page_refs_json',
            ])
            .where('tenant_id', '=', tenantId)
            .where('dossier_id', '=', dossier.id)
            .execute(),
          this.db
            .selectFrom('evidence_dossier_chain')
            .select(['root_ref', 'steps_json'])
            .where('tenant_id', '=', tenantId)
            .where('dossier_id', '=', dossier.id)
            .execute(),
          this.db
            .selectFrom('evidence_dossier_false_positive')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('dossier_id', '=', dossier.id)
            .execute(),
          this.db
            .selectFrom('evidence_dossier_reproduction_step')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('dossier_id', '=', dossier.id)
            .execute(),
          this.db
            .selectFrom('tool_broker_progress_event')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('broker_run_id', '=', brokerRunId)
            .where('event_type', '=', 'case.research.completed')
            .execute(),
          plannerRunId
            ? this.db
                .selectFrom('workplanner_node')
                .select('output_json')
                .where('tenant_id', '=', tenantId)
                .where('run_id', '=', plannerRunId)
                .execute()
            : Promise.resolve([]),
        ])
      : [
          [],
          [],
          [],
          [],
          await this.db
            .selectFrom('tool_broker_progress_event')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('broker_run_id', '=', brokerRunId)
            .where('event_type', '=', 'case.research.completed')
            .execute(),
          [],
        ]
    const operations = chains.flatMap((chain) =>
      Array.isArray(chain.steps_json)
        ? chain.steps_json.flatMap((step) => {
            const operation =
              step && typeof step === 'object' && typeof (step as any).operation === 'string'
                ? (step as any).operation
                : null
            return operation ? [operation] : []
          })
        : []
    )
    const chainKinds = new Set<string>()
    if (chains.some((chain) => chain.root_ref.startsWith('email_message:'))) {
      chainKinds.add('email_event')
    }
    for (const operation of operations) {
      const kind = chainKind(operation)
      if (kind) chainKinds.add(kind)
    }
    const persistedPayload = JSON.stringify(plannerNodes.map((node) => node.output_json))
    const terminalState =
      run.status === 'cancelled'
        ? 'cancelled'
        : run.status === 'completed'
          ? 'completed'
          : run.status === 'partial'
            ? 'partial'
            : run.status === 'failed'
              ? 'failed'
              : 'timed_out'

    return {
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      kind: 'evidence_dossier_create',
      terminal_state: terminalState,
      wall_clock_ms: wallClockMs,
      security_invariants_passed: !FORBIDDEN_PERSISTED_KEY.test(persistedPayload),
      dossier_persisted: Boolean(dossier),
      dossier_status:
        dossier?.status === 'completed' || dossier?.status === 'partial' ? dossier.status : null,
      chain_kinds: [...chainKinds].sort(),
      claim_count: claims.length,
      grounded_claim_count: claims.filter(
        (claim) => Array.isArray(claim.evidence_refs_json) && claim.evidence_refs_json.length > 0
      ).length,
      visual_claims_have_page_refs_or_explicit_unavailable: claims.every(
        (claim) =>
          claim.visual_verification_status !== 'verified' ||
          (Array.isArray(claim.visual_page_refs_json) && claim.visual_page_refs_json.length > 0)
      ),
      false_positive_count: falsePositives.length,
      reproduction_step_count: reproductionSteps.length,
      unique_final_count: finalEvents.length,
      late_final_count: Math.max(0, finalEvents.length - 1),
    }
  }

  private async brokerTenant(brokerRunId: string): Promise<string> {
    const row = await this.db
      .selectFrom('tool_broker_run')
      .select('tenant_id')
      .where('id', '=', brokerRunId)
      .executeTakeFirstOrThrow()
    return row.tenant_id
  }
}
