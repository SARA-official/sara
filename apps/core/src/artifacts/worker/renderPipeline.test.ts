/**
 * PPW-402 render worker — pure-machine, registry, validation and gate-list synchronization tests.
 * No database, no Redis, no queue instantiation (the integration proof of the persisted claims
 * runs against the test-db as a service test, per the S4 contract).
 */
import { describe, expect, it, vi } from 'vitest'

import {
  HEARTBEAT_EXPECTED_LANES,
  HEARTBEAT_LANE_QUEUES,
  type HeartbeatLane,
} from '../../heartbeat/types'
import { heartbeatLaneGateValues, workerQueueGateValues } from '../../config/env-loader'
import { HEARTBEAT_WORKER_QUEUE_KEYS } from '../../workers/queueSelection'
import { processRegistry } from '../../processes/processRegistry'
import { getRenderer, registerRenderer, clearRendererRegistry } from '../render/registry'
import { sha256Digest } from '../canonicalization'
import { artifactCreateSource } from '../../ai-employees/canonical/tools/executor/artifactCreateSource'
import { parseDocumentSpec } from '../render/documentSpec'
import { parsePresentationSpec } from '../render/presentationSpec'
import type { Job } from 'bullmq'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { AssetService } from '../../services/AssetService'
import type { ArtifactRenderJobData } from './types'
import type { ArtifactOutputSlot, ArtifactSealPort, RenderInput, RendererAdapter } from '../ports'
import {
  blockArtifactRenderDelivery,
  completeArtifactRenderDelivery,
  decideArtifactRenderNoticeRetry,
  decideArtifactRenderRetry,
  leaseArtifactRenderDelivery,
  leaseArtifactRenderOperation,
  RENDER_NOTICE_MAX_DELIVERY_GENERATIONS,
  rescheduleArtifactRenderDelivery,
  ArtifactRenderFenceError,
  type ArtifactRenderNoticeOutbox,
} from './renderOutbox'
import { validateRenderedOutput } from './renderValidation'
import { executeArtifactRenderJob, normalizeRenderSource } from './artifactRenderExecutor'
import { extractArtifactSourceText } from '../artifactSourceText'
import {
  rescheduleArtifactRenderOperation,
  succeedArtifactRenderOperation,
  failArtifactRenderOperation,
} from './renderPersistence'

vi.mock('./renderPersistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./renderPersistence')>()),
  rescheduleArtifactRenderOperation: vi.fn(),
  succeedArtifactRenderOperation: vi.fn(),
  failArtifactRenderOperation: vi.fn(),
  leaseNextArtifactRenderNotice: vi.fn(async () => null),
}))

function adapter(key: string, pairs: Array<[string, string]>): RendererAdapter {
  return {
    key,
    supports: (type, format) => pairs.some(([t, f]) => t === type && f === format),
    render: async () => {
      throw new Error('not part of this test')
    },
  }
}

describe('artifact render lane registration parity', () => {
  // Regression pattern: preparedAdvanceLane.test.ts:459-468. A lane registered in only one of the
  // lists is invisible work: the queue accepts jobs nobody drains, or discovery never starts.
  it('carries artifact.render as a member of the lane union itself', () => {
    const lane: HeartbeatLane = 'artifact.render'
    expect(HEARTBEAT_EXPECTED_LANES).toContain(lane)
  })

  it('lists the lane in the heartbeat union, expected lanes, queues and env gate', () => {
    expect(HEARTBEAT_EXPECTED_LANES).toContain('artifact.render')
    expect(heartbeatLaneGateValues).toContain('artifact.render')
    expect(HEARTBEAT_LANE_QUEUES.ARTIFACT_RENDER).toBe('queue.heartbeat.artifact_render')
  })

  it('lists artifact_render on the worker queue gate and env enum', () => {
    expect(HEARTBEAT_WORKER_QUEUE_KEYS).toContain('artifact_render')
    expect(workerQueueGateValues).toContain('artifact_render')
  })

  it('binds the queue name exactly once across the lane queue constant', () => {
    const names = Object.values(HEARTBEAT_LANE_QUEUES)
    expect(names.filter((name) => name === 'queue.heartbeat.artifact_render')).toHaveLength(1)
    expect(names).toHaveLength(new Set(names).size)
  })

  it('registers the render pipeline in the process registry ledgers', () => {
    const entry = processRegistry.find((candidate) => candidate.id === 'heartbeat.artifact_render')
    expect(entry?.queues).toEqual(['queue.heartbeat.artifact_render'])
    expect(entry?.dbLedgers).toContain('artifact_render_operation')
    const runtimeWorker = processRegistry.find((candidate) => candidate.id === 'runtime.worker')
    expect(runtimeWorker?.queues).toContain('queue.heartbeat.artifact_render')
  })
})

