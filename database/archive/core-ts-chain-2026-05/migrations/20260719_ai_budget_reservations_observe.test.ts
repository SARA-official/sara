import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260719_ai_budget_reservations_observe'

describe('SET-M12 atomic observe/warn budget reservation migration', () => {
  it('stores immutable reservation identity and append-only lifecycle evidence', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.ai_budget_reservation')
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.ai_budget_reservation_event')
    expect(migrationSql).toContain(
      "lifecycle_state IN ('reserve', 'settle', 'release', 'expire', 'unknown-liability')"
    )
    expect(migrationSql).toContain('reject_ai_budget_reservation_mutation')
    expect(migrationSql).not.toMatch(/\b(prompt|response_body|request_body|reasoning_text)\b/i)
  })

  it('uses DB-owned append order instead of caller evidence time for current lifecycle state', () => {
    expect(migrationSql).toContain('event_sequence BIGINT GENERATED ALWAYS AS IDENTITY NOT NULL')
    expect(migrationSql).toMatch(
      /ai_budget_reservation_event_current_idx[\s\S]*event_sequence DESC/
    )
    expect(migrationSql).toMatch(
      /CREATE OR REPLACE VIEW public\.ai_budget_reservation_current_v1[\s\S]*ORDER BY event\.event_sequence DESC/
    )
    expect(migrationSql).not.toMatch(/ORDER BY event\.created_at DESC/)
    expect(migrationSql).not.toMatch(/observed_at,\s*created_at\s*\) VALUES/)
  })

  it('uses one narrowly granted atomic authority and deterministic UTC periods', () => {
    expect(migrationSql).toContain('public.app_reserve_ai_budget_observe')
    expect(migrationSql).toContain('SECURITY DEFINER')
    expect(migrationSql).toContain('SET search_path = pg_catalog, public')
    expect(migrationSql).toContain('pg_advisory_xact_lock')
    expect(migrationSql).toContain('EXTRACT(EPOCH FROM calculated_period_start)::BIGINT::TEXT')
    expect(migrationSql).not.toContain('period_start::TEXT')
    expect(migrationSql).toContain('selected_policy.budget_key')
    expect(migrationSql).toContain("date_trunc('day'")
    expect(migrationSql).toContain("date_trunc('month'")
    expect(migrationSql).toContain('IF p_tenant_id IS DISTINCT FROM public.app_current_tenant_id()')
    expect(migrationSql).toContain('durable provider attempt is required before reservation')
    expect(migrationSql).toContain('GRANT EXECUTE ON FUNCTION public.app_reserve_ai_budget_observe')
  })

  it('keeps policy non-enforcing while returning shadow decisions', () => {
    expect(migrationSql).toContain("CHECK (mode IN ('observe', 'warn'))")
    expect(migrationSql).toContain('Immutable observe/warn AI cost budget policy')
    expect(migrationSql).toContain("RAISE EXCEPTION 'ai_budget_policy_version is immutable'")
    expect(migrationSql).not.toContain('immutable and observe-only')
    expect(migrationSql).toContain('would_block BOOLEAN')
    expect(migrationSql).toContain('decision_quality TEXT')
    expect(migrationSql).toContain('reservation persistence fails closed')
    expect(migrationSql).not.toContain('never denies egress')
    expect(migrationSql).not.toContain("mode IN ('observe', 'warn', 'enforce')")
  })

  it('persists an immutable idempotent pre-egress decision snapshot', () => {
    expect(migrationSql).toContain('decision_known_liability_micros NUMERIC NOT NULL')
    expect(migrationSql).toContain('decision_unknown_liability_count BIGINT NOT NULL')
    expect(migrationSql).toContain('decision_would_block BOOLEAN NOT NULL')
    expect(migrationSql).toContain('existing_reservation.decision_would_block')
    expect(migrationSql).toMatch(
      /CREATE OR REPLACE VIEW public\.ai_budget_reservation_current_v1[\s\S]*reservation\.decision_would_block/
    )
  })

  it('aggregates one logical budget period across immutable policy versions', () => {
    expect(migrationSql).toContain('ai_budget_reservation_attempt_logical_period_unique')
    expect(migrationSql).toMatch(
      /period_reservation\.budget_key = selected_policy\.budget_key[\s\S]*period_reservation\.period_start = calculated_period_start/
    )
    expect(migrationSql).not.toMatch(/period_reservation\.policy_version_id = selected_policy\.id/)
  })

  it('never converts expiry or unknown delivery into zero liability', () => {
    expect(migrationSql).toContain('public.app_expire_ai_budget_reservations_observe')
    expect(migrationSql).toContain("'reservation_expired_delivery_unknown'")
    expect(migrationSql).toMatch(/'expire',[\s\S]*current_amount,[\s\S]*'delivery_unknown'/)
    expect(migrationSql).toContain('public.app_release_ai_budget_not_delivered_observe')
    expect(migrationSql).toContain(
      "p_proof_code NOT IN ('transport_not_started', 'cancelled_before_transport')"
    )
    expect(migrationSql).toContain(
      'durable provider outcome does not prove pre-transport non-delivery'
    )
    expect(migrationSql).not.toContain("p_lifecycle_state NOT IN ('settle', 'release'")
  })

  it('forces RLS and removes direct runtime mutation grants', () => {
    expect(migrationSql).toContain(
      'ALTER TABLE public.ai_budget_reservation FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain(
      'ALTER TABLE public.ai_budget_reservation_event FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain(
      'REVOKE INSERT, UPDATE, DELETE\n  ON public.ai_budget_reservation'
    )
  })

  it('revokes each security-definer authority before later migration work', () => {
    for (const signature of [
      'public.app_reserve_ai_budget_observe(',
      'public.app_transition_ai_budget_reservations_observe(',
      'public.app_release_ai_budget_not_delivered_observe(',
      'public.app_expire_ai_budget_reservations_observe(',
    ]) {
      const createAt = migrationSql.indexOf(`CREATE OR REPLACE FUNCTION ${signature}`)
      const revokeAt = migrationSql.indexOf(`REVOKE ALL ON FUNCTION ${signature}`, createAt)
      const nextCreateAt = migrationSql.indexOf('CREATE OR REPLACE FUNCTION', createAt + 1)
      expect(createAt).toBeGreaterThanOrEqual(0)
      expect(revokeAt).toBeGreaterThan(createAt)
      if (nextCreateAt >= 0) expect(revokeAt).toBeLessThan(nextCreateAt)
    }
  })

  it('retains evidence on runtime rollback', () => {
    expect(rollbackSql).toBe('SELECT 1;')
  })
})
