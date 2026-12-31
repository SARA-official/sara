import { createHash } from 'node:crypto'

import type { WorkItem, WorkItemSource } from './index.js'

/**
 * The optional mirror: a copy of a work item pushed into another system, and the two things that
 * copy makes possible if nobody is watching.
 *
 * **The mirror is never canonical.** It is somewhere the item is *also* visible, and every decision
 * here is one-directional by construction: the mirror is written to, and what it says back is
 * classified rather than applied. A mirror that can write into the canonical record is no longer a
 * mirror; it is a second source of truth that nobody chose.
 *
 * **A loop is an echo mistaken for news.** We push a value into the mirror; the mirror's next sync
 * reports that value back; if the reader cannot tell its own writing from someone else's, it treats
 * the echo as an observation, and the value ping-pongs. So every push records the digest of what it
 * pushed, and an incoming observation carrying that same digest is an `echo` — a fact about our own
 * write, not about the item.
 *
 * **Off by default, and visibly off.** A disabled mirror reports `MIRROR_DISABLED` on every decision
 * and is summarised as *configured and off*, which is a different fact from *no mirror configured*.
 * Something built and switched off looks exactly like something unbuilt from the outside, and the
 * only way to tell them apart is to make the off state say so.
 *
 * Nothing here reads a clock or performs I/O.
 */

export interface MirrorConfig {
  /** Off unless someone turned it on. There is no default-on path. */
  readonly enabled: boolean
  /** The system being mirrored into. Never the canonical source of a mirrored item. */
  readonly target: WorkItemSource
  /** Canonical item ids this capability may mirror. An empty scope permits nothing. */
  readonly allowedItemIds: readonly string[]
  /** Why it is off, when it is. Shown rather than inferred. */
  readonly disabledReason?: string
  /** Revocation is terminal for this capability and takes precedence over `enabled`. */
  readonly revokedAtMs?: number
  readonly revokedReason?: string
}

export const disabledMirror = (target: WorkItemSource, disabledReason: string): MirrorConfig => ({
  enabled: false,
  target,
  allowedItemIds: [],
  disabledReason,
})

export const enabledMirror = (
  target: WorkItemSource,
  allowedItemIds: readonly string[]
): MirrorConfig => ({ enabled: true, target, allowedItemIds: [...new Set(allowedItemIds)] })

export const revokeMirror = (
  config: MirrorConfig,
  revokedAtMs: number,
  revokedReason: string
): MirrorConfig => ({ ...config, revokedAtMs, revokedReason })

export interface MirrorRecord {
  readonly itemId: string
  readonly mirrorExternalId: string
  /** Digest of the content we last pushed. What makes an echo recognisable. */
  readonly lastPushedSha256: string
  readonly lastPushedAtMs: number
}

/** Digest over exactly the fields the mirror carries, so an echo is recognisable by content. */
export const mirrorContentSha256 = (content: {
  readonly itemId: string
  readonly title: string
  readonly rawStatus: string
}): string =>
  createHash('sha256')
    .update(JSON.stringify([content.itemId, content.title, content.rawStatus]), 'utf8')
    .digest('hex')

export type MirrorSkipReason =
  | 'MIRROR_DISABLED'
  | 'MIRROR_REVOKED'
  | 'ITEM_OUT_OF_SCOPE'
  | 'ALREADY_CURRENT'
  | 'ITEM_IS_CANONICAL_THERE'

export type MirrorPushDecision =
  | { readonly action: 'skip'; readonly reason: MirrorSkipReason }
  | { readonly action: 'push'; readonly sha256: string }

/**
 * Decides whether an item should be pushed to the mirror.
 *
 * `ITEM_IS_CANONICAL_THERE` is the refusal that keeps the direction honest: if the item's own
 * reference for the mirror target is the source it came from, mirroring it back would write a
 * system's own data into it as though it were ours.
 */