describe('render registry (contract seam)', () => {
  it('resolves only registered supports pairs and answers null otherwise (RENDERER_MISSING)', () => {
    clearRendererRegistry()
    registerRenderer(adapter('diagram-svg', [['diagram', 'svg']]))
    expect(getRenderer('diagram', 'svg')?.key).toBe('diagram-svg')
    expect(getRenderer('diagram', 'png')).toBeNull()
    expect(getRenderer('chart', 'svg')).toBeNull()
    clearRendererRegistry()
  })

  it('re-registering the same adapter instance stays idempotent', () => {
    clearRendererRegistry()
    const a = adapter('chart-svg', [['chart', 'svg']])
    registerRenderer(a)
    registerRenderer(a)
    expect(getRenderer('chart', 'svg')).toBe(a)
    clearRendererRegistry()
  })

  it('refuses a second adapter under an already used key instead of shadowing silently', () => {
    clearRendererRegistry()
    registerRenderer(adapter('chart-svg', [['chart', 'svg']]))
    expect(() => registerRenderer(adapter('chart-svg', [['chart', 'png']]))).toThrow(
      /already registered/
    )
    clearRendererRegistry()
  })
})

describe('renderOutbox business machine', () => {
  it('claims a queued operation: attempt+1, fence+1, running, started_at stamped', () => {
    const decision = leaseArtifactRenderOperation({
      state: 'queued',
      attempt: 0,
      maxAttempts: 3,
      nextAttemptAtMs: 1_000,
      fence: 1,
      nowMs: 2_000,
      leaseWindowMs: 60_000,
    })
    expect(decision).toEqual({ attempt: 1, fence: 2, nextAttemptAtMs: 62_000, startedAtMs: 2_000 })
  })

  it('reclaims an expired running claim without re-stamping started_at', () => {
    const decision = leaseArtifactRenderOperation({
      state: 'running',
      attempt: 1,
      maxAttempts: 3,
      nextAttemptAtMs: 1_000,
      fence: 2,
      nowMs: 5_000,
      leaseWindowMs: 60_000,
    })
    expect(decision.attempt).toBe(2)
    expect(decision.fence).toBe(3)
    expect(decision.startedAtMs).toBeNull()
  })

  it('refuses a claim while the watchdog window is still open (fenced racer)', () => {
    expect(() =>
      leaseArtifactRenderOperation({
        state: 'running',
        attempt: 1,
        maxAttempts: 3,
        nextAttemptAtMs: 90_000,
        fence: 2,
        nowMs: 5_000,
        leaseWindowMs: 60_000,
      })
    ).toThrow(ArtifactRenderFenceError)
  })

  it('refuses the claim once the attempt budget is spent', () => {
    expect(() =>
      leaseArtifactRenderOperation({
        state: 'queued',
        attempt: 3,
        maxAttempts: 3,
        nextAttemptAtMs: 0,
        fence: 7,
        nowMs: 5_000,
        leaseWindowMs: 60_000,
      })
    ).toThrow(/attempt budget/)
  })

  it('never claims a terminal row', () => {
    for (const state of ['succeeded', 'failed', 'cancelled'] as const) {
      expect(() =>
        leaseArtifactRenderOperation({
          state,
          attempt: 0,
          maxAttempts: 3,
          nextAttemptAtMs: 0,
          fence: 1,
          nowMs: 5_000,
          leaseWindowMs: 60_000,
        })
      ).toThrow(/terminal/)
    }
  })

  it('backoff keeps running rows and caps at the policy bound', () => {
    const first = decideArtifactRenderRetry({ attempt: 1, maxAttempts: 3, nowMs: 10_000 })
    expect(first.kind).toBe('retry')
    const capped = decideArtifactRenderRetry({ attempt: 20, maxAttempts: 21, nowMs: 0 })
    if (capped.kind === 'retry') expect(capped.delayMs).toBeLessThanOrEqual(300_000)
    expect(decideArtifactRenderRetry({ attempt: 3, maxAttempts: 3, nowMs: 0 })).toEqual({
      kind: 'exhausted',
    })
  })

  it('does not retry a failure that is certain to repeat, whatever attempts are left', () => {
    expect(
      decideArtifactRenderRetry({ attempt: 1, maxAttempts: 3, nowMs: 0, nonRetryable: true })
    ).toEqual({ kind: 'exhausted' })
    expect(
      decideArtifactRenderRetry({ attempt: 1, maxAttempts: 3, nowMs: 0, nonRetryable: false }).kind
    ).toBe('retry')
  })
})

