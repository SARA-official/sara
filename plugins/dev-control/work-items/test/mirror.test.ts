import { describe, expect, it } from 'vitest'

import {
  classifyMirrorObservation,
  decideMirrorPush,
  disabledMirror,
  enabledMirror,
  mirrorContentSha256,
  mirrorStatus,
  revokeMirror,
  type MirrorRecord,
} from '../src/mirror.js'
import type { WorkItem } from '../src/index.js'

/**
 * DEV-607's exit proofs: an optional mirror that is off by default, never canonical, and whose loops
 * and conflicts are visible.
 *
 * The loop proof is the one that matters. An echo and an independent edit arrive through the same
 * channel and look identical to a reader that does not remember what it wrote — so the tests drive a
 * full push-then-observe cycle rather than asserting on a flag.
 */
const T0 = Date.parse('2026-09-09T08:00:00.000Z')

const item = (title = 'Fix login', rawStatus = 'open'): WorkItem => ({
  id: 'i1',
  refs: [{ source: 'sara', externalId: 'AU-7' }],
  title: { value: title, source: 'sara', observedAtMs: T0 },
  status: { value: 'open', source: 'sara', observedAtMs: T0 },
  rawStatus,
})
const on = enabledMirror('github', ['i1'])
const record = (sha256: string): MirrorRecord => ({
  itemId: 'i1',
  mirrorExternalId: '42',
  lastPushedSha256: sha256,
  lastPushedAtMs: T0,
})

describe('off by default, and visibly off', () => {
  it('skips every push while disabled', () => {
    const off = disabledMirror('github', 'not enabled for this workspace')
    expect(decideMirrorPush(off, item(), null)).toEqual({
      action: 'skip',
      reason: 'MIRROR_DISABLED',
    })
  })

  it('separates configured-and-off from not-configured-at-all', () => {
    const off = disabledMirror('github', 'not enabled for this workspace')
    expect(mirrorStatus(off, [])).toMatchObject({
      configured: true,
      enabled: false,
      target: 'github',
      disabledReason: 'not enabled for this workspace',
    })
    expect(mirrorStatus(null, [])).toMatchObject({
      configured: false,
      enabled: false,
      target: null,
      disabledReason: null,
    })
  })

  it('ignores what a disabled mirror reports rather than reading it as a conflict', () => {
    const off = disabledMirror('github', 'switched off during the migration')
    expect(
      classifyMirrorObservation(off, record('whatever'), {
        itemId: 'i1',
        title: 'Edited',
        rawStatus: 'closed',
      })
    ).toEqual({ kind: 'ignored', reason: 'MIRROR_DISABLED' })
  })
})

describe('the mirror is never canonical', () => {
  it('refuses to push an item whose own values came from the mirror target', () => {
    const fromGithub: WorkItem = {
      ...item(),
      title: { value: 'Fix login', source: 'github', observedAtMs: T0 },
    }
    expect(decideMirrorPush(on, fromGithub, null)).toEqual({
      action: 'skip',
      reason: 'ITEM_IS_CANONICAL_THERE',
    })
  })

  it('denies an item outside the capability scope', () => {
    expect(decideMirrorPush(enabledMirror('github', ['another-item']), item(), null)).toEqual({
      action: 'skip',
      reason: 'ITEM_OUT_OF_SCOPE',
    })
  })

  it('does not reuse another item record to suppress a scoped push', () => {
    const sha256 = mirrorContentSha256({
      itemId: 'i1',
      title: 'Fix login',
      rawStatus: 'open',
    })
    expect(decideMirrorPush(on, item(), { ...record(sha256), itemId: 'another-item' }).action).toBe(
      'push'
    )
  })
})

describe('a loop is an echo mistaken for news', () => {
  it('recognises its own writing coming back, and does not call it a conflict', () => {
    const decision = decideMirrorPush(on, item(), null)
    expect(decision.action).toBe('push')
    if (decision.action !== 'push') return

    // The mirror now reports exactly what we pushed.
    const verdict = classifyMirrorObservation(on, record(decision.sha256), {
      itemId: 'i1',
      title: 'Fix login',
      rawStatus: 'open',
    })
    expect(verdict).toEqual({ kind: 'echo', sha256: decision.sha256 })
  })

  it('does not push the same content twice', () => {
    const sha256 = mirrorContentSha256({ itemId: 'i1', title: 'Fix login', rawStatus: 'open' })
    expect(decideMirrorPush(on, item(), record(sha256))).toEqual({
      action: 'skip',
      reason: 'ALREADY_CURRENT',
    })
  })

  it('pushes again once the item really changed', () => {
    const sha256 = mirrorContentSha256({ itemId: 'i1', title: 'Fix login', rawStatus: 'open' })
    const decision = decideMirrorPush(on, item('Fix login flow'), record(sha256))
    expect(decision.action).toBe('push')
  })
})

describe('an independent edit is surfaced, not resolved', () => {
  it('reports a conflict when the mirror differs from what we pushed', () => {
    const sha256 = mirrorContentSha256({ itemId: 'i1', title: 'Fix login', rawStatus: 'open' })
    const verdict = classifyMirrorObservation(on, record(sha256), {
      itemId: 'i1',
      title: 'Fix login',
      rawStatus: 'closed',
    })
    expect(verdict.kind).toBe('conflict')
    if (verdict.kind !== 'conflict') return
    expect(verdict.detail).toMatch(/changed there/u)
  })

  it('calls an observation unrelated when we never pushed this item', () => {
    expect(
      classifyMirrorObservation(on, null, {
        itemId: 'i1',
        title: 'Someone else',
        rawStatus: 'open',
      })
    ).toEqual({ kind: 'unrelated' })
  })
})

describe('revocation fails closed', () => {
  const revoked = revokeMirror(on, T0 + 1, 'workspace access removed')

  it('prevents further pushes', () => {
    expect(decideMirrorPush(revoked, item(), null)).toEqual({
      action: 'skip',
      reason: 'MIRROR_REVOKED',
    })
  })

  it('ignores observations and makes the revoked state visible', () => {
    expect(
      classifyMirrorObservation(revoked, record('whatever'), {
        itemId: 'i1',
        title: 'Edited',
        rawStatus: 'closed',
      })
    ).toEqual({ kind: 'ignored', reason: 'MIRROR_REVOKED' })
    expect(mirrorStatus(revoked, [])).toMatchObject({
      configured: true,
      enabled: false,
      revoked: true,
      revokedAtMs: T0 + 1,
      revokedReason: 'workspace access removed',
    })
  })
})
