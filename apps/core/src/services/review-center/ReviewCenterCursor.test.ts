import { describe, expect, it, vi } from 'vitest'

import type { ReviewCenterItemRecord, ReviewCenterRepository } from './ReviewCenterRepository'
import type { ReviewCenterDecisionSigner } from './ReviewCenterSigner'
import type { ReviewCenterSourceResolver } from './ReviewCenterSourceResolver'

import {
  decodeReviewQueueCursor,
  encodeReviewQueueCursor,
  ReviewCenterError,
  ReviewCenterService,
} from './ReviewCenterService'

describe('Review Center queue cursors', () => {
  it('round-trips a bounded cursor used for stable keyset pagination', () => {
    const cursor = encodeReviewQueueCursor({
      direction: 'after',
      createdAt: '2026-07-15T10:00:00.000Z',
      itemId: '11111111-1111-4111-8111-111111111111',
      filterHash: 'a'.repeat(64),
    })

    expect(decodeReviewQueueCursor(cursor, 'a'.repeat(64))).toEqual({
      direction: 'after',
      createdAt: '2026-07-15T10:00:00.000Z',
      itemId: '11111111-1111-4111-8111-111111111111',
      filterHash: 'a'.repeat(64),
    })
  })

  it('rejects malformed and cross-filter cursors contextually', () => {
    expect(() => decodeReviewQueueCursor('not-a-cursor', 'a'.repeat(64))).toThrow(ReviewCenterError)

    const cursor = encodeReviewQueueCursor({
      direction: 'after',
      createdAt: '2026-07-15T10:00:00.000Z',
      itemId: '11111111-1111-4111-8111-111111111111',
      filterHash: 'a'.repeat(64),
    })
    expect(() => decodeReviewQueueCursor(cursor, 'b'.repeat(64))).toThrowError(
      expect.objectContaining({ code: 'REVIEW_QUEUE_CURSOR_MISMATCH' })
    )
  })

  it('passes a stable decoded cursor into the next keyset page', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const itemId = '22222222-2222-4222-8222-222222222222'
    const createdAt = new Date('2026-07-15T10:00:00.000Z')
    const item = {
      id: itemId,
      tenantId,
      batchId: '33333333-3333-4333-8333-333333333333',
      sourceItemRef: 'a'.repeat(64),
      sourceRef: 'source-ref',
      sourceHash: 'b'.repeat(64),
      lane: 'au3',
      schemaVersion: 'schema-v1',
      reviewType: 'representative_evidence',
      title: 'Review evidence',
      sourceLabel: 'Prepared source',
      reviewReason: 'Independent review is required.',
      risk: 'medium',
      status: 'awaiting_review',
      ownerUserId: null,
      revision: 1,
      createdAt,
      updatedAt: createdAt,
      finalizedAt: null,
      batch: {
        id: '33333333-3333-4333-8333-333333333333',
        tenantId,
        sourceKind: 'au3_representative_v2',
        packetSourceRef: 'packet-ref',
        reviewerPacketSourceRef: 'reviewer-ref',
        policySourceRef: 'policy-ref',
        packetHash: 'c'.repeat(64),
        reviewerPacketHash: 'd'.repeat(64),
        sourceSnapshotHash: 'e'.repeat(64),
        policyHash: 'f'.repeat(64),
        policyVersion: '1.0.0',
        schemaVersion: 'schema-v1',
        status: 'open',
        revision: 1,
        createdAt,
        finalizedAt: null,
      },
    } satisfies ReviewCenterItemRecord
    const listQueue = vi
      .fn<
        Parameters<ReviewCenterRepository['listQueue']>,
        ReturnType<ReviewCenterRepository['listQueue']>
      >()
      .mockResolvedValueOnce({ rows: [item], totalCount: 2, hasMore: true })
      .mockResolvedValueOnce({ rows: [], totalCount: 2, hasMore: false })
    const repository = { listQueue } as unknown as ReviewCenterRepository
    const service = new ReviewCenterService(
      repository,
      {} as ReviewCenterSourceResolver,
      {} as ReviewCenterDecisionSigner
    )

    const first = await service.listQueue({ tenantId, query: { limit: 1 } })
    expect(first.page.nextCursor).not.toBeNull()
    await service.listQueue({
      tenantId,
      query: { limit: 1, cursor: first.page.nextCursor! },
    })

    expect(listQueue.mock.calls[1]?.[0].cursor).toMatchObject({
      direction: 'after',
      createdAt: createdAt.toISOString(),
      itemId,
    })
  })
})
