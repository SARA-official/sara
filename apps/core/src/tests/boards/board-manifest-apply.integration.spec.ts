import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import { getDatabase, closeDatabase } from '../../config/database'
import { boardService } from '../../services/BoardService'
import { boardManifestApplyService } from '../../services/BoardManifestApplyService'
import { boardManifestDryRunService } from '../../services/BoardManifestDryRunService'
import { entitySchemaService } from '../../services/EntitySchemaService'
import { auditLogService } from '../../services/logging/AuditLogService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || ''
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const principalId = randomUUID()
const foreignPrincipalId = randomUUID()
const actor = { type: 'user' as const, id: principalId }
const principal = { id: principalId, tenantRole: 'user' as const, isPlatformAdmin: false }
const foreignActor = { type: 'user' as const, id: foreignPrincipalId }
const foreignPrincipal = {
  id: foreignPrincipalId,
  tenantRole: 'user' as const,
  isPlatformAdmin: false,
}

const admin = new pg.Client({
  application_name: 'm11-board-manifest-apply-integration-admin',
  connectionString: adminUrl,
})
let adminConnected = false

function tenantContext(forTenant: string, userId: string) {
  return { tenantId: forTenant, userId, tenantRole: 'user', isPlatformAdmin: false }
}

function manifest(input: {
  boardKey: string
  boardName: string
  entityTypeKey: string
  source: string
  revision?: string
  withResources?: boolean
}) {
  return {
    schema: 'board-manifest.v1',
    board: { key: input.boardKey, name: input.boardName },
    primary_entity_key: input.entityTypeKey,
    scopes: [],
    entity_types: [
      {
        key: input.entityTypeKey,
        name: 'M11 Import Item',
        title_field_key: 'title',
        config: { entity_kind: 'custom' },
      },
    ],
    fields: [
      {
        key: 'title',
        entity_key: input.entityTypeKey,
        name: 'Title',
        field_type: 'text',
        scope: 'object',
        config: { required: true },
      },
      ...(input.withResources
        ? [
            {
              key: 'priority',
              entity_key: input.entityTypeKey,
              name: 'Priority',
              field_type: 'select' as const,
              scope: 'object' as const,
              config: { options: [{ key: 'high', label: 'High' }] },
            },
          ]
        : []),
    ],
    relations: [],
    views: input.withResources
      ? [
          {
            key: 'main_table',
            name: `Imported table ${input.entityTypeKey}`,
            view_type: 'table',
            config: {
              contract: 'sara.board-view-config.v1',
              state: 'active',
              saved_view: {
                view_type: 'table',
                schema_version: 1,
                config_version: 1,
                query: {
                  scope: { entity_type_key: input.entityTypeKey },
                  filter: {
                    kind: 'group',
                    operator: 'and',
                    filters: [
                      {
                        kind: 'condition',
                        field_key: 'title',
                        field_type: 'text',
                        operator: 'eq',
                        value: 'Imported sample',
                      },
                    ],
                  },
                  sort: [],
                },
                order_mode: 'sorted',
                grouping: null,
                visible_fields: [
                  { field_key: 'title', field_type: 'text' },
                  { field_key: 'priority', field_type: 'select' },
                ],
                card_fields: [],
                column_layout: [],
                density: 'comfortable',
                metrics: [],
                hidden_group_keys: [],
                show_empty_groups: true,
              },
            },
          },
        ]
      : [],
    formulas: [],
    templates: [],
    canonical_records: input.withResources
      ? [
          {
            key: 'm11_sample',
            entity_key: input.entityTypeKey,
            values: {
              entries: [
                { field_key: 'title', value: { text: 'Imported sample' } },
                { field_key: 'priority', value: { option_key: 'high' } },
              ],
            },
          },
        ]
      : [],
    sync: { source: input.source, ...(input.revision ? { revision: input.revision } : {}) },
  }
}

async function count(query: string, values: readonly unknown[]): Promise<number> {
  const result = await admin.query<{ count: string }>(query, [...values])
  return Number(result.rows[0]?.count ?? 0)
}

