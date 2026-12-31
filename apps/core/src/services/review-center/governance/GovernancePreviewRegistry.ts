import { createHash, randomUUID } from 'node:crypto'

import {
  REVIEW_CENTER_GOVERNANCE_PREVIEW_SCHEMA,
  ReviewCenterGovernanceError,
  type ReviewCenterGovernanceCommand,
  type ReviewCenterGovernancePreview,
} from './types'

const DEFAULT_PREVIEW_TTL_MS = 5 * 60_000
const DEFAULT_MAXIMUM_PREVIEWS = 1_000

interface StoredPreview {
  tenantId: string
  actorUserId: string
  preview: ReviewCenterGovernancePreview
  command: ReviewCenterGovernanceCommand
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalize(child)])
  )
}

function previewHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(value)))
    .digest('hex')
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

export class GovernancePreviewRegistry {
  private readonly previews = new Map<string, StoredPreview>()

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly ttlMs = DEFAULT_PREVIEW_TTL_MS,
    private readonly maximumPreviews = DEFAULT_MAXIMUM_PREVIEWS
  ) {
    if (!Number.isInteger(ttlMs) || ttlMs < 1_000) {
      throw new Error('Governance preview TTL must be at least one second.')
    }
    if (!Number.isInteger(maximumPreviews) || maximumPreviews < 1) {
      throw new Error('Governance preview registry must retain at least one preview.')
    }
  }

  create(input: {
    tenantId: string
    actorUserId: string
    body: Omit<ReviewCenterGovernancePreview, 'schema' | 'identity'>
    command: ReviewCenterGovernanceCommand
  }): ReviewCenterGovernancePreview {
    this.removeExpired()
    while (this.previews.size >= this.maximumPreviews) {
      const oldest = this.previews.keys().next().value as string | undefined
      if (!oldest) break
      this.previews.delete(oldest)
    }

    const createdAt = this.now()
    const expiresAt = new Date(createdAt.getTime() + this.ttlMs)
    const previewId = randomUUID()
    const hash = previewHash({
      previewId,
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      body: input.body,
      command: input.command,
    })
    const preview: ReviewCenterGovernancePreview = {
      schema: REVIEW_CENTER_GOVERNANCE_PREVIEW_SCHEMA,
      ...clone(input.body),
      identity: {
        previewId,
        previewHash: hash,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        immutable: true,
      },
    }
    this.previews.set(previewId, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      preview: clone(preview),
      command: clone(input.command),
    })
    return clone(preview)
  }

  resolve(input: {
    tenantId: string
    actorUserId: string
    previewId: string
    previewHash: string
  }): { preview: ReviewCenterGovernancePreview; command: ReviewCenterGovernanceCommand } {
    const stored = this.previews.get(input.previewId)
    if (!stored) {
      throw new ReviewCenterGovernanceError(
        'GOVERNANCE_PREVIEW_NOT_FOUND',
        'The governance preview is unavailable. Create a new preview before confirming.',
        404
      )
    }
    if (stored.tenantId !== input.tenantId || stored.actorUserId !== input.actorUserId) {
      throw new ReviewCenterGovernanceError(
        'GOVERNANCE_PREVIEW_FORBIDDEN',
        'Only the platform administrator who created this tenant-scoped preview may confirm it.',
        403
      )
    }
    if (stored.preview.identity.previewHash !== input.previewHash) {
      throw new ReviewCenterGovernanceError(
        'GOVERNANCE_PREVIEW_IDENTITY_MISMATCH',
        'The immutable governance preview identity does not match.',
        409
      )
    }
    if (Date.parse(stored.preview.identity.expiresAt) <= this.now().getTime()) {
      this.previews.delete(input.previewId)
      throw new ReviewCenterGovernanceError(
        'GOVERNANCE_PREVIEW_EXPIRED',
        'The governance preview expired. Create a new preview against the current revision.',
        409
      )
    }
    if (!stored.preview.confirmation.available) {
      throw new ReviewCenterGovernanceError(
        'GOVERNANCE_PREVIEW_BLOCKED',
        'The governance preview is blocked and cannot be confirmed.',
        409,
        { blockers: stored.preview.confirmation.blockers }
      )
    }
    return { preview: clone(stored.preview), command: clone(stored.command) }
  }

  private removeExpired(): void {
    const now = this.now().getTime()
    for (const [previewId, stored] of this.previews) {
      if (Date.parse(stored.preview.identity.expiresAt) <= now) this.previews.delete(previewId)
    }
  }
}