describe('renderOutbox completion notice machine', () => {
  const pending: ArtifactRenderNoticeOutbox = {
    state: 'pending',
    nextAttemptAtMs: 1_000,
    lease: null,
    deliveredAtMs: null,
    blockedReason: null,
  }

  it('leases a due pending notice and counts the generation', () => {
    const delivering = leaseArtifactRenderDelivery({
      outbox: pending,
      owner: 'worker-a',
      nowMs: 2_000,
      leaseDurationMs: 30_000,
    })
    expect(delivering.state).toBe('delivering')
    expect(delivering.lease).toEqual({ owner: 'worker-a', generation: 1, expiresAtMs: 32_000 })
  })

  it('refuses leasing a live notice from a different owner lane', () => {
    expect(() =>
      leaseArtifactRenderDelivery({
        outbox: pending,
        owner: 'w',
        nowMs: 500,
        leaseDurationMs: 1_000,
      })
    ).toThrow(/not leaseable/)
  })

  it('ACKs only for the active lease fence; stale fences are SUBPROCESS_STATE_CONFLICT analogues', () => {
    const delivering = leaseArtifactRenderDelivery({
      outbox: pending,
      owner: 'worker-a',
      nowMs: 2_000,
      leaseDurationMs: 30_000,
    })
    expect(() =>
      completeArtifactRenderDelivery({
        outbox: delivering,
        fence: { owner: 'worker-b', generation: 1 },
        deliveredAtMs: 3_000,
      })
    ).toThrow(ArtifactRenderFenceError)
    expect(() =>
      completeArtifactRenderDelivery({
        outbox: delivering,
        fence: { owner: 'worker-a', generation: 2 },
        deliveredAtMs: 3_000,
      })
    ).toThrow(ArtifactRenderFenceError)
    const delivered = completeArtifactRenderDelivery({
      outbox: delivering,
      fence: { owner: 'worker-a', generation: 1 },
      deliveredAtMs: 3_000,
    })
    expect(delivered.state).toBe('delivered')
    expect(delivered.lease).toBeNull()
  })

  it('a replay against delivered is the Business-No-Op, not an error', () => {
    const delivered = completeArtifactRenderDelivery({
      outbox: leaseArtifactRenderDelivery({
        outbox: pending,
        owner: 'worker-a',
        nowMs: 2_000,
        leaseDurationMs: 30_000,
      }),
      fence: { owner: 'worker-a', generation: 1 },
      deliveredAtMs: 3_000,
    })
    expect(
      completeArtifactRenderDelivery({
        outbox: delivered,
        fence: { owner: 'x', generation: 9 },
        deliveredAtMs: 4_000,
      })
    ).toBe(delivered)
  })

  it('reschedules transient failures back to pending and blocks on a bounded reason', () => {
    const delivering = leaseArtifactRenderDelivery({
      outbox: pending,
      owner: 'worker-a',
      nowMs: 2_000,
      leaseDurationMs: 30_000,
    })
    const fence = { owner: 'worker-a', generation: 1 }
    expect(
      rescheduleArtifactRenderDelivery({ outbox: delivering, fence, nextAttemptAtMs: 9_000 }).state
    ).toBe('pending')
    expect(
      blockArtifactRenderDelivery({ outbox: delivering, fence, reason: 'sink down' }).state
    ).toBe('delivery_blocked')
    expect(() => blockArtifactRenderDelivery({ outbox: delivering, fence, reason: ' ' })).toThrow(
      ArtifactRenderFenceError
    )
  })

  it('notice retry budget blocks after the fifth generation', () => {
    expect(decideArtifactRenderNoticeRetry({ leaseGeneration: 1, nowMs: 0 }).kind).toBe('retry')
    const stopped = decideArtifactRenderNoticeRetry({
      leaseGeneration: RENDER_NOTICE_MAX_DELIVERY_GENERATIONS,
      nowMs: 0,
    })
    expect(stopped.kind).toBe('delivery_blocked')
  })
})

describe('renderValidation container checks', () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 7),
  ])

  it('accepts a well-signed png of the expected mime', () => {
    expect(validateRenderedOutput('png', png, 'image/png', 4_096)).toBeNull()
  })

  it('refuses wrong mime, empty payloads and oversized outputs', () => {
    expect(validateRenderedOutput('png', png, 'application/octet-stream', 4_096)).toMatch(/mime/)
    expect(validateRenderedOutput('svg', Buffer.from('<svg></svg>'), 'image/svg+xml', 8)).toMatch(
      /above/
    )
    expect(validateRenderedOutput('pdf', Buffer.alloc(0), 'application/pdf', 4_096)).toMatch(
      /empty/
    )
  })

  it('requires the %PDF- header and a closed <svg> document', () => {
    expect(
      validateRenderedOutput('pdf', Buffer.from('%PDF-1.7 x'), 'application/pdf', 4_096)
    ).toBeNull()
    expect(
      validateRenderedOutput('pdf', Buffer.from('not a pdf'), 'application/pdf', 4_096)
    ).toMatch(/%PDF-/)
    expect(
      validateRenderedOutput(
        'svg',
        Buffer.from('<svg xmlns="x">body</svg>'),
        'image/svg+xml',
        4_096
      )
    ).toBeNull()
    expect(
      validateRenderedOutput('svg', Buffer.from('<html></html>'), 'image/svg+xml', 4_096)
    ).toMatch(/svg/)
  })

  it('probes OOXML containers for [Content_Types].xml and the format root part', () => {
    // Not even a ZIP: refusal must name the container.
    expect(
      validateRenderedOutput(
        'docx',
        Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)]),
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        4_096
      )
    ).toMatch(/ZIP/)
  })
})

