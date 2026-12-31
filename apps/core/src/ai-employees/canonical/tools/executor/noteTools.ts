import { createHash, randomUUID } from 'node:crypto'

import { coreEngine } from '../../../../coreengine'
import {
  executionError,
  validationError,
  type CanonicalAgentExecutorContext,
  type CanonicalAgentExecutorInput,
} from './shared'

interface NoteCreatePayload {
  title?: string
  initial_markdown: string
  note_folder_id?: string | null
}

interface NoteAppendPayload {
  record_ref: string
  markdown?: string
  title?: string
}

export function canonicalNoteCreateIdempotencyKey(
  input: CanonicalAgentExecutorInput,
  payload: NoteCreatePayload
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId ?? runtime?.toolCallId ?? null
  if (!runtime?.sessionId || !runtime.runId || !stepIdentity) return null
  return createHash('sha256')
    .update(
      JSON.stringify({
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepIdentity,
        owner_id: input.userId ?? null,
        title: payload.title ?? null,
        initial_markdown: payload.initial_markdown,
        note_folder_id: payload.note_folder_id ?? null,
      })
    )
    .digest('hex')
}

export function canonicalNoteAppendIdempotencyKey(
  input: CanonicalAgentExecutorInput,
  payload: NoteAppendPayload
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId ?? runtime?.toolCallId ?? null
  if (!runtime?.sessionId || !runtime.runId || !stepIdentity) return null
  return createHash('sha256')
    .update(
      JSON.stringify({
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepIdentity,
        requested_by_user_id: input.userId ?? null,
        record_ref: payload.record_ref,
        markdown: payload.markdown,
        ...(payload.title === undefined ? {} : { title: payload.title }),
      })
    )
    .digest('hex')
}

export async function executeCanonicalAgentNoteTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  if (input.toolName !== 'note_create' && input.toolName !== 'note_append') return null

  if (!input.userId) {
    return validationError('Workspace Note writes require the authenticated requesting user.')
  }

  const isAppend = input.toolName === 'note_append'
  const createPayload = parsed.data as NoteCreatePayload
  const appendPayload = parsed.data as NoteAppendPayload
  const idempotencyKey = isAppend
    ? canonicalNoteAppendIdempotencyKey(input, appendPayload)
    : canonicalNoteCreateIdempotencyKey(input, createPayload)
  if (!idempotencyKey) {
    return validationError(
      'Workspace Note writes require durable session, run, and step identity for idempotency.'
    )
  }

  const noteId = isAppend ? appendPayload.record_ref.slice('note:'.length) : null

  const result = await coreEngine.execute(
    {
      source: 'chat',
      lane: 'execution',
      tenant_id: input.tenantId,
      actor: { type: 'agent', id: input.agentId },
      principal_type: 'agent',
      principal_id: input.agentId,
      active_hat_id: input.runtime?.activeHatId ?? null,
      idempotency_key: idempotencyKey,
      raw_intent: isAppend
        ? {
            intent: 'notes.append_content',
            payload: {
              requested_by_user_id: input.userId,
              note_id: noteId,
              ...(appendPayload.markdown === undefined ? {} : { markdown: appendPayload.markdown }),
              ...(appendPayload.title === undefined ? {} : { title: appendPayload.title }),
            },
          }
        : {
            intent: 'notes.create',
            payload: {
              owner_id: input.userId,
              title: createPayload.title,
              initial_markdown: createPayload.initial_markdown,
              note_folder_id: createPayload.note_folder_id ?? null,
            },
          },
    },
    {
      traceId: randomUUID(),
      authenticatedTenantId: input.tenantId,
      actorContext: {
        traceId: randomUUID(),
        source: 'canonical-agent',
        requestId: null,
        actorType: 'ai_employee',
        actorId: input.agentId,
        tenantId: input.tenantId,
      } as any,
    }
  )

  const expectedResultType = isAppend ? 'note.append_content.result' : 'note.create.result'
  const noteResult = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === expectedResultType
  ) as { note?: unknown; previous_title?: unknown } | undefined
  if (
    result.status !== 'success' ||
    result.execution?.status === 'error' ||
    !noteResult?.note ||
    typeof noteResult.note !== 'object'
  ) {
    return executionError(result.errors?.[0]?.message || 'Workspace Note write failed.')
  }

  return JSON.stringify(
    {
      action_log_id: result.action_log_id,
      status: result.status,
      execution: result.execution,
      note: noteResult.note,
      ...(noteResult.previous_title === undefined || noteResult.previous_title === (noteResult.note as { title?: unknown }).title ? {} : { changed_fields: [{ record: String(noteResult.previous_title), field: 'title',
        from: noteResult.previous_title, to: (noteResult.note as { title?: unknown }).title ?? null }] }),
    },
    null,
    2
  )
}
