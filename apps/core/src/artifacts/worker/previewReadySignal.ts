import { agentSessionScope, getArtifactPreviewSourceSession, getArtifactPreviewSourceStep } from '../../db/repositories/agentSession'
/**
 * 10.28 part 3: one NON-terminal chat signal after a document's first-page PNG (`slide-page-001`)
 * is sealed, so the open chat stream can refresh the card's revision query at once instead of
 * waiting for the 2000 ms poll.
 *
 * It reuses the EXISTING `chat.progress` channel through `emitChatWorkingStateEvent` (nothing new
 * in the schema, the route or the outbox). `routes/chat/stream.ts` turns that row into an SSE
 * `working_state` event; it never goes through `onPersistedMessage`, so it neither closes a reply
 * nor creates a second assistant message. Scope comes ONLY from the operation's persisted
 * `causative_*` ids; any missing field skips the emit silently and polling stays the fallback.
 * A failure here never reaches the render (the caller also wraps it).
 */
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'

export const ARTIFACT_PREVIEW_READY_SCHEMA = 'sara.artifact-preview-ready.v1'
export const ARTIFACT_PREVIEW_READY_PROGRESS_KEY = 'artifact.preview_ready'
export const ARTIFACT_PREVIEW_READY_LABEL = 'Vorschau bereit.'
export const ARTIFACT_PREVIEW_READY_ROLE = 'slide-page-001'

export interface PreviewReadyScope {
  tenant_id: string
  operation_id: string
  revision_id: string
  artifact_public_id: string
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
}

export type EmitPreviewReady = (db: Kysely<Database>, scope: PreviewReadyScope) => Promise<boolean>

/** Returns true when an event was written, false when the scope is incomplete (silent skip). */
export const emitDocumentPreviewReady: EmitPreviewReady = async (db, scope) => {
  const { causative_session_id: sessionId, causative_run_id: runId, causative_step_id: stepId } = scope
  if (!sessionId || !runId || !stepId) return false
  const step = await getArtifactPreviewSourceStep(agentSessionScope(scope.tenant_id, db), { stepId: stepId, runId: runId, sessionId: sessionId })
  if (!step) return false
  const session = await getArtifactPreviewSourceSession(agentSessionScope(scope.tenant_id, db), { sessionId: sessionId })
  if (!session || session.source_entity_type !== 'chat_thread' || !session.source_entity_id) return false
  const turn = await db
    .selectFrom('chat_turn')
    .select(['id', 'user_message_id'])
    .where('tenant_id', '=', scope.tenant_id)
    .where('thread_id', '=', session.source_entity_id)
    .where('agent_session_id', '=', sessionId)
    .where('active_run_id', '=', runId)
    .executeTakeFirst()
  if (!turn) return false
  // Lazy: keep the runtime lifecycle module out of the worker's static import graph.
  const { emitChatWorkingStateEvent } = await import('../../ai-employees/canonical/runtime/loopLifecycle')
  await emitChatWorkingStateEvent({
    db,
    tenantId: scope.tenant_id,
    sessionId,
    runId,
    threadId: session.source_entity_id,
    chatTurnId: turn.id,
    sourceMessageId: turn.user_message_id,
    stepIndex: step.step_index,
    toolName: step.tool_key,
    // Same scope the creating step's own progress uses (canonicalChatToolPresentationScope).
    presentationScope: 'debug',
    phase: 'started',
    status: 'running',
    label: ARTIFACT_PREVIEW_READY_LABEL,
    detail: JSON.stringify({
      schema: ARTIFACT_PREVIEW_READY_SCHEMA,
      artifact_ref: scope.artifact_public_id,
      revision_ref: scope.revision_id,
      operation_ref: scope.operation_id,
      output_role: ARTIFACT_PREVIEW_READY_ROLE,
      output_state: 'ready',
    }),
    progressKey: ARTIFACT_PREVIEW_READY_PROGRESS_KEY,
  })
  return true
}