describe('render source normalization (artifact_create envelope -> spec parser)', () => {
  const flatDocument = {
    schema: 'document.v1' as const,
    title: 'Quarterly Operations Summary',
    blocks: [
      { block: 'paragraph' as const, text: 'Revenue moved from 120 to 145 (synthetic values).' },
    ],
  }
  const flatDeck = {
    schema: 'presentation.v1' as const,
    title: 'Q3 review',
    slides: [{ layout: 'title' as const, title: 'Q3 review' }],
  }

  it('makes the exact sealed creation envelope parse in its spec renderer', () => {
    // The bytes the service persists for a live artifact_create call: the tool payload's source
    // mapping plus the service-owned $digest enrichment (service.ts:762-764).
    const cases = [
      {
        type: 'document' as const,
        manifest: {
          ...artifactCreateSource({
            type: 'document',
            title: 'Quarterly Operations Summary',
            schema: 'document.v1',
            spec: flatDocument,
          }),
          $digest: 'a'.repeat(64),
        },
        parse: parseDocumentSpec,
        rawFailure: /validation failed/,
      },
      {
        type: 'presentation' as const,
        manifest: {
          ...artifactCreateSource({
            type: 'presentation',
            title: 'Q3 review',
            schema: 'presentation.v1',
            spec: flatDeck,
          }),
          $digest: 'b'.repeat(64),
        },
        parse: parsePresentationSpec,
        rawFailure: /not a valid presentation\.v1 spec/,
      },
    ]
    for (const { type, manifest, parse, rawFailure } of cases) {
      expect(() => parse(normalizeRenderSource(type, manifest))).not.toThrow()
      expect(() => parse(manifest)).toThrow(rawFailure)
    }
  })

  it('strips the digest from every manifest and leaves chart/diagram wrappers intact', () => {
    expect(
      normalizeRenderSource('chart', { vega_lite_spec: { mark: 'bar' }, $digest: 'c'.repeat(64) })
    ).toEqual({ vega_lite_spec: { mark: 'bar' } })
    expect(
      normalizeRenderSource('diagram', { mermaid: 'flowchart TD;', $digest: 'd'.repeat(64) })
    ).toEqual({ mermaid: 'flowchart TD;' })
  })

  it('keeps frozen operational coverage outside strict flat document/presentation sources', () => {
    const coverage = {
      schema: 'sara.artifact-read-coverage.v1', status: 'unknown', boundary: null, gaps: [],
      unknown_reason: 'ARTIFACT_READ_COVERAGE_UNAVAILABLE',
    }
    for (const [type, authored, parse] of [
      ['document', flatDocument, parseDocumentSpec],
      ['presentation', flatDeck, parsePresentationSpec],
    ] as const) {
      const manifest = { ...authored, $digest: sha256Digest(authored), coverage }
      const normalized = normalizeRenderSource(type, manifest)
      expect(normalized).toEqual(authored)
      expect(() => parse(normalized)).not.toThrow()
      expect(manifest.coverage).toEqual(coverage)
    }
  })
})

describe('render executor authored text (3.5)', () => {
  it.each([
    ['pdf', 'fresh'], ['docx', 'fresh'], ['pptx', 'sealed'], ['docx', 'recorded'],
  ] as const)('passes %s source to the canonical asset_text writer (%s)', async (format, path) => {
    vi.clearAllMocks()
    const operation = { id: 'op-text', tenant_id: 'tenant-text', artifact_id: 'artifact-text',
      revision_id: 'revision-text', state: 'running', fence: '1', attempt: 1, max_attempts: 3,
      requested_formats_json: [format] }
    const type = format === 'pptx' ? 'presentation' : 'document'
    const source = type === 'document'
      ? { schema: 'document.v1', title: 'TEST 3.5', blocks: [{ block: 'paragraph', text: 'TEST enthält die Zahl 161.' }] }
      : { schema: 'presentation.v1', title: 'TEST 3.5', slides: [{ layout: 'title', title: 'TEST enthält die Zahl 161.' }] }
    const manifest = { ...source, $digest: sha256Digest(source), coverage: { status: 'unknown' } }
    const mime = format === 'pdf' ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const { zipSync, strToU8 } = await import('fflate')
    const buffer = format === 'pdf' ? Buffer.from('%PDF-1.7 TEST') : Buffer.from(zipSync({
      '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': strToU8('<document/>'),
    }))
    const slot = { state: path === 'sealed' ? 'ready' : 'pending', asset_version_id: 'version-text',
      byte_sha256: 'a'.repeat(64), mime, size_bytes: buffer.length }
    const rows: Record<string, unknown> = {
      artifact_render_operation: operation,
      artifact_instance: { id: operation.artifact_id, tenant_id: operation.tenant_id,
        owner_user_id: 'owner-text', public_id: 'art-test', artifact_type: type, title: source.title },
      artifact_revision: { id: operation.revision_id, source_manifest: manifest },
      artifact_output: slot,
      asset_versions: { checksum: 'a'.repeat(64), mime, size_bytes: String(buffer.length) },
    }
    const db = { selectFrom: (table: string) => {
      const query = { selectAll: () => query, select: () => query, where: () => query,
        executeTakeFirst: async () => rows[table] }
      return query
    } } as unknown as Kysely<Database>
    const events: string[] = []
    const persistGeneratedArtifactText = vi.fn(async (input: Parameters<AssetService['persistGeneratedArtifactText']>[0]) => {
      expect(input).toMatchObject({ tenantId: 'tenant-text', ownerUserId: 'owner-text', assetVersionId: 'version-text' })
      expect(extractArtifactSourceText(input.artifactType, input.sourceManifest, input.title)?.text).toContain('161')
      events.push('text')
      return true
    })
    const assets = {
      persistGeneratedArtifactText,
      findGeneratedAssetBySource: vi.fn(async () => path === 'recorded' ? { asset_version_id: 'version-text' } : null),
      findGeneratedAssetByChecksum: vi.fn(async () => null),
      createGeneratedArtifactOutputFromBuffer: vi.fn(async () => ({ asset_version_id: 'version-text', checksum: 'a'.repeat(64), size_bytes: buffer.length })),
    }
    const seal = { sealOutput: vi.fn(async () => { events.push('seal'); return slot }) }
    const render = vi.fn(async () => ({ buffer, mime }))
    const result = await executeArtifactRenderJob({ data: { item_id: operation.id, tenant_id: operation.tenant_id,
      operation_fence: 1, worker_id: 'offline' } } as Job<ArtifactRenderJobData>, {
      db, assets: assets as unknown as AssetService, seal: seal as unknown as ArtifactSealPort,
      resolveRenderer: () => ({ key: 'offline', supports: () => true, render }),
      rasteriseDeckPages: async () => ({ pages: [], failure: null }),
    })
    expect(result.status).toBe('succeeded')
    expect(persistGeneratedArtifactText).toHaveBeenCalledOnce()
    expect(events).toEqual(path === 'sealed' ? ['text'] : ['text', 'seal'])
    expect(render).toHaveBeenCalledTimes(path === 'fresh' ? 1 : 0)
  })
})

