import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql as fencingMigration } from '../../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_fencing_v1'
import { migrationSql as lifecycleMigration } from '../../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_lifecycle_v1'
import { migrationSql as securityMigration } from '../../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_security_v1'
import { migrationSql as storageMigration } from '../../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_storage_v1'
import { AuthenticatedJsonPayloadCipher } from '../../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../../security/VersionedKeyRing'
import {
  configureRuntimePool,
  projectionRehearsalIds,
  seedProjectionRehearsal,
  WORKSPACE_KEY,
} from '../../atomic-units/__tests__/AtomicUnitProjectionStore.integration.fixtures'
import { AtomicUnitProjectionPayloadAdapter } from '../../atomic-units/AtomicUnitProjectionPayloadAdapter'
import type {
  AtomicUnitProjectionRecordPersistence,
  AtomicUnitProjectionRecordTransaction,
} from '../../atomic-units/AtomicUnitProjectionContracts'
import type { AtomicUnitProjectionDatabase } from '../../atomic-units/AtomicUnitProjectionSelectionStore'
import { KyselyAtomicUnitProjectionPersistence } from '../../atomic-units/AtomicUnitProjectionStore'
import { contactWikiProjection } from './ContactWikiProjection'
import {
  computeObjectWikiHeadKeyHash,
  type ObjectWikiInput,
  type ObjectWikiInputUnit,
} from './ObjectWikiProjectionContracts'
import {
  KyselyObjectWikiProjectionPersistence,
  objectWikiSelectionRevision,
  type ObjectWikiCommitInput,
} from './ObjectWikiProjectionPersistence'
import { renderObjectWikiContent } from './ObjectWikiRenderer'

/**
 * The only honest proof that the wiki persists through the AU6 foundation on forced-RLS Postgres:
 * ciphertext at rest, reverse index rows, a transition, a head that a second commit with the same
 * input does not move, and tenant isolation on the read. Runs under the rehearsal database the
 * Core integration runner provides (`SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL`); skipped elsewhere.
 */
const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const runtimeDatabaseUrl = process.env.SARA_ATOMIC_UNITS_RUNTIME_DATABASE_URL ?? databaseUrl
const rehearsal = databaseUrl && runtimeDatabaseUrl ? describe.sequential : describe.skip
const ids = projectionRehearsalIds()
const sameTenantObject = randomUUID()
const sameTenantEntity = randomUUID()
const authorizedUser = randomUUID()
const { Pool } = pg
const NOW = new Date('2026-08-29T10:00:00.000Z')
const PRIVATE_VALUE = 'private wiki statement fixture'

let adminPool: pg.Pool
let runtimeDbA: Kysely<AtomicUnitProjectionDatabase>
let runtimeDbB: Kysely<AtomicUnitProjectionDatabase>

function keyRing(): VersionedKeyRing {
  const key = 'object-wiki-projection-persistence-test-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-wiki-v1',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-wiki-v1') throw new Error('key unavailable')
      return key
    },
  }
}

function persistence(db: Kysely<AtomicUnitProjectionDatabase>) {
  return new KyselyObjectWikiProjectionPersistence(
    new KyselyAtomicUnitProjectionPersistence(
      db,
      new AtomicUnitProjectionPayloadAdapter(
        new AuthenticatedJsonPayloadCipher({ keyRing: keyRing() })
      )
    )
  )
}

function unit(): ObjectWikiInputUnit {
  return {
    unit_id: ids.unitA,
    alias: 'u1',
    unit_type: 'decision',
    label_key: 'initiative.decision',
    value_text: PRIVATE_VALUE,
    qualifiers_text: '',
    about_subject: null,
    observed_at: '2026-07-29T14:00:00.000Z',
    valid_from: null,
    valid_until: null,
    support_state: 'supported',
    confirmation_state: 'system_confirmed',
    assessment_id: ids.assessmentA,
    assessment_limitations: [],
    contested: false,
    contradiction_group_id: null,
    head: {
      head_key_hash: ids.atomicHeadKeyA,
      head_version: 1,
      updated_at: '2026-07-29T14:00:00.000Z',
    },
    semantic_fingerprint: 'c1'.repeat(32),
    source_set_hash: 'c3'.repeat(32),
    evidence_set_hash: 'c4'.repeat(32),
    sources: [
      {
        source_ref: `initiative:${ids.entityA}`,
        object_type: 'initiative',
        object_id: ids.entityA,
        object_ref_id: ids.objectA,
        observed_at: '2026-07-29T14:00:00.000Z',
        role: 'subject',
      },
    ],
    citations: [
      {
        source_ref: `initiative:${ids.entityA}`,
        object_type: 'initiative',
        label: 'Initiative · fixture · 29 Jul 2026 16:00',
        observed_at: '2026-07-29T14:00:00.000Z',
        href: null,
      },
    ],
    grounding_text: PRIVATE_VALUE,
  }
}

