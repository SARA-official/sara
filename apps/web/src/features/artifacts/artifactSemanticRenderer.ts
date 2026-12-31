/**
 * The registry entry for artifact revision cards (PPW-104).
 *
 * The chat pane dispatches renderers from `semantic_type` alone (6C.1). This module owns the
 * artifact half of that contract: the semantic type name the backend stamps on the message, the
 * `message_params` names S2's `artifact_create` handler writes, and the one pure reader that
 * turns stored params into the card's props. It imports no component and issues no request — a
 * card that cannot be built from persisted params alone is not rendered, by construction.
 *
 * Wiring into `model/semantic-message.ts` and `packages/contracts` is Main's edit; the exact
 * anchors are in `SEMANTIC-WIRING.patch.md`.
 */

import type { ApiErrorParam } from '@sara/contracts'

import {
  isArtifactReceiptState,
  isArtifactRevisionRef,
  type ArtifactRevisionParams,
} from './types'

/** The semantic type value to add to `CHAT_MESSAGE_SEMANTIC_TYPES` (see wiring patch). */
export const ARTIFACT_REVISION_SEMANTIC_TYPE = 'artifact_revision' as const

/** The renderer id the registry maps `artifact_revision` to (see wiring patch). */
export const ARTIFACT_SEMANTIC_RENDERER_ID = 'artifactRevision' as const

/** Param names as the `artifact_create` handler persists them. */
export const ARTIFACT_REVISION_REF_PARAM = 'artifact_revision_ref'
export const ARTIFACT_REF_PARAM = 'artifact_ref'
export const ARTIFACT_OPERATION_REF_PARAM = 'artifact_operation_ref'
export const ARTIFACT_STATE_PARAM = 'artifact_state'

function readParamText(params: Record<string, ApiErrorParam>, name: string): string | null {
  const value = params[name]
  return typeof value === 'string' && value.trim() ? value : null
}

/**
 * The card's props, read from persisted `message_params` — or null when the row does not carry a
 * complete, addressable reference. Null means the wiring falls back to the ordinary notice
 * renderer; an artifact message with a malformed ref is never rendered as a guessed card and
 * never hidden either.
 */
export function readArtifactRevisionParams(
  message: { messageParams: Record<string, ApiErrorParam> },
): ArtifactRevisionParams | null {
  const revisionRef = readParamText(message.messageParams, ARTIFACT_REVISION_REF_PARAM)
  if (revisionRef === null || !isArtifactRevisionRef(revisionRef)) return null

  const state = message.messageParams[ARTIFACT_STATE_PARAM]
  if (!isArtifactReceiptState(state)) return null

  const artifactRef = readParamText(message.messageParams, ARTIFACT_REF_PARAM)
  const operationRef = readParamText(message.messageParams, ARTIFACT_OPERATION_REF_PARAM)

  return {
    artifact_ref: artifactRef,
    revision_ref: revisionRef,
    operation_ref: operationRef,
    state,
  }
}