describe('render executor selective retry', () => {
  it.each(['fresh', 'recorded'] as const)(
    'keeps the sealed SVG and completes only the pending PNG on the same operation and revision (%s upload)',
    async (path) => {
      vi.clearAllMocks()
      const operation = {
        id: 'op-retry',
        tenant_id: 'tenant-1',
        artifact_id: 'artifact-1',
        revision_id: 'revision-1',
        state: 'running',
        fence: '3',
        attempt: 2,
        max_attempts: 3,
        requested_formats_json: ['svg', 'png'],
        created_by_agent_id: 'agent-1',
        causative_session_id: 'session-1',
        causative_run_id: 'run-1',
        causative_step_id: 'step-1',
      }
      const slots: Record<string, ArtifactOutputSlot> = {
        svg: {
          id: 'output-svg',
          format: 'svg',
          role: 'primary',
          state: 'ready',
          asset_version_id: 'version-svg',
          byte_sha256: 'ab'.repeat(32),
          mime: 'image/svg+xml',
          size_bytes: 11,
        },
        png: {
          id: 'output-png',
          format: 'png',
          role: 'primary',
          state: 'pending',
          asset_version_id: null,
          byte_sha256: null,
          mime: null,
          size_bytes: null,
        },
      }
      const sealedSvg = { ...slots.svg }
      // Native 1x1 RGBA PNG with IHDR, compressed IDAT and IEND chunks, including valid CRCs.
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
        'base64'
      )
      const checksum = 'abc58d5127d7cdf313beb9ec8ee839860a9c6bfbc48c8b8eb6a3f7d8bb63de6f'
      const pngVersionId = path === 'recorded' ? 'version-png-recorded' : 'version-png'
      const rows: Record<string, unknown> = {
        artifact_render_operation: operation,
        artifact_instance: {
          id: operation.artifact_id,
          tenant_id: operation.tenant_id,
          owner_user_id: 'owner-1',
          artifact_type: 'chart',
          public_id: 'art-example',
          title: 'Chart',
        },
        artifact_revision: { id: operation.revision_id, source_manifest: { mark: 'bar' } },
        asset_versions: { checksum, mime: 'image/png', size_bytes: String(png.byteLength) },
      }
      const outputReads: Array<Record<string, unknown>> = []
      const assetVersionReads: Array<{
        columns: string[]
        predicates: Array<[string, string, unknown]>
      }> = []
      const db = {
        selectFrom(table: string) {
          const filters: Record<string, unknown> = {}
          const predicates: Array<[string, string, unknown]> = []
          let columns: string[] = []
          const query = {
            selectAll: () => query,
            select: (selected: string[]) => {
              columns = selected
              return query
            },
            where: (column: string, operator: string, value: unknown) => {
              filters[column] = value
              predicates.push([column, operator, value])
              return query
            },
            executeTakeFirst: async () => {
              if (table === 'artifact_output') {
                outputReads.push(filters)
                return slots[String(filters.format)]
              }
              if (table === 'asset_versions') assetVersionReads.push({ columns, predicates })
              if (!(table in rows)) throw new Error(`unexpected fixture table: ${table}`)
              return rows[table]
            },
          }
          return query
        },
      } as unknown as Kysely<Database>
      const handoffOrder: string[] = []
      const render = vi.fn(async (_input: RenderInput) => {
        handoffOrder.push('render')
        return { buffer: png, mime: 'image/png' }
      })
      const resolvedRender = vi.fn(async () => {
        throw new Error('unprepared renderer invoked')
      })
      const resolvedRenderer = { key: 'fixture-png', supports: () => true, render: resolvedRender }
      const resolveRenderer = vi.fn(() => resolvedRenderer)
      const prepareRenderer = vi.fn(async (_input: RenderInput, renderer: RendererAdapter) => {
        handoffOrder.push('prepare')
        await Promise.resolve()
        handoffOrder.push('prepared')
        return { ...renderer, render }
      })
      const assets = {
        findGeneratedAssetBySource: vi.fn(async () => {
          handoffOrder.push('source')
          return path === 'recorded'
            ? {
                asset_id: 'asset-png-recorded',
                asset_version_id: pngVersionId,
                version_number: 1,
                storage_path: 'recorded/png',
                version_status: 'ready' as const,
              }
            : null
        }),
        findGeneratedAssetByChecksum: vi.fn(async () => null),
        createGeneratedArtifactOutputFromBuffer: vi.fn(async () => ({
          asset_version_id: 'version-png',
          checksum,
          size_bytes: png.byteLength,
        })),
      }
      const seal = {
        sealOutput: vi.fn<
          Parameters<ArtifactSealPort['sealOutput']>,
          ReturnType<ArtifactSealPort['sealOutput']>
        >(async (input) => {
          const slot = slots[input.format]
          Object.assign(slot, {
            state: 'ready',
            asset_version_id: input.asset_version_id,
            byte_sha256: input.byte_sha256,
            mime: input.mime,
            size_bytes: input.size_bytes,
          })
          return slot
        }),
        failOutput: vi.fn<
          Parameters<ArtifactSealPort['failOutput']>,
          ReturnType<ArtifactSealPort['failOutput']>
        >(),
      }
      const job = {
        data: {
          item_id: operation.id,
          tenant_id: operation.tenant_id,
          operation_fence: 3,
          worker_id: 'worker-a',
        },
      } as Job<ArtifactRenderJobData>

      await expect(
        executeArtifactRenderJob(job, {
          db,
          assets: assets as unknown as AssetService,
          seal,
          resolveRenderer,
          prepareRenderer,
        })
      ).resolves.toMatchObject({ success: true, item_id: operation.id, status: 'succeeded' })

      expect(outputReads).toEqual(
        ['svg', 'png'].map((format) => ({
          tenant_id: operation.tenant_id,
          revision_id: operation.revision_id,
          format,
          role: 'primary',
        }))
      )
      expect(resolveRenderer.mock.calls).toEqual([['chart', 'png']])
      expect(handoffOrder).toEqual(
        path === 'recorded' ? ['source'] : ['source', 'prepare', 'prepared', 'render']
      )
      expect(resolvedRender).not.toHaveBeenCalled()
      expect(render.mock.calls).toEqual(
        path === 'recorded'
          ? []
          : [
              [
                {
                  tenantId: operation.tenant_id,
                  artifactType: 'chart',
                  sourceJson: { mark: 'bar' },
                  format: 'png',
                  role: 'primary',
                  revisionRef: operation.revision_id,
                  owner_user_id: 'owner-1',
                },
              ],
            ]
      )
      expect(prepareRenderer.mock.calls).toEqual(
        path === 'recorded' ? [] : [[render.mock.calls[0]![0], resolvedRenderer]]
      )
      expect(assetVersionReads).toEqual(
        path === 'recorded'
          ? [
              {
                columns: ['checksum', 'mime', 'size_bytes'],
                predicates: [
                  ['id', '=', pngVersionId],
                  ['deleted_at', 'is', null],
                ],
              },
            ]
          : []
      )
      const source = {
        source_provider: 'sara',
        source_object_id: `artifact_render:${operation.tenant_id}:${operation.id}:png`,
      }
      expect(assets.findGeneratedAssetBySource.mock.calls).toEqual([
        [
          {
            tenant_id: operation.tenant_id,
            source,
          },
        ],
      ])
      expect(assets.findGeneratedAssetByChecksum.mock.calls).toEqual(
        path === 'recorded'
          ? []
          : [
              [
                {
                  tenant_id: operation.tenant_id,
                  filename: 'art-example-png',
                  mime: 'image/png',
                  checksum,
                },
              ],
            ]
      )
      expect(assets.createGeneratedArtifactOutputFromBuffer.mock.calls).toEqual(
        path === 'recorded'
          ? []
          : [
              [
                {
                  tenant_id: operation.tenant_id,
                  owner_id: 'owner-1',
                  actor_type: 'system',
                  filename: 'art-example-png',
                  mime: 'image/png',
                  bytes: png,
                  title: 'Chart (png)',
                  description: 'PPW render output png',
                  read_only: true,
                  no_ai_usage: false,
                  source,
                },
              ],
            ]
      )
      expect(seal.sealOutput.mock.calls).toEqual([
        [
          {
            revision_ref: operation.revision_id,
            format: 'png',
            role: 'primary',
            asset_version_id: pngVersionId,
            byte_sha256: checksum,
            mime: 'image/png',
            size_bytes: png.byteLength,
          },
          {
            tenant_id: operation.tenant_id,
            owner_user_id: 'owner-1',
            agent_id: 'agent-1',
            causative: { session_id: 'session-1', run_id: 'run-1', step_id: 'step-1' },
          },
          { operation_id: operation.id, expected_fence: 3 },
        ],
      ])
      expect(slots.svg).toEqual(sealedSvg)
      expect(slots.png).toEqual({
        id: 'output-png',
        format: 'png',
        role: 'primary',
        state: 'ready',
        asset_version_id: pngVersionId,
        byte_sha256: checksum,
        mime: 'image/png',
        size_bytes: png.byteLength,
      })
      expect(vi.mocked(succeedArtifactRenderOperation).mock.calls).toEqual([
        [
          db,
          {
            tenantId: operation.tenant_id,
            operationId: operation.id,
            expectedFence: 3,
            now: expect.any(Date),
          },
        ],
      ])
      expect(seal.failOutput).not.toHaveBeenCalled()
      expect(rescheduleArtifactRenderOperation).not.toHaveBeenCalled()
      expect(failArtifactRenderOperation).not.toHaveBeenCalled()
    }
  )
})

