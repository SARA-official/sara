import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  deriveSemanticSourceRuleKey,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionRule,
} from './SemanticSourceAdmissionContracts'
import {
  SemanticSourceAdmissionRuleServiceError,
  type PersistedSemanticSourceAdmissionRevision,
  type SemanticSourceAdmissionDatabase,
} from './SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from './SemanticSourceAdmissionRuleService'

const repositoryRoot = resolve(process.cwd(), '../..')
const migrationId = '20260802000000_semantic_source_admission_v1'
const migrationSha256 = '6888f2144eb7c1451a9e7904a5cef1ec2098526c854a5cd54300e74ad34210b4'

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error('Semantic source admission rehearsal requires the managed isolated test database')
}

const tenantA = randomUUID()
const tenantB = randomUUID()
const actorId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const accountA = randomUUID()
const accountAOther = randomUUID()
const accountB = randomUUID()
const containerA = randomUUID()
const containerAOther = randomUUID()
const containerB = randomUUID()
const sourceObjectRefA = randomUUID()
const sourceObjectA = randomUUID()

const exactSelector = normalizeSemanticSourceSelector({
  sourceFamily: 'email_message',
  sourceObjectRefId: sourceObjectRefA,
  sourceAccountId: accountA,
  externalContainerId: containerA,
  partyRole: 'sender',
  partyMatchType: 'exact_email',
  partyMatchValue: 'person@example.com',
  direction: 'inbound',
})
const includeOverrides = normalizeSemanticSourceAdmissionOverrides({
  enabled: true,
  admissionAction: 'include',
  processingPolicy: 'local_only',
  historyStartAt: null,
  historyEndAt: null,
  includeThreadContext: true,
  includeAttachments: true,
  attachmentMimeAllowlist: ['application/pdf'],
  maxAttachmentBytes: 30 * 1024 * 1024,
  priority: 10,
})

function expectedAuditValue(rule: SemanticSourceAdmissionRule) {
  return {
    schema: 'sara.semantic-source-admission-audit-value.v1',
    rule_key: rule.ruleKey,
    revision: rule.revision,
    selector_hash: rule.selectorHash,
    source_family: rule.selector.sourceFamily,
    enabled: rule.overrides.enabled,
    admission_action: rule.overrides.admissionAction,
    processing_policy: rule.overrides.processingPolicy,
  }
}