async function apply(input: {
  tenant: string
  user: string
  actor: typeof actor | typeof foreignActor
  principal: typeof principal | typeof foreignPrincipal
  target: { mode: 'new' } | { mode: 'existing'; board_id: string }
  manifest: unknown
  expectedCurrentHash: string | null
  traceId?: string
}) {
  return runWithDatabaseTenantContext(tenantContext(input.tenant, input.user), () =>
    boardManifestApplyService.apply({
      tenantId: input.tenant,
      actor: input.actor,
      principal: input.principal,
      traceId: input.traceId ?? randomUUID(),
      target: input.target,
      manifest: input.manifest,
      expectedCurrentHash: input.expectedCurrentHash,
    })
  )
}

async function dryRun(
  forTenant: string,
  userId: string,
  target: { mode: 'new' } | { mode: 'existing'; board_id: string },
  importManifest: unknown
) {
  return runWithDatabaseTenantContext(tenantContext(forTenant, userId), () =>
    boardManifestDryRunService.dryRun({
      tenantId: forTenant,
      principalId: userId,
      target,
      manifest: importManifest,
    })
  )
}

beforeAll(async () => {
  expect(adminUrl, 'Use only the disposable Schema V1 test database').not.toBe('')
  await admin.connect()
  adminConnected = true

  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`
  for (const table of ['audit_activity', 'audit_revisions']) {
    await admin.query(
      `CREATE TABLE IF NOT EXISTS public.${table}_${suffix} PARTITION OF public.${table} ` +
        `FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
    )
  }

  await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)', [
    tenantId,
    `M11 apply ${tenantId.slice(0, 8)}`,
    foreignTenantId,
    `M11 apply foreign ${foreignTenantId.slice(0, 8)}`,
  ])
  await admin.query(
    `INSERT INTO auth.users (
       id, aud, role, email, confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
     ) VALUES
       ($1, 'authenticated', 'authenticated', $2, now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
       ($3, 'authenticated', 'authenticated', $4, now(), '{}'::jsonb, '{}'::jsonb, now(), now())`,
    [
      principalId,
      `m11-apply-${principalId}@tenant-isolation.invalid`,
      foreignPrincipalId,
      `m11-apply-${foreignPrincipalId}@tenant-isolation.invalid`,
    ]
  )
  await admin.query(
    `INSERT INTO public.user_roles (user_id, tenant_id, role)
     VALUES ($1, $2, 'user'), ($3, $4, 'user')`,
    [principalId, tenantId, foreignPrincipalId, foreignTenantId]
  )
})

afterAll(async () => {
  if (adminConnected) {
    try {
      await admin.query(
        'DELETE FROM public.board_manifest_install WHERE tenant_id = ANY($1::uuid[])',
        [[tenantId, foreignTenantId]]
      )
      await admin.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
        [tenantId, foreignTenantId],
      ])
      await admin.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [
        [principalId, foreignPrincipalId],
      ])
    } finally {
      await admin.end()
    }
  }
  await closeDatabase()
})

