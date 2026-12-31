import { createHash } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it as vitestIt, vi } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import { suppressDatabaseQueryLog } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { EvidenceResearchStore } from '../../workplanner/EvidenceResearchStore'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'
import {
  getEmailRegistrationModeFromGate,
  isEmailDerivedAssetFullEnrichmentEligible,
  isRealCalendarEventForPreparedObjects,
  isReliableEmailDerivedAssetForPreparedObjects,
  PreparedObjectRegistrationService,
} from './PreparedObjectRegistrationService'

// The production preparation registry captures this identity before module evaluation. This
// disposable fixture uses the Dev registry without starting workers or delivering queue jobs.
const runtimeEnvironmentBefore = vi.hoisted(() => {
  const previous = process.env.SARA_RUNTIME_ENVIRONMENT
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  return previous
})

afterAll(() => {
  if (runtimeEnvironmentBefore === undefined) delete process.env.SARA_RUNTIME_ENVIRONMENT
  else process.env.SARA_RUNTIME_ENVIRONMENT = runtimeEnvironmentBefore
})

const phase51ObjectTypes = [
  'contact',
  'company',
  'initiative',
  'initiative_goal',
  'initiative_deliverable',
  'ai_proposal',
  'agent_todo',
] as const

const tenantId = id()
const userId = id()
const hatId = id()
const contactId = id()
const companyId = id()
const contactCompanyLinkId = id()
const initiativeId = id()
const metricId = id()
const goalId = id()
const deliverableId = id()
const proposalId = id()
const agentId = id()
const interactionId = id()
const runId = id()
const todoId = id()
let db: Kysely<Database>
let runtimeDb: Kysely<Database>
let emailAccountId: string

function it(name: string, test: () => void | Promise<void>) {
  vitestIt(name, () =>
    runWithDatabaseTenantContext({ tenantId, userId, isPlatformAdmin: false }, test)
  )
}

async function ensureRecipes(db: Kysely<Database>) {
  const objectTypes = [
    'task',
    'note',
    ...phase51ObjectTypes,
    'calendar_event',
    'email_message',
    'email_thread',
    'asset',
  ]

  await db
    .insertInto('object_enrichment_recipe')
    .values([
      {
        recipe_key: 'deterministic.object_ref_v1',
        label: 'Deterministic object reference registration',
        prompt_layer: 'deterministic',
        object_types: objectTypes,
        default_enabled: true,
        feature_flag: 'PREPARED_OBJECTS_DETERMINISTIC_ENABLED',
        model_profile_key: null,
        version: 1,
        description: 'Test deterministic recipe',
        config: {},
        is_active: true,
      },
      {
        recipe_key: 'agentic.deep_object_review_v1',
        label: 'Agentic deep object review',
        prompt_layer: 'agentic',
        object_types: objectTypes,
        default_enabled: false,
        feature_flag: 'PREPARED_OBJECTS_AGENTIC_ENABLED',
        model_profile_key: 'deep',
        version: 1,
        description: 'Test agentic recipe',
        config: {},
        is_active: true,
      },
    ] as any)
    .onConflict((oc) =>
      oc.column('recipe_key').doUpdateSet({
        is_active: true,
        object_types: objectTypes,
      } as any)
    )
    .execute()
}

async function cleanupPreparedRows() {
  // Candidates retain source/target refs and must be removed before their fixture objects.
  await db
    .deleteFrom('prepared_object_relation_candidate')
    .where('tenant_id', '=', tenantId)
    .execute()
  await db.deleteFrom('object_enrichment_job').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_metadata').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
}

