/**
 * The persisted-params contract of the artifact card (PPW-104).
 *
 * The reader is the gate between S2's stored `message_params` and the card, so these tests assert
 * what may and may not become a card: only a uuid revision reference in the message — never a
 * retired `rev_` form (DDL correction), never a DB-side state word (`pending`/`retired` are not
 * receipt projections, K1) — and the reader must be pure, because the card's reload-stability is
 * the reader reading stored rows and nothing else.
 */

import { describe, expect, it, vi } from 'vitest'

import {
  ARTIFACT_REF_PARAM,
  ARTIFACT_REVISION_REF_PARAM,
  ARTIFACT_REVISION_SEMANTIC_TYPE,
  ARTIFACT_SEMANTIC_RENDERER_ID,
  ARTIFACT_STATE_PARAM,
  readArtifactRevisionParams,
} from '../artifactSemanticRenderer'
import { ARTIFACT_RECEIPT_STATES } from '../types'
import {
  VALID_ARTIFACT_REF,
  VALID_REVISION_REF,
  artifactMessageParams,
} from './harness'

describe('artifact semantic registry constants', () => {
  it('names the semantic type, renderer id and params the wiring patch registers', () => {
    /* The wiring patch and the renderer must never drift apart; these five names are the seam. */
    expect(ARTIFACT_REVISION_SEMANTIC_TYPE).toBe('artifact_revision')
    expect(ARTIFACT_SEMANTIC_RENDERER_ID).toBe('artifactRevision')
    expect(ARTIFACT_REVISION_REF_PARAM).toBe('artifact_revision_ref')
    expect(ARTIFACT_STATE_PARAM).toBe('artifact_state')
    expect(ARTIFACT_REF_PARAM).toBe('artifact_ref')
  })
})

describe('readArtifactRevisionParams', () => {
  it('builds the card props from a complete persisted message', () => {
    expect(
      readArtifactRevisionParams({ messageParams: artifactMessageParams({ artifact_state: 'rendering' }) }),
    ).toEqual({
      artifact_ref: VALID_ARTIFACT_REF,
      revision_ref: VALID_REVISION_REF,
      operation_ref: null,
      state: 'rendering',
    })
  })

  it('carries an operation ref when the message has one', () => {
    const params = readArtifactRevisionParams({
      messageParams: artifactMessageParams({
        artifact_operation_ref: 'op_abcdefghjkmnpqrstuvwxy',
      }),
    })
    expect(params?.operation_ref).toBe('op_abcdefghjkmnpqrstuvwxy')
  })

  it('drops a legacy rev_-prefixed reference — revision refs are uuid primary keys now', () => {
    expect(
      readArtifactRevisionParams({
        messageParams: artifactMessageParams({ artifact_revision_ref: 'rev_abcdefghjkmnpqrstuvwxy' }),
      })
    ).toBeNull()
  })

  it.each([
    ['a missing revision ref', { [ARTIFACT_REVISION_REF_PARAM]: undefined }],
    ['a blank revision ref', { [ARTIFACT_REVISION_REF_PARAM]: '   ' }],
    ['a non-string revision ref', { [ARTIFACT_REVISION_REF_PARAM]: 7 }],
    ['a truncated uuid', { [ARTIFACT_REVISION_REF_PARAM]: '3f2b7a10-9c4d-4e5f-8a6b-1d2c3e4f5a6' }],
    ['an uppercase uuid', { [ARTIFACT_REVISION_REF_PARAM]: VALID_REVISION_REF.toUpperCase() }],
    ['a missing state', { [ARTIFACT_STATE_PARAM]: undefined }],
    ['a DB word that is not a projection (K1)', { [ARTIFACT_STATE_PARAM]: 'pending' }],
    ['the retired word, which projects to cancelled', { [ARTIFACT_STATE_PARAM]: 'retired' }],
    ['an invented state', { [ARTIFACT_STATE_PARAM]: 'practising' }],
  ] as const)('refuses the card for %s', (_label, overrides) => {
    const message = { messageParams: artifactMessageParams(overrides) }
    expect(readArtifactRevisionParams(message)).toBeNull()
  })

  it('accepts every receipt state the vocabulary defines', () => {
    for (const state of ARTIFACT_RECEIPT_STATES) {
      const params = readArtifactRevisionParams({
        messageParams: artifactMessageParams({ [ARTIFACT_STATE_PARAM]: state }),
      })
      expect(params?.state).toBe(state)
    }
  })

  it('is pure and issues no request — reload stability lives or dies here', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const message = { messageParams: artifactMessageParams() }
    const first = readArtifactRevisionParams(message)
    const second = readArtifactRevisionParams(message)

    expect(first).toEqual(second)
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('ignores params it was not told to read', () => {
    const params = readArtifactRevisionParams({
      messageParams: artifactMessageParams({ unrelated: 'value' }),
    })
    expect(params?.revision_ref).toBe(VALID_REVISION_REF)
  })
})