describe('M11 Board manifest Apply against the disposable Schema V1 database', () => {
  it('imports both target modes, previews exact no-ops, refuses drift and fences foreign Boards', async () => {
    // The canonical normalizer's provenance-key expression currently permits at most 200 ASCII chars.
    const longSource = `sara.${'m'.repeat(195)}`
    expect(longSource).toHaveLength(200)
    const newManifest = manifest({
      boardKey: `new_${randomUUID().replaceAll('-', '')}`,
      boardName: `M11 New ${randomUUID().slice(0, 8)}`,
      entityTypeKey: `m11_new_${randomUUID().replaceAll('-', '').slice(0, 18)}`,
      source: longSource,
      revision: 'r1',
      withResources: true,
    })
    const newTarget = { mode: 'new' as const }
    const initialNewPreview = await dryRun(tenantId, principalId, newTarget, newManifest)
    expect(initialNewPreview.status, JSON.stringify(initialNewPreview.diagnostics)).toBe('ready')
    expect(initialNewPreview.install_binding).toEqual({ state: 'unbound' })

    const newApplied = await apply({
      tenant: tenantId,
      user: principalId,
      actor,
      principal,
      target: newTarget,
      manifest: newManifest,
      expectedCurrentHash: null,
    })
    expect(newApplied.status).toBe('applied')
    if (!newApplied.target || !newApplied.manifest) {
      throw new Error('Expected the new-target Apply result to include its Board and manifest.')
    }
    expect(newApplied.target.mode).toBe('new')
    const newBoardId = newApplied.target.board_id
    const newHash = newApplied.manifest.manifest_hash
    const newTypeKey = (newManifest as { entity_types: { key: string }[] }).entity_types[0]!.key
    const createdResources = {
      entityType: await count(
        'SELECT count(*)::text AS count FROM public.entity_type_definition WHERE tenant_id = $1 AND key = $2',
        [tenantId, newTypeKey]
      ),
      priorityField: await count(
        `SELECT count(*)::text AS count FROM public.entity_field_definition f
         JOIN public.entity_type_definition t ON t.id = f.entity_type_id
         WHERE f.tenant_id = $1 AND t.key = $2 AND f.key = 'priority'`,
        [tenantId, newTypeKey]
      ),
      priorityOption: await count(
        `SELECT count(*)::text AS count FROM public.entity_field_option o
         JOIN public.entity_field_definition f ON f.id = o.field_definition_id
         JOIN public.entity_type_definition t ON t.id = f.entity_type_id
         WHERE o.tenant_id = $1 AND t.key = $2 AND f.key = 'priority' AND o.key = 'high'`,
        [tenantId, newTypeKey]
      ),
      privateView: await count(
        `SELECT count(*)::text AS count FROM public.board_view_config
         WHERE tenant_id = $1 AND board_id = $2 AND key = 'main_table' AND visibility = 'private'`,
        [tenantId, newBoardId]
      ),
      seedRecord: await count(
        `SELECT count(*)::text AS count FROM public.custom_entity_record
         WHERE tenant_id = $1 AND entity_type_id = (
           SELECT id FROM public.entity_type_definition WHERE tenant_id = $1 AND key = $2
         ) AND canonical_key = 'm11_sample'`,
        [tenantId, newTypeKey]
      ),
      priorityValue: await count(
        `SELECT count(*)::text AS count FROM public.entity_field_value v
         JOIN public.object_ref r ON r.id = v.object_ref_id
         JOIN public.custom_entity_record c ON c.id = r.object_id AND r.object_type = 'custom_entity_record'
         JOIN public.entity_type_definition t ON t.id = c.entity_type_id
         JOIN public.entity_field_definition f ON f.id = v.field_definition_id
         WHERE v.tenant_id = $1 AND t.key = $2 AND c.canonical_key = 'm11_sample'
           AND f.key = 'priority' AND v.option_id IS NOT NULL`,
        [tenantId, newTypeKey]
      ),
    }
    expect(createdResources).toEqual({
      entityType: 1,
      priorityField: 1,
      priorityOption: 1,
      privateView: 1,
      seedRecord: 1,
      priorityValue: 1,
    })

    const freshNewPreview = await dryRun(tenantId, principalId, newTarget, newManifest)
    expect(freshNewPreview.status).toBe('ready')
    expect(freshNewPreview.install_binding).toEqual({
      state: 'bound',
      board_id: newBoardId,
      current_hash: newHash,
    })
    expect(
      (
        await apply({
          tenant: tenantId,
          user: principalId,
          actor,
          principal,
          target: newTarget,
          manifest: newManifest,
          expectedCurrentHash: newHash,
        })
      ).status
    ).toBe('no_op')
    const sourceDigest = createHash('sha256').update(longSource, 'utf8').digest('hex')
    expect(
      await count(
        `SELECT count(*)::text AS count FROM public.board_manifest_install
         WHERE tenant_id = $1 AND source_sha256 = $2 AND source = $3`,
        [tenantId, sourceDigest, longSource]
      )
    ).toBe(1)

    const existingEntityKey = `m11_existing_${randomUUID().replaceAll('-', '').slice(0, 18)}`
    const existingType = await runWithDatabaseTenantContext(
      tenantContext(tenantId, principalId),
      () =>
        entitySchemaService.createEntityType(
          tenantId,
          {
            key: existingEntityKey,
            name_singular: 'M11 Import Item',
            name_plural: 'M11 Import Item',
            title_field: { key: 'title', name: 'Title' },
          },
          actor
        )
    )
    const existingBoardName = `Owner Existing ${randomUUID().slice(0, 8)}`
    const existingBoardId = await runWithDatabaseTenantContext(
      tenantContext(tenantId, principalId),
      () =>
        getDatabase()
          .transaction()
          .execute((trx) =>
            boardService.createWithinTransaction(trx, {
              tenantId,
              name: existingBoardName,
              primaryEntityTypeId: existingType.entity_type.id,
              scopes: [],
            })
          )
    )
    const existingManifest = manifest({
      boardKey: `existing_${randomUUID().replaceAll('-', '')}`,
      boardName: 'Manifest Name Must Not Rename Existing Board',
      entityTypeKey: existingEntityKey,
      source: `sara.m11.${randomUUID().replaceAll('-', '')}`,
    })
    const existingTarget = { mode: 'existing' as const, board_id: existingBoardId }
    const initialExistingPreview = await dryRun(
      tenantId,
      principalId,
      existingTarget,
      existingManifest
    )
    expect(initialExistingPreview.status).toBe('ready')
    expect(initialExistingPreview.install_binding).toEqual({ state: 'unbound' })

    const existingApplied = await apply({
      tenant: tenantId,
      user: principalId,
      actor,
      principal,
      target: existingTarget,
      manifest: existingManifest,
      expectedCurrentHash: null,
    })
    expect(existingApplied.status).toBe('applied')
    if (!existingApplied.target || !existingApplied.manifest) {
      throw new Error(
        'Expected the existing-target Apply result to include its Board and manifest.'
      )
    }
    expect(existingApplied.target).toMatchObject({
      mode: 'existing',
      board_id: existingBoardId,
    })
    const preservedExistingName = await count(
      'SELECT count(*)::text AS count FROM public.task_board WHERE tenant_id = $1 AND id = $2 AND name = $3',
      [tenantId, existingBoardId, existingBoardName]
    )
    expect(preservedExistingName).toBe(1)
    const existingHash = existingApplied.manifest.manifest_hash
    const freshExistingPreview = await dryRun(
      tenantId,
      principalId,
      existingTarget,
      existingManifest
    )
    expect(freshExistingPreview.status).toBe('ready')
    expect(freshExistingPreview.install_binding).toEqual({
      state: 'bound',
      board_id: existingBoardId,
      current_hash: existingHash,
    })
    expect(
      (
        await apply({
          tenant: tenantId,
          user: principalId,
          actor,
          principal,
          target: existingTarget,
          manifest: existingManifest,
          expectedCurrentHash: existingHash,
        })
      ).status
    ).toBe('no_op')
    expect(
      await count(
        'SELECT count(*)::text AS count FROM public.task_board WHERE tenant_id = $1 AND id = $2',
        [tenantId, existingBoardId]
      )
    ).toBe(1)

    await runWithDatabaseTenantContext(tenantContext(tenantId, principalId), async () => {
      const currentUser = await getDatabase()
        .selectNoFrom(sql<string>`current_user`.as('current_user'))
        .executeTakeFirst()
      expect(currentUser?.current_user).toBe('sara_app')
      await boardService.update(newBoardId, tenantId, {
        name: 'M11 New Board Edited Outside Its Manifest',
      })
    })
    const driftRefusal = await apply({
      tenant: tenantId,
      user: principalId,
      actor,
      principal,
      target: newTarget,
      manifest: newManifest,
      expectedCurrentHash: newHash,
    })
    expect(driftRefusal.status).toBe('conflict')
    expect(driftRefusal.diagnostics.map((item) => item.code)).toContain('managed_resource_drift')

    await expect(
      apply({
        tenant: foreignTenantId,
        user: foreignPrincipalId,
        actor: foreignActor,
        principal: foreignPrincipal,
        target: existingTarget,
        manifest: existingManifest,
        expectedCurrentHash: null,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
    const foreignBindingRows = await runWithDatabaseTenantContext(
      tenantContext(foreignTenantId, foreignPrincipalId),
      async () =>
        (
          await sql<{ board_id: string }>`SELECT board_id FROM public.board_manifest_install
            WHERE tenant_id = ${foreignTenantId}::uuid AND board_id = ${existingBoardId}::uuid`.execute(
            getDatabase()
          )
        ).rows
    )
    expect(foreignBindingRows).toEqual([])
  })

  it('rolls back newly created resources, binding and audit after a late audit failure', async () => {
    const importManifest = manifest({
      boardKey: `rollback_${randomUUID().replaceAll('-', '')}`,
      boardName: `M11 Rollback ${randomUUID().slice(0, 8)}`,
      entityTypeKey: `m11_rollback_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      source: `sara.m11.rollback.${randomUUID().replaceAll('-', '')}`,
      withResources: true,
    })
    const traceId = randomUUID()
    const lateFailure = new Error('M11 late audit failure sentinel')
    let lateAuditReached = false
    const originalAudit = auditLogService.logMutation.bind(auditLogService)
    const auditSpy = vi
      .spyOn(auditLogService, 'logMutation')
      .mockImplementation(async (...args) => {
        await originalAudit(...args)
        if (args[2]?.entityType === 'board_manifest_install') {
          lateAuditReached = true
          throw lateFailure
        }
      })
    try {
      await expect(
        apply({
          tenant: tenantId,
          user: principalId,
          actor,
          principal,
          target: { mode: 'new' },
          manifest: importManifest,
          expectedCurrentHash: null,
          traceId,
        })
      ).rejects.toThrow(lateFailure.message)
    } finally {
      auditSpy.mockRestore()
    }
    expect(lateAuditReached).toBe(true)

    const source = (importManifest as { sync: { source: string } }).sync.source
    const key = (importManifest as { board: { key: string } }).board.key
    const entityTypeKey = (importManifest as { entity_types: { key: string }[] }).entity_types[0]!
      .key
    const boardName = (importManifest as { board: { name: string } }).board.name
    const rollbackTypeKey = entityTypeKey
    const rollbackViewName = `Imported table ${rollbackTypeKey}`
    expect(
      await count(
        `SELECT count(*)::text AS count FROM public.entity_field_definition f
         JOIN public.entity_type_definition t ON t.id = f.entity_type_id
         WHERE f.tenant_id = $1 AND t.key = $2 AND f.key = 'priority'`,
        [tenantId, rollbackTypeKey]
      )
    ).toBe(0)
    expect(
      await count(
        `SELECT count(*)::text AS count FROM public.entity_field_option o
         JOIN public.entity_field_definition f ON f.id = o.field_definition_id
         JOIN public.entity_type_definition t ON t.id = f.entity_type_id
         WHERE o.tenant_id = $1 AND t.key = $2 AND f.key = 'priority'`,
        [tenantId, rollbackTypeKey]
      )
    ).toBe(0)
    expect(
      await count(
        `SELECT count(*)::text AS count FROM public.custom_entity_record r
         JOIN public.entity_type_definition t ON t.id = r.entity_type_id
         WHERE r.tenant_id = $1 AND t.key = $2 AND r.canonical_key = 'm11_sample'`,
        [tenantId, rollbackTypeKey]
      )
    ).toBe(0)
    expect(
      await count(
        `SELECT count(*)::text AS count FROM public.entity_field_value v
         JOIN public.object_ref r ON r.id = v.object_ref_id
         JOIN public.custom_entity_record c ON c.id = r.object_id AND r.object_type = 'custom_entity_record'
         JOIN public.entity_type_definition t ON t.id = c.entity_type_id
         WHERE v.tenant_id = $1 AND t.key = $2 AND c.canonical_key = 'm11_sample'`,
        [tenantId, rollbackTypeKey]
      )
    ).toBe(0)
    expect(
      await count(
        `SELECT count(*)::text AS count FROM public.board_view_config
         WHERE tenant_id = $1 AND key = 'main_table' AND name = $2`,
        [tenantId, rollbackViewName]
      )
    ).toBe(0)
    expect(
      await count(
        'SELECT count(*)::text AS count FROM public.entity_type_definition WHERE tenant_id = $1 AND key = $2',
        [tenantId, entityTypeKey]
      )
    ).toBe(0)
    expect(
      await count(
        'SELECT count(*)::text AS count FROM public.task_board WHERE tenant_id = $1 AND name = $2',
        [tenantId, boardName]
      )
    ).toBe(0)
    expect(
      await count(
        'SELECT count(*)::text AS count FROM public.board_manifest_install WHERE tenant_id = $1 AND source = $2 AND portable_board_key = $3',
        [tenantId, source, key]
      )
    ).toBe(0)
    expect(
      await count('SELECT count(*)::text AS count FROM public.audit_activity WHERE trace_id = $1', [
        traceId,
      ])
    ).toBe(0)
    expect(
      await count(
        `SELECT count(*)::text AS count FROM public.audit_revisions
         WHERE activity_id IN (SELECT id FROM public.audit_activity WHERE trace_id = $1)`,
        [traceId]
      )
    ).toBe(0)
  })
})
