import { describe, expect, it } from 'vitest'

import {
  ACTIVE_WORKPLANNER_ASSET_PRIORITY,
  assetPreparationWaitDisposition,
} from './AssetExtractionWorkPlannerNodeExecutor'

describe('assetPreparationWaitDisposition', () => {
  it('reserves interactive prepared-work capacity for actively awaited assets', () => {
    expect(ACTIVE_WORKPLANNER_ASSET_PRIORITY).toBeLessThanOrEqual(40)
  })

  it('treats completed-empty fixed points as ready instead of redispatching forever', () => {
    expect(
      assetPreparationWaitDisposition({
        hasCanonicalText: false,
        readiness: { state: 'ready_reusable', quality: 'completed_empty' },
        hasRecoverableJob: false,
      })
    ).toBe('ready')
  })

  it('waits only while preparation can still make progress', () => {
    expect(
      assetPreparationWaitDisposition({
        hasCanonicalText: false,
        readiness: { state: 'in_progress', quality: null },
        hasRecoverableJob: false,
      })
    ).toBe('waiting')
    expect(
      assetPreparationWaitDisposition({
        hasCanonicalText: false,
        readiness: { state: 'failed_retryable', quality: 'failed' },
        hasRecoverableJob: true,
      })
    ).toBe('waiting')
  })

  it('fails closed when preparation has no reusable output or recovery path', () => {
    expect(
      assetPreparationWaitDisposition({
        hasCanonicalText: false,
        readiness: { state: 'blocked_unsupported', quality: null },
        hasRecoverableJob: false,
      })
    ).toBe('failed')
  })
})
