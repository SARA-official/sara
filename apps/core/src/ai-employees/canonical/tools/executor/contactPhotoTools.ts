import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { sql } from 'kysely'
import { contactService } from '../../../../services/ContactService'
import {
  listContactAvatarCandidates,
  setContactAvatar,
  type ContactAvatarSource,
} from '../../../../services/contacts/avatar/service'
import { OperationError } from '../../../../utils/errors'
import type { exposedToolSchemas } from '../schemas'
import type { z } from 'zod'
import { contactIsAiVisible, resolveWriter } from './crmContactWriteTools'
import { notFoundError, policyDeniedError, validationError } from './errors'
import { formatLocalTimeLabel } from './localTimeFields'
import { currentMailAccessRefusal } from './principalMailExposure'
import type { CanonicalAgentExecutorContext } from './shared'

type PhotoSetPayload = z.infer<typeof exposedToolSchemas.crm_contact_photo_set>

function mailDateLabel(sentAt: string | null | undefined) {
  return sentAt ? formatLocalTimeLabel(sentAt, DEFAULT_TIME_ZONE) : null
}

async function findIssuedPhotoCandidate(
  ctx: CanonicalAgentExecutorContext,
  sessionId: string,
  contactId: string,
  field: 'asset_id' | 'image_url',
  value: string
) {
  const { tenantId, userId } = ctx.input
  // Keep the chooser's source order even when two mail images share one DAM asset.
  const { rows } = await sql<{ source: string; email_attachment_id: string | null }>`
    SELECT candidate.value->>'source' AS source,
      candidate.value->>'email_attachment_id' AS email_attachment_id
    FROM agent_session_step AS step
    JOIN agent_session_run AS run
      ON run.tenant_id = step.tenant_id AND run.session_id = step.session_id AND run.id = step.run_id
    JOIN chat_turn AS turn
      ON turn.tenant_id = run.tenant_id AND turn.agent_session_id = run.session_id
      AND turn.id = run.chat_turn_id
    CROSS JOIN LATERAL (SELECT (step.result_json->>'tool_result')::jsonb AS value) AS result
    CROSS JOIN LATERAL jsonb_array_elements(result.value->'candidates') WITH ORDINALITY AS candidate(value, ordinal)
    WHERE step.tenant_id = ${tenantId}::uuid
      AND step.session_id = ${sessionId}::uuid
      AND turn.requested_by_user_id = ${userId}::uuid
      AND step.tool_key = 'crm_contact_photo_candidates'
      AND step.result_status = 'success'
      AND result.value->>'contact_id' = ${contactId}
      AND candidate.value->>(${field}::text) = ${value}
    ORDER BY step.created_at DESC, step.id DESC, candidate.ordinal
    LIMIT 1
  `.execute(ctx.db)
  return rows[0]
}

export async function executeCanonicalAgentContactPhotoTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input } = ctx
  if (input.toolName !== 'crm_contact_photo_candidates' && input.toolName !== 'crm_contact_photo_set') {
    return null
  }
  const contactId = (ctx.parsed.data as { contact_id: string }).contact_id
  const { tenantId, userId, runtime } = input
  if (!userId) return policyDeniedError('Contact photos require the authenticated requesting user.')

  const principal = { tenantId, principalUserId: userId, contactId, aiCaller: true }
  try {
    if (input.toolName === 'crm_contact_photo_candidates') {
      const result = await listContactAvatarCandidates(principal)
      const candidates = result.candidates.map((candidate) => candidate.source === 'mail'
        ? { ...candidate, sent_at_local: mailDateLabel(candidate.sent_at) }
        : candidate)
      return JSON.stringify({ ...result, contact_id: contactId, candidates })
    }

    if (!runtime?.sessionId || !runtime.runId || !(runtime.stepId ?? runtime.toolCallId)) {
      return validationError('Contact writes require durable session, run, and step identity.')
    }
    const writer = await resolveWriter(input, true, ctx.db)
    if (typeof writer === 'string') return writer
    if (!(await contactIsAiVisible(ctx, writer, contactId))) {
      const contact = await contactService.getByIdForTenant(contactId, tenantId)
      if (!contact) return notFoundError('Person not found')
      if (contact.deleted_at) {
        throw new OperationError('Contact is in the trash; restore it before changing its avatar', 'CONTACT_IN_TRASH', 409)
      }
      return policyDeniedError('This contact is excluded from AI use.')
    }

    const { asset_id, email_attachment_id, image_url, crop } = ctx.parsed.data as PhotoSetPayload
    let source: ContactAvatarSource
    let urlSource: string | undefined
    if (asset_id) {
      const candidate = await findIssuedPhotoCandidate(ctx, runtime.sessionId, contactId, 'asset_id', asset_id)
      source = { kind: 'asset', asset_id, email_attachment_id: candidate?.email_attachment_id ?? undefined }
    } else if (email_attachment_id) {
      source = { kind: 'mail_attachment', email_attachment_id }
    } else {
      const candidate = await findIssuedPhotoCandidate(ctx, runtime.sessionId, contactId, 'image_url', image_url!)
      urlSource = candidate?.source
      source = { kind: 'url', image_url: image_url! }
    }
    const result = await setContactAvatar({
      ...principal,
      source,
      crop,
      urlSource,
      actorContext: writer.actorContext,
      beforeMailRead: async () => {
        const refusal = await currentMailAccessRefusal(input)
        if (refusal) throw new OperationError(refusal, 'POLICY_DENIED', 403)
      },
    })
    const details = result.source_details
    const urlFilename = source.kind === 'url' ? new URL(source.image_url).pathname.split('/').pop() : null
    return JSON.stringify({
      status: 'photo_set',
      contact_id: contactId,
      avatar_url: result.avatar_url,
      source: {
        asset_id: details?.asset_id ?? null,
        filename: details?.filename ?? (urlFilename || null),
        email_message_id: details?.email_message_id ?? null,
        sent_at_local: mailDateLabel(details?.sent_at),
        subject: details?.subject ?? null,
      },
    })
  } catch (error) {
    if (!(error instanceof OperationError)) throw error
    if (error.code === 'POLICY_DENIED') return policyDeniedError(error.message)
    if (error.code === 'NOT_FOUND') return notFoundError(error.message)
    const mailReason = error.code === 'MAIL_IMAGE_UNAVAILABLE' ? error.params?.reason : null
    return JSON.stringify({
      error_code: error.code,
      message: error.message,
      ...(typeof mailReason === 'string'
        ? { mail_images_unavailable: { count: 1, reasons: { [mailReason]: 1 } } }
        : {}),
      runtime_retryable: false,
    })
  }
}