function reviewedPostconditionSql(): string {
  const result = spawnSync(
    'node',
    [
      '--input-type=module',
      '--eval',
      `
        import { readFileSync } from 'node:fs'
        import { getReviewedMigration } from './scripts/db-forward-shared/reviewed-migrations.mjs'
        const segment = JSON.parse(
          readFileSync('./database/forward/v2/${migrationId}.json', 'utf8')
        )
        process.stdout.write(getReviewedMigration(segment.migration).postconditionSql)
      `,
    ],
    { cwd: repositoryRoot, encoding: 'utf8' }
  )
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

describe('SemanticSourceAdmissionRuleService isolated database contract', () => {
  let pool: pg.Pool
  let db: Kysely<SemanticSourceAdmissionDatabase>
  let service: SemanticSourceAdmissionRuleService

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 })
    db = new Kysely<SemanticSourceAdmissionDatabase>({ dialect: new PostgresDialect({ pool }) })
    service = new SemanticSourceAdmissionRuleService(db)
    await sql`
      INSERT INTO public.tenant (id, name, status, settings)
      VALUES
        (${tenantA}::uuid, 'Semantic Admission Tenant A', 'active', '{}'::jsonb),
        (${tenantB}::uuid, 'Semantic Admission Tenant B', 'active', '{}'::jsonb)
    `.execute(db)
    await sql`
      INSERT INTO public.user_roles (user_id, tenant_id, role)
      VALUES
        (${actorId}::uuid, ${tenantA}::uuid, 'admin'),
        (${actorId}::uuid, ${tenantB}::uuid, 'admin')
      ON CONFLICT (user_id, tenant_id) DO NOTHING
    `.execute(db)
    await sql`
      INSERT INTO public.integration_account (
        id, tenant_id, user_id, provider, account_label, provider_account_id
      ) VALUES
        (${accountA}::uuid, ${tenantA}::uuid, ${actorId}::uuid,
         'google', 'Admission A', ${`admission-a-${accountA}`}),
        (${accountAOther}::uuid, ${tenantA}::uuid, ${actorId}::uuid,
         'google', 'Admission A Other', ${`admission-a-other-${accountAOther}`}),
        (${accountB}::uuid, ${tenantB}::uuid, ${actorId}::uuid,
         'google', 'Admission B', ${`admission-b-${accountB}`})
    `.execute(db)
    await sql`
      INSERT INTO public.external_container (
        id, tenant_id, user_id, source_provider, source_account_id,
        product, container_type, source_container_id, name
      ) VALUES
        (${containerA}::uuid, ${tenantA}::uuid, ${actorId}::uuid, 'google',
         ${accountA}::uuid, 'mail', 'folder', ${`admission-folder-a-${containerA}`}, 'Folder A'),
        (${containerAOther}::uuid, ${tenantA}::uuid, ${actorId}::uuid, 'google',
         ${accountAOther}::uuid, 'mail', 'folder',
         ${`admission-folder-a-other-${containerAOther}`}, 'Folder A Other'),
        (${containerB}::uuid, ${tenantB}::uuid, ${actorId}::uuid, 'google',
         ${accountB}::uuid, 'mail', 'folder', ${`admission-folder-b-${containerB}`}, 'Folder B')
    `.execute(db)
    await sql`
      INSERT INTO public.object_ref (
        id, tenant_id, object_type, object_id, source_kind, source_hash
      ) VALUES (
        ${sourceObjectRefA}::uuid, ${tenantA}::uuid, 'email_message', ${sourceObjectA}::uuid,
        'provider_synced', ${'a'.repeat(64)}
      )
    `.execute(db)
  })

  afterAll(async () => {
    if (db) await db.destroy()
  })

  it('binds the migration bytes to the immutable Database-v0 child segment', () => {
    const segment = JSON.parse(
      readFileSync(resolve(repositoryRoot, `database/forward/v2/${migrationId}.json`), 'utf8')
    ) as {
      parent: { path: string; sha256: string }
      migration: { id: string; sha256: string }
      schema_head: { expected_public_fk_constraints: number }
    }
    expect(segment).toMatchObject({
      parent: {
        path: 'database/forward/v2/20260801010000_object_wiki_revision_v1.json',
        sha256: '50e937b27857edcce034ad785e4e9de276a086cbd4f3fd816017e2db4aa9812a',
      },
      migration: { id: migrationId, sha256: migrationSha256 },
      schema_head: { expected_public_fk_constraints: 1139 },
    })
  })

  it('installs the exact reviewed forced-RLS schema postcondition', async () => {
    await expect(sql.raw(reviewedPostconditionSql()).execute(db)).resolves.toBeDefined()
  })

  it('persists immutable revisions, exact retries, hash changes, and one current row', async () => {
    const operationOne = randomUUID()
    const first = await service.persistRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: operationOne,
        expectedRevision: 0,
        selector: exactSelector,
        overrides: includeOverrides,
      }
    )
    expect(first).toMatchObject({ exactRetry: false, rule: { revision: 1, isCurrent: true } })
    expect(first.rule.ruleKey).toBe(deriveSemanticSourceRuleKey(exactSelector))
    expect(first.rule.ruleKey).not.toContain(sourceObjectRefA)
    await expect(
      service.readCurrent({ tenantId: tenantA, ruleKey: first.rule.ruleKey })
    ).resolves.toMatchObject({ id: first.rule.id, revision: 1 })

    const retry = await service.persistRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: operationOne,
        expectedRevision: 0,
        selector: exactSelector,
        overrides: includeOverrides,
      }
    )
    expect(retry).toMatchObject({ exactRetry: true, rule: { id: first.rule.id, revision: 1 } })

    await expect(
      service.persistRevision(
        { tenantId: tenantA, createdBy: actorId },
        {
          operationId: operationOne,
          expectedRevision: 1,
          selector: exactSelector,
          overrides: includeOverrides,
        }
      )
    ).rejects.toMatchObject({ code: 'SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT' })

    const second = await service.persistRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: randomUUID(),
        expectedRevision: 1,
        selector: exactSelector,
        overrides: { ...includeOverrides, admissionAction: 'exclude' },
      }
    )
    expect(second).toMatchObject({
      exactRetry: false,
      rule: { revision: 2, supersedesRuleId: first.rule.id, isCurrent: true },
    })
    expect(second.rule.selectorHash).not.toBe(first.rule.selectorHash)

    const rows = await sql<{ id: string; is_current: boolean; retired_at: Date | null }>`
      SELECT id::text, is_current, retired_at
      FROM public.semantic_source_admission_rule
      WHERE tenant_id = ${tenantA}::uuid AND rule_key = ${first.rule.ruleKey}
      ORDER BY revision
    `.execute(db)
    expect(rows.rows).toEqual([
      { id: first.rule.id, is_current: false, retired_at: expect.any(Date) },
      { id: second.rule.id, is_current: true, retired_at: null },
    ])

    await expect(
      sql`UPDATE public.semantic_source_admission_rule
          SET selector_hash = ${'b'.repeat(64)}
          WHERE id = ${first.rule.id}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '55000' })
    await expect(
      sql`DELETE FROM public.semantic_source_admission_rule
          WHERE id = ${first.rule.id}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '55000' })
    await expect(
      sql`DELETE FROM public.object_ref
          WHERE tenant_id = ${tenantA}::uuid AND id = ${sourceObjectRefA}::uuid`.execute(db)
    ).rejects.toMatchObject({ code: '23503' })
  })

  it('reads an existing operation only through its authoritative tenant binding', async () => {
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_message',
      sourceObjectRefId: null,
      sourceAccountId: accountAOther,
      externalContainerId: null,
      partyRole: 'recipient',
      partyMatchType: 'domain',
      partyMatchValue: 'operation-read.example',
      direction: 'outbound',
    })
    const operationId = randomUUID()
    const persisted = await service.persistRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId,
        expectedRevision: 0,
        selector,
        overrides: { ...includeOverrides, admissionAction: 'exclude' },
      }
    )

    await expect(service.readByOperation({ tenantId: tenantA, operationId })).resolves.toEqual(
      persisted.rule
    )
    await expect(service.readByOperation({ tenantId: tenantB, operationId })).resolves.toBeNull()
    await expect(
      service.readByOperation({ tenantId: tenantA, operationId: randomUUID() })
    ).resolves.toBeNull()
  })

  it('atomically persists content-free audit, exact retry, retirement, and contraction state', async () => {
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_thread',
      sourceObjectRefId: null,
      sourceAccountId: accountA,
      externalContainerId: containerA,
      partyRole: 'sender',
      partyMatchType: 'exact_email',
      partyMatchValue: 'audit-party@example.com',
      direction: 'inbound',
    })
    await sql`
      INSERT INTO public.semantic_source_admission_checkpoint (
        tenant_id, workspace_key, scope_kind, owner_user_id, source_family,
        source_account_id, external_container_id, admission_policy_revision,
        admission_policy_hash, scan_floor_at, coverage_state, policy_change_kind,
        gap_codes, gap_count, last_successful_discovery_at
      ) VALUES (
        ${tenantA}::uuid, '00000000-0000-0000-0000-000000000000'::uuid,
        'tenant', NULL, 'email_thread', ${accountA}::uuid, ${containerA}::uuid,
        'bootstrap.v1', ${'0'.repeat(64)}, transaction_timestamp(), 'idle', 'none',
        ARRAY[]::text[], 0, NULL
      )
      ON CONFLICT ON CONSTRAINT semantic_source_admission_checkpoint_partition_unique
      DO NOTHING
    `.execute(db)

    const operationId = randomUUID()
    const firstRequestId = `request-${randomUUID()}`
    const first = await service.persistAuditedRevision(
      { tenantId: tenantA, createdBy: actorId },
      { operationId, expectedRevision: 0, selector, overrides: includeOverrides },
      {
        reason: 'source_admission_rule_create_or_replace',
        requestId: firstRequestId,
        enforceSingleActiveEmailCanary: true,
      }
    )
    expect(first).toMatchObject({ exactRetry: false, rule: { revision: 1, isCurrent: true } })

    const auditKey = `semantic-source-admission-rule:${operationId}`
    const firstAudit = await sql<{
      tenant_id: string
      actor_user_id: string
      actor_kind: string
      scope: string
      capability: string
      setting_key: string
      operation: string
      before_value: unknown
      after_value: unknown
      reason: string
      request_id: string | null
      idempotency_key: string
      revision: string
    }>`
      SELECT tenant_id::text, actor_user_id::text, actor_kind, scope, capability, setting_key,
             operation, before_value, after_value, reason, request_id, idempotency_key,
             revision::text
      FROM public.settings_mutation_event
      WHERE tenant_id = ${tenantA}::uuid AND idempotency_key = ${auditKey}
    `.execute(db)
    expect(firstAudit.rows).toEqual([
      {
        tenant_id: tenantA,
        actor_user_id: actorId,
        actor_kind: 'user',
        scope: 'tenant',
        capability: 'workspace.ai_runtime.manage',
        setting_key: `semantic_source_admission:${first.rule.ruleKey}`,
        operation: 'create',
        before_value: null,
        after_value: expectedAuditValue(first.rule),
        reason: 'source_admission_rule_create_or_replace',
        request_id: firstRequestId,
        idempotency_key: auditKey,
        revision: '1',
      },
    ])
    const serializedAudit = JSON.stringify(firstAudit.rows[0])
    for (const forbidden of [accountA, containerA, 'audit-party@example.com', 'audit-party']) {
      expect(serializedAudit).not.toContain(forbidden)
    }

    const retry = await service.persistAuditedRevision(
      { tenantId: tenantA, createdBy: actorId },
      { operationId, expectedRevision: 0, selector, overrides: includeOverrides },
      {
        reason: 'source_admission_rule_create_or_replace',
        requestId: `retry-${randomUUID()}`,
        enforceSingleActiveEmailCanary: true,
      }
    )
    expect(retry).toMatchObject({ exactRetry: true, rule: { id: first.rule.id, revision: 1 } })
    await expect(
      sql<{ count: string; request_id: string | null }>`
        SELECT count(*)::text AS count, max(request_id) AS request_id
        FROM public.settings_mutation_event
        WHERE tenant_id = ${tenantA}::uuid AND idempotency_key = ${auditKey}
      `.execute(db)
    ).resolves.toMatchObject({ rows: [{ count: '1', request_id: firstRequestId }] })

    const retirementOperationId = randomUUID()
    const retired = await service.persistAuditedRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: retirementOperationId,
        expectedRevision: 1,
        selector,
        overrides: { ...includeOverrides, enabled: false },
      },
      {
        reason: 'source_admission_rule_retire',
        requestId: `request-${randomUUID()}`,
        enforceSingleActiveEmailCanary: true,
      }
    )
    expect(retired).toMatchObject({ exactRetry: false, rule: { revision: 2, isCurrent: true } })
    const retirementAudit = await sql<{
      operation: string
      before_value: unknown
      after_value: unknown
      reason: string
      revision: string
    }>`
      SELECT operation, before_value, after_value, reason, revision::text
      FROM public.settings_mutation_event
      WHERE tenant_id = ${tenantA}::uuid
        AND idempotency_key = ${`semantic-source-admission-rule:${retirementOperationId}`}
    `.execute(db)
    expect(retirementAudit.rows).toEqual([
      {
        operation: 'update',
        before_value: expectedAuditValue(first.rule),
        after_value: expectedAuditValue(retired.rule),
        reason: 'source_admission_rule_retire',
        revision: '2',
      },
    ])
    await expect(
      sql<{ coverage_state: string; policy_change_kind: string }>`
        SELECT coverage_state, policy_change_kind
        FROM public.semantic_source_admission_checkpoint
        WHERE tenant_id = ${tenantA}::uuid AND source_family = 'email_thread'
          AND source_account_id = ${accountA}::uuid
          AND external_container_id = ${containerA}::uuid
      `.execute(db)
    ).resolves.toMatchObject({
      rows: [{ coverage_state: 'invalidating', policy_change_kind: 'contraction' }],
    })
  })

  it('rejects a sequential audited admit when another Email canary rule is active', async () => {
    const activeSelector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_message',
      sourceObjectRefId: null,
      sourceAccountId: accountA,
      externalContainerId: null,
      partyRole: 'recipient',
      partyMatchType: 'domain',
      partyMatchValue: 'singleton-active.example',
      direction: 'inbound',
    })
    const conflictingSelector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_thread',
      sourceObjectRefId: null,
      sourceAccountId: accountAOther,
      externalContainerId: null,
      partyRole: 'counterparty',
      partyMatchType: 'domain',
      partyMatchValue: 'singleton-conflict.example',
      direction: 'outbound',
    })
    const activeOperationId = randomUUID()
    const active = await service.persistAuditedRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: activeOperationId,
        expectedRevision: 0,
        selector: activeSelector,
        overrides: includeOverrides,
      },
      {
        reason: 'source_admission_rule_create_or_replace',
        requestId: `request-${randomUUID()}`,
        enforceSingleActiveEmailCanary: true,
      }
    )
    const conflictingOperationId = randomUUID()
    await expect(
      service.persistAuditedRevision(
        { tenantId: tenantA, createdBy: actorId },
        {
          operationId: conflictingOperationId,
          expectedRevision: 0,
          selector: conflictingSelector,
          overrides: includeOverrides,
        },
        {
          reason: 'source_admission_rule_create_or_replace',
          requestId: `request-${randomUUID()}`,
          enforceSingleActiveEmailCanary: true,
        }
      )
    ).rejects.toMatchObject({ code: 'SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT' })
    await expect(
      service.readByOperation({ tenantId: tenantA, operationId: conflictingOperationId })
    ).resolves.toBeNull()

    await service.persistAuditedRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: randomUUID(),
        expectedRevision: active.rule.revision,
        selector: active.rule.selector,
        overrides: { ...active.rule.overrides, enabled: false },
      },
      {
        reason: 'source_admission_rule_retire',
        requestId: `request-${randomUUID()}`,
        enforceSingleActiveEmailCanary: true,
      }
    )
  })

  it('serializes concurrent audited admits to exactly one active Email canary rule', async () => {
    const selectors = [
      normalizeSemanticSourceSelector({
        sourceFamily: 'email_message',
        sourceObjectRefId: null,
        sourceAccountId: accountB,
        externalContainerId: null,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValue: 'singleton-concurrent@example.com',
        direction: 'inbound',
      }),
      normalizeSemanticSourceSelector({
        sourceFamily: 'email_thread',
        sourceObjectRefId: null,
        sourceAccountId: accountB,
        externalContainerId: null,
        partyRole: 'counterparty',
        partyMatchType: 'domain',
        partyMatchValue: 'singleton-concurrent.example',
        direction: 'outbound',
      }),
    ] as const
    const operationIds = [randomUUID(), randomUUID()] as const
    const results = await Promise.allSettled(
      selectors.map((selector, index) =>
        service.persistAuditedRevision(
          { tenantId: tenantB, createdBy: actorId },
          {
            operationId: operationIds[index],
            expectedRevision: 0,
            selector,
            overrides: includeOverrides,
          },
          {
            reason: 'source_admission_rule_create_or_replace',
            requestId: `request-${randomUUID()}`,
            enforceSingleActiveEmailCanary: true,
          }
        )
      )
    )
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<PersistedSemanticSourceAdmissionRevision> =>
        result.status === 'fulfilled'
    )
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({ code: 'SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT' })
    await expect(
      sql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM public.semantic_source_admission_rule
        WHERE tenant_id = ${tenantB}::uuid AND is_current = TRUE AND enabled = TRUE
          AND admission_action = 'include'
          AND source_family IN ('email_message', 'email_thread')
      `.execute(db)
    ).resolves.toMatchObject({ rows: [{ count: '1' }] })

    const winner = fulfilled[0]!.value
    await service.persistAuditedRevision(
      { tenantId: tenantB, createdBy: actorId },
      {
        operationId: randomUUID(),
        expectedRevision: winner.rule.revision,
        selector: winner.rule.selector,
        overrides: { ...winner.rule.overrides, enabled: false },
      },
      {
        reason: 'source_admission_rule_retire',
        requestId: `request-${randomUUID()}`,
        enforceSingleActiveEmailCanary: true,
      }
    )
    await expect(
      sql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM public.semantic_source_admission_rule
        WHERE tenant_id = ${tenantB}::uuid AND is_current = TRUE AND enabled = TRUE
          AND admission_action = 'include'
          AND source_family IN ('email_message', 'email_thread')
      `.execute(db)
    ).resolves.toMatchObject({ rows: [{ count: '0' }] })
  })

  it('rolls back the revision when an audit idempotency collision hides a mismatched event', async () => {
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_attachment',
      sourceObjectRefId: null,
      sourceAccountId: accountAOther,
      externalContainerId: containerAOther,
      partyRole: 'counterparty',
      partyMatchType: 'domain',
      partyMatchValue: 'collision.example',
      direction: 'outbound',
    })
    const operationId = randomUUID()
    const ruleKey = deriveSemanticSourceRuleKey(selector)
    const auditKey = `semantic-source-admission-rule:${operationId}`
    await sql`
      INSERT INTO public.settings_mutation_event (
        tenant_id, actor_user_id, actor_kind, scope, capability, setting_key, operation,
        before_value, after_value, reason, idempotency_key, revision
      ) VALUES (
        ${tenantA}::uuid, ${actorId}::uuid, 'user', 'tenant',
        'workspace.ai_runtime.manage', ${`semantic_source_admission:${ruleKey}`}, 'create',
        NULL, '{"collision":true}'::jsonb, 'source_admission_rule_create_or_replace',
        ${auditKey}, 1
      )
    `.execute(db)

    await expect(
      service.persistAuditedRevision(
        { tenantId: tenantA, createdBy: actorId },
        { operationId, expectedRevision: 0, selector, overrides: includeOverrides },
        {
          reason: 'source_admission_rule_create_or_replace',
          requestId: `request-${randomUUID()}`,
          enforceSingleActiveEmailCanary: true,
        }
      )
    ).rejects.toMatchObject({ code: 'SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT' })
    await expect(
      sql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM public.semantic_source_admission_rule
        WHERE tenant_id = ${tenantA}::uuid AND operation_id = ${operationId}::uuid
      `.execute(db)
    ).resolves.toMatchObject({ rows: [{ count: '0' }] })
    await expect(
      sql<{ after_value: unknown }>`
        SELECT after_value
        FROM public.settings_mutation_event
        WHERE tenant_id = ${tenantA}::uuid AND idempotency_key = ${auditKey}
      `.execute(db)
    ).resolves.toMatchObject({ rows: [{ after_value: { collision: true } }] })
  })

  it('rejects a stale audited fence without writing an audit event or another revision', async () => {
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_attachment',
      sourceObjectRefId: null,
      sourceAccountId: null,
      externalContainerId: null,
      partyRole: 'any',
      partyMatchType: null,
      partyMatchValue: null,
      direction: 'inbound',
    })
    const current = await service.persistRevision(
      { tenantId: tenantB, createdBy: actorId },
      { operationId: randomUUID(), expectedRevision: 0, selector, overrides: includeOverrides }
    )
    const staleOperationId = randomUUID()
    await expect(
      service.persistAuditedRevision(
        { tenantId: tenantB, createdBy: actorId },
        {
          operationId: staleOperationId,
          expectedRevision: 0,
          selector,
          overrides: includeOverrides,
        },
        {
          reason: 'source_admission_rule_create_or_replace',
          requestId: `request-${randomUUID()}`,
          enforceSingleActiveEmailCanary: true,
        }
      )
    ).rejects.toMatchObject({ code: 'SOURCE_ADMISSION_STALE_REVISION' })
    await expect(
      sql<{ count: string; revision: number }>`
        SELECT count(*)::text AS count, max(revision)::int AS revision
        FROM public.semantic_source_admission_rule
        WHERE tenant_id = ${tenantB}::uuid AND rule_key = ${current.rule.ruleKey}
      `.execute(db)
    ).resolves.toMatchObject({ rows: [{ count: '1', revision: 1 }] })
    await expect(
      sql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM public.settings_mutation_event
        WHERE tenant_id = ${tenantB}::uuid
          AND idempotency_key = ${`semantic-source-admission-rule:${staleOperationId}`}
      `.execute(db)
    ).resolves.toMatchObject({ rows: [{ count: '0' }] })
  })

  it('rejects dangling, cross-tenant, partial, and account-container-mismatched selectors', async () => {
    const baseColumns = {
      id: randomUUID(),
      tenantId: tenantA,
      ruleKey: `rule.sha256:${'c'.repeat(64)}`,
      selectorHash: 'd'.repeat(64),
      operationId: randomUUID(),
    }
    const insert = (input: {
      sourceObjectRefId: string | null
      sourceAccountId: string | null
      externalContainerId: string | null
      partyRole: 'any' | 'sender'
      partyMatchType: null | 'exact_email'
      partyMatchValueNorm: string | null
      ruleKey?: string
      operationId?: string
    }) =>
      sql`
      INSERT INTO public.semantic_source_admission_rule (
        id, tenant_id, workspace_key, scope_kind, owner_user_id, rule_key, revision,
        is_current, enabled, source_family, source_object_ref_id, source_account_id,
        external_container_id, party_role, party_match_type, party_match_value_norm,
        direction, admission_action, processing_policy, priority, selector_hash,
        operation_id, created_by
      ) VALUES (
        ${baseColumns.id}::uuid, ${tenantA}::uuid,
        '00000000-0000-0000-0000-000000000000'::uuid, 'tenant', NULL,
        ${input.ruleKey ?? baseColumns.ruleKey}, 1, TRUE, TRUE, 'email_message',
        ${input.sourceObjectRefId}::uuid, ${input.sourceAccountId}::uuid,
        ${input.externalContainerId}::uuid, ${input.partyRole}, ${input.partyMatchType},
        ${input.partyMatchValueNorm}, 'inbound', 'include', 'inherit', 0,
        ${baseColumns.selectorHash}, ${input.operationId ?? baseColumns.operationId}::uuid,
        ${actorId}::uuid
      )
    `.execute(db)

    await expect(
      insert({
        sourceObjectRefId: randomUUID(),
        sourceAccountId: accountA,
        externalContainerId: containerA,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
      })
    ).rejects.toMatchObject({ code: '23503' })

    await expect(
      insert({
        sourceObjectRefId: sourceObjectRefA,
        sourceAccountId: accountB,
        externalContainerId: containerB,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
        ruleKey: `rule.sha256:${'e'.repeat(64)}`,
        operationId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: '23503' })

    await expect(
      insert({
        sourceObjectRefId: sourceObjectRefA,
        sourceAccountId: accountA,
        externalContainerId: null,
        partyRole: 'any',
        partyMatchType: null,
        partyMatchValueNorm: null,
        ruleKey: `rule.sha256:${'f'.repeat(64)}`,
        operationId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: '23514' })

    await expect(
      insert({
        sourceObjectRefId: sourceObjectRefA,
        sourceAccountId: accountA,
        externalContainerId: containerAOther,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
        ruleKey: `rule.sha256:${'1'.repeat(64)}`,
        operationId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: '23503' })
  })

  it('advances the existing coverage checkpoint without creating a second work owner', async () => {
    await sql`
      INSERT INTO public.semantic_source_admission_checkpoint (
        tenant_id, workspace_key, scope_kind, owner_user_id, source_family,
        source_account_id, external_container_id, admission_policy_revision,
        admission_policy_hash, scan_floor_at, coverage_state, policy_change_kind,
        gap_codes, gap_count, last_successful_discovery_at
      ) VALUES (
        ${tenantB}::uuid, '00000000-0000-0000-0000-000000000000'::uuid,
        'tenant', NULL, 'email_message', ${accountB}::uuid, NULL,
        'bootstrap.v1', ${'0'.repeat(64)}, transaction_timestamp(), 'idle', 'none',
        ARRAY[]::text[], 0, NULL
      ), (
        ${tenantB}::uuid, '00000000-0000-0000-0000-000000000000'::uuid,
        'tenant', NULL, 'email_message', NULL, NULL,
        'bootstrap.v1', ${'0'.repeat(64)}, transaction_timestamp(), 'current', 'none',
        ARRAY['unrelated_gap']::text[], 1, transaction_timestamp()
      )
      ON CONFLICT ON CONSTRAINT semantic_source_admission_checkpoint_partition_unique
      DO NOTHING
    `.execute(db)
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_message',
      sourceObjectRefId: null,
      sourceAccountId: accountB,
      externalContainerId: null,
      partyRole: 'any',
      partyMatchType: null,
      partyMatchValue: null,
      direction: 'any',
    })
    const operationId = randomUUID()
    const first = await service.persistRevision(
      { tenantId: tenantB, createdBy: actorId },
      { operationId, expectedRevision: 0, selector, overrides: includeOverrides }
    )
    const expanded = await sql<{
      admission_policy_revision: string
      admission_policy_hash: string
      coverage_state: string
      policy_change_kind: string
      updated_at: Date
    }>`
      SELECT admission_policy_revision, admission_policy_hash, coverage_state,
             policy_change_kind, updated_at
      FROM public.semantic_source_admission_checkpoint
      WHERE tenant_id = ${tenantB}::uuid AND source_family = 'email_message'
        AND source_account_id = ${accountB}::uuid AND external_container_id IS NULL
    `.execute(db)
    expect(expanded.rows[0]).toMatchObject({
      admission_policy_revision: `rules.sha256:${expanded.rows[0]?.admission_policy_hash}`,
      coverage_state: 'coverage_expanding',
      policy_change_kind: 'expansion',
    })
    const aggregateExpanded = await sql<{
      coverage_state: string
      policy_change_kind: string
      gap_codes: string[]
      gap_count: string
    }>`
      SELECT coverage_state, policy_change_kind, gap_codes, gap_count::text
      FROM public.semantic_source_admission_checkpoint
      WHERE tenant_id = ${tenantB}::uuid AND source_family = 'email_message'
        AND source_account_id IS NULL AND external_container_id IS NULL
    `.execute(db)
    expect(aggregateExpanded.rows[0]).toMatchObject({
      coverage_state: 'coverage_expanding',
      policy_change_kind: 'expansion',
      gap_codes: ['source_discovery_pending', 'unrelated_gap'],
      gap_count: '2',
    })

    await service.persistRevision(
      { tenantId: tenantB, createdBy: actorId },
      { operationId, expectedRevision: 0, selector, overrides: includeOverrides }
    )
    const afterRetry = await sql<{ updated_at: Date }>`
      SELECT updated_at
      FROM public.semantic_source_admission_checkpoint
      WHERE tenant_id = ${tenantB}::uuid AND source_family = 'email_message'
        AND source_account_id = ${accountB}::uuid AND external_container_id IS NULL
    `.execute(db)
    expect(afterRetry.rows[0]?.updated_at).toEqual(expanded.rows[0]?.updated_at)

    await service.persistRevision(
      { tenantId: tenantB, createdBy: actorId },
      {
        operationId: randomUUID(),
        expectedRevision: first.rule.revision,
        selector,
        overrides: { ...includeOverrides, admissionAction: 'exclude' },
      }
    )
    const contracted = await sql<{
      admission_policy_hash: string
      coverage_state: string
      policy_change_kind: string
    }>`
      SELECT admission_policy_hash, coverage_state, policy_change_kind
      FROM public.semantic_source_admission_checkpoint
      WHERE tenant_id = ${tenantB}::uuid AND source_family = 'email_message'
        AND source_account_id = ${accountB}::uuid AND external_container_id IS NULL
    `.execute(db)
    expect(contracted.rows[0]).toMatchObject({
      coverage_state: 'invalidating',
      policy_change_kind: 'contraction',
    })
    expect(contracted.rows[0]?.admission_policy_hash).not.toBe(
      expanded.rows[0]?.admission_policy_hash
    )
    await expect(
      sql<{ coverage_state: string; policy_change_kind: string }>`
        SELECT coverage_state, policy_change_kind
        FROM public.semantic_source_admission_checkpoint
        WHERE tenant_id = ${tenantB}::uuid AND source_family = 'email_message'
          AND source_account_id IS NULL AND external_container_id IS NULL
      `.execute(db)
    ).resolves.toMatchObject({
      rows: [{ coverage_state: 'invalidating', policy_change_kind: 'contraction' }],
    })
  })

  it('fails closed across tenants under the restricted runtime role', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB])
      await client.query('SET LOCAL ROLE sara_app')
      const result = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM public.semantic_source_admission_rule
         WHERE tenant_id = $1`,
        [tenantA]
      )
      expect(result.rows).toEqual([{ count: '0' }])
      await expect(
        client.query(
          `UPDATE public.semantic_source_admission_rule
           SET is_current = FALSE, retired_at = transaction_timestamp()
           WHERE tenant_id = $1`,
          [tenantA]
        )
      ).resolves.toMatchObject({ rowCount: 0 })
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('rejects a reused operation identity with changed immutable meaning', async () => {
    const operationId = randomUUID()
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_message',
      sourceObjectRefId: null,
      sourceAccountId: accountA,
      externalContainerId: null,
      partyRole: 'any',
      partyMatchType: null,
      partyMatchValue: null,
      direction: 'any',
    })
    await service.persistRevision(
      { tenantId: tenantA, createdBy: actorId },
      { operationId, expectedRevision: 0, selector, overrides: includeOverrides }
    )
    await expect(
      service.persistRevision(
        { tenantId: tenantA, createdBy: actorId },
        {
          operationId,
          expectedRevision: 0,
          selector,
          overrides: { ...includeOverrides, admissionAction: 'exclude' },
        }
      )
    ).rejects.toBeInstanceOf(SemanticSourceAdmissionRuleServiceError)
    await expect(
      service.persistRevision(
        { tenantId: tenantA, createdBy: actorId },
        {
          operationId,
          expectedRevision: 0,
          selector,
          overrides: { ...includeOverrides, admissionAction: 'exclude' },
        }
      )
    ).rejects.toMatchObject({ code: 'SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT' })
  })

  it('lists only requested tenants with a current enabled include rule', async () => {
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_thread',
      sourceObjectRefId: null,
      sourceAccountId: accountAOther,
      externalContainerId: null,
      partyRole: 'any',
      partyMatchType: null,
      partyMatchValue: null,
      direction: 'any',
    })
    await service.persistRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: randomUUID(),
        expectedRevision: 0,
        selector,
        overrides: includeOverrides,
      }
    )

    await expect(
      service.listCurrentEnabledIncludeTenantIds({
        sourceFamily: 'email_thread',
        tenantIds: [tenantB, tenantA, tenantA],
        limit: 25,
      })
    ).resolves.toEqual([tenantA])
    await expect(
      service.listCurrentEnabledIncludeTenantIds({
        sourceFamily: 'email_thread',
        tenantIds: [],
        limit: 25,
      })
    ).resolves.toEqual([])
  })

  it('does not expose attachment-disabled include rules to attachment discovery', async () => {
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_attachment',
      sourceObjectRefId: null,
      sourceAccountId: accountAOther,
      externalContainerId: null,
      partyRole: 'any',
      partyMatchType: null,
      partyMatchValue: null,
      direction: 'any',
    })
    await service.persistRevision(
      { tenantId: tenantA, createdBy: actorId },
      {
        operationId: randomUUID(),
        expectedRevision: 0,
        selector,
        overrides: { ...includeOverrides, includeAttachments: false },
      }
    )

    await expect(
      service.listCurrentEnabledIncludeTenantIds({
        sourceFamily: 'email_attachment',
        tenantIds: [tenantA],
        requireAttachments: true,
        limit: 25,
      })
    ).resolves.toEqual([])
  })
})