describe('render executor settlement fence', () => {
  it.each(['fresh', 'reused-upload', 'failed'] as const)(
    'stops after losing the %s settlement fence and never touches later formats',
    async (path) => {
      vi.clearAllMocks()
      const operation = {
        id: 'op-1',
        tenant_id: 'tenant-1',
        artifact_id: 'artifact-1',
        revision_id: 'revision-1',
        state: 'running',
        fence: '2',
        attempt: 1,
        max_attempts: 1,
        requested_formats_json: ['svg', 'png'],
      }
      const rows: Record<string, unknown> = {
        artifact_render_operation: operation,
        artifact_instance: {
          id: operation.artifact_id,
          owner_user_id: 'owner-1',
          artifact_type: 'chart',
          public_id: 'art-example',
          title: 'Chart',
        },
        artifact_revision: { id: operation.revision_id, source_manifest: { mark: 'bar' } },
        asset_versions: { checksum: 'ab'.repeat(32), mime: 'image/svg+xml', size_bytes: 6 },
      }
      const db = {
        selectFrom(table: string) {
          const query = {
            selectAll: () => query,
            select: () => query,
            where: () => query,
            executeTakeFirst: async () => rows[table],
          }
          return query
        },
      } as unknown as Kysely<Database>
      const render = vi.fn(async () => {
        if (path === 'failed') throw new Error('renderer failed')
        return { buffer: Buffer.from('<svg></svg>'), mime: 'image/svg+xml' }
      })
      const assets = {
        findGeneratedAssetBySource: vi.fn(async () =>
          path === 'reused-upload' ? { asset_version_id: 'version-1' } : null
        ),
        findGeneratedAssetByChecksum: vi.fn(async () => null),
        createGeneratedArtifactOutputFromBuffer: vi.fn(async () => ({
          asset_version_id: 'version-1',
          checksum: 'ab'.repeat(32),
          size_bytes: 11,
        })),
      }
      const rejectFence = (..._args: unknown[]) =>
        Promise.reject(new ArtifactRenderFenceError('claim superseded'))
      const seal = { sealOutput: vi.fn(rejectFence), failOutput: vi.fn(rejectFence) }
      const resolveRenderer = vi.fn(() => ({ key: 'fixture', supports: () => true, render }))
      const job = {
        data: {
          item_id: operation.id,
          tenant_id: operation.tenant_id,
          operation_fence: 2,
          worker_id: 'worker-a',
        },
      } as Job<ArtifactRenderJobData>
      await expect(
        executeArtifactRenderJob(job, {
          db,
          assets: assets as unknown as AssetService,
          seal,
          resolveRenderer,
        })
      ).resolves.toMatchObject({ status: 'skipped' })
      const writer = path === 'failed' ? seal.failOutput : seal.sealOutput
      expect(writer).toHaveBeenCalledTimes(1)
      expect(writer.mock.calls[0][2]).toEqual({ operation_id: operation.id, expected_fence: 2 })
      expect(resolveRenderer).toHaveBeenCalledTimes(path === 'failed' ? 2 : 1)
      expect(rescheduleArtifactRenderOperation).not.toHaveBeenCalled()
      expect(succeedArtifactRenderOperation).not.toHaveBeenCalled()
      expect(failArtifactRenderOperation).not.toHaveBeenCalled()
    }
  )

  /** One presentation operation on its FIRST of three attempts, rendered by `render`. */
  async function runFirstAttempt(render: () => Promise<unknown>) {
    vi.clearAllMocks()
    const operation = {
      id: 'op-1',
      tenant_id: 'tenant-1',
      artifact_id: 'artifact-1',
      revision_id: 'revision-1',
      state: 'running',
      fence: '2',
      attempt: 1,
      max_attempts: 3,
      requested_formats_json: ['pdf'],
    }
    const rows: Record<string, unknown> = {
      artifact_render_operation: operation,
      artifact_instance: {
        id: operation.artifact_id,
        owner_user_id: 'owner-1',
        artifact_type: 'presentation',
        public_id: 'art-example',
        title: 'Deck',
      },
      artifact_revision: {
        id: operation.revision_id,
        source_manifest: { schema: 'presentation.v1', spec: { slides: [] } },
        template_pin: 'business@1',
      },
    }
    const db = {
      selectFrom(table: string) {
        const query = {
          selectAll: () => query,
          select: () => query,
          where: () => query,
          executeTakeFirst: async () => rows[table],
        }
        return query
      },
    } as unknown as Kysely<Database>
    const seal = {
      sealOutput: vi.fn(async (..._args: unknown[]) => undefined),
      failOutput: vi.fn(async (..._args: unknown[]) => undefined),
    }
    const result = await executeArtifactRenderJob(
      {
        data: {
          item_id: operation.id,
          tenant_id: operation.tenant_id,
          operation_fence: 2,
          worker_id: 'worker-a',
        },
      } as Job<ArtifactRenderJobData>,
      {
        db,
        assets: {
          findGeneratedAssetBySource: vi.fn(async () => null),
          findGeneratedAssetByChecksum: vi.fn(async () => null),
          createGeneratedArtifactOutputFromBuffer: vi.fn(async () => ({
            asset_version_id: '11111111-1111-4111-8111-111111111111',
            checksum: 'ab'.repeat(32),
            size_bytes: 5,
          })),
        } as unknown as AssetService,
        seal: seal as unknown as ArtifactSealPort,
        resolveRenderer: () => ({ key: 'fixture', supports: () => true, render }) as never,
      }
    )
    return { result, seal }
  }

  it('ends an operation at once when the content does not fit a slide, with the slide list', async () => {
    const overflow = Object.assign(
      new Error('Slides 5 exceed the slide bounds. Split content across more slides or shorten the source text.'),
      {
        name: 'PresentationRenderError',
        code: 'VALIDATION_FAILED',
        details: {
          validator: 'settled-print-dom-fit',
          overflowing_slide_numbers: [5],
          overflowing_slide_paths: ['slides.4'],
        },
      }
    )
    const { result, seal } = await runFirstAttempt(async () => {
      throw overflow
    })
    // Attempt 1 of 3: the same slides would overflow on attempts 2 and 3 as well.
    expect(rescheduleArtifactRenderOperation).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'failed', success: false })
    expect(result.error).toContain('Slides 5 exceed the slide bounds')
    expect(vi.mocked(failArtifactRenderOperation).mock.calls[0]![1]).toMatchObject({
      error: {
        code: 'CONTENT_OVERFLOW',
        attempt: 1,
        retryable: false,
        details: { overflowing_slide_numbers: [5] },
      },
    })
    expect(seal.failOutput.mock.calls[0]![0]).toMatchObject({
      format: 'pdf',
      evidence: { code: 'CONTENT_OVERFLOW', details: { overflowing_slide_paths: ['slides.4'] } },
    })
  })

  it('still retries a failure that may pass next time', async () => {
    const { result } = await runFirstAttempt(async () => {
      throw new Error('browser crashed')
    })
    expect(rescheduleArtifactRenderOperation).toHaveBeenCalledTimes(1)
    expect(failArtifactRenderOperation).not.toHaveBeenCalled()
    expect(result.status).toBe('rescheduled')
    // Another validator of the renderer is not treated as an overflow.
    const other = await runFirstAttempt(async () => {
      throw Object.assign(new Error('page count'), {
        code: 'VALIDATION_FAILED',
        details: { validator: 'pdf-page-count' },
      })
    })
    expect(other.result.status).toBe('rescheduled')
  })

  it('stores what the renderer states about a finished file, the template pin included', async () => {
    const { result, seal } = await runFirstAttempt(async () => ({
      buffer: Buffer.from('%PDF-'),
      mime: 'application/pdf',
      evidence: { template: 'business@1', page_count: 7 },
    }))
    expect(result.status).toBe('succeeded')
    expect(seal.sealOutput.mock.calls[0]![0]).toMatchObject({
      format: 'pdf',
      evidence: { template: 'business@1', page_count: 7 },
    })
  })

  it('hands the revision template_pin to the renderer and omits it for an unpinned revision', async () => {
    vi.clearAllMocks()
    const renderWith = async (templatePin: string | null) => {
      const operation = {
        id: 'op-1',
        tenant_id: 'tenant-1',
        artifact_id: 'artifact-1',
        revision_id: 'revision-1',
        state: 'running',
        fence: '2',
        attempt: 1,
        max_attempts: 1,
        requested_formats_json: ['pdf'],
      }
      const rows: Record<string, unknown> = {
        artifact_render_operation: operation,
        artifact_instance: {
          id: operation.artifact_id,
          owner_user_id: 'owner-1',
          artifact_type: 'presentation',
          public_id: 'art-example',
          title: 'Deck',
        },
        artifact_revision: {
          id: operation.revision_id,
          source_manifest: { schema: 'presentation.v1', spec: { slides: [] } },
          template_pin: templatePin,
        },
      }
      const db = {
        selectFrom(table: string) {
          const query = {
            selectAll: () => query,
            select: () => query,
            where: () => query,
            executeTakeFirst: async () => rows[table],
          }
          return query
        },
      } as unknown as Kysely<Database>
      const render = vi.fn(async () => ({ buffer: Buffer.from('%PDF-'), mime: 'application/pdf' }))
      const rejectFence = (..._args: unknown[]) =>
        Promise.reject(new ArtifactRenderFenceError('claim superseded'))
      await executeArtifactRenderJob(
        {
          data: {
            item_id: operation.id,
            tenant_id: operation.tenant_id,
            operation_fence: 2,
            worker_id: 'worker-a',
          },
        } as Job<ArtifactRenderJobData>,
        {
          db,
          assets: {
            findGeneratedAssetBySource: vi.fn(async () => null),
            findGeneratedAssetByChecksum: vi.fn(async () => null),
            createGeneratedArtifactOutputFromBuffer: vi.fn(async () => ({
              asset_version_id: 'version-1',
              checksum: 'ab'.repeat(32),
              size_bytes: 5,
            })),
          } as unknown as AssetService,
          seal: { sealOutput: vi.fn(rejectFence), failOutput: vi.fn(rejectFence) },
          resolveRenderer: () => ({ key: 'fixture', supports: () => true, render }),
        }
      )
      expect(render).toHaveBeenCalledTimes(1)
      return (render.mock.calls[0] as unknown[])[0] as Record<string, unknown>
    }

    const pinned = await renderWith('acme@3')
    expect(pinned.templatePin).toBe('acme@3')
    expect(pinned.sourceJson).toEqual({ schema: 'presentation.v1', slides: [] })
    expect('templatePin' in (await renderWith(null))).toBe(false)
  })
})
