import { beforeEach, describe, expect, it, vi } from 'vitest'

const runtime = vi.hoisted(() => ({
  repository: { batch: vi.fn(), allItems: vi.fn() },
  settings: { get: vi.fn() },
  access: vi.fn(),
}))

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../config/runtimeEnvironment', () => ({ getCapturedRuntimeEnvironment: vi.fn() }))
vi.mock('../../services/RuntimeInstanceHeartbeatService', () => ({ getRuntimeBuildMetadata: vi.fn() }))
vi.mock('../../services/TenantAccessService', () => ({
  TenantAccessService: class {
    resolveTenantContextFresh = runtime.access
  },
}))
vi.mock('../../toolbroker/rollout/ToolBrokerRolloutService', () => ({ ToolBrokerRolloutService: class {} }))
vi.mock('../../toolbroker/ToolBrokerRunService', () => ({ ToolBrokerRunService: class {} }))
vi.mock('../../workplanner/WorkPlannerService', () => ({ WorkPlannerService: class {} }))
vi.mock('../../workplanner/WorkPlannerQueueOutboxService', () => ({ WorkPlannerQueueOutboxService: class {} }))
vi.mock('../../queues', () => ({ getWorkPlannerQueue: vi.fn() }))
vi.mock('./Workflow', () => ({
  buildYouTubePlan: vi.fn(),
  compactSources: async (_repo: unknown, _scope: unknown, ids: string[]) => ids.map(id => ({
    id, video_id: 'abcdefghijk', title: 'Imported video', kind: 'captions', language: 'en',
    url: 'https://www.youtube.com/watch?v=abcdefghijk', source_sha256: 'hash', segments: [],
  })),
}))
vi.mock('./runtime', async () => {
  const { CursorCodec } = await import('../paging')
  return {
    getYouTubeRuntime: () => runtime,
    youtubeCursorCodec: () => new CursorCodec('test-cursor-secret-with-at-least-32-bytes'),
  }
})

import { emptyAnalysis } from '../analysis'
import { safeError, YouTubeError } from '../errors'
import type { ItemRow } from './Repository'
import { YouTubeBrokerService } from './BrokerService'

const scope = { tenantId: 'tenant-a', userId: 'owner-a', traceId: 'trace-a' }
const batchId = '3a68f9f3-afc3-465b-9eaf-e010a5dd0711'
const ref = `youtube_batch:${batchId}`

function item(index: number, error: ItemRow['error_json']): ItemRow {
  return { item_index: index, video_id: `video-${index}`, status: 'failed', source_revision_id: null,
    audio_receipt_json: null, error_json: error, cache_hit: false }
}

function setBatch(items: ItemRow[], status = 'failed') {
  const analysis = emptyAnalysis([])
  analysis.limitations = ['Keine auswertbare Transkriptquelle verfügbar.']
  runtime.repository.batch.mockResolvedValue({ id: batchId, status, result_json: analysis,
    artifact_receipts: [], request_json: { urls: items.map(row => row.video_id) } })
  runtime.repository.allItems.mockResolvedValue(items)
}

describe('YouTube canonical result source failures', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runtime.access.mockImplementation(async ({ userId, requestedTenantId }) => ({ tenantId: requestedTenantId, userId, tenantRole: 'owner' }))
    runtime.settings.get.mockResolvedValue({ effective: { analysis_page_chars: 12000 } })
  })

  it('retains the A54 blocked-source reason while report transport completes', async () => {
    const error = safeError(new YouTubeError('SOURCE_BLOCKED'))
    setBatch([item(0, error)])
    const result = await new YouTubeBrokerService({} as never).readResult(scope, ref)

    expect(result).toMatchObject({ status: 'failed', source_coverage_complete: false,
      requested_count: 1, imported_count: 0, failed_count: 1,
      response_complete: true, has_more: false, read_cursor: null })
    expect(result.text).toContain(JSON.stringify({ index: 0, video_id: 'video-0', status: 'failed', source_ref: null, error }))
    expect(result.text).toContain('Vollständige Quellenabdeckung: Nein')
    expect(result.text).not.toContain('NO_CAPTIONS')
    expect(result.read_instruction).toContain('caption availability is unknown')
    expect(result.read_instruction).toContain('report transport only')
    expect(runtime.repository.batch).toHaveBeenCalledWith(scope, batchId)
    expect(runtime.repository.allItems).toHaveBeenCalledWith(scope, batchId)
  })

  it('keeps genuine no-caption and sanitized unknown failures distinct from blocking', async () => {
    const noCaptions = safeError(new YouTubeError('NO_CAPTIONS'))
    const unknown = safeError(new Error('upstream credential=private query'))
    setBatch([item(0, noCaptions), item(1, unknown), item(2, null)])
    const result = await new YouTubeBrokerService({} as never).readResult(scope, ref)

    expect(result.text).toContain(JSON.stringify(noCaptions))
    expect(result.text).toContain(JSON.stringify(unknown))
    expect(result.text).toContain('Fehlergrund nicht verfügbar.')
    expect(result.text).not.toContain('SOURCE_BLOCKED')
    expect(result.text).not.toContain('credential=private')
    expect(result.read_instruction).toContain('Only NO_CAPTIONS establishes no caption tracks on an accessible video')
  })

  it('denies new failure details when tenant authorization fails or an imported source is revoked', async () => {
    setBatch([item(0, safeError(new YouTubeError('SOURCE_BLOCKED')))])
    const service = new YouTubeBrokerService({} as never)
    runtime.access.mockResolvedValueOnce({ tenantId: 'other-tenant', tenantRole: 'owner' })
    await expect(service.readResult(scope, ref)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(runtime.repository.batch).not.toHaveBeenCalled()
    expect(runtime.repository.allItems).not.toHaveBeenCalled()

    setBatch([{ ...item(0, null), status: 'imported', source_revision_id: null }])
    await expect(service.readResult(scope, ref)).rejects.toMatchObject({ code: 'SOURCE_NOT_ACCESSIBLE' })
  })

  it('makes every mixed item outcome reachable through the existing report cursors', async () => {
    const items = Array.from({ length: 61 }, (_, index) => item(index, safeError(new YouTubeError('SOURCE_BLOCKED'))))
    items[0] = { ...items[0]!, status: 'imported', source_revision_id: 'source-a', error_json: null }
    setBatch(items, 'partial')
    runtime.settings.get.mockResolvedValue({ effective: { analysis_page_chars: 220 } })
    const service = new YouTubeBrokerService({} as never)
    let cursor: string | undefined
    let full = ''
    const pages = []
    do {
      const page = await service.readResult(scope, ref, cursor)
      expect(page.from_char).toBe(full.length)
      expect(page).toMatchObject({ status: 'partial', source_coverage_complete: false,
        requested_count: 61, imported_count: 1, failed_count: 60, response_complete: false })
      full += page.text
      pages.push(page)
      cursor = page.read_cursor ?? undefined
    } while (cursor)

    expect(pages.length).toBeGreaterThan(1)
    expect(pages.at(-1)).toMatchObject({ has_more: false, read_cursor: null, total_chars: full.length })
    for (const row of items) {
      expect(full).toContain(JSON.stringify({ index: row.item_index, video_id: row.video_id,
        status: row.status, source_ref: row.source_revision_id ? `youtube_source:${row.source_revision_id}` : null,
        error: row.error_json }))
    }
    expect(full).toContain('Imported video')
  })
})