function commitInput(fingerprint: string): ObjectWikiCommitInput {
  const units = [unit()]
  const input: ObjectWikiInput = {
    schema: 'sara.object-wiki-input.v1',
    subject: {
      object_type: 'contact',
      object_id: ids.entityA,
      object_ref_id: ids.objectA,
      display_name: 'Fixture',
    },
    language: 'en',
    family_schema: contactWikiProjection.content_schema,
    units,
    omitted: [],
    context_limitations: [],
    participation: null,
    unit_set_hash: 'ab'.repeat(32),
    assessment_ids: [ids.assessmentA],
    heads: [[ids.atomicHeadKeyA, 1]],
    contradiction_groups: [],
  }
  const content = renderObjectWikiContent({
    input,
    validation: null,
    vocabulary: contactWikiProjection,
    now: NOW,
    fingerprint,
    generation: {
      state: 'deterministic',
      reason: 'WORKLOAD_DISABLED',
      model: null,
      prompt_version: null,
    },
  })
  return {
    tenantId: ids.tenantA,
    objectRefId: ids.objectA,
    objectType: 'initiative',
    objectId: ids.entityA,
    userId: authorizedUser,
    language: 'en',
    headKeyHash: computeObjectWikiHeadKeyHash({
      tenantId: ids.tenantA,
      workspaceKey: WORKSPACE_KEY,
      objectRefId: ids.objectA,
      language: 'en',
    }),
    fingerprint,
    unitSetHash: 'ab'.repeat(32),
    decision: { id: ids.decisionA, revision: 'd1'.repeat(32) },
    content,
    units,
    unitSections: new Map([[ids.unitA, 'decisions']]),
    sensitivity: 'internal',
    labelRegistryVersion: '1',
    sourceAdmissionEpoch: 1,
    sourceAdmissionManifest: {
      sourceObjectRefIds: [ids.objectA],
      sourceAccountIds: [],
      externalContainerIds: [],
      chatMessageIds: [],
      emailMessageIds: [],
      emailThreadIds: [],
      emailAttachmentIds: [],
    },
  }
}

function commitInputForObject(
  fingerprint: string,
  objectRefId: string,
  objectId: string
): ObjectWikiCommitInput {
  const input = commitInput(fingerprint)
  return {
    ...input,
    objectRefId,
    headKeyHash: computeObjectWikiHeadKeyHash({
      tenantId: ids.tenantA,
      workspaceKey: WORKSPACE_KEY,
      objectRefId,
      language: 'en',
    }),
    units: [],
    unitSections: new Map(),
    content: {
      ...input.content,
      subject: {
        ...input.content.subject,
        object_id: objectId,
        object_ref_id: objectRefId,
      },
    },
  }
}

