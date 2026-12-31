import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { sql } from 'kysely'

import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'

const isolatedDatabaseIntegration =
  process.env.SARA_INTEGRATION_TESTS === '1' && process.env.SARA_TEST_ADMIN_DATABASE_URL
    ? describe.sequential
    : describe.skip

isolatedDatabaseIntegration('AU7 relation-candidate governance operator on Schema V1', () => {
  it('reports, appends, verifies, rejects stale CAS, and preserves unrelated scope', async () => {
    const adminDatabaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL
    if (!adminDatabaseUrl) throw new Error('The managed isolated integration runner is required.')

    const db = createTestDb()
    const tenantId = id()
    const profileId = 'contact-to-contact-relation-v1'
    const labelKey = `contact.relation_operator_${tenantId.replaceAll('-', '')}`
    const sourceClass = 'system_created'
    const authorityReference = `evt_isolated_fixture_${tenantId}`
    const baseArgs = [
      '--relation-candidate',
      '--tenant',
      tenantId,
      '--object-family',
      'contact',
      '--profile',
      profileId,
      '--label',
      labelKey,
      '--source-class',
      sourceClass,
      '--authorized-by',
      authorityReference,
    ]

    const invoke = (args: string[], live = false) => {
      const result = spawnSync(
        'pnpm',
        ['exec', 'tsx', 'src/scripts/atomic-units-seed-wiki-item-action-governance.ts', ...args],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: {
            ...process.env,
            ...(live ? { SARA_AU7_SEED_ADMIN_DATABASE_URL: adminDatabaseUrl } : {}),
          },
        }
      )
      if (result.error) throw result.error
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        report: result.stdout.trim() ? JSON.parse(result.stdout) : null,
      }
    }

    try {
      await ensureTenant(db, tenantId)
      const before = invoke([...baseArgs, '--expected-current-decision-id', 'none'])
      expect(before.status).toBe(0)
      expect(before.report).toMatchObject({
        mode: 'report',
        action: 'would_append',
        current: null,
        expected_current_decision_id: 'none',
        proposed: {
          stage: 'shadow',
          enabled: true,
          allowed_operations: ['relation_candidate'],
          decided_by: 'operator',
        },
      })

      const written = invoke(
        [...baseArgs, '--expected-current-decision-id', 'none', '--live'],
        true
      )
      expect(written.status).toBe(0)
      expect(written.report).toMatchObject({ mode: 'live', action: 'appended' })
      const decisionId = written.report.current.id as string
      expect(decisionId).toMatch(/^[0-9a-f-]{36}$/i)

      const currentRows = await sql<{
        id: string
        stage: string
        enabled: boolean
        allowed_operations: string[]
        decided_by: string
      }>`
        SELECT id, stage, enabled, allowed_operations, decided_by
        FROM public.atomic_unit_au7_governance_decision
        WHERE tenant_id = ${tenantId}::uuid
          AND consumer_id = 'atomic-unit-relation-candidate'
          AND object_family = 'contact'
          AND profile_id = ${profileId}
          AND label_key = ${labelKey}
          AND source_class = ${sourceClass}
          AND capability_id = 'atomic-units.relation-candidate'
          AND capability_version = '1.0.0'
      `.execute(db)
      expect(currentRows.rows).toEqual([
        {
          id: decisionId,
          stage: 'shadow',
          enabled: true,
          allowed_operations: ['relation_candidate'],
          decided_by: 'operator',
        },
      ])

      const after = invoke([...baseArgs, '--expected-current-decision-id', decisionId])
      expect(after.status).toBe(0)
      expect(after.report).toMatchObject({
        action: 'already_current',
        expected_current_decision_id: decisionId,
        current: { id: decisionId },
      })

      const idempotent = invoke(
        [...baseArgs, '--expected-current-decision-id', decisionId, '--live'],
        true
      )
      expect(idempotent.status).toBe(0)
      expect(idempotent.report).toMatchObject({ action: 'already_current' })

      const stale = invoke([...baseArgs, '--expected-current-decision-id', 'none', '--live'], true)
      expect(stale.status).toBe(1)
      expect(stale.stderr).toContain('current decision changed')

      const unrelatedRows = await sql<{ count: number }>`
        SELECT count(*)::int AS count
        FROM public.atomic_unit_au7_governance_decision
        WHERE tenant_id = ${tenantId}::uuid
          AND consumer_id = 'atomic-unit-relation-candidate'
          AND object_family = 'contact'
          AND profile_id = ${profileId}
          AND label_key = ${`${labelKey}_unrelated`}
          AND source_class = ${sourceClass}
          AND capability_id = 'atomic-units.relation-candidate'
          AND capability_version = '1.0.0'
      `.execute(db)
      expect(unrelatedRows.rows[0]?.count).toBe(0)
    } finally {
      await cleanupTenant(db, tenantId)
      await db.destroy()
    }
  })
})

