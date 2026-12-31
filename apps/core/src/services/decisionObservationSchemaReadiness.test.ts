import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { DecisionObservationTable } from '../config/database'
import * as census from './decisionObservationSchemaReadiness'
import {
  DECISION_OBSERVATION_RELATION,
  DECISION_OBSERVATION_REQUIRED_COLUMNS,
  DECISION_OBSERVATION_REQUIRED_CONSTRAINTS,
  DECISION_OBSERVATION_REQUIRED_INDEXES,
  DECISION_OBSERVATION_REQUIRED_POLICIES,
  DECISION_OBSERVATION_REQUIRED_TRIGGERS,
  DECISION_OBSERVATION_REQUIRED_UNIQUE_INDEXES,
} from './decisionObservationSchemaReadiness'

/**
 * This suite reads the DRAFT's bytes and asserts on them. It never applies it.
 *
 * `scripts/validation/check-draft-schema-application.ts` fails any change that hands a `DRAFT_*.sql`
 * path or its contents to a SQL executor or a process spawn, and its ledger is shrink-only — the
 * three days of green over a dead product (TD-041) came from tests that created the schema whose
 * absence was the bug. The freeze-trigger A/B that this DRAFT does need was therefore run by hand
 * against a throwaway container and its transcript recorded in the PR, not automated here.
 *
 * The `inspect*` function's six `pg_catalog` queries are correspondingly NOT exercised by this
 * suite — there is no database to exercise them against that this suite is allowed to create. They
 * were verified by running the same SQL by hand against a throwaway database with the DRAFT
 * applied. Treat them as hand-verified, not test-covered.
 */

const repoRoot = join(__dirname, '../../../..')
const draftPath = join(repoRoot, 'docs/agent0826/draft-sql/DRAFT_decision_observation_v1.sql')
const draft = readFileSync(draftPath, 'utf8')

describe('decision_observation DRAFT is registered nowhere', () => {
  it('sits outside every migration scan directory', () => {
    expect(existsSync(draftPath)).toBe(true)
    expect(
      existsSync(join(repoRoot, 'database/forward/migrations/DRAFT_decision_observation_v1.sql'))
    ).toBe(false)
    expect(
      existsSync(join(repoRoot, 'supabase/migrations/DRAFT_decision_observation_v1.sql'))
    ).toBe(false)
  })

  it('is absent from both continuation registries', () => {
    expect(readFileSync(join(repoRoot, 'database/forward/manifest.json'), 'utf8')).not.toContain(
      'decision_observation'
    )
    expect(
      readFileSync(join(repoRoot, 'scripts/db-forward-shared/reviewed-migrations.mjs'), 'utf8')
    ).not.toContain('decision_observation')
  })

  it('states its own inertness in the file', () => {
    expect(draft).toContain('INERT DRAFT ONLY')
  })
})

