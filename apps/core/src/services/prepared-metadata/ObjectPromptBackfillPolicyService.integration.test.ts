import { describe, expect, it } from 'vitest'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import {
  CALENDAR_NEW_DATASET_TRIGGERS,
  ObjectPromptBackfillPolicyService,
  buildEffectiveObjectPromptBackfillPolicy,
  buildObjectPromptBackfillDryRunReasonCodes,
  createDefaultObjectPromptBackfillPolicy,
  createDefaultTenantObjectPromptBackfillPolicy,
  normalizeObjectPromptBackfillPolicy,
  normalizeTenantObjectPromptBackfillPolicy,
} from './ObjectPromptBackfillPolicyService'

describe('ObjectPromptBackfillPolicyService policy model', () => {
  it('normalizes user prompt-backfill policy without allowing unknown scopes or triggers', () => {
    const policy = normalizeObjectPromptBackfillPolicy({
      enabled: true,
      prompt_1_canary_enabled: true,
      prompt_2_canary_enabled: true,
      historical_runs_enabled: true,
      object_scopes: {
        email_message: { enabled: true, lookback_months: 999 },
        made_up: { enabled: true, lookback_months: 999 },
      },
      calendar: {
        create_new_dataset_on: ['attendees_changed', 'made_up'],
      },
    })

    expect(policy.enabled).toBe(true)
    expect(policy.prompt_1_canary_enabled).toBe(true)
    expect(policy.prompt_2_canary_enabled).toBe(true)
    expect(policy.historical_runs_enabled).toBe(true)
    expect(policy.object_scopes.email_message.lookback_months).toBe(120)
    expect(policy.object_scopes.email_thread.lookback_months).toBe(6)
    expect(policy.calendar.create_new_dataset_on).toEqual(['attendees_changed'])
    expect(policy.object_scopes).not.toHaveProperty('made_up')
  })

  it('normalizes tenant guardrails for all supported object families', () => {
    const policy = normalizeTenantObjectPromptBackfillPolicy({
      enabled: true,
      allow_prompt_1_canary: true,
      allow_prompt_2_canary: true,
      allow_historical_runs: true,
      object_scopes: {
        task: { enabled: true, max_lookback_months: 18 },
        email_message: { enabled: false, max_lookback_months: 0 },
      },
      calendar: {
        required_new_dataset_on: ['time_changed', 'source_hash_changed'],
      },
    })

    expect(policy.enabled).toBe(true)
    expect(policy.allow_prompt_1_canary).toBe(true)
    expect(policy.allow_prompt_2_canary).toBe(true)
    expect(policy.allow_historical_runs).toBe(true)
    expect(policy.object_scopes.task).toMatchObject({
      enabled: true,
      max_lookback_months: 18,
    })
    expect(policy.object_scopes.email_message).toMatchObject({
      enabled: false,
      max_lookback_months: 1,
    })
    expect(Object.keys(policy.object_scopes)).toHaveLength(13)
    expect(policy.calendar.required_new_dataset_on).toEqual(['time_changed', 'source_hash_changed'])
  })

  it('merges tenant guardrails and user preferences into a stricter effective policy', () => {
    const tenantPolicy = createDefaultTenantObjectPromptBackfillPolicy()
    tenantPolicy.enabled = true
    tenantPolicy.allow_prompt_1_canary = true
    tenantPolicy.allow_prompt_2_canary = false
    tenantPolicy.allow_historical_runs = true
    tenantPolicy.max_jobs_per_day = 100
    tenantPolicy.max_cost_units_per_day = 500
    tenantPolicy.object_scopes.email_message = {
      enabled: true,
      max_lookback_months: 3,
    }
    tenantPolicy.calendar.required_new_dataset_on = ['attendees_changed', 'time_changed']

    const userPolicy = createDefaultObjectPromptBackfillPolicy()
    userPolicy.enabled = true
    userPolicy.prompt_1_canary_enabled = true
    userPolicy.prompt_2_canary_enabled = true
    userPolicy.historical_runs_enabled = false
    userPolicy.max_jobs_per_day = 250
    userPolicy.max_cost_units_per_day = 1000
    userPolicy.object_scopes.email_message = {
      enabled: true,
      lookback_months: 12,
    }
    userPolicy.include_raw_source_by_default = true
    userPolicy.calendar.create_new_dataset_on = ['notes_changed']

    const effective = buildEffectiveObjectPromptBackfillPolicy({ tenantPolicy, userPolicy })

    expect(effective.enabled).toBe(true)
    expect(effective.prompt_1_canary_enabled).toBe(true)
    expect(effective.prompt_2_canary_enabled).toBe(false)
    expect(effective.historical_runs_enabled).toBe(false)
    expect(effective.max_jobs_per_day).toBe(100)
    expect(effective.max_cost_units_per_day).toBe(500)
    expect(effective.include_raw_source_by_default).toBe(false)
    expect(effective.object_scopes.email_message).toMatchObject({
      enabled: true,
      lookback_months: 3,
      tenant_max_lookback_months: 3,
      capped_by_tenant: true,
    })
    expect(effective.calendar.create_new_dataset_on).toEqual([
      'attendees_changed',
      'time_changed',
      'notes_changed',
    ])
  })

  it('keeps the default tenant policy disabled and calendar-safe before prompt rollout', () => {
    const tenantPolicy = createDefaultTenantObjectPromptBackfillPolicy()

    expect(tenantPolicy.enabled).toBe(false)
    expect(tenantPolicy.allow_prompt_1_canary).toBe(false)
    expect(tenantPolicy.allow_prompt_2_canary).toBe(false)
    expect(tenantPolicy.allow_historical_runs).toBe(false)
    expect(tenantPolicy.dry_run_required).toBe(true)
    expect(tenantPolicy.require_review_before_live).toBe(true)
    expect(tenantPolicy.allow_raw_source_by_default).toBe(false)
    expect(tenantPolicy.calendar.required_new_dataset_on).toEqual(CALENDAR_NEW_DATASET_TRIGGERS)
  })

  it('explains dry-run-only eligibility and calendar recurrence fingerprint policy with reason codes', () => {
    const tenantPolicy = createDefaultTenantObjectPromptBackfillPolicy()
    tenantPolicy.enabled = true
    tenantPolicy.object_scopes.calendar_event.enabled = true

    const userPolicy = createDefaultObjectPromptBackfillPolicy()
    userPolicy.enabled = true
    userPolicy.object_scopes.calendar_event.enabled = true

    const effective = buildEffectiveObjectPromptBackfillPolicy({ tenantPolicy, userPolicy })
    const codes = buildObjectPromptBackfillDryRunReasonCodes({
      policy: effective,
      scope: effective.object_scopes.calendar_event,
      blockedReason: null,
      objectType: 'calendar_event',
    })

    expect(codes).toEqual(
      expect.arrayContaining([
        'dry_run_only',
        'prompt_execution_disabled',
        'dry_run_required',
        'review_required_before_live',
        'eligible_for_future_prompt_backfill_planning',
        'calendar_per_occurrence_identity',
        'calendar_dataset_fingerprint_required',
        'calendar_series_reuse_when_fingerprint_unchanged',
      ])
    )
  })

  it('builds a dry-run plan across all 13 families without creating jobs', async () => {
    const db = createTestDb()
    const tenantId = id()
    const userId = id()

    try {
      await ensureTenant(db, tenantId)
      const tenantPolicy = createDefaultTenantObjectPromptBackfillPolicy()
      const userPolicy = createDefaultObjectPromptBackfillPolicy()
      const effective = buildEffectiveObjectPromptBackfillPolicy({ tenantPolicy, userPolicy })
      const beforeJobs = await db
        .selectFrom('object_enrichment_job')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()

      const plan = await new ObjectPromptBackfillPolicyService(db).buildDryRunPlan({
        tenantId,
        userId,
        effectivePolicy: effective,
        sampleLimitPerFamily: 1,
      })

      const afterJobs = await db
        .selectFrom('object_enrichment_job')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()

      expect(plan.groups.map((group) => group.object_type)).toEqual([
        'task',
        'note',
        'contact',
        'company',
        'initiative',
        'initiative_goal',
        'initiative_deliverable',
        'ai_proposal',
        'agent_todo',
        'calendar_event',
        'email_message',
        'email_thread',
        'asset',
      ])
      expect(plan.prompt_execution_enabled).toBe(false)
      expect(plan.dry_run_only).toBe(true)
      expect(plan.plan_hash).toMatch(/^[a-f0-9]{64}$/)
      expect(plan.groups.every((group) => typeof group.new_candidate_count === 'number')).toBe(true)
      expect(plan.groups.every((group) => typeof group.already_processed_count === 'number')).toBe(
        true
      )
      expect(plan.groups.every((group) => group.reason_codes.includes('dry_run_only'))).toBe(true)
      expect(afterJobs?.count).toBe(beforeJobs?.count)
    } finally {
      await cleanupTenant(db, tenantId)
      await db.destroy()
    }
  })
})