async function ensurePhase51SourceFixtures() {
  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'Phase 5.1',
      description: 'Prepared object registration test hat',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('contact')
    .values({
      id: contactId,
      tenant_id: tenantId,
      first_name: 'Phase',
      last_name: 'Contact',
      formality: 'unknown',
      preferred_language: 'unknown',
      gender: 'unknown',
      contacts: { email: 'phase51@example.test', role: 'buyer' },
      tags: { context: ['phase51'] },
      notes: 'Source hash contact note',
      metadata: {},
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('company')
    .values({
      id: companyId,
      tenant_id: tenantId,
      name: 'Phase 5.1 Company',
      industry: 'Testing',
      website: 'https://phase51.example.test',
      size: null,
      contacts: {},
      metadata: {},
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('contact_company')
    .values({
      id: contactCompanyLinkId,
      contact_id: contactId,
      company_id: companyId,
      role_title: 'Buyer',
      department: 'Operations',
      email: 'phase51@example.test',
      phone: null,
      is_primary: true,
      is_current: true,
      tenant_id: tenantId,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('initiative')
    .values({
      id: initiativeId,
      tenant_id: tenantId,
      hat_id: hatId,
      name: 'Phase 5.1 Initiative',
      code: 'P51',
      definition: 'Wire remaining producers',
      status: 'active',
      type: 'standard',
      owner_person_id: contactId,
      lead_agent_id: null,
      strategic_theme_id: null,
      start_date: null,
      target_date: null,
      estimated_weeks: 1,
      notes: 'Registration test',
      mission_title: 'Clean Registration',
      mission_statement: 'Register remaining producers',
      mission_success_criteria: { items: ['object refs created'] },
      mission_support_mode: 'silent_tracker',
      mission_energy_profile: 'medium_focus',
      budget_planned: null,
      resource_alloc_pct: null,
      kpi_snapshot_json: {},
      end_date: null,
      budget_external: null,
      budget_internal: null,
      budget_tokens: null,
      kpi_json: {},
      risk_level: 'low',
      priority: 1,
      created_at: new Date(),
      updated_at: new Date(),
      archived_at: null,
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('metric_registry')
    .values({
      id: metricId,
      tenant_id: tenantId,
      key: 'phase51_count',
      label: 'Phase 5.1 Count',
      unit: null,
      value_type: 'number',
      source: 'test',
      created_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('initiative_goal')
    .values({
      id: goalId,
      tenant_id: tenantId,
      hat_id: hatId,
      initiative_id: initiativeId,
      title: 'Register goal',
      status: 'active',
      priority: 1,
      start_date: null,
      end_date: null,
      metric_id: metricId,
      target_value: '1',
      notes: 'Goal registration test',
      mission_title: 'Goal Mission',
      mission_statement: 'Keep goal contextual',
      mission_success_criteria: { items: ['ref exists'] },
      mission_next_move: 'Run test',
      mission_support_mode: 'silent_tracker',
      mission_energy_profile: 'medium_focus',
      archived_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('initiative_goal_current')
    .values({
      goal_id: goalId,
      current_value: '0',
      updated_at: new Date(),
      updated_by: userId,
    } as any)
    .onConflict((oc) => oc.column('goal_id').doNothing())
    .execute()

  await db
    .insertInto('initiative_deliverable')
    .values({
      id: deliverableId,
      tenant_id: tenantId,
      initiative_id: initiativeId,
      title: 'Register deliverable',
      description: 'Deliverable registration test',
      status: 'planned',
      due_date: null,
      owner_person_id: contactId,
      owner_agent_id: null,
      sort_order: 1,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('agent')
    .values({
      id: agentId,
      name: 'Phase 5.1 Agent',
      agent_key: `phase51-${agentId.slice(0, 8)}`,
      display_name: 'Phase 5.1 Agent',
      role: 'planner',
      capabilities: {},
      active_projects: {},
      tenant_id: tenantId,
      status: 'active',
      default_role_id: null,
      policy_id: null,
      personality_profile_id: null,
      llm_profile_id: null,
      created_by: 'system',
      hat_id: hatId,
      avatar_url: null,
      prompt_fragment: null,
      department: null,
      role_name: null,
      reports_to_role_name: null,
      presence: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('interaction')
    .values({
      id: interactionId,
      tenant_id: tenantId,
      hat_id: hatId,
      person_id: contactId,
      project_id: null,
      external_id: null,
      channel: 'other',
      channel_thread_key: null,
      direction: 'inbound',
      subject: 'Proposal source interaction',
      status: 'active',
      metadata: {},
      timestamp_start: new Date(),
      timestamp_end: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('ai_proposal')
    .values({
      id: proposalId,
      interaction_id: interactionId,
      agent_id: agentId,
      person_id: contactId,
      project_id: null,
      hat_id: hatId,
      type: 'next_action',
      status: 'proposed',
      title: 'Register proposal',
      summary: 'Proposal registration test',
      original_text: 'Create object ref for proposal',
      final_text: null,
      actions: { items: [{ type: 'noop' }] },
      plan: { steps: ['register'] },
      source_automation_run_id: null,
      auto_execute: false,
      was_edited: false,
      feedback_notes: null,
      cost_tokens: 999,
      performance_metrics: { volatile: true },
      accepted_at: null,
      executed_at: null,
      tenant_id: tenantId,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('agent_runs')
    .values({
      id: runId,
      tenant_id: tenantId,
      created_by: userId,
      goal: 'Register todo',
      status: 'planning',
      hat_id: hatId,
      acting_agent_id: null,
      current_step: 0,
      max_steps: 10,
      memory_context: {},
      total_cost_microcents: 0,
      budget_limit_microcents: 0,
      lease_owner: null,
      lease_expires_at: null,
      config_hash: null,
      input_hash: null,
      replay_of_run_id: null,
      inputs_snapshot: {},
      outputs_summary: {},
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('agent_todos')
    .values({
      id: todoId,
      run_id: runId,
      description: 'Register todo object',
      status: 'pending',
      dependency_ids: [],
      assigned_agent_id: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()
}

describe('PreparedObjectRegistrationService routing helpers', () => {
  it('classifies user-created calendar events as real', () => {
    expect(
      isRealCalendarEventForPreparedObjects({
        sourceProvider: 'sara',
        title: 'Focus with customer notes',
        calendarName: 'SARA',
      })
    ).toBe(true)
  })

  it('classifies provider calendar events with attendees, details, or links as real', () => {
    expect(
      isRealCalendarEventForPreparedObjects({
        sourceProvider: 'google',
        title: 'Customer meeting',
        attendeeCount: 2,
      })
    ).toBe(true)

    expect(
      isRealCalendarEventForPreparedObjects({
        sourceProvider: 'microsoft',
        title: 'Planning',
        description: 'Agenda items',
      })
    ).toBe(true)

    expect(
      isRealCalendarEventForPreparedObjects({
        sourceProvider: 'google',
        title: 'Reserved slot',
        linkedEntityTypes: ['company'],
      })
    ).toBe(true)
  })

  it('excludes public holiday and week-number calendar noise', () => {
    expect(
      isRealCalendarEventForPreparedObjects({
        sourceProvider: 'google',
        title: 'Staatsfeiertag',
        calendarName: 'Feiertage in Österreich',
        attendeeCount: 0,
      })
    ).toBe(false)

    expect(
      isRealCalendarEventForPreparedObjects({
        sourceProvider: 'google',
        title: 'Week 18 of 2026',
        calendarSourceContainerId: 'weeknum@group.v.calendar.google.com',
      })
    ).toBe(false)
  })

  it('excludes provider reminder-only events without links', () => {
    expect(
      isRealCalendarEventForPreparedObjects({
        sourceProvider: 'google',
        title: 'Reminder:',
        raw: { eventType: 'reminder' },
      })
    ).toBe(false)
  })

  it('routes email gate decisions into prepared-object modes', () => {
    expect(getEmailRegistrationModeFromGate({ laneADecision: 'keep_high' })).toBe(
      'full_enrichment_eligible'
    )
    expect(getEmailRegistrationModeFromGate({ laneADecision: 'keep_normal' })).toBe(
      'full_enrichment_eligible'
    )
    expect(getEmailRegistrationModeFromGate({ laneADecision: 'keep_low' })).toBe(
      'deterministic_only'
    )
    expect(
      getEmailRegistrationModeFromGate({
        laneADecision: 'keep_low',
        urgencyBand: 'high',
      })
    ).toBe('full_enrichment_eligible')
    expect(getEmailRegistrationModeFromGate({ laneADecision: 'drop' })).toBe('none')
    expect(getEmailRegistrationModeFromGate({ laneADecision: 'quarantine' })).toBe('none')
  })

  it('accepts only reliable metadata-only email-derived assets', () => {
    expect(
      isReliableEmailDerivedAssetForPreparedObjects({
        filename: 'contract.pdf',
        mime: 'application/pdf',
        sizeBytes: 250_000,
        isInline: false,
        disposition: 'attachment',
        assetStatus: 'ready',
        damIngestStatus: 'ready',
        noAiUsage: false,
      })
    ).toBe(true)

    expect(
      isReliableEmailDerivedAssetForPreparedObjects({
        filename: 'logo.png',
        mime: 'image/png',
        sizeBytes: 4096,
        isInline: false,
        disposition: 'attachment',
        assetStatus: 'ready',
        damIngestStatus: 'ready',
      })
    ).toBe(false)

    expect(
      isReliableEmailDerivedAssetForPreparedObjects({
        filename: 'offer.pdf',
        mime: 'application/pdf',
        sizeBytes: 120_000,
        isInline: true,
        disposition: 'inline',
        assetStatus: 'ready',
        damIngestStatus: 'ready',
      })
    ).toBe(false)
  })

  it('requires ready DAM state before full enrichment eligibility for email-derived assets', () => {
    expect(
      isEmailDerivedAssetFullEnrichmentEligible({
        filename: 'proposal.pdf',
        mime: 'application/pdf',
        sizeBytes: 300_000,
        assetStatus: 'ready',
        damIngestStatus: 'ready',
      })
    ).toBe(true)

    expect(
      isEmailDerivedAssetFullEnrichmentEligible({
        filename: 'proposal.pdf',
        mime: 'application/pdf',
        sizeBytes: 300_000,
        assetStatus: 'processing',
        damIngestStatus: 'pending',
      })
    ).toBe(false)
  })
})

describe('PreparedObjectRegistrationService Phase 5.1 producer registration', () => {
  beforeAll(async () => {
    suppressDatabaseQueryLog()
    db = createTestDb()
    runtimeDb = createTenantContextTestDb()
    await ensureTenant(db, tenantId)
    emailAccountId = await createIntegrationAccount(db, { tenantId, userId, provider: 'imap' })
    await ensureRecipes(db)
    await ensurePhase51SourceFixtures()
  })

  beforeEach(async () => {
    await cleanupPreparedRows()
    await db
      .updateTable('contact')
      .set({
        first_name: 'Phase',
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', contactId)
      .execute()
  })

  afterAll(async () => {
    await cleanupPreparedRows()
    await db.deleteFrom('agent_todos').where('run_id', '=', runId).execute()
    await db.deleteFrom('agent_runs').where('id', '=', runId).execute()
    await db.deleteFrom('ai_proposal').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('interaction').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('initiative_deliverable').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('initiative_goal_current').where('goal_id', '=', goalId).execute()
    await db.deleteFrom('initiative_goal').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('metric_registry').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('initiative').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('contact_company').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('company').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('contact').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('hats').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(db, tenantId)
    await runtimeDb.destroy()
    await db.destroy()
  })

  it('registers all remaining producer object types and exposes admin coverage', async () => {
    const identity = await sql<{ current_user: string; tenant_id: string }>`
      SELECT current_user, app_current_tenant_id()::text AS tenant_id
    `.execute(runtimeDb)
    expect(identity.rows[0]).toEqual({ current_user: 'sara_app', tenant_id: tenantId })
    const registration = new PreparedObjectRegistrationService(runtimeDb)

    await registration.registerContactById(tenantId, contactId)
    await registration.registerCompanyById(tenantId, companyId)
    await registration.registerInitiativeById(tenantId, initiativeId)
    await registration.registerInitiativeGoalById(tenantId, goalId)
    await registration.registerInitiativeDeliverableById(tenantId, deliverableId)
    await registration.registerAIProposalById(tenantId, proposalId)
    await registration.registerAgentTodoById(tenantId, todoId)

    const refs = await db
      .selectFrom('object_ref')
      .select(['object_type', 'object_id'])
      .where('tenant_id', '=', tenantId)
      .orderBy('object_type', 'asc')
      .execute()

    expect(refs.map((row) => row.object_type)).toEqual([...phase51ObjectTypes].sort())

    const coverage = await new PreparedObjectMetadataService(
      runtimeDb
    ).getAdminCoverageByObjectType(tenantId)
    const coverageTypes = new Set(coverage.map((row) => row.object_type))
    for (const objectType of phase51ObjectTypes) {
      expect(coverageTypes.has(objectType)).toBe(true)
    }
  })

  it('creates only missing final-pack email refs for the persisted requester without enrichment', async () => {
    const messageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: emailAccountId,
      syncState: 'active',
    })
    const registration = new PreparedObjectRegistrationService(runtimeDb)

    await registration.registerEvidenceResearchFinalPackEmailRefs({
      tenantId,
      requesterUserId: userId,
      refs: [`email_message:${messageId}`],
    })

    const objectRef = await db
      .selectFrom('object_ref')
      .select([
        'id',
        'source_account_id',
        'source_external_id',
        'owner_user_id',
        'no_ai_usage',
        'visibility_scope',
        'privacy_flags',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', messageId)
      .executeTakeFirstOrThrow()
    const jobs = await db
      .selectFrom('object_enrichment_job')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRef.id)
      .execute()

    expect(objectRef).toMatchObject({
      source_account_id: emailAccountId,
      owner_user_id: userId,
      no_ai_usage: false,
      visibility_scope: 'tenant',
      privacy_flags: {},
    })
    expect(jobs).toEqual([])
  })

  it('materializes and resolves a final-pack email citation inside the active V1 store fence', async () => {
    const messageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: emailAccountId,
      syncState: 'active',
    })
    const body = 'Requester-owned original evidence body.'
    const bodyHash = createHash('sha256').update(body, 'utf8').digest('hex')
    await db
      .updateTable('email_message')
      .set({
        subject: 'Requester-owned evidence',
        body_clean_text: body,
        body_text: `<p>${body}</p>`,
        body_hash: bodyHash,
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', messageId)
      .execute()

    const plannerRunId = id()
    const nodeId = id()
    const researchRunId = id()
    const leaseOwner = 'producer-final-pack-fixture'
    const now = new Date()
    await (db as any)
      .insertInto('workplanner_run')
      .values({
        id: plannerRunId,
        tenant_id: tenantId,
        requested_by: null,
        parent_broker_run_id: null,
        idempotency_key: `producer-final-pack:${plannerRunId}`,
        trace_id: id(),
        capability_id: 'workspace.evidence-research',
        capability_version: '2.0.0',
        plan_version: 'sara.workplanner.plan.v1',
        budget_profile: 'background_exhaustive',
        status: 'running',
        plan_json: {},
        coverage_json: {},
        metrics_json: {},
        created_at: now,
        updated_at: now,
      })
      .execute()
    await (db as any)
      .insertInto('workplanner_node')
      .values({
        id: nodeId,
        tenant_id: tenantId,
        run_id: plannerRunId,
        node_key: 'final_pack_projection',
        node_type: 'final_pack',
        status: 'running',
        lease_owner: leaseOwner,
        lease_generation: 1,
        lease_until: new Date(Date.now() + 60_000),
      })
      .execute()
    await (db as any)
      .insertInto('evidence_research_run')
      .values({
        id: researchRunId,
        tenant_id: tenantId,
        user_id: userId,
        idempotency_key: `producer-final-pack:${researchRunId}`,
        mode: 'quick',
        question: 'Cite this original message.',
        input_json: {},
        status: 'running',
        status_message: 'Research is running.',
        sources_json: [],
        caps_json: {},
        workplanner_run_id: plannerRunId,
        execution_strategy: 'workplanner_v2',
        created_at: now,
        updated_at: now,
      })
      .execute()

    const finalPack = {
      schema: 'sara.evidence-research.final-pack.v2',
      answer: 'The cited email is available to its requester.',
      evidence_refs: [`email_message:${messageId}`],
      coverage: { status: 'complete' },
    }
    await new EvidenceResearchStore(runtimeDb).finalizeProjection({
      tenantId,
      runId: researchRunId,
      fence: {
        researchRunId,
        workPlannerRunId: plannerRunId,
        nodeId,
        leaseOwner,
        leaseGeneration: 1,
      },
      finalPack,
      partial: false,
    })

    const [persisted, objectRef] = await Promise.all([
      db
        .selectFrom('evidence_research_run')
        .select(['result_json', 'sources_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', researchRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('object_ref')
        .select(['id', 'owner_user_id', 'source_account_id', 'no_ai_usage'])
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', 'email_message')
        .where('object_id', '=', messageId)
        .executeTakeFirstOrThrow(),
    ])
    expect(persisted.result_json).toEqual(finalPack)
    expect(persisted.sources_json).toEqual([
      expect.objectContaining({
        ref: `email_message:${messageId}`,
        title: 'Requester-owned evidence',
        revision: expect.any(String),
        content_hash: bodyHash,
        backing_state: 'complete',
      }),
    ])
    expect(objectRef).toMatchObject({
      owner_user_id: userId,
      source_account_id: emailAccountId,
      no_ai_usage: false,
    })
    expect(
      await db
        .selectFrom('object_enrichment_job')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', objectRef.id)
        .execute()
    ).toEqual([])
  })

  it('preserves existing privacy and no-AI refs and refuses foreign, headless, or inactive-mailbox refs', async () => {
    const ownerMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: emailAccountId,
      syncState: 'active',
    })
    const optedOutMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: emailAccountId,
      syncState: 'active',
    })
    const retiredMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: emailAccountId,
      syncState: 'active',
    })
    const foreignTenantId = id()
    const foreignUserId = id()
    await ensureTenant(db, foreignTenantId)
    const foreignAccountId = await createIntegrationAccount(db, {
      tenantId: foreignTenantId,
      userId: foreignUserId,
      provider: 'imap',
    })
    const foreignTenantMessageId = await createEmailMessage(db, {
      tenantId: foreignTenantId,
      userId: foreignUserId,
      accountId: foreignAccountId,
      syncState: 'active',
    })
    const foreignAccountForTenantId = await createIntegrationAccount(db, {
      tenantId,
      userId: foreignUserId,
      provider: 'imap',
    })
    const foreignOwnerMessageId = await createEmailMessage(db, {
      tenantId,
      userId: foreignUserId,
      accountId: foreignAccountForTenantId,
      syncState: 'active',
    })
    await db
      .insertInto('object_ref')
      .values([
        {
          tenant_id: tenantId,
          object_type: 'email_message',
          object_id: ownerMessageId,
          source_hash: 'a'.repeat(64),
          visibility_scope: 'private',
          privacy_flags: { source: 'retained' },
          no_ai_usage: false,
        },
        {
          tenant_id: tenantId,
          object_type: 'email_message',
          object_id: optedOutMessageId,
          source_hash: 'b'.repeat(64),
          no_ai_usage: true,
        },
        {
          tenant_id: tenantId,
          object_type: 'email_message',
          object_id: retiredMessageId,
          source_hash: 'c'.repeat(64),
          deleted_at: new Date(),
        },
      ] as any)
      .execute()

    const registration = new PreparedObjectRegistrationService(runtimeDb)
    await registration.registerEvidenceResearchFinalPackEmailRefs({
      tenantId,
      requesterUserId: userId,
      refs: [
        `email_message:${ownerMessageId}`,
        `email_message:${optedOutMessageId}`,
        `email_message:${retiredMessageId}`,
        `email_message:${foreignOwnerMessageId}`,
        `email_message:${foreignTenantMessageId}`,
      ],
    })
    await registration.registerEvidenceResearchFinalPackEmailRefs({
      tenantId,
      requesterUserId: null,
      refs: [`email_message:${ownerMessageId}`],
    })

    const refs = await db
      .selectFrom('object_ref')
      .select([
        'object_id',
        'source_hash',
        'source_version',
        'visibility_scope',
        'privacy_flags',
        'no_ai_usage',
        'deleted_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', 'in', [
        ownerMessageId,
        optedOutMessageId,
        retiredMessageId,
        foreignOwnerMessageId,
        foreignTenantMessageId,
      ])
      .execute()
    const byId = new Map(refs.map((ref) => [ref.object_id, ref]))

    expect(byId.get(ownerMessageId)).toMatchObject({
      source_hash: 'a'.repeat(64),
      source_version: 1,
      visibility_scope: 'private',
      privacy_flags: { source: 'retained' },
      no_ai_usage: false,
    })
    expect(byId.get(optedOutMessageId)?.no_ai_usage).toBe(true)
    expect(byId.get(retiredMessageId)?.deleted_at).not.toBeNull()
    expect(byId.has(foreignOwnerMessageId)).toBe(false)
    expect(byId.has(foreignTenantMessageId)).toBe(false)

    await db
      .updateTable('integration_account')
      .set({ status: 'paused' } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', emailAccountId)
      .execute()
    const inactiveMailboxMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId: emailAccountId,
      syncState: 'active',
    })
    await registration.registerEvidenceResearchFinalPackEmailRefs({
      tenantId,
      requesterUserId: userId,
      refs: [`email_message:${inactiveMailboxMessageId}`],
    })
    const inactiveRef = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', inactiveMailboxMessageId)
      .executeTakeFirst()
    expect(inactiveRef).toBeUndefined()
    await db
      .updateTable('integration_account')
      .set({ status: 'active' } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', emailAccountId)
      .execute()

    await cleanupTenant(db, foreignTenantId)
  })

  it('does not bump source_version for unchanged source hashes', async () => {
    const registration = new PreparedObjectRegistrationService(runtimeDb)

    await registration.registerContactById(tenantId, contactId)
    const first = await db
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'contact')
      .where('object_id', '=', contactId)
      .executeTakeFirstOrThrow()

    await registration.registerContactById(tenantId, contactId)
    const second = await db
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'contact')
      .where('object_id', '=', contactId)
      .executeTakeFirstOrThrow()

    expect(second.source_hash).toBe(first.source_hash)
    expect(second.source_version).toBe(first.source_version)
  })

  it('bumps source_version when meaningful source state changes', async () => {
    const registration = new PreparedObjectRegistrationService(runtimeDb)

    await registration.registerContactById(tenantId, contactId)
    const before = await db
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'contact')
      .where('object_id', '=', contactId)
      .executeTakeFirstOrThrow()

    await db
      .updateTable('contact')
      .set({
        first_name: 'Phase Changed',
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', contactId)
      .execute()

    await registration.registerContactById(tenantId, contactId)
    const after = await db
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'contact')
      .where('object_id', '=', contactId)
      .executeTakeFirstOrThrow()

    expect(after.source_hash).not.toBe(before.source_hash)
    expect(after.source_version).toBe(Number(before.source_version) + 1)
  })

  it('creates skipped Prompt 2 jobs while agentic enrichment is disabled', async () => {
    const registration = new PreparedObjectRegistrationService(runtimeDb)
    await registration.registerAIProposalById(tenantId, proposalId)

    const agenticJob = await db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
      .select(['job.status', 'job.skip_reason', 'ref.ai_enrichment_state'])
      .where('job.tenant_id', '=', tenantId)
      .where('ref.object_type', '=', 'ai_proposal')
      .where('ref.object_id', '=', proposalId)
      .where('recipe.recipe_key', '=', 'agentic.deep_object_review_v1')
      .executeTakeFirstOrThrow()

    expect(agenticJob.status).toBe('skipped')
    expect(agenticJob.skip_reason).toBe('PREPARED_OBJECTS_AGENTIC_ENABLED=false')
    expect(agenticJob.ai_enrichment_state).toBe('partial')
  })

  it('executes deterministic jobs through the router and writes agent context projection v1', async () => {
    const registration = new PreparedObjectRegistrationService(runtimeDb)
    const metadataService = new PreparedObjectMetadataService(runtimeDb)

    await registration.registerContactById(tenantId, contactId)

    const deterministicJob = await db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
      .select(['job.id', 'job.output_summary', 'ref.id as object_ref_id'])
      .where('job.tenant_id', '=', tenantId)
      .where('ref.object_type', '=', 'contact')
      .where('ref.object_id', '=', contactId)
      .where('recipe.recipe_key', '=', 'deterministic.object_ref_v1')
      .executeTakeFirstOrThrow()

    expect(deterministicJob.output_summary.routing_context?.full_enrichment_eligible).toBe(true)

    const summary = await metadataService.executeJob(deterministicJob.id)
    expect(summary.status).toBe('completed')

    const metadata = await db
      .selectFrom('prepared_object_metadata')
      .select([
        'processing_status',
        'enrichment_level',
        'intent_level',
        'missing_context_flags',
        'agentic_reasoning_hints',
        'detail_required',
        'safe_to_answer_from_overview',
        'full_enrichment_eligible',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', deterministicJob.object_ref_id)
      .executeTakeFirstOrThrow()

    expect(metadata.processing_status).toBe('partial')
    expect(metadata.enrichment_level).toBe('deterministic')
    expect(metadata.intent_level).toBe('high')
    expect(metadata.detail_required).toBe(true)
    expect(metadata.safe_to_answer_from_overview).toBe(false)
    expect(metadata.full_enrichment_eligible).toBe(true)
    expect(metadata.missing_context_flags).toContain(
      'full_enrichment_required_for_ranking_or_final_answer'
    )
    expect(metadata.missing_context_flags).toContain('full_enrichment_skipped')
    expect(metadata.agentic_reasoning_hints).toContain('prompt_1_not_default_for_this_object_class')

    const projection = await db
      .selectFrom('prepared_object_projection')
      .select(['projection_key', 'projection_payload', 'status', 'source_hash'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', deterministicJob.object_ref_id)
      .where('projection_key', '=', 'agent_context_v1')
      .executeTakeFirstOrThrow()

    expect(projection.status).toBe('active')
    expect(projection.projection_key).toBe('agent_context_v1')
    expect(projection.projection_payload.schema_version).toBe('agent_context_v1')
    expect(projection.projection_payload.detail_required).toBe(true)
    expect(projection.projection_payload.safe_to_answer_from_overview).toBe(false)
    expect(projection.source_hash).toBeTruthy()
  })

  it('writes deterministic source, fields, snippets, projections, relationships, and candidates for all remaining object families', async () => {
    const registration = new PreparedObjectRegistrationService(runtimeDb)
    const metadataService = new PreparedObjectMetadataService(runtimeDb)

    await registration.registerContactById(tenantId, contactId)
    await registration.registerCompanyById(tenantId, companyId)
    await registration.registerInitiativeById(tenantId, initiativeId)
    await registration.registerInitiativeGoalById(tenantId, goalId)
    await registration.registerInitiativeDeliverableById(tenantId, deliverableId)
    await registration.registerAIProposalById(tenantId, proposalId)
    await registration.registerAgentTodoById(tenantId, todoId)

    const jobs = await db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
      .select(['job.id', 'ref.object_type'])
      .where('job.tenant_id', '=', tenantId)
      .where('recipe.recipe_key', '=', 'deterministic.object_ref_v1')
      .where('ref.object_type', 'in', [...phase51ObjectTypes])
      .orderBy('ref.object_type', 'asc')
      .execute()

    expect(new Set(jobs.map((job) => job.object_type))).toEqual(new Set(phase51ObjectTypes))

    for (const job of jobs) {
      const summary = await metadataService.executeJob(job.id)
      expect(summary.status).toBe('completed')
    }

    const projections = await db
      .selectFrom('prepared_object_projection as projection')
      .innerJoin('object_ref as ref', 'ref.id', 'projection.object_ref_id')
      .select(['ref.object_type', 'projection.projection_payload'])
      .where('projection.tenant_id', '=', tenantId)
      .where('projection.projection_key', '=', 'agent_context_v1')
      .where('ref.object_type', 'in', [...phase51ObjectTypes])
      .execute()

    expect(new Set(projections.map((row) => row.object_type))).toEqual(new Set(phase51ObjectTypes))
    for (const projection of projections) {
      const payload = projection.projection_payload as Record<string, any>
      expect(payload.deterministic_result).toMatchObject({
        object_type: projection.object_type,
      })
      expect(payload.detail_required).toBe(true)
      expect(payload.safe_to_answer_from_overview).toBe(false)
      expect(payload.source_policy).toMatchObject({
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      })
    }

    const sourceCounts = await db
      .selectFrom('object_source as source')
      .innerJoin('object_ref as ref', 'ref.id', 'source.object_ref_id')
      .select(({ fn }) => ['ref.object_type', fn.countAll<number>().as('count')])
      .where('source.tenant_id', '=', tenantId)
      .where('ref.object_type', 'in', [...phase51ObjectTypes])
      .groupBy('ref.object_type')
      .execute()
    const fieldCounts = await db
      .selectFrom('prepared_object_field as field')
      .innerJoin('object_ref as ref', 'ref.id', 'field.object_ref_id')
      .select(({ fn }) => ['ref.object_type', fn.countAll<number>().as('count')])
      .where('field.tenant_id', '=', tenantId)
      .where('ref.object_type', 'in', [...phase51ObjectTypes])
      .groupBy('ref.object_type')
      .execute()
    const snippetCounts = await db
      .selectFrom('verified_snippet as snippet')
      .innerJoin('object_ref as ref', 'ref.id', 'snippet.object_ref_id')
      .select(({ fn }) => ['ref.object_type', fn.countAll<number>().as('count')])
      .where('snippet.tenant_id', '=', tenantId)
      .where('ref.object_type', 'in', [...phase51ObjectTypes])
      .groupBy('ref.object_type')
      .execute()

    for (const objectType of phase51ObjectTypes) {
      expect(
        Number(sourceCounts.find((row) => row.object_type === objectType)?.count ?? 0),
        `missing deterministic source for ${objectType}; source counts: ${JSON.stringify(sourceCounts)}`
      ).toBeGreaterThan(0)
      expect(
        Number(fieldCounts.find((row) => row.object_type === objectType)?.count ?? 0)
      ).toBeGreaterThan(0)
      expect(
        Number(snippetCounts.find((row) => row.object_type === objectType)?.count ?? 0)
      ).toBeGreaterThan(0)
    }

    const confirmedRelationships = await db
      .selectFrom('object_relationship as relation')
      .innerJoin('object_ref as ref', 'ref.id', 'relation.source_object_ref_id')
      .select(['ref.object_type', 'relation.relationship_type'])
      .where('relation.tenant_id', '=', tenantId)
      .where('ref.object_type', 'in', [...phase51ObjectTypes])
      .execute()

    // Deterministic evidence proposes review candidates; it never promotes identity on its own.
    expect(confirmedRelationships).toEqual([])

    const candidates = await db
      .selectFrom('prepared_object_relation_candidate as candidate')
      .innerJoin('object_ref as ref', 'ref.id', 'candidate.source_object_ref_id')
      .select(['ref.object_type', 'candidate.relation_type', 'candidate.candidate_source'])
      .where('candidate.tenant_id', '=', tenantId)
      .where('ref.object_type', 'in', [...phase51ObjectTypes])
      .execute()

    expect(candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          object_type: 'contact',
          relation_type: 'belongs_to',
          candidate_source: 'deterministic',
        }),
        expect.objectContaining({
          object_type: 'initiative',
          relation_type: 'owned_by',
          candidate_source: 'deterministic',
        }),
        expect.objectContaining({
          object_type: 'initiative_goal',
          relation_type: 'belongs_to',
          candidate_source: 'deterministic',
        }),
        expect.objectContaining({
          object_type: 'initiative_deliverable',
          relation_type: 'belongs_to',
          candidate_source: 'deterministic',
        }),
        expect.objectContaining({
          object_type: 'ai_proposal',
          relation_type: 'concerns_person',
          candidate_source: 'deterministic',
        }),
        expect.objectContaining({
          object_type: 'company',
          relation_type: 'concerns_person',
          candidate_source: 'deterministic',
        }),
        expect.objectContaining({
          object_type: 'ai_proposal',
          relation_type: 'created_by',
          candidate_source: 'deterministic',
        }),
      ])
    )
  })
})
