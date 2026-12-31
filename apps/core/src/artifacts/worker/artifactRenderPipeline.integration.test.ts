/**
 * PPW-402 render pipeline — SERVICE integration test against the test database.
 *
 * Deliberately no worker process and no Heartbeat tick: the test-db has neither (see
 * scripts/test-db), so the durable claims are driven directly against real Postgres, exactly as
 * `ai-employees/canonical/subprocess/resultPersistence.integration.test.ts` proves its pipeline.
 * Covers the three contracted proofs — lease-expiry reclaim, lost-ACK replay as
 * Business-No-Op(delivered), and fence loss ⇒ the SUBPROCESS_STATE_CONFLICT analogue
 * (`ArtifactRenderFenceError`) — plus the attempt-budget sweeper and the DDL's business/notice
 * separation on one row.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Job, Queue } from 'bullmq'

import Fastify from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import * as auth from '../../lib/auth'
import { AssetService } from '../../services/AssetService'
import { preparedObjectRegistrationService } from '../../services/prepared-metadata'
import * as knowledgeJobs from '../../services/KnowledgeJobService'
import { createDocxRenderer, inspectDocxStructure } from '../render/docxRenderer'
import { createDocumentPdfRenderer } from '../render/documentRenderer'
import { ArtifactRenderLane, type ArtifactRenderItem } from './artifactRenderLane'
import { executeArtifactRenderJob, type ArtifactRenderDeps } from './artifactRenderExecutor'
import type { ArtifactRenderJobData } from './types'
import type { Database } from '../../config/database'
import type { ArtifactDatabase, OutputFormat } from '../types'
import { CanonicalArtifactService } from '../service'
import { generatePublicId } from '../public-id'
import { createArtifactPagesStore, type PagesDatabase } from '../pages/store'
import { PageService } from '../pages/composition'
import { artifactRoutesWithDependencies } from '../../routes/artifacts'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  requireDraftMigrationTestDatabaseUrl,
} from '../../tests/heartbeat/test-fixtures'
import { ArtifactRenderFenceError } from './renderOutbox'
import {
  claimArtifactRenderOperation,
  createArtifactRenderOperation,
  deliverArtifactRenderNotice,
  deliverArtifactRenderNoticeForOperation,
  discoverArtifactRenderOperations,
  expireStaleArtifactRenderClaims,
  failArtifactRenderOperation,
  fenceNumber,
  leaseNextArtifactRenderNotice,
  rescheduleArtifactRenderOperation,
  succeedArtifactRenderOperation,
  type ArtifactRenderOperationRowShape,
} from './renderPersistence'

let db: Kysely<Database>
let tenantContextDb: Kysely<Database>
beforeAll(() => {
  requireDraftMigrationTestDatabaseUrl()
  db = createTestDb()
  tenantContextDb = createTenantContextTestDb()
})

interface Fixture {
  tenantId: string
  ownerId: string
  instanceId: string
  revisionId: string
}

/** Admin-role seed in FK order (same idiom as scripts/test-db/schema-v1-artifact-smoke.ts §2-3). */
async function seedArtifact(tenantId: string = randomUUID()): Promise<Fixture> {
  const ownerId = randomUUID()
  const instanceId = randomUUID()
  const revisionId = randomUUID()
  const email = `ppw-s4-${ownerId.slice(0, 8)}@test.example.com`
  await ensureTenant(db, tenantId)
  await sql`
    INSERT INTO auth.users
      (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data,
       created_at, updated_at)
    VALUES (${ownerId}, 'authenticated', 'authenticated', ${email}, 'x', '{}'::jsonb,
            '{}'::jsonb, now(), now())`.execute(db)
  await sql`
    INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id, role)
    VALUES (${ownerId}, ${ownerId}, ${email}, 'PPW S4 Test Owner', ${tenantId}, 'admin')`.execute(
    db
  )
  await sql`
    INSERT INTO public.user_roles (user_id, tenant_id, role)
    VALUES (${ownerId}, ${tenantId}, 'admin')`.execute(db)
  await sql`
    INSERT INTO public.artifact_instance
      (id, tenant_id, public_id, owner_user_id, artifact_type, title, summary)
    VALUES (${instanceId}, ${tenantId}, ${`s4-${instanceId.slice(0, 8)}`}, ${ownerId},
            'chart', 'S4 integration chart', NULL)`.execute(db)
  await sql`
    INSERT INTO public.artifact_revision
      (id, tenant_id, artifact_id, revision_number, source_schema_version, source_kind,
       source_manifest, source_sha256)
    VALUES (${revisionId}, ${tenantId}, ${instanceId}, 1, 1, 'agent_created',
            ${JSON.stringify({ $digest: 'a'.repeat(64), title: 'demo' })}::jsonb,
            ${'b'.repeat(64)})`.execute(db)
  await sql`
    UPDATE public.artifact_instance SET current_revision_id = ${revisionId}
    WHERE id = ${instanceId}`.execute(db)
  return { tenantId, ownerId, instanceId, revisionId }
}

async function seedOperation(
  fixture: Fixture,
  input: { formats?: readonly OutputFormat[]; maxAttempts?: number; now?: Date } = {}
): Promise<ArtifactRenderOperationRowShape> {
  return createArtifactRenderOperation(db, {
    tenantId: fixture.tenantId,
    artifactId: fixture.instanceId,
    revisionId: fixture.revisionId,
    formats: input.formats ?? ['svg'],
    idempotencyKey: `s4-it-${randomUUID()}`,
    maxAttempts: input.maxAttempts ?? 3,
    now: input.now ?? new Date(),
  })
}

async function readRow(operationId: string): Promise<ArtifactRenderOperationRowShape> {
  return db
    .selectFrom('artifact_render_operation')
    .selectAll()
    .where('id', '=', operationId)
    .executeTakeFirstOrThrow()
}