describe('census matches the design it censuses', () => {
  it('requires exactly the columns the merged Kysely table type declares', () => {
    // Compile-time: the census keys are a superset check against the merged table type. A column
    // added to `DecisionObservationTable` without a census entry fails here rather than silently
    // becoming an uncensused column.
    const declared: Record<keyof DecisionObservationTable, true> = {
      decision_id: true,
      tenant_id: true,
      user_id: true,
      occurred_at: true,
      decision_family: true,
      situation_json: true,
      options_json: true,
      actual_choice: true,
      explicit_rationale: true,
      source_refs: true,
      object_refs: true,
      predicted_choice: true,
      predicted_ranking: true,
      prediction_confidence: true,
      decision_context_hash: true,
      prediction_model_version: true,
      predicted_at: true,
      surprise_score: true,
      idempotency_key: true,
      capture_hash: true,
      schema_version: true,
      created_at: true,
    }
    expect(Object.keys(DECISION_OBSERVATION_REQUIRED_COLUMNS).sort()).toEqual(
      Object.keys(declared).sort()
    )
  })

  it('names every censused column in the DRAFT', () => {
    for (const columnName of Object.keys(DECISION_OBSERVATION_REQUIRED_COLUMNS)) {
      expect(draft).toContain(columnName)
    }
  })

  it('names every censused index, policy, constraint and trigger in the DRAFT', () => {
    for (const name of [
      ...DECISION_OBSERVATION_REQUIRED_UNIQUE_INDEXES.filter(
        (index) => index !== 'decision_observation_pkey'
      ),
      ...DECISION_OBSERVATION_REQUIRED_INDEXES,
      ...DECISION_OBSERVATION_REQUIRED_POLICIES,
      ...DECISION_OBSERVATION_REQUIRED_CONSTRAINTS,
      ...DECISION_OBSERVATION_REQUIRED_TRIGGERS,
    ]) {
      expect(draft).toContain(name)
    }
    // `decision_observation_pkey` is the auto-name PostgreSQL gives the PRIMARY KEY. It appears in
    // no SQL statement, which is exactly why the census pins it: it is fragile by construction.
    expect(draft).not.toContain('decision_observation_pkey')
    expect(draft).toContain('decision_id UUID PRIMARY KEY')
  })

  it('pins the unique index that the onConflict arbiter depends on', () => {
    expect(DECISION_OBSERVATION_REQUIRED_UNIQUE_INDEXES).toContain(
      'uq_decision_observation_tenant_idempotency'
    )
    expect(draft).toContain('CONSTRAINT uq_decision_observation_tenant_idempotency')
    expect(draft).toContain('UNIQUE (tenant_id, idempotency_key)')
  })

  it('requires forced RLS and the freeze trigger, which are the point of the relation', () => {
    expect(draft).toContain(`ALTER TABLE public.${DECISION_OBSERVATION_RELATION} ENABLE ROW LEVEL`)
    expect(draft).toContain(`ALTER TABLE public.${DECISION_OBSERVATION_RELATION} FORCE ROW LEVEL`)
    expect(DECISION_OBSERVATION_REQUIRED_TRIGGERS).toEqual(['decision_observation_freeze_guard_v1'])
    expect(draft).toContain('CREATE TRIGGER decision_observation_freeze_guard_v1')
    expect(draft).toContain('BEFORE INSERT OR UPDATE ON public.decision_observation')
  })

  it('keeps the closed family union off a VARCHAR column, which is not deparse-stable', () => {
    expect(draft).toContain('decision_family TEXT NOT NULL')
    expect(draft).toContain("decision_family IN ('approval', 'proposal_review', 'correction')")
    expect(draft).not.toContain('decision_family VARCHAR')
    expect(draft).not.toContain('CREATE TYPE')
  })
})

describe('census activates nothing', () => {
  /**
   * This is a registry-drift check on a *different* module, not a grep over this one. A source grep
   * asserting things about its own file is the weak-tripwire shape the WS4 re-verification named in
   * §2.5(c); the assertion below can only be satisfied by the agent-runtime registry genuinely not
   * enrolling this relation, which is the property that keeps six live durable paths up.
   */
  it('is not enrolled in the agent-runtime durability registry', () => {
    const runtimeCensus = readFileSync(
      join(__dirname, '../ai-employees/canonical/runtime/schemaReadiness.ts'),
      'utf8'
    )
    expect(runtimeCensus).not.toContain('decision_observation')
  })

  it('exports an inspection function and no readiness flag, verdict or fence', () => {
    const exported = Object.keys(census).sort()
    expect(exported).toEqual([
      'DECISION_OBSERVATION_RELATION',
      'DECISION_OBSERVATION_REQUIRED_COLUMNS',
      'DECISION_OBSERVATION_REQUIRED_CONSTRAINTS',
      'DECISION_OBSERVATION_REQUIRED_INDEXES',
      'DECISION_OBSERVATION_REQUIRED_POLICIES',
      'DECISION_OBSERVATION_REQUIRED_TRIGGERS',
      'DECISION_OBSERVATION_REQUIRED_UNIQUE_INDEXES',
      'inspectDecisionObservationSchema',
    ])
    expect(typeof census.inspectDecisionObservationSchema).toBe('function')
  })

  it('has no consumer yet, because wiring capture on is P37 and needs the applied relation', () => {
    const service = readFileSync(join(__dirname, 'ActionApprovalService.ts'), 'utf8')
    const reviewCenter = readFileSync(
      join(__dirname, 'review-center/ReviewCenterService.ts'),
      'utf8'
    )
    expect(service).not.toContain('inspectDecisionObservationSchema')
    expect(reviewCenter).not.toContain('inspectDecisionObservationSchema')
  })
})