rehearsal('AU6 object wiki persistence on forced-RLS PostgreSQL', () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 4 })
    await adminPool.query('BEGIN')
    try {
      for (const migration of [
        storageMigration,
        fencingMigration,
        securityMigration,
        lifecycleMigration,
      ]) {
        await adminPool.query(migration)
      }
      await adminPool.query('COMMIT')
    } catch (error) {
      await adminPool.query('ROLLBACK')
      throw error
    }
    await seedProjectionRehearsal(adminPool, ids)
    await adminPool.query(
      `INSERT INTO public.object_ref (
         id, tenant_id, object_type, object_id, source_kind, source_hash,
         source_version, visibility_scope, no_ai_usage
       ) VALUES ($1::uuid, $2::uuid, 'initiative', $3::uuid, 'system_created', $4, 1, 'tenant', false)`,
      [sameTenantObject, ids.tenantA, sameTenantEntity, 'c'.repeat(64)]
    )
    const poolA = new Pool({ connectionString: runtimeDatabaseUrl, max: 2 })
    const poolB = new Pool({ connectionString: runtimeDatabaseUrl, max: 1 })
    await configureRuntimePool(poolA, ids.tenantA, 2)
    await configureRuntimePool(poolB, ids.tenantB, 1)
    runtimeDbA = new Kysely({ dialect: new PostgresDialect({ pool: poolA }) })
    runtimeDbB = new Kysely({ dialect: new PostgresDialect({ pool: poolB }) })
  })

  afterAll(async () => {
    await runtimeDbA?.destroy()
    await runtimeDbB?.destroy()
    await adminPool?.end()
  })

  it('commits ciphertext, reverse index, transition and head, and treats the same input as an exact retry', async () => {
    const store = persistence(runtimeDbA)
    const first = commitInput('f1'.repeat(32))
    const committed = await store.commit(first)
    expect(committed.status).toBe('committed')
    if (committed.status !== 'committed') return
    expect(committed.head_version).toBe(1)

    const row = await adminPool.query<{
      content_json: unknown
      content_ciphertext: Buffer | null
      projection_type: string
      content_schema: string
      unit_set_hash: string
      writer_decision_id: string
      lineage: string
      transitions: string
    }>(
      `SELECT projection.content_json, projection.content_ciphertext, projection.projection_type,
              projection.content_schema, encode(projection.unit_set_hash, 'hex') AS unit_set_hash,
              projection.writer_decision_id::text,
              (SELECT count(*) FROM public.object_projection_unit u WHERE u.projection_id = projection.id)::text AS lineage,
              (SELECT count(*) FROM public.object_projection_transition t WHERE t.new_projection_id = projection.id)::text AS transitions
       FROM public.object_projection AS projection WHERE projection.id = $1::uuid`,
      [committed.projection_id]
    )
    expect(row.rows[0]).toMatchObject({
      content_json: null,
      projection_type: 'object_wiki',
      content_schema: 'object_wiki.contact.v1',
      unit_set_hash: 'ab'.repeat(32),
      writer_decision_id: ids.decisionA,
      lineage: '1',
      transitions: '1',
    })
    expect(Buffer.isBuffer(row.rows[0]!.content_ciphertext)).toBe(true)
    expect(row.rows[0]!.content_ciphertext!.toString('utf8')).not.toContain(PRIVATE_VALUE)

    const current = await store.readCurrent({
      tenantId: ids.tenantA,
      headKeyHash: first.headKeyHash,
    })
    expect(current).toMatchObject({
      projection_id: committed.projection_id,
      head_version: 1,
      fingerprint: 'f1'.repeat(32),
    })
    expect(JSON.stringify(current?.content)).toContain(PRIVATE_VALUE)
    const retry = await store.commit(first)
    expect(retry).toEqual({
      status: 'exact_retry',
      projection_id: committed.projection_id,
      head_version: 1,
    })

    const changed = await store.commit(commitInput('f2'.repeat(32)))
    expect(changed.status).toBe('committed')
    if (changed.status !== 'committed') return
    expect(changed.head_version).toBe(2)
    expect(changed.projection_id).not.toBe(committed.projection_id)
    const heads = await adminPool.query<{ head_version: string; current_projection_id: string }>(
      `SELECT head_version::text, current_projection_id::text FROM public.object_projection_head
       WHERE tenant_id = $1::uuid AND object_ref_id = $2::uuid AND projection_type = 'object_wiki'`,
      [ids.tenantA, ids.objectA]
    )
    expect(heads.rows).toEqual([
      { head_version: '2', current_projection_id: changed.projection_id },
    ])
  })

  it('does not expose another tenant’s head or record through the runtime read', async () => {
    const foreign = persistence(runtimeDbB)
    const headKeyHash = computeObjectWikiHeadKeyHash({
      tenantId: ids.tenantA,
      workspaceKey: WORKSPACE_KEY,
      objectRefId: ids.objectA,
      language: 'en',
    })
    await expect(foreign.readCurrent({ tenantId: ids.tenantA, headKeyHash })).resolves.toBeNull()
    await expect(
      foreign.readCurrent({
        tenantId: ids.tenantB,
        headKeyHash: randomUUID().replace(/-/g, '').padEnd(64, '0'),
      })
    ).resolves.toBeNull()
  })

  it('keeps projection identity and current heads scoped to the object', async () => {
    const store = persistence(runtimeDbA)
    const first = await store.commit(commitInput('identity-f1'.padEnd(64, '0')))
    expect(first.status).toBe('committed')
    if (first.status !== 'committed') return

    const second = await store.commit(
      commitInputForObject('identity-f1'.padEnd(64, '0'), sameTenantObject, sameTenantEntity)
    )
    expect(second.status).toBe('committed')
    if (second.status !== 'committed') return
    expect(second.projection_id).not.toBe(first.projection_id)

    const heads = await adminPool.query<{
      object_ref_id: string
      current_projection_id: string
    }>(
      `SELECT object_ref_id::text, current_projection_id::text
       FROM public.object_projection_head
       WHERE tenant_id = $1::uuid AND projection_type = 'object_wiki'
       ORDER BY object_ref_id`,
      [ids.tenantA]
    )
    expect(heads.rows).toEqual(
      expect.arrayContaining([
        { object_ref_id: ids.objectA, current_projection_id: first.projection_id },
        { object_ref_id: sameTenantObject, current_projection_id: second.projection_id },
      ])
    )

    const records = await adminPool.query<{
      id: string
      object_ref_id: string
    }>(
      `SELECT id::text, object_ref_id::text
       FROM public.object_projection
       WHERE tenant_id = $1::uuid AND projection_type = 'object_wiki'
       ORDER BY id`,
      [ids.tenantA]
    )
    expect(records.rows).toEqual(
      expect.arrayContaining([
        { id: first.projection_id, object_ref_id: ids.objectA },
        { id: second.projection_id, object_ref_id: sameTenantObject },
      ])
    )
  })

  it('repairs a foreign current head through the immutable transition fence', async () => {
    const identityMigrationSql = readFileSync(
      resolve(
        process.cwd(),
        '..',
        '..',
        'database/forward/migrations/20260919000000_object_projection_identity_v2.sql'
      ),
      'utf8'
    )
    const head = await adminPool.query<{
      id: string
      tenant_id: string
      workspace_key: string
      object_ref_id: string
      projection_type: string
      language: string
      head_key_hash: Buffer
      current_projection_id: string
      exposure_state: string
      head_version: string
      writer_decision_id: string
      writer_decision_revision: string
      selection_revision: string
    }>(
      `SELECT id::text, tenant_id::text, workspace_key::text, object_ref_id::text,
              projection_type, language, head_key_hash, current_projection_id::text,
              exposure_state, head_version::text, writer_decision_id::text,
              writer_decision_revision, selection_revision
       FROM public.object_projection_head
       WHERE tenant_id = $1::uuid AND object_ref_id = $2::uuid
         AND projection_type = 'object_wiki' AND language = 'en'`,
      [ids.tenantA, ids.objectA]
    )
    const foreignProjection = await adminPool.query<{ id: string }>(
      `SELECT id::text FROM public.object_projection
       WHERE tenant_id = $1::uuid AND object_ref_id = $2::uuid
         AND projection_type = 'object_wiki' AND language = 'en'`,
      [ids.tenantA, sameTenantObject]
    )
    expect(head.rows).toHaveLength(1)
    expect(foreignProjection.rows).toHaveLength(1)
    const headRow = head.rows[0]!
    const foreignProjectionId = foreignProjection.rows[0]!.id
    const foreignOperationId = randomUUID()
    const expectedHeadVersion = Number(headRow.head_version)

    await adminPool.query(
      `INSERT INTO public.object_projection_transition (
         tenant_id, workspace_key, object_ref_id, projection_type, language,
         head_key_hash, prior_projection_id, new_projection_id,
         prior_exposure_state, new_exposure_state, expected_head_version,
         resulting_head_version, reason_code, source_operation_id,
         writer_decision_id, writer_decision_revision, selection_revision
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, $8::uuid,
         $9, 'current', $10, $11, 'AU1213_FOREIGN_POINTER_FIXTURE', $12::uuid,
         $13::uuid, $14, $15
       )`,
      [
        headRow.tenant_id,
        headRow.workspace_key,
        headRow.object_ref_id,
        headRow.projection_type,
        headRow.language,
        headRow.head_key_hash,
        headRow.current_projection_id,
        foreignProjectionId,
        headRow.exposure_state,
        expectedHeadVersion,
        expectedHeadVersion + 1,
        foreignOperationId,
        headRow.writer_decision_id,
        headRow.writer_decision_revision,
        headRow.selection_revision,
      ]
    )
    await adminPool.query(
      `UPDATE public.object_projection_head
       SET current_projection_id = $1::uuid,
           head_version = $2,
           winning_operation_id = $3::uuid,
           updated_at = transaction_timestamp()
       WHERE id = $4::uuid`,
      [foreignProjectionId, expectedHeadVersion + 1, foreignOperationId, headRow.id]
    )

    await adminPool.query('BEGIN')
    try {
      await adminPool.query(identityMigrationSql)
      await adminPool.query('COMMIT')
    } catch (error) {
      await adminPool.query('ROLLBACK')
      throw error
    }

    const repaired = await adminPool.query<{
      current_projection_id: string | null
      exposure_state: string
      head_version: string
    }>(
      `SELECT current_projection_id::text, exposure_state, head_version::text
       FROM public.object_projection_head WHERE id = $1::uuid`,
      [headRow.id]
    )
    expect(repaired.rows).toEqual([
      {
        current_projection_id: null,
        exposure_state: 'stale',
        head_version: String(expectedHeadVersion + 2),
      },
    ])

    const repairTransition = await adminPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM public.object_projection_transition
       WHERE head_key_hash = $1 AND reason_code = 'OBJECT_PROJECTION_IDENTITY_V2_FOREIGN_HEAD_REPAIR'`,
      [headRow.head_key_hash]
    )
    expect(repairTransition.rows[0]?.count).toBe('1')
  })
})

describe('object wiki transition operation identity', () => {
  it('keeps one manual job idempotent and gives the next job a fresh selection revision', () => {
    const fingerprint = 'a1'.repeat(32)
    const firstJob = '11111111-1111-4111-8111-111111111111'
    const nextJob = '22222222-2222-4222-8222-222222222222'

    expect(objectWikiSelectionRevision(fingerprint, 'current', firstJob)).toBe(
      objectWikiSelectionRevision(fingerprint, 'current', firstJob)
    )
    expect(objectWikiSelectionRevision(fingerprint, 'current', nextJob)).not.toBe(
      objectWikiSelectionRevision(fingerprint, 'current', firstJob)
    )
    expect(objectWikiSelectionRevision(fingerprint, 'current')).toBe(`${fingerprint}/current`)
  })

  it('does not reuse the initial operation id when an RLS-hidden head is replaced by selection A again', async () => {
    const projectionIds = new Map<string, string>()
    const transitionOperationIds: string[] = []
    const transitionedProjectionIds: string[] = []
    let headVersion = 0
    const transaction = {
      async lockProjectionSourceAdmissionEpoch() {
        return true
      },
      async lockProjection() {},
      // This is the restricted caller's view after every transition: the database still owns a
      // head, but its current projection is hidden by content RLS.
      async lockProjectionHead() {
        return null
      },
      async findProjectionRecordByIdentity(_context: unknown, identityHash: string) {
        let id = projectionIds.get(identityHash)
        if (!id) {
          id = randomUUID()
          projectionIds.set(identityHash, id)
        }
        return { id } as never
      },
      async commitObjectWikiProjectionHead(transition: {
        request: { operationId: string }
        projectionId: string
      }) {
        if (transitionOperationIds.includes(transition.request.operationId)) {
          throw new Error('object_projection_transition_operation_unique')
        }
        transitionOperationIds.push(transition.request.operationId)
        transitionedProjectionIds.push(transition.projectionId)
        headVersion += 1
        return { status: 'committed' as const, headVersion }
      },
    } as unknown as AtomicUnitProjectionRecordTransaction
    const store = {
      recordTransaction: <T>(
        work: (current: AtomicUnitProjectionRecordTransaction) => Promise<T>
      ) => work(transaction),
    } as unknown as AtomicUnitProjectionRecordPersistence
    const persistence = new KyselyObjectWikiProjectionPersistence(store)

    const firstA = await persistence.commit(commitInput('a1'.repeat(32)))
    const hiddenB = await persistence.commit(commitInput('b2'.repeat(32)))
    const restoredA = await persistence.commit(commitInput('a1'.repeat(32)))

    expect([firstA.status, hiddenB.status, restoredA.status]).toEqual([
      'committed',
      'committed',
      'committed',
    ])
    expect(new Set(transitionOperationIds).size).toBe(3)
    expect(transitionedProjectionIds[2]).toBe(transitionedProjectionIds[0])
  })
})