isolatedDatabaseIntegration('AU7 own run-fact governance operator on Schema V1', () => {
  it('upgrades only enabled own-chat fact cells, preserves unrelated decisions, and reverts append-only', async () => {
    const adminDatabaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL
    if (!adminDatabaseUrl) throw new Error('The managed isolated integration runner is required.')
    const db = createTestDb(), tenantId = id()
    const oldRevision = 'wiki-item-actions-own-chat-statement-v1'
    const newRevision = 'wiki-item-actions-own-chat-and-run-fact-v1'
    const baseArgs = ['--own-run-facts', '--tenant', tenantId, '--authorized-by', `fixture_${tenantId}`]
    const invoke = (args: string[], live = false) => {
      const result = spawnSync('pnpm', ['exec', 'tsx', 'src/scripts/atomic-units-seed-wiki-item-action-governance.ts', ...args], {
        cwd: process.cwd(), encoding: 'utf8', env: { ...process.env,
          ...(live ? { SARA_AU7_SEED_ADMIN_DATABASE_URL: adminDatabaseUrl } : {}) },
      })
      if (result.error) throw result.error
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout)
    }
    const latest = async () => (await sql<{ object_family: string; decision_revision: string; enabled: boolean; stage: string }>`
      SELECT DISTINCT ON (object_family) object_family, decision_revision, enabled, stage
      FROM public.atomic_unit_au7_governance_decision WHERE tenant_id=${tenantId}::uuid
      ORDER BY object_family, decision_sequence DESC`.execute(db)).rows
    try {
      await ensureTenant(db, tenantId)
      for (const [family, stage, enabled, revision] of [
        ['user', 'default', true, oldRevision], ['chat_thread', 'canary', true, oldRevision],
        ['contact', 'default', true, 'fixture-operator-existing'],
        ['company', 'disabled', false, oldRevision], ['tenant', 'shadow', true, oldRevision],
      ] as const) await sql`INSERT INTO public.atomic_unit_au7_governance_decision (
        tenant_id,consumer_id,object_family,profile_id,label_key,source_class,capability_id,capability_version,
        stage,enabled,decision_revision,evidence_hash,allowed_operations,decided_by
      ) VALUES (${tenantId}::uuid,'object-wiki',${family},'object_wiki.v1',
        'chat.source_fact','current-policy-visible-lineage','semantics.wiki.edit','1.0.0',${stage},${enabled},${revision},
        ${'a'.repeat(64)},ARRAY['governed_update'],'operator')`.execute(db)
      const report = invoke(baseArgs)
      const would = report.results.filter((row: { action: string }) => row.action === 'would_append')
      expect(would.map((row: { object_family: string }) => row.object_family).sort()).toEqual(['chat_thread', 'user'])
      expect(would.find((row: { object_family: string }) => row.object_family === 'chat_thread').proposed)
        .toMatchObject({ stage: 'canary', evidence_json: { stage: 'canary' } })
      expect((await latest()).every(row => row.decision_revision !== newRevision)).toBe(true)
      const written = invoke([...baseArgs, '--live'], true)
      expect(written.results.filter((row: { action: string }) => row.action === 'appended')).toHaveLength(2)
      const after = await latest()
      expect(after.find(row => row.object_family === 'user')?.decision_revision).toBe(newRevision)
      expect(after.find(row => row.object_family === 'chat_thread')).toMatchObject({ stage: 'canary', decision_revision: newRevision })
      expect(after.find(row => row.object_family === 'contact')?.decision_revision).toBe('fixture-operator-existing')
      expect(after.find(row => row.object_family === 'company')).toMatchObject({ enabled: false, decision_revision: oldRevision })
      expect(after.find(row => row.object_family === 'tenant')).toMatchObject({ stage: 'shadow', decision_revision: oldRevision })
      expect(after.find(row => row.object_family === 'initiative')).toBeUndefined()
      const currentReport = invoke(baseArgs)
      expect(currentReport.results.filter((row: { action: string }) => row.action === 'already_current'))
        .toHaveLength(2)
      expect(currentReport.results.filter((row: { action: string }) => row.action === 'would_append')).toHaveLength(0)
      const repeat = invoke([...baseArgs, '--live'], true)
      expect(repeat.results.filter((row: { action: string }) => row.action === 'appended')).toHaveLength(0)
      const revert = invoke([...baseArgs, '--revert', '--live'], true)
      expect(revert.results.filter((row: { action: string }) => row.action === 'appended')).toHaveLength(2)
      expect((await latest()).find(row => row.object_family === 'user')).toMatchObject({
        enabled: true, decision_revision: `${newRevision}-revert` })
      expect((await latest()).find(row => row.object_family === 'chat_thread')).toMatchObject({
        enabled: true, stage: 'canary', decision_revision: `${newRevision}-revert` })
      const preserved = invoke([...baseArgs, '--live'], true)
      expect(preserved.results.filter((row: { action: string }) => row.action === 'appended')).toHaveLength(0)
      const count = await sql<{ n: number }>`SELECT count(*)::int n FROM public.atomic_unit_au7_governance_decision
        WHERE tenant_id=${tenantId}::uuid`.execute(db)
      expect(count.rows[0].n).toBe(9)
    } finally { await cleanupTenant(db, tenantId); await db.destroy() }
  })
})
