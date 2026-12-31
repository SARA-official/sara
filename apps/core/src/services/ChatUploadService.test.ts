import { describe, expect, it } from 'vitest'
import {
  evaluateAssetExtractionRuntimeHeartbeats,
  isStoredChatVisionImage,
  projectChatUploadAvailability,
} from './ChatUploadService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const now = new Date('2026-07-16T12:00:00.000Z')

function heartbeat(
  input: Partial<{
    queues: string[]
    config: Record<string, unknown>
    status: string
    last_seen_at: Date
  }> = {}
) {
  return {
    queues: ['queue.heartbeat.asset_extract'],
    config: {
      heartbeat_asset_extract_enabled: true,
      heartbeat_enabled_lanes: ['asset.extract'],
    },
    status: 'running',
    last_seen_at: new Date('2026-07-16T11:59:45.000Z'),
    ...input,
  }
}

describe('chat upload extraction runtime admission', () => {
  it('accepts a fresh worker that owns the queue and lane', () => {
    expect(evaluateAssetExtractionRuntimeHeartbeats([heartbeat()], tenantId, now)).toMatchObject({
      runnable: true,
      reason: null,
    })
  })

  it('does not let a newer unrelated worker hide a runnable extraction worker', () => {
    expect(
      evaluateAssetExtractionRuntimeHeartbeats(
        [
          heartbeat({
            queues: ['queue.connector'],
            config: {
              heartbeat_asset_extract_enabled: false,
              heartbeat_enabled_lanes: ['connector.fetch'],
            },
            last_seen_at: new Date('2026-07-16T11:59:55.000Z'),
          }),
          heartbeat(),
        ],
        tenantId,
        now
      )
    ).toMatchObject({ runnable: true })
  })

  it('reports stale and disabled workers distinctly', () => {
    expect(
      evaluateAssetExtractionRuntimeHeartbeats(
        [
          heartbeat({
            last_seen_at: new Date('2026-07-16T11:57:00.000Z'),
          }),
        ],
        tenantId,
        now
      ).reason
    ).toMatch(/not reporting a current running heartbeat/i)

    expect(
      evaluateAssetExtractionRuntimeHeartbeats(
        [
          heartbeat({
            config: {
              heartbeat_asset_extract_enabled: false,
              heartbeat_enabled_lanes: [],
            },
          }),
        ],
        tenantId,
        now
      ).reason
    ).toMatch(/queue or lane is disabled/i)
  })
})

describe('chat image upload availability', () => {
  it('accepts only active, AI-eligible stored raster versions for direct vision', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
      expect(
        isStoredChatVisionImage({
          mime,
          versionStatus: 'ready',
          noAiUsage: false,
        })
      ).toBe(true)
    }

    expect(
      isStoredChatVisionImage({
        mime: 'image/svg+xml',
        versionStatus: 'ready',
        noAiUsage: false,
      })
    ).toBe(false)
    expect(
      isStoredChatVisionImage({
        mime: 'image/png',
        versionStatus: 'ready',
        noAiUsage: true,
      })
    ).toBe(false)
    expect(
      isStoredChatVisionImage({
        mime: 'image/png',
        versionStatus: 'failed',
        noAiUsage: false,
      })
    ).toBe(false)
    expect(
      isStoredChatVisionImage({
        mime: 'image/png',
        versionStatus: 'ready',
        noAiUsage: false,
        versionDeletedAt: new Date(),
      })
    ).toBe(false)
  })

  it('marks image-only vision availability ready without inventing text coverage', () => {
    expect(
      projectChatUploadAvailability({
        hasText: false,
        coverageStatus: null,
        hasRunning: false,
        hasPending: false,
        extractionRunnable: false,
        visionImageReady: true,
      })
    ).toEqual({ readiness: 'ready', status: 'ready' })

    expect(
      projectChatUploadAvailability({
        hasText: false,
        coverageStatus: null,
        hasRunning: false,
        hasPending: false,
        extractionRunnable: false,
        visionImageReady: false,
      })
    ).toEqual({ readiness: 'failed', status: 'failed' })
  })
})