async function cleanup(tenantIds: readonly string[]): Promise<void> {
  for (const tenantId of tenantIds) {
    await sql`DELETE FROM public.artifact_render_operation WHERE tenant_id = ${tenantId}`.execute(
      db
    )
    await sql`DELETE FROM public.artifact_output WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM public.artifact_relation WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`UPDATE public.artifact_instance SET current_revision_id = NULL WHERE tenant_id = ${tenantId}`.execute(
      db
    )
    await sql`DELETE FROM public.artifact_revision WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM public.artifact_instance WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM public.assets WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM public.user_roles WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM public.user_profiles WHERE tenant_id = ${tenantId}`.execute(db)
  }
}

describe('artifact render operation claims (real Postgres)', () => {
  const tenants: string[] = []

  afterAll(async () => {
    await cleanup(tenants)
    await tenantContextDb.destroy()
  })

  it('replay-safe create returns the ORIGINAL row on the same idempotency key', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const base = {
      tenantId: fixture.tenantId,
      artifactId: fixture.instanceId,
      revisionId: fixture.revisionId,
      formats: ['svg', 'png'] as const satisfies readonly OutputFormat[],
      idempotencyKey: `s4-replay-${randomUUID()}`,
      now: new Date(),
    }
    const first = await createArtifactRenderOperation(db, base)
    const replay = await createArtifactRenderOperation(db, { ...base, now: new Date() })
    expect(replay.id).toBe(first.id)
    expect(replay.requested_formats_json).toEqual(['svg', 'png'])
    expect(replay.state).toBe('queued')
    expect(fenceNumber(replay.fence)).toBe(1)
    expect(replay.attempt).toBe(0)
  })

  it('creates requested first-revision outputs as worker-discoverable operations', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const service = new CanonicalArtifactService(db as unknown as Kysely<ArtifactDatabase>)
    const receipt = await service.createWithFirstRevision(
      {
        type: 'chart',
        title: 'Worker-discoverable creation',
        source: { mark: 'bar', values: [1, 2] },
        source_kind: 'agent_created',
        source_schema_version: 1,
        outputs: ['svg', 'png'],
        idempotency_key: `s4-create-${randomUUID()}`,
      },
      {
        tenant_id: fixture.tenantId,
        owner_user_id: fixture.ownerId,
        agent_id: null,
        causative: { session_id: null, run_id: null, step_id: null },
      }
    )

    const discovered = await discoverArtifactRenderOperations(db, {
      now: new Date(Date.now() + 1_000),
      limit: 100,
    })
    const operation = discovered.find(({ id }) => id === receipt.operation_ref)
    expect(operation).toBeDefined()
    expect(operation).toMatchObject({
      tenant_id: fixture.tenantId,
      revision_id: receipt.revision_ref,
      state: 'queued',
      requested_formats_json: ['svg', 'png'],
    })
  })

  it('PPW-102-T01 + PPW-102-T02 denies another user in the same tenant and makes foreign-tenant references indistinguishable from missing references (real Postgres)', async () => {
    const fixture = await seedArtifact()
    const fixtureTenants = [fixture.tenantId]
    const app = Fastify({ logger: false })
    let principal = fixture
    const source = { mark: 'bar', values: [1, 2] }
    const bytes = Buffer.from('<svg/>', 'utf8')
    const byteHash = createHash('sha256').update(bytes).digest('hex')
    // Only the byte transport is fake; service/store reads and owner-private RLS use sara_app.
    const assetBytes = vi.fn(async () => ({ bytes, checksum: byteHash }))
    const transport = new CanonicalArtifactService(
      tenantContextDb as unknown as Kysely<ArtifactDatabase>,
      undefined,
      assetBytes
    )
    try {
      const peer = await seedArtifact(fixture.tenantId)
      const foreign = await seedArtifact()
      fixtureTenants.push(foreign.tenantId)
      const { receipt, view } = await withOwnerSettlement(fixture, async (service) => {
        const ctx = { tenant_id: fixture.tenantId, owner_user_id: fixture.ownerId }
        const receipt = await service.createWithFirstRevision(
          {
            type: 'chart',
            title: 'Owner-private runtime proof',
            source,
            source_kind: 'user_created',
            source_schema_version: 1,
            outputs: ['svg'],
            idempotency_key: `ppw-102-owner-${randomUUID()}`,
          },
          ctx
        )
        return { receipt, view: await service.resolve(receipt.artifact_ref, ctx) }
      })
      const outputId = view.current_revision.outputs[0].id
      await sql`UPDATE public.artifact_output SET state = 'ready',
        asset_version_id = ${randomUUID()}, byte_sha256 = ${byteHash},
        mime = 'image/svg+xml', size_bytes = ${bytes.length}
        WHERE tenant_id = ${fixture.tenantId} AND id = ${outputId}`.execute(db)
      await app.register(
        artifactRoutesWithDependencies({
          artifacts: transport,
          store: createArtifactPagesStore(tenantContextDb as unknown as Kysely<PagesDatabase>),
          authenticate: async (request) => {
            request.tenantId = principal.tenantId
            request.user = { id: principal.ownerId, email: 'ppw-102@test.example.com' }
          },
        })
      )
      const missingArtifact = generatePublicId('art')
      const missingInstance = randomUUID()
      const missingRevision = randomUUID()
      const reads = [
        [receipt.artifact_ref, missingArtifact],
        [view.id, missingInstance],
        [receipt.revision_ref, missingRevision],
        [
          `${receipt.artifact_ref}/revisions/${receipt.revision_ref}`,
          `${missingArtifact}/revisions/${missingRevision}`,
        ],
      ] as const
      const contentUrl = `/api/artifact-outputs/${outputId}/content`
      await withOwnerSettlement(fixture, async () => {
        for (const [ref] of reads) {
          const allowed = await app.inject({ method: 'GET', url: `/api/artifacts/${ref}` })
          expect(allowed.statusCode).toBe(200)
          expect(allowed.json()).toMatchObject({
            receipt: { artifact_ref: receipt.artifact_ref, revision_ref: receipt.revision_ref },
            source_json: source,
          })
        }
        const allowed = await app.inject({ method: 'GET', url: contentUrl })
        expect(allowed.statusCode).toBe(200)
        expect(allowed.rawPayload).toEqual(bytes)
        expect(assetBytes).toHaveBeenCalledTimes(1)
      })
      assetBytes.mockClear()

      // Both deny principals are real tenant admins who can read their own persisted artifact.
      // Admin membership deliberately does not grant access to another user's private artifact.
      for (const actor of [peer, foreign]) {
        principal = actor
        await withOwnerSettlement(actor, async (service) => {
          const ctx = { tenant_id: actor.tenantId, owner_user_id: actor.ownerId }
          const own = await app.inject({
            method: 'GET',
            url: `/api/artifacts/${actor.revisionId}`,
          })
          expect(own.statusCode).toBe(200)
          expect(own.json().receipt.revision_ref).toBe(actor.revisionId)
          for (const ref of [receipt.artifact_ref, view.id]) {
            await expect(service.resolve(ref, ctx)).rejects.toMatchObject({
              code: 'REFERENCE_NOT_ACCESSIBLE',
            })
          }
          await expect(transport.loadOutputBytes(outputId, ctx)).rejects.toMatchObject({
            code: 'REFERENCE_NOT_ACCESSIBLE',
          })
          const deniedReads = [
            ...reads.map(([ref, missing]) => [
              `/api/artifacts/${ref}`,
              `/api/artifacts/${missing}`,
              'REFERENCE_NOT_ACCESSIBLE',
            ]),
            [contentUrl, `/api/artifact-outputs/${randomUUID()}/content`, 'OUTPUT_NOT_FOUND'],
          ]
          for (const [existingUrl, missingUrl, code] of deniedReads) {
            const existing = await app.inject({ method: 'GET', url: existingUrl })
            const missing = await app.inject({ method: 'GET', url: missingUrl })
            expect(existing.statusCode).toBe(404)
            expect(missing.statusCode).toBe(existing.statusCode)
            expect(existing.json().error.code).toBe(code)
            // Compare the full stable error envelope; trace_id is request-specific.
            expect(existing.json().error).toEqual(missing.json().error)
            expect(existing.json()).not.toHaveProperty('source_json')
            expect(existing.json()).not.toHaveProperty('receipt')
          }
          expect(assetBytes).not.toHaveBeenCalled()
        })
      }
    } finally {
      try {
        await app.close()
      } finally {
        await cleanup(fixtureTenants)
      }
    }
  })

  it('PPW-602-T01/T02 foreign tenant cannot read an owner Page, its exact pinned chart/diagram children or ready SVG content (real Postgres)', async () => {
    const fixture = await seedArtifact()
    const fixtureTenants = [fixture.tenantId]
    const app = Fastify({ logger: false })
    let principal = fixture
    const pageTitle = `PPW602 private Page ${randomUUID()}`
    const pageBody = `PPW602 private body ${randomUUID()}`
    const chartLabel = `PPW602 private chart source ${randomUUID()}`
    const diagramLabel = `PPW602 private diagram source ${randomUUID()}`
    const childFixtures = [
      {
        kind: 'chart' as const,
        sourceLabel: chartLabel,
        source: {
          data: { values: [{ category: chartLabel, value: 120 }] },
          mark: 'bar',
          encoding: {
            x: { field: 'category', type: 'nominal' },
            y: { field: 'value', type: 'quantitative' },
          },
        },
      },
      {
        kind: 'diagram' as const,
        sourceLabel: diagramLabel,
        source: {
          mermaid: `sequenceDiagram\n  participant Seller\n  participant Buyer\n  Seller->>Buyer: ${diagramLabel}`,
        },
      },
    ].map((child) => {
      const svgLabel = `PPW602 private ${child.kind} SVG ${randomUUID()}`
      const bytes = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg"><text>${svgLabel}</text></svg>`,
        'utf8'
      )
      return {
        ...child,
        title: `PPW602 private ${child.kind} ${randomUUID()}`,
        assetVersionId: randomUUID(),
        svgLabel,
        bytes,
        byteHash: createHash('sha256').update(bytes).digest('hex'),
      }
    })
    // Only ready-output bytes are injected; Page composition, routes, store and RLS are real.
    const assetBytes = vi.fn(async (input: { tenantId: string; assetVersionId: string }) => {
      const child = childFixtures.find(
        ({ assetVersionId }) => assetVersionId === input.assetVersionId
      )
      return input.tenantId === fixture.tenantId && child
        ? { bytes: child.bytes, checksum: child.byteHash }
        : null
    })
    const transport = new CanonicalArtifactService(
      tenantContextDb as unknown as Kysely<ArtifactDatabase>,
      undefined,
      assetBytes
    )
    const store = createArtifactPagesStore(tenantContextDb as unknown as Kysely<PagesDatabase>)
    try {
      const foreign = await seedArtifact()
      fixtureTenants.push(foreign.tenantId)
      expect(foreign.tenantId).not.toBe(fixture.tenantId)
      const children = await withOwnerSettlement(fixture, async (service) => {
        const ctx = { tenant_id: fixture.tenantId, owner_user_id: fixture.ownerId }
        const children = []
        for (const child of childFixtures) {
          const receipt = await service.createWithFirstRevision(
            {
              type: child.kind,
              title: child.title,
              source: child.source,
              source_kind: 'user_created',
              source_schema_version: 1,
              outputs: ['svg'],
              idempotency_key: `ppw-602-${child.kind}-${randomUUID()}`,
            },
            ctx
          )
          const view = await service.resolve(receipt.artifact_ref, ctx)
          children.push({ ...child, receipt, outputId: view.current_revision.outputs[0].id })
        }
        return children
      })
      for (const child of children) {
        await sql`UPDATE public.artifact_output SET state = 'ready',
          asset_version_id = ${child.assetVersionId}, byte_sha256 = ${child.byteHash},
          mime = 'image/svg+xml', size_bytes = ${child.bytes.length}
          WHERE tenant_id = ${fixture.tenantId} AND id = ${child.outputId}`.execute(db)
      }
      const pageSource = {
        schema: 'page.v1',
        template: 'custom',
        title: pageTitle,
        sections: [
          { kind: 'text', text: pageBody },
          ...children.map((child) => ({
            kind: child.kind,
            artifact_ref: child.receipt.artifact_ref,
            revision_ref: child.receipt.revision_ref,
          })),
        ],
      }
      const page = await withOwnerSettlement(fixture, (service) =>
        new PageService({ artifacts: service, store }).compose(
          {
            spec: pageSource,
            creation: { title: pageTitle },
          },
          { tenant_id: fixture.tenantId, owner_user_id: fixture.ownerId }
        )
      )
      await app.register(
        artifactRoutesWithDependencies({
          artifacts: transport,
          store,
          authenticate: async (request) => {
            request.tenantId = principal.tenantId
            request.user = { id: principal.ownerId, email: 'ppw-602@test.example.com' }
          },
        })
      )
      // /pages/<ref> loads this canonical GET; this is not a Next/Flight test.
      const pageReads = [page.receipt.artifact_ref, page.receipt.revision_ref]
      await withOwnerSettlement(fixture, async () => {
        for (const ref of pageReads) {
          const allowed = await app.inject({ method: 'GET', url: `/api/artifacts/${ref}` })
          expect(allowed.statusCode).toBe(200)
          expect(allowed.json()).toMatchObject({
            receipt: {
              artifact_ref: page.receipt.artifact_ref,
              revision_ref: page.receipt.revision_ref,
            },
            instance: { artifact_type: 'page', title: pageTitle },
            source_json: pageSource,
          })
        }
        for (const child of children) {
          for (const ref of [
            child.receipt.revision_ref,
            `${child.receipt.artifact_ref}/revisions/${child.receipt.revision_ref}`,
          ]) {
            const allowed = await app.inject({ method: 'GET', url: `/api/artifacts/${ref}` })
            expect(allowed.statusCode).toBe(200)
            expect(allowed.json()).toMatchObject({
              receipt: {
                artifact_ref: child.receipt.artifact_ref,
                revision_ref: child.receipt.revision_ref,
              },
              instance: { artifact_type: child.kind, title: child.title },
              source_json: child.source,
            })
          }
          const allowed = await app.inject({
            method: 'GET',
            url: `/api/artifact-outputs/${child.outputId}/content`,
          })
          expect(allowed.statusCode).toBe(200)
          expect(allowed.headers['content-type']).toContain('image/svg+xml')
          expect(allowed.rawPayload).toEqual(child.bytes)
          expect(assetBytes).toHaveBeenCalledWith({
            tenantId: fixture.tenantId,
            assetVersionId: child.assetVersionId,
          })
        }
        expect(assetBytes).toHaveBeenCalledTimes(children.length)
      })
      assetBytes.mockClear()
      principal = foreign
      await withOwnerSettlement(foreign, async () => {
        const own = await app.inject({
          method: 'GET',
          url: `/api/artifacts/${foreign.revisionId}`,
        })
        expect(own.statusCode).toBe(200)
        expect(own.json().receipt.revision_ref).toBe(foreign.revisionId)
        const deniedReads = [
          ...pageReads.map((ref) => [
            `/api/artifacts/${ref}`,
            `/api/artifacts/${ref === page.receipt.artifact_ref ? generatePublicId('art') : randomUUID()}`,
            'REFERENCE_NOT_ACCESSIBLE',
          ]),
          ...children.flatMap((child) => [
            [
              `/api/artifacts/${child.receipt.revision_ref}`,
              `/api/artifacts/${randomUUID()}`,
              'REFERENCE_NOT_ACCESSIBLE',
            ],
            [
              `/api/artifacts/${child.receipt.artifact_ref}/revisions/${child.receipt.revision_ref}`,
              `/api/artifacts/${generatePublicId('art')}/revisions/${randomUUID()}`,
              'REFERENCE_NOT_ACCESSIBLE',
            ],
            [
              `/api/artifact-outputs/${child.outputId}/content`,
              `/api/artifact-outputs/${randomUUID()}/content`,
              'OUTPUT_NOT_FOUND',
            ],
          ]),
        ]
        for (const [existingUrl, missingUrl, code] of deniedReads) {
          const denied = await app.inject({ method: 'GET', url: existingUrl })
          const missing = await app.inject({ method: 'GET', url: missingUrl })
          expect(denied.statusCode).toBe(404)
          expect(missing.statusCode).toBe(denied.statusCode)
          expect(denied.json().error.code).toBe(code)
          // trace_id is request-specific; the complete stable denial must match absence.
          expect(denied.json().error).toEqual(missing.json().error)
          expect(denied.json()).not.toHaveProperty('source_json')
          expect(denied.json()).not.toHaveProperty('receipt')
          for (const privateValue of [
            pageTitle,
            pageBody,
            ...children.flatMap((child) => [child.title, child.sourceLabel, child.svgLabel]),
          ]) {
            expect(denied.body).not.toContain(privateValue)
          }
        }
        expect(assetBytes).not.toHaveBeenCalled()
      })
    } finally {
      try {
        await app.close()
      } finally {
        await cleanup(fixtureTenants)
      }
    }
  })

  it('PPW-102-T03 + PPW-102-T04 preserves appended source/hash history and refuses tombstoned current, pinned and output reads (real Postgres)', async () => {
    const fixture = await seedArtifact()
    const app = Fastify({ logger: false })
    const sources = [
      { mark: 'bar', values: [{ label: '  Jän\nα  ', value: 0 }] },
      { mark: 'bar', values: [{ label: 'Mär · 二', value: 20 }] },
    ]
    const originalSources = structuredClone(sources)
    // These literal JSON strings are independently ordered for the source's JCS digest.
    const hashes = [
      '{"mark":"bar","values":[{"label":"  Jän\\nα  ","value":0}]}',
      '{"mark":"bar","values":[{"label":"Mär · 二","value":20}]}',
    ].map((canonical) => createHash('sha256').update(canonical, 'utf8').digest('hex'))
    const bytes = Buffer.from('<svg/>', 'utf8')
    const byteHash = createHash('sha256').update(bytes).digest('hex')
    const assetBytes = vi.fn(async () => ({ bytes, checksum: byteHash }))
    try {
      await withOwnerSettlement(fixture, async (service) => {
        const ctx = { tenant_id: fixture.tenantId, owner_user_id: fixture.ownerId }
        const first = await service.createWithFirstRevision(
          {
            type: 'chart',
            title: 'Immutable Jän · 二 history',
            source: sources[0],
            source_kind: 'user_created',
            source_schema_version: 1,
            outputs: ['svg'],
            idempotency_key: `ppw-102-${randomUUID()}`,
          },
          ctx
        )
        const initial = await service.resolve(first.artifact_ref, ctx)
        const readRevisions = () =>
          db
            .selectFrom('artifact_revision')
            .selectAll()
            .where('tenant_id', '=', fixture.tenantId)
            .where('artifact_id', '=', initial.id)
            .orderBy('revision_number', 'asc')
            .execute()
        const beforeAppend = await readRevisions()
        expect(beforeAppend).toHaveLength(1)
        expect(beforeAppend[0]).toMatchObject({
          id: first.revision_ref,
          revision_number: '1',
          source_manifest: { ...sources[0], $digest: hashes[0] },
          source_sha256: hashes[0],
        })
        const second = await service.appendRevision(
          first.artifact_ref,
          sources[1],
          'user_created',
          1,
          ctx,
          { expected_revision_ref: first.revision_ref }
        )
        const revisions = await readRevisions()
        expect(revisions).toHaveLength(2)
        expect(revisions[0]).toEqual(beforeAppend[0])
        expect(revisions[1]).toMatchObject({
          id: second.revision_ref,
          revision_number: '2',
          source_manifest: { ...sources[1], $digest: hashes[1] },
          source_sha256: hashes[1],
        })
        expect(hashes[1]).not.toBe(hashes[0])
        expect(await service.resolve(initial.id, ctx)).toMatchObject({
          current_revision: { id: second.revision_ref, source_json: sources[1] },
        })

        // A sealed weak asset binding needs no asset-storage fixture. Only its byte seam is
        // injected; all service/store authorization and persistence queries use real sara_app.
        const outputId = initial.current_revision.outputs[0].id
        const assetVersionId = randomUUID()
        await sql`UPDATE public.artifact_output SET state = 'ready',
          asset_version_id = ${assetVersionId}, byte_sha256 = ${byteHash},
          mime = 'image/svg+xml', size_bytes = ${bytes.length}
          WHERE tenant_id = ${fixture.tenantId} AND id = ${outputId}`.execute(db)
        const readOutput = () =>
          db
            .selectFrom('artifact_output')
            .selectAll()
            .where('tenant_id', '=', fixture.tenantId)
            .where('id', '=', outputId)
            .executeTakeFirstOrThrow()
        const sealed = await readOutput()
        const transport = new CanonicalArtifactService(
          tenantContextDb as unknown as Kysely<ArtifactDatabase>,
          undefined,
          assetBytes
        )
        await app.register(
          artifactRoutesWithDependencies({
            artifacts: transport,
            store: createArtifactPagesStore(tenantContextDb as unknown as Kysely<PagesDatabase>),
            authenticate: async (request) => {
              request.tenantId = fixture.tenantId
              request.user = { id: fixture.ownerId, email: 'ppw-102@test.example.com' }
            },
          })
        )
        const reads = [
          [first.artifact_ref, second.revision_ref, sources[1]],
          [initial.id, second.revision_ref, sources[1]],
          [first.revision_ref, first.revision_ref, sources[0]],
          [second.revision_ref, second.revision_ref, sources[1]],
          [`${first.artifact_ref}/revisions/${first.revision_ref}`, first.revision_ref, sources[0]],
          [
            `${first.artifact_ref}/revisions/${second.revision_ref}`,
            second.revision_ref,
            sources[1],
          ],
        ] as const
        for (const [ref, revisionRef, source] of reads) {
          const response = await app.inject({ method: 'GET', url: `/api/artifacts/${ref}` })
          expect(response.statusCode).toBe(200)
          expect(response.json()).toMatchObject({
            receipt: { artifact_ref: first.artifact_ref, revision_ref: revisionRef },
            source_json: source,
          })
          expect(response.json().source_json).toEqual(source)
        }
        const contentUrl = `/api/artifact-outputs/${outputId}/content`
        const content = await app.inject({ method: 'GET', url: contentUrl })
        expect(content.statusCode).toBe(200)
        expect(content.rawPayload).toEqual(bytes)
        expect(assetBytes).toHaveBeenCalledTimes(1)
        assetBytes.mockClear()

        await service.retire(first.artifact_ref, ctx)
        for (const ref of [first.artifact_ref, initial.id]) {
          await expect(service.resolve(ref, ctx)).rejects.toMatchObject({
            code: 'REFERENCE_NOT_ACCESSIBLE',
          })
        }
        for (const [ref] of reads) {
          const denied = await app.inject({ method: 'GET', url: `/api/artifacts/${ref}` })
          expect(denied.statusCode).toBe(404)
          expect(denied.json().error.code).toBe('REFERENCE_NOT_ACCESSIBLE')
          expect(denied.json()).not.toHaveProperty('source_json')
        }
        await expect(transport.loadOutputBytes(outputId, ctx)).rejects.toMatchObject({
          code: 'REFERENCE_NOT_ACCESSIBLE',
        })
        expect((await app.inject({ method: 'GET', url: contentUrl })).statusCode).toBe(404)
        expect(assetBytes).not.toHaveBeenCalled()
        expect(await readRevisions()).toEqual(revisions)
        expect(await readOutput()).toEqual(sealed)
        const retained = await db
          .selectFrom('artifact_instance')
          .selectAll()
          .where('tenant_id', '=', fixture.tenantId)
          .where('id', '=', initial.id)
          .executeTakeFirstOrThrow()
        expect(retained.deleted_at).toBeInstanceOf(Date)
        expect(retained.current_revision_id).toBe(second.revision_ref)
        expect(sources).toEqual(originalSources)
      })
    } finally {
      try {
        await app.close()
      } finally {
        await cleanup([fixture.tenantId])
      }
    }
  })

  it('filters pre-cutoff render operations before discovery, claims, sweeps and notice leases', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const cutoff = '2026-09-29T08:20:00Z'
    const before = new Date('2026-09-29T08:19:59Z')
    const at = new Date(cutoff)
    const after = new Date('2026-09-29T08:20:01Z')
    const scanNow = new Date('2026-09-29T08:21:00Z')
    const oldQueued = await seedOperation(fixture, { now: before })
    const equalQueued = await seedOperation(fixture, { now: at })
    const freshQueued = await seedOperation(fixture, { now: after })

    const due = await discoverArtifactRenderOperations(db, {
      now: scanNow,
      limit: 1,
      processingCutoff: cutoff,
    })
    expect(due.map((row) => row.id)).toEqual([freshQueued.id])
    await expect(
      claimArtifactRenderOperation(db, {
        tenantId: fixture.tenantId,
        operationId: oldQueued.id,
        now: scanNow,
        leaseWindowMs: 1_000,
        processingCutoff: cutoff,
      })
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
    await expect(
      claimArtifactRenderOperation(db, {
        tenantId: fixture.tenantId,
        operationId: equalQueued.id,
        now: scanNow,
        leaseWindowMs: 1_000,
        processingCutoff: cutoff,
      })
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)

    const spentOld = await seedOperation(fixture, { maxAttempts: 1, now: before })
    await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: spentOld.id,
      now: scanNow,
      leaseWindowMs: 1,
    })
    expect(
      await expireStaleArtifactRenderClaims(db, {
        now: new Date(scanNow.getTime() + 2),
        limit: 10,
        processingCutoff: cutoff,
      })
    ).not.toContainEqual(expect.objectContaining({ id: spentOld.id }))
    expect((await readRow(spentOld.id)).state).toBe('running')

    const terminalOld = await seedOperation(fixture, { now: before })
    const terminalOldClaim = await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: terminalOld.id,
      now: scanNow,
      leaseWindowMs: 1_000,
    })
    await failArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: terminalOld.id,
      expectedFence: fenceNumber(terminalOldClaim.fence),
      now: scanNow,
      error: { code: 'TEST_FAILURE', message: 'integration fixture' },
    })
    await expect(
      leaseNextArtifactRenderNotice(db, {
        now: new Date(scanNow.getTime() + 1),
        leaseOwner: 'cutoff-review',
        leaseDurationMs: 1_000,
        tenantId: fixture.tenantId,
        processingCutoff: cutoff,
      })
    ).resolves.toBeNull()
  })

  it('fence CAS claim wins once, rejects the stale fence, and reclaims after the watchdog expiry', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const operation = await seedOperation(fixture)

    const claimed = await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      now: new Date(),
      leaseWindowMs: 20,
    })
    expect(claimed.state).toBe('running')
    expect(claimed.attempt).toBe(1)
    expect(fenceNumber(claimed.fence)).toBe(2)
    expect(claimed.started_at).toBeInstanceOf(Date)

    // A racer presenting the pre-claim fence must not write.
    await expect(
      rescheduleArtifactRenderOperation(db, {
        tenantId: fixture.tenantId,
        operationId: operation.id,
        expectedFence: 1,
        now: new Date(),
        delayMs: 1,
      })
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)

    // Lease-expiry reclaim: the same (still running) row becomes due once the watchdog elapsed.
    // Exercise the actual platform-worker RLS context used for heartbeat discovery and claim.
    const platformContext = { tenantId: null, userId: null, isPlatformAdmin: true }
    const due = await runWithDatabaseTenantContext(platformContext, () =>
      discoverArtifactRenderOperations(tenantContextDb, {
        now: new Date(Date.now() + 60_000),
        limit: 10,
      })
    )
    expect(due.map((row) => row.id)).toContain(operation.id)
    const reclaimed = await runWithDatabaseTenantContext(platformContext, () =>
      claimArtifactRenderOperation(tenantContextDb, {
        tenantId: fixture.tenantId,
        operationId: operation.id,
        now: new Date(Date.now() + 60_000),
        leaseWindowMs: 60_000,
      })
    )
    expect(reclaimed.attempt).toBe(2)
    expect(fenceNumber(reclaimed.fence)).toBe(3)
    // Reclaim keeps the original started_at (DDL running shape).
    expect(reclaimed.started_at?.getTime()).toBe(claimed.started_at?.getTime())
  })

  it('keeps a running render and a pending notice apart: the notice scan only sees terminal rows', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const operation = await seedOperation(fixture)
    await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      now: new Date(),
      leaseWindowMs: 60_000,
    })
    const whileRunning = await leaseNextArtifactRenderNotice(db, {
      now: new Date(),
      leaseOwner: 's4-notice-probe',
      leaseDurationMs: 60_000,
      tenantId: fixture.tenantId,
      operationId: operation.id,
    })
    expect(whileRunning).toBeNull()
  })

  it('delivers the completion notice fenced, replays the ACK as Business-No-Op, and refuses stale leases', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const operation = await seedOperation(fixture)
    const claimed = await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      now: new Date(),
      leaseWindowMs: 60_000,
    })
    const terminal = await succeedArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      expectedFence: fenceNumber(claimed.fence),
      now: new Date(),
    })
    expect(terminal.state).toBe('succeeded')
    expect(terminal.last_error).toBeNull()
    expect(terminal.completed_at).toBeInstanceOf(Date)

    const leased = await leaseNextArtifactRenderNotice(db, {
      now: new Date(terminal.next_attempt_at.getTime() + 1),
      leaseOwner: 's4-notice-owner',
      leaseDurationMs: 30_000,
      tenantId: fixture.tenantId,
      operationId: operation.id,
    })
    expect(leased?.lease.generation).toBe(1)
    expect(leased?.operation.outbox_state).toBe('delivering')

    // A second lease while the first is active must find nothing (delivering, lease_until > now).
    const concurrent = await leaseNextArtifactRenderNotice(db, {
      now: new Date(),
      leaseOwner: 's4-notice-racer',
      leaseDurationMs: 30_000,
      tenantId: fixture.tenantId,
      operationId: operation.id,
    })
    expect(concurrent).toBeNull()
    // Stale-fence ACK ⇒ fence error (SUBPROCESS_STATE_CONFLICT analogue).
    await expect(
      deliverArtifactRenderNotice(
        db,
        {
          operation: leased!.operation,
          lease: {
            owner: 's4-notice-racer',
            generation: 9,
            expiresAt: new Date(Date.now() + 5_000),
          },
        },
        { now: new Date() }
      )
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)

    const delivered = await deliverArtifactRenderNotice(db, leased!, { now: new Date() })
    expect(delivered.outbox_state).toBe('delivered')
    expect(delivered.lease_owner).toBeNull()
    expect(delivered.lease_until).toBeNull()
    expect(delivered.delivered_at).toBeInstanceOf(Date)

    // Lost-ACK replay: acknowledging again returns the stored row as a Business-No-Op.
    const replay = await deliverArtifactRenderNoticeForOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      leaseOwner: 's4-notice-owner',
      leaseGeneration: leased!.lease.generation,
      now: new Date(),
    })
    expect(replay.replayed).toBe(true)
    expect(replay.operation.delivered_at?.getTime()).toBe(delivered.delivered_at?.getTime())
  })

  it('reclaims an expired notice lease by generation and blocks a terminal write on fence loss', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const operation = await seedOperation(fixture)
    const claimed = await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      now: new Date(),
      leaseWindowMs: 60_000,
    })
    await failArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      expectedFence: fenceNumber(claimed.fence),
      now: new Date(),
      error: { code: 'RENDERER_MISSING', message: 'no adapter wired', attempt: claimed.attempt },
    })

    const first = await leaseNextArtifactRenderNotice(db, {
      now: new Date(),
      leaseOwner: 's4-notice-died',
      leaseDurationMs: 10,
      tenantId: fixture.tenantId,
      operationId: operation.id,
    })
    expect(first?.lease.generation).toBe(1)
    // No wall-clock wait: reclaim is a DB-clock predicate (`lease_until <= input.now`), so the
    // reclaimer simply presents a time past the 10 ms lease window.
    const reclaimed = await leaseNextArtifactRenderNotice(db, {
      now: new Date(Date.now() + 50),
      leaseOwner: 's4-notice-reclaimer',
      leaseDurationMs: 30_000,
      tenantId: fixture.tenantId,
      operationId: operation.id,
    })
    expect(reclaimed?.lease.generation).toBe(2)
    // The dead owner's ACK must now fail on the generation CAS.
    await expect(
      deliverArtifactRenderNotice(db, first!, { now: new Date() })
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
    // failed ⇒ last_error object survives with the terminal shape.
    const row = await readRow(operation.id)
    expect(row.state).toBe('failed')
    expect(row.last_error).toMatchObject({ code: 'RENDERER_MISSING' })

    // A terminal row cannot be re-claimed for business work.
    await expect(
      claimArtifactRenderOperation(db, {
        tenantId: fixture.tenantId,
        operationId: operation.id,
        now: new Date(),
        leaseWindowMs: 60_000,
      })
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
  })

  async function claimSettlementFixture() {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    await sql`INSERT INTO public.artifact_output (tenant_id, revision_id, format, role)
      VALUES (${fixture.tenantId}, ${fixture.revisionId}, 'svg', 'primary')`.execute(db)
    const operation = await seedOperation(fixture)
    const claim = await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      now: new Date(),
      leaseWindowMs: 20,
    })
    return { fixture, operation, claim }
  }

  async function withOwnerSettlement<T>(
    fixture: Fixture,
    fn: (service: CanonicalArtifactService) => Promise<T>
  ) {
    return runWithDatabaseTenantContext(
      {
        tenantId: fixture.tenantId,
        userId: fixture.ownerId,
        tenantRole: 'admin',
        isPlatformAdmin: false,
      },
      async () => {
        const role = await sql<{ role: string }>`SELECT current_user AS role`.execute(
          tenantContextDb
        )
        expect(role.rows[0]?.role).toBe('sara_app')
        return fn(
          new CanonicalArtifactService(tenantContextDb as unknown as Kysely<ArtifactDatabase>)
        )
      }
    )
  }

  function readySettlement(fixture: Fixture) {
    return {
      revision_ref: fixture.revisionId,
      format: 'svg' as const,
      role: 'primary',
      asset_version_id: randomUUID(),
      byte_sha256: 'ab'.repeat(32),
      mime: 'image/svg+xml',
      size_bytes: 11,
    }
  }

  async function readSettlementSlot(fixture: Fixture) {
    return db
      .selectFrom('artifact_output')
      .selectAll()
      .where('tenant_id', '=', fixture.tenantId)
      .where('revision_id', '=', fixture.revisionId)
      .where('format', '=', 'svg')
      .where('role', '=', 'primary')
      .executeTakeFirstOrThrow()
  }

  it('keeps the newer claimant ready bindings when an expired worker tries to seal or fail', async () => {
    const { fixture, operation, claim } = await claimSettlementFixture()
    const reclaimed = await runWithDatabaseTenantContext(
      { tenantId: null, userId: null, isPlatformAdmin: true },
      () =>
        claimArtifactRenderOperation(tenantContextDb, {
          tenantId: fixture.tenantId,
          operationId: operation.id,
          now: new Date(Date.now() + 60_000),
          leaseWindowMs: 60_000,
        })
    )
    const current = { operation_id: operation.id, expected_fence: fenceNumber(reclaimed.fence) }
    const stale = { operation_id: operation.id, expected_fence: fenceNumber(claim.fence) }
    const ready = readySettlement(fixture)
    const context = { tenant_id: fixture.tenantId, owner_user_id: fixture.ownerId }
    await withOwnerSettlement(fixture, (service) => service.sealOutput(ready, context, current))
    const before = await readSettlementSlot(fixture)
    expect(before).toMatchObject({
      state: 'ready',
      asset_version_id: ready.asset_version_id,
      byte_sha256: ready.byte_sha256,
    })
    await withOwnerSettlement(fixture, async (service) => {
      await expect(
        service.sealOutput({ ...ready, byte_sha256: 'cd'.repeat(32) }, context, stale)
      ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
      await expect(
        service.failOutput(
          {
            revision_ref: fixture.revisionId,
            format: 'svg',
            role: 'primary',
            evidence: { code: 'OLD_RENDER_FAILED' },
          },
          context,
          stale
        )
      ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
    })
    expect(await readSettlementSlot(fixture)).toEqual(before)
    expect(await readRow(operation.id)).toMatchObject({ state: 'running', fence: reclaimed.fence })
  })

  it.each(['cancelled', 'failed', 'succeeded'] as const)(
    'refuses stale seal and stale failure after the operation becomes %s',
    async (state) => {
      const { fixture, operation, claim } = await claimSettlementFixture()
      const authority = { operation_id: operation.id, expected_fence: fenceNumber(claim.fence) }
      const ready = readySettlement(fixture)
      const context = { tenant_id: fixture.tenantId, owner_user_id: fixture.ownerId }
      await withOwnerSettlement(fixture, (service) => service.sealOutput(ready, context, authority))
      if (state === 'succeeded') {
        await succeedArtifactRenderOperation(db, {
          tenantId: fixture.tenantId,
          operationId: operation.id,
          expectedFence: authority.expected_fence,
          now: new Date(),
        })
      } else if (state === 'failed') {
        await failArtifactRenderOperation(db, {
          tenantId: fixture.tenantId,
          operationId: operation.id,
          expectedFence: authority.expected_fence,
          now: new Date(),
          error: {
            code: 'RENDER_FAILED',
            message: 'fixture terminal failure',
            attempt: claim.attempt,
          },
        })
      } else {
        // Admin fixture transition only: canonical production has no public cancellation writer.
        await sql`UPDATE public.artifact_render_operation SET state = 'cancelled', fence = fence + 1,
        completed_at = now(), updated_at = now() WHERE tenant_id = ${fixture.tenantId} AND id = ${operation.id}`.execute(
          db
        )
      }
      const before = await readSettlementSlot(fixture)
      await withOwnerSettlement(fixture, async (service) => {
        await expect(
          service.sealOutput({ ...ready, byte_sha256: 'cd'.repeat(32) }, context, authority)
        ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
        await expect(
          service.failOutput(
            {
              revision_ref: fixture.revisionId,
              format: 'svg',
              role: 'primary',
              evidence: { code: 'LATE_FAILURE' },
            },
            context,
            authority
          )
        ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
      })
      expect(await readSettlementSlot(fixture)).toEqual(before)
      expect((await readRow(operation.id)).state).toBe(state)
    }
  )

  // These ports replace external providers only. All claims, uploads' metadata, slot settlements
  // and recovery queries below execute against real Postgres using the production services.
  async function documentCorpus(formats: readonly OutputFormat[]) {
    const owner = await seedArtifact()
    tenants.push(owner.tenantId)
    const receipt = await withOwnerSettlement(owner, (service) =>
      service.createWithFirstRevision(
        {
          type: 'document',
          title: 'PPW402 durable document',
          source: {
            schema: 'document.v1',
            title: 'PPW402 durable document',
            blocks: [
              { block: 'heading', level: 1, text: 'Recovery' },
              { block: 'paragraph', text: 'Keep the original operation and native bytes.' },
            ],
          },
          source_kind: 'agent_created',
          source_schema_version: 1,
          outputs: [...formats],
          idempotency_key: `ppw402-corpus-${randomUUID()}`,
        },
        { tenant_id: owner.tenantId, owner_user_id: owner.ownerId }
      )
    )
    const operation = await readRow(receipt.operation_ref!)
    const fixture = {
      ...owner,
      instanceId: operation.artifact_id,
      revisionId: operation.revision_id,
    }
    const root = await mkdtemp(join(tmpdir(), 'ppw402-owned-storage-'))
    const upload = vi.fn(async (path: string, bytes: Buffer) => {
      expect(path.startsWith(`tenant/${fixture.tenantId}/asset/`)).toBe(true)
      const destination = join(root, path)
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, Buffer.from(bytes), { flag: 'wx' })
      return { data: { path }, error: null }
    })
    const download = vi.fn(async (path: string) => ({
      data: new Blob([new Uint8Array(await readFile(join(root, path)))]),
      error: null,
    }))
    const remove = vi.fn(async (paths: string[]) => {
      for (const path of paths) await rm(join(root, path), { force: true })
      return { data: [], error: null }
    })
    const provider = vi.spyOn(auth, 'getSupabaseServiceClient').mockReturnValue({
      storage: {
        from: (bucket: string) => {
          expect(bucket).toBe('assets')
          return { upload, download, remove }
        },
        listBuckets: async () => ({ data: [{ name: 'assets' }], error: null }),
      },
    } as unknown as ReturnType<typeof auth.getSupabaseServiceClient>)
    const prepared = vi
      .spyOn(preparedObjectRegistrationService, 'registerAssetById')
      .mockResolvedValue(undefined)
    const knowledge = vi.spyOn(knowledgeJobs, 'getKnowledgeJobService').mockReturnValue({
      enqueueEntityRefresh: async () => undefined,
    } as unknown as ReturnType<typeof knowledgeJobs.getKnowledgeJobService>)
    const assets = new AssetService(tenantContextDb)
    const docx = createDocxRenderer({ loadFigure: async () => null })
    const pdf = createDocumentPdfRenderer({ loadFigure: async () => null })
    const docxRender = vi.spyOn(docx, 'render')
    const pdfRender = vi.spyOn(pdf, 'render')
    const seal = new CanonicalArtifactService(
      tenantContextDb as unknown as Kysely<ArtifactDatabase>
    )
    const sealOutput = vi.spyOn(seal, 'sealOutput')
    const deps: ArtifactRenderDeps = {
      db: tenantContextDb,
      assets,
      seal,
      resolveRenderer: (_type, format) =>
        format === 'docx' ? docx : format === 'pdf' ? pdf : null,
    }
    const ownerContext = <T>(fn: () => Promise<T>) =>
      runWithDatabaseTenantContext(
        {
          tenantId: fixture.tenantId,
          userId: fixture.ownerId,
          tenantRole: 'admin',
          isPlatformAdmin: false,
        },
        fn
      )
    const platform = <T>(fn: () => Promise<T>) =>
      runWithDatabaseTenantContext(
        {
          tenantId: null,
          userId: null,
          isPlatformAdmin: true,
        },
        fn
      )
    const slots = () =>
      db
        .selectFrom('artifact_output')
        .selectAll()
        .where('tenant_id', '=', fixture.tenantId)
        .where('revision_id', '=', fixture.revisionId)
        .orderBy('format')
        .execute()
    const claim = async (operationId: string) => {
      const before = await readRow(operationId)
      const now = new Date(Math.max(Date.now(), new Date(before.next_attempt_at).getTime() + 1))
      const discovered = await platform(() =>
        discoverArtifactRenderOperations(tenantContextDb, { now, limit: 100 })
      )
      expect(discovered.map(({ id }) => id)).toContain(operationId)
      return platform(() =>
        claimArtifactRenderOperation(tenantContextDb, {
          tenantId: fixture.tenantId,
          operationId,
          now,
          leaseWindowMs: 20,
        })
      )
    }
    const job = (claimed: ArtifactRenderOperationRowShape) =>
      ({
        data: {
          tenant_id: fixture.tenantId,
          lane: 'artifact.render',
          item_id: claimed.id,
          item_type: 'artifact_render_operation',
          worker_id: 'ppw402-corpus',
          user_id: fixture.ownerId,
          claimed_at: new Date().toISOString(),
          lease_until: new Date(claimed.next_attempt_at).toISOString(),
          operation_fence: fenceNumber(claimed.fence),
          artifact_id: fixture.instanceId,
          revision_id: fixture.revisionId,
        },
      }) as Job<ArtifactRenderJobData>
    const execute = (claimed: ArtifactRenderOperationRowShape) =>
      ownerContext(() => executeArtifactRenderJob(job(claimed), deps))
    const readNative = async (assetVersionId: string) => {
      const version = await db
        .selectFrom('asset_versions')
        .selectAll()
        .where('id', '=', assetVersionId)
        .executeTakeFirstOrThrow()
      const bytes = await readFile(join(root, version.storage_path!))
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(version.checksum)
      expect(bytes.byteLength).toBe(Number(version.size_bytes))
      const source = await db
        .selectFrom('asset_sources')
        .selectAll()
        .where('asset_id', '=', version.asset_id)
        .executeTakeFirstOrThrow()
      expect(source.source_object_id).toContain(`artifact_render:${fixture.tenantId}:`)
      expect(
        await db
          .selectFrom('asset_audit_log')
          .select('id')
          .where('asset_version_id', '=', version.id)
          .where('action', '=', 'upload')
          .execute()
      ).toHaveLength(1)
      const read = await ownerContext(() =>
        assets.readPersistedVersion({ tenantId: fixture.tenantId, assetVersionId })
      )
      expect(read?.bytes).toEqual(bytes)
      return { version, bytes }
    }
    const dispose = async () => {
      vi.restoreAllMocks()
      await rm(root, { recursive: true, force: true })
    }
    // Keep handles explicit: restoring provider/scheduler spies happens in dispose even on RED.
    void provider
    void prepared
    void knowledge
    return {
      fixture,
      operation,
      root,
      upload,
      assets,
      docxRender,
      pdfRender,
      sealOutput,
      deps,
      ownerContext,
      slots,
      claim,
      execute,
      job,
      readNative,
      dispose,
    }
  }

  it.each([
    'before enqueue',
    'after renderer completion',
    'after upload',
    'before seal DB commit',
  ] as const)(
    'PPW-402-T01 recovers the same durable document after fault %s (real Postgres, controlled storage)',
    async (checkpoint) => {
      const corpus = await documentCorpus(['docx'])
      try {
        const initialSlots = await corpus.slots()
        const first = await corpus.claim(corpus.operation.id)
        const fault = new Error(`PPW402 injected fault: ${checkpoint}`)
        let rollbackObserved = false
        if (checkpoint === 'before enqueue') {
          const add = vi.fn(async () => {
            throw fault
          })
          const item: ArtifactRenderItem = {
            id: first.id,
            tenant_id: corpus.fixture.tenantId,
            owner_user_id: corpus.fixture.ownerId,
            fence: fenceNumber(first.fence),
            artifact_id: corpus.fixture.instanceId,
            revision_id: corpus.fixture.revisionId,
          }
          const dispatched = await new ArtifactRenderLane().dispatch([item], {
            db: tenantContextDb,
            queue: { add } as unknown as Queue,
            worker_id: 'ppw402-corpus',
            batch_size: 1,
            lease_duration_seconds: 30,
          })
          expect(dispatched.dispatched).toBe(0)
          expect(dispatched.errors).toEqual([{ item_id: first.id, error: fault.message }])
          expect(add).toHaveBeenCalledOnce()
        } else if (checkpoint === 'after renderer completion') {
          vi.spyOn(corpus.assets, 'findGeneratedAssetByChecksum').mockRejectedValueOnce(fault)
          await expect(corpus.execute(first)).rejects.toThrow(fault)
          expect(corpus.docxRender).toHaveBeenCalledOnce()
          const result = await corpus.docxRender.mock.results[0]!.value
          expect(inspectDocxStructure(result.buffer).documentXml).toContain('Recovery')
          expect(corpus.upload).not.toHaveBeenCalled()
        } else if (checkpoint === 'after upload') {
          const create = corpus.assets.createGeneratedArtifactOutputFromBuffer.bind(corpus.assets)
          vi.spyOn(corpus.assets, 'createGeneratedArtifactOutputFromBuffer').mockImplementationOnce(
            async (input) => {
              const uploaded = await create(input)
              await corpus.readNative(uploaded.asset_version_id)
              throw fault
            }
          )
          await expect(corpus.execute(first)).rejects.toThrow(fault)
          expect(corpus.upload).toHaveBeenCalledOnce()
        } else {
          // Wrap a real Kysely transaction callback: UPDATE runs, then its commit is prevented.
          // This is an exception/rollback checkpoint, not a claim of physical process death.
          const settlementDb = tenantContextDb.withSchema('public')
          const transaction = settlementDb.transaction.bind(settlementDb)
          let inject = true
          vi.spyOn(settlementDb, 'transaction').mockImplementation(() => {
            const builder = transaction()
            const execute = builder.execute.bind(builder)
            builder.execute = async (callback) =>
              execute(async (trx) => {
                const result = await callback(trx)
                if (inject) {
                  inject = false
                  const slot = await trx
                    .selectFrom('artifact_output')
                    .selectAll()
                    .where('revision_id', '=', corpus.fixture.revisionId)
                    .executeTakeFirstOrThrow()
                  expect(slot.state).toBe('ready')
                  rollbackObserved = true
                  throw fault
                }
                return result
              })
            return builder
          })
          corpus.deps.seal = new CanonicalArtifactService(
            settlementDb as unknown as Kysely<ArtifactDatabase>
          )
          expect((await corpus.execute(first)).status).toBe('rescheduled')
          expect(rollbackObserved).toBe(true)
        }
        const faultSlots = await corpus.slots()
        expect(faultSlots).toEqual(initialSlots)
        expect((await readRow(first.id)).state).toBe('running')
        const durableUploads = await db
          .selectFrom('asset_versions as v')
          .innerJoin('assets as a', 'a.id', 'v.asset_id')
          .select('v.id')
          .where('a.tenant_id', '=', corpus.fixture.tenantId)
          .execute()
        expect(durableUploads).toHaveLength(
          checkpoint === 'after upload' || checkpoint === 'before seal DB commit' ? 1 : 0
        )
        const renderedBeforeRecovery = corpus.docxRender.mock.calls.length
        const uploadedBeforeRecovery = corpus.upload.mock.calls.length
        const recovered = await corpus.claim(first.id)
        expect(recovered.id).toBe(first.id)
        expect(recovered.revision_id).toBe(first.revision_id)
        expect(recovered.attempt).toBe(first.attempt + 1)
        expect(fenceNumber(recovered.fence)).toBeGreaterThan(fenceNumber(first.fence))
        expect((await corpus.execute(recovered)).status).toBe('succeeded')
        const finalSlots = await corpus.slots()
        expect(finalSlots.map(({ id }) => id)).toEqual(initialSlots.map(({ id }) => id))
        expect(finalSlots[0]).toMatchObject({
          state: 'ready',
          revision_id: corpus.fixture.revisionId,
        })
        const native = await corpus.readNative(finalSlots[0]!.asset_version_id!)
        expect(finalSlots[0]).toMatchObject({
          byte_sha256: native.version.checksum,
          mime: native.version.mime,
          size_bytes: native.version.size_bytes,
        })
        expect(inspectDocxStructure(native.bytes).documentXml).toContain('Recovery')
        if (durableUploads.length) {
          expect(finalSlots[0]!.asset_version_id).toBe(durableUploads[0]!.id)
          expect(corpus.docxRender).toHaveBeenCalledTimes(renderedBeforeRecovery)
          expect(corpus.upload).toHaveBeenCalledTimes(uploadedBeforeRecovery)
        } else {
          expect(corpus.docxRender).toHaveBeenCalledTimes(renderedBeforeRecovery + 1)
          expect(corpus.upload).toHaveBeenCalledOnce()
        }
        expect((await readRow(first.id)).state).toBe('succeeded')
        await corpus.ownerContext(async () => {
          await expect(
            corpus.deps.seal.sealOutput(
              {
                revision_ref: corpus.fixture.revisionId,
                format: 'docx',
                role: 'primary',
                asset_version_id: native.version.id,
                byte_sha256: native.version.checksum!,
                mime: native.version.mime!,
                size_bytes: Number(native.version.size_bytes),
              },
              { tenant_id: corpus.fixture.tenantId, owner_user_id: corpus.fixture.ownerId },
              {
                operation_id: first.id,
                expected_fence: fenceNumber(first.fence),
              }
            )
          ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
        })
        expect(await corpus.slots()).toEqual(finalSlots)
        console.info(
          'PPW402_CORPUS',
          JSON.stringify({
            criterion: 'T01',
            checkpoint,
            storage: 'controlled owned-file provider; real AssetService/Postgres',
            operation: first.id,
            revision: first.revision_id,
            output: finalSlots[0]!.id,
            first_fence: fenceNumber(first.fence),
            recovered_fence: fenceNumber(recovered.fence),
            asset_version: native.version.id,
            sha256: native.version.checksum,
            render_calls: corpus.docxRender.mock.calls.length,
            upload_calls: corpus.upload.mock.calls.length,
            rollback_observed: rollbackObserved,
          })
        )
      } finally {
        await corpus.dispose()
      }
    }
  )

  it('PPW-402-T02 retries only failed PDF while persisted native DOCX remains ready and unchanged (real Postgres, controlled storage)', async () => {
    const corpus = await documentCorpus(['pdf', 'docx'])
    try {
      corpus.pdfRender.mockRejectedValue(new Error('PPW402 deliberate PDF renderer failure'))
      let readyDocx: Awaited<ReturnType<typeof corpus.slots>>[number] | undefined
      // Exhaust actual automatic backoff: failed is a durable slot state only on the final attempt.
      for (let attempt = 1; attempt <= corpus.operation.max_attempts; attempt++) {
        const claimed = await corpus.claim(corpus.operation.id)
        expect((await corpus.execute(claimed)).status).toBe(
          attempt === corpus.operation.max_attempts ? 'failed' : 'rescheduled'
        )
        const docx = (await corpus.slots()).find(({ format }) => format === 'docx')!
        expect(docx.state).toBe('ready')
        if (readyDocx) expect(docx).toEqual(readyDocx)
        readyDocx = docx
      }
      const failedSlots = await corpus.slots()
      const failedPdf = failedSlots.find(({ format }) => format === 'pdf')!
      expect(failedPdf).toMatchObject({
        state: 'failed',
        asset_version_id: null,
        byte_sha256: null,
        mime: null,
        size_bytes: null,
      })
      expect((await readRow(corpus.operation.id)).state).toBe('failed')
      expect(corpus.docxRender).toHaveBeenCalledOnce()
      expect(corpus.upload).toHaveBeenCalledOnce()
      const original = await corpus.readNative(readyDocx!.asset_version_id!)
      expect(inspectDocxStructure(original.bytes).documentXml).toContain('Recovery')
      const docxSealCalls = corpus.sealOutput.mock.calls.filter(
        ([input]) => input.format === 'docx'
      ).length
      // The existing production durable operation seam selects only PDF on the same revision.
      const retry = await corpus.ownerContext(() =>
        createArtifactRenderOperation(tenantContextDb, {
          tenantId: corpus.fixture.tenantId,
          artifactId: corpus.fixture.instanceId,
          revisionId: corpus.fixture.revisionId,
          formats: ['pdf'],
          idempotencyKey: `ppw402-pdf-retry-${randomUUID()}`,
          createdByUserId: corpus.fixture.ownerId,
          now: new Date(),
        })
      )
      expect(retry.requested_formats_json).toEqual(['pdf'])
      corpus.pdfRender.mockRestore()
      const claimed = await corpus.claim(retry.id)
      expect((await corpus.execute(claimed)).status).toBe('succeeded')
      const completed = await corpus.slots()
      expect(completed.find(({ format }) => format === 'docx')).toEqual(readyDocx)
      const pdf = completed.find(({ format }) => format === 'pdf')!
      expect(pdf).toMatchObject({ id: failedPdf.id, state: 'ready' })
      const pdfNative = await corpus.readNative(pdf.asset_version_id!)
      expect(pdfNative.bytes.subarray(0, 5).toString()).toBe('%PDF-')
      expect(pdf.byte_sha256).toBe(pdfNative.version.checksum)
      expect((await corpus.readNative(readyDocx!.asset_version_id!)).bytes).toEqual(original.bytes)
      expect(corpus.docxRender).toHaveBeenCalledOnce()
      expect(corpus.upload).toHaveBeenCalledTimes(2)
      expect(
        corpus.sealOutput.mock.calls.filter(([input]) => input.format === 'docx')
      ).toHaveLength(docxSealCalls)
      expect((await readRow(corpus.operation.id)).state).toBe('failed')
      expect((await readRow(retry.id)).state).toBe('succeeded')
      console.info(
        'PPW402_CORPUS',
        JSON.stringify({
          criterion: 'T02',
          storage: 'controlled owned-file provider; real AssetService/Postgres',
          failed_operation: corpus.operation.id,
          pdf_retry_operation: retry.id,
          revision: corpus.fixture.revisionId,
          docx_output: readyDocx!.id,
          docx_asset_version: original.version.id,
          docx_sha256: original.version.checksum,
          pdf_output: pdf.id,
          pdf_asset_version: pdfNative.version.id,
          pdf_sha256: pdfNative.version.checksum,
          docx_render_calls: corpus.docxRender.mock.calls.length,
          docx_seal_calls: docxSealCalls,
          upload_calls: corpus.upload.mock.calls.length,
        })
      )
    } finally {
      await corpus.dispose()
    }
  })

  it('attempt budget: exhausted rows leave the queue and the sweeper fails stale claims', async () => {
    const fixture = await seedArtifact()
    tenants.push(fixture.tenantId)
    const operation = await seedOperation(fixture, { maxAttempts: 2 })

    await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      now: new Date(),
      leaseWindowMs: 20,
    })
    await claimArtifactRenderOperation(db, {
      tenantId: fixture.tenantId,
      operationId: operation.id,
      now: new Date(Date.now() + 30),
      leaseWindowMs: 30_000,
    })
    // Budget spent: discovery and reclaim both refuse the row.
    const stillRunning = await readRow(operation.id)
    expect(stillRunning.attempt).toBe(2)
    const due = await discoverArtifactRenderOperations(db, {
      now: new Date(Date.now() + 60_000),
      limit: 50,
    })
    expect(due.map((row) => row.id)).not.toContain(operation.id)

    // The sweeper terminalizes the exhausted running row once the watchdog elapsed.
    const expired = await expireStaleArtifactRenderClaims(db, {
      now: new Date(Date.now() + 61_000),
      limit: 10,
    })
    expect(expired.map((row) => row.id)).toContain(operation.id)
    const failed = await readRow(operation.id)
    expect(failed.state).toBe('failed')
    expect(failed.last_error).toMatchObject({ code: 'RENDER_ATTEMPTS_EXHAUSTED' })
    // Exactly one sweep: a second pass finds nothing new.
    expect(
      await expireStaleArtifactRenderClaims(db, { now: new Date(Date.now() + 61_000), limit: 10 })
    ).not.toContainEqual(expect.objectContaining({ id: operation.id }))
  })
})