export const decideMirrorPush = (
  config: MirrorConfig,
  item: WorkItem,
  record: MirrorRecord | null
): MirrorPushDecision => {
  if (!config.enabled) return { action: 'skip', reason: 'MIRROR_DISABLED' }
  if (config.revokedAtMs !== undefined) return { action: 'skip', reason: 'MIRROR_REVOKED' }
  if (!config.allowedItemIds.includes(item.id)) {
    return { action: 'skip', reason: 'ITEM_OUT_OF_SCOPE' }
  }
  if (item.title.source === config.target || item.status.source === config.target) {
    return { action: 'skip', reason: 'ITEM_IS_CANONICAL_THERE' }
  }
  const sha256 = mirrorContentSha256({
    itemId: item.id,
    title: item.title.value,
    rawStatus: item.rawStatus,
  })
  if (record?.itemId === item.id && record.lastPushedSha256 === sha256) {
    return { action: 'skip', reason: 'ALREADY_CURRENT' }
  }
  return { action: 'push', sha256 }
}

export type MirrorObservationVerdict =
  /** Exactly what we pushed, coming back. Our own writing, not news. */
  | { readonly kind: 'echo'; readonly sha256: string }
  /** The mirror was edited independently. Surfaced, never written back. */
  | { readonly kind: 'conflict'; readonly detail: string }
  /** The mirror is off; whatever arrived is not part of a loop we are running. */
  | {
      readonly kind: 'ignored'
      readonly reason: 'MIRROR_DISABLED' | 'MIRROR_REVOKED' | 'ITEM_OUT_OF_SCOPE'
    }
  /** We have never pushed this item, so the mirror's content is nothing of ours. */
  | { readonly kind: 'unrelated' }

/**
 * Classifies something the mirror reports back.
 *
 * The classification is deliberately not an action. A conflict here means a person changed the copy,
 * and what should happen to their change is a decision with a policy behind it — the precedence
 * rules own that, and inventing an answer at the point of detection is how a mirror quietly becomes
 * authoritative.
 */
export const classifyMirrorObservation = (
  config: MirrorConfig,
  record: MirrorRecord | null,
  observed: { readonly itemId: string; readonly title: string; readonly rawStatus: string }
): MirrorObservationVerdict => {
  if (!config.enabled) return { kind: 'ignored', reason: 'MIRROR_DISABLED' }
  if (config.revokedAtMs !== undefined) return { kind: 'ignored', reason: 'MIRROR_REVOKED' }
  if (!config.allowedItemIds.includes(observed.itemId)) {
    return { kind: 'ignored', reason: 'ITEM_OUT_OF_SCOPE' }
  }
  if (record === null || record.itemId !== observed.itemId) return { kind: 'unrelated' }
  const sha256 = mirrorContentSha256(observed)
  if (sha256 === record.lastPushedSha256) return { kind: 'echo', sha256 }
  return {
    kind: 'conflict',
    detail: `mirror copy ${record.mirrorExternalId} differs from what we pushed; it was changed there`,
  }
}

export interface MirrorStatus {
  readonly configured: boolean
  readonly enabled: boolean
  readonly target: WorkItemSource | null
  readonly disabledReason: string | null
  readonly revoked: boolean
  readonly revokedAtMs: number | null
  readonly revokedReason: string | null
  readonly mirroredItems: number
}

/**
 * What to show about the mirror.
 *
 * `configured: false` and `enabled: false` are separate fields on purpose. Collapsing them into one
 * boolean is what makes a switched-off feature indistinguishable from an absent one — the plan-side
 * version of the same confusion is an item that reads as unbuilt when it is built and disabled.
 */
export const mirrorStatus = (
  config: MirrorConfig | null,
  records: readonly MirrorRecord[]
): MirrorStatus => ({
  configured: config !== null,
  enabled: config?.enabled === true && config.revokedAtMs === undefined,
  target: config?.target ?? null,
  disabledReason: config === null ? null : (config.disabledReason ?? null),
  revoked: config?.revokedAtMs !== undefined,
  revokedAtMs: config?.revokedAtMs ?? null,
  revokedReason: config?.revokedReason ?? null,
  mirroredItems: records.length,
})
