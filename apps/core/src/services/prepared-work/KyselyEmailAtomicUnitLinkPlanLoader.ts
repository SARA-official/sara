import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import type { ObjectRef } from '../atomic-units/AtomicUnitTypes'
import type { AtomicUnitObjectLinkInput } from '../atomic-units/AtomicUnitObjectLinkStore'
import {
  emailMessageCorrespondencePredicate,
  emailMessageDirectionSql,
} from '../MailIdentityService'
import { planEmailAtomicUnitLinks } from './EmailAtomicUnitLinkPlan'
import { KyselyPreparedAtomicUnitEmailParticipantRepository } from './KyselyPreparedAtomicUnitEmailParticipantRepository'

export interface LoadEmailAtomicUnitLinkPlanInput {
  tenantId: string
  workspaceKey: string
  unitId: string
  evidenceObjects: readonly ObjectRef[]
  subjectObjectRefId?: string | null
  subjectObject?: ObjectRef | null
  subjectAddressNorm?: string | null
}

interface MailLinkSource {
  id: string
  source_provider: string
  from_email_norm: string | null
  to_emails_norm: unknown
  cc_emails_norm: unknown
  bcc_emails_norm: unknown
  direction: 'inbound' | 'outbound' | null
  email_ref_id: string
  attachment_ref_id: string | null
  thread_ref_id: string | null
  user_ref_id: string | null
}

/** Shared canonical reads for new mail units and the model-free historical link pass. */
export class KyselyEmailAtomicUnitLinkPlanLoader {
  constructor(private readonly db: Kysely<Database>) {}

  async plan(input: LoadEmailAtomicUnitLinkPlanInput): Promise<AtomicUnitObjectLinkInput[]> {
    if (
      input.evidenceObjects.some((object) => object.tenant_id !== input.tenantId) ||
      (input.subjectObject && input.subjectObject.tenant_id !== input.tenantId)
    ) {
      throw new Error('EMAIL_ATOMIC_UNIT_LINK_CROSS_TENANT')
    }
    const evidence = [
      ...new Map(
        input.evidenceObjects
          .filter(
            (object) =>
              object.object_type === 'email_message' || object.object_type === 'email_attachment'
          )
          .map((object) => [`${object.object_type}:${object.object_id}`, object])
      ).values(),
    ]
    const sources: MailLinkSource[] = []
    for (const object of evidence) {
      const result = await sql<MailLinkSource>`
        SELECT message.id, message.source_provider, message.from_email_norm,
          message.to_emails_norm, message.cc_emails_norm, message.bcc_emails_norm,
          ${emailMessageDirectionSql('message')} AS direction,
          message_ref.id AS email_ref_id, attachment_ref.id AS attachment_ref_id,
          thread_ref.id AS thread_ref_id, user_ref.id AS user_ref_id
        FROM public.object_ref evidence_ref
        LEFT JOIN public.email_attachment attachment
          ON evidence_ref.object_type='email_attachment' AND attachment.tenant_id=evidence_ref.tenant_id
          AND attachment.id=evidence_ref.object_id AND attachment.deleted_at IS NULL
        JOIN public.email_message message ON message.tenant_id=evidence_ref.tenant_id
          AND message.id=CASE WHEN evidence_ref.object_type='email_message'
            THEN evidence_ref.object_id ELSE attachment.email_message_id END
        JOIN public.object_ref message_ref ON message_ref.tenant_id=message.tenant_id
          AND message_ref.object_type='email_message' AND message_ref.object_id=message.id
          AND message_ref.deleted_at IS NULL AND NOT message_ref.no_ai_usage
        LEFT JOIN public.object_ref attachment_ref ON attachment_ref.tenant_id=attachment.tenant_id
          AND attachment_ref.object_type='email_attachment' AND attachment_ref.object_id=attachment.id
          AND attachment_ref.deleted_at IS NULL AND NOT attachment_ref.no_ai_usage
        LEFT JOIN public.email_thread thread ON thread.tenant_id=message.tenant_id
          AND thread.id=message.thread_id AND thread.deleted_at IS NULL
        LEFT JOIN public.object_ref thread_ref ON thread_ref.tenant_id=thread.tenant_id
          AND thread_ref.object_type='email_thread' AND thread_ref.object_id=thread.id
          AND thread_ref.deleted_at IS NULL AND NOT thread_ref.no_ai_usage
        LEFT JOIN public.object_ref user_ref ON user_ref.tenant_id=message.tenant_id
          AND user_ref.object_type='user' AND user_ref.object_id=message.user_id
          AND user_ref.deleted_at IS NULL AND NOT user_ref.no_ai_usage
        WHERE evidence_ref.tenant_id=${input.tenantId}::uuid
          AND evidence_ref.object_type=${object.object_type} AND evidence_ref.object_id=${object.object_id}::uuid
          AND evidence_ref.deleted_at IS NULL AND NOT evidence_ref.no_ai_usage
          AND ${emailMessageCorrespondencePredicate('message')}
      `.execute(this.db)
      const source = result.rows[0]
      if (
        !source?.thread_ref_id ||
        !source.from_email_norm ||
        !source.direction ||
        (object.object_type === 'email_attachment' && !source.attachment_ref_id) ||
        (source.direction === 'outbound' && !source.user_ref_id)
      ) {
        throw new Error('EMAIL_ATOMIC_UNIT_LINK_SOURCE_UNAVAILABLE')
      }
      sources.push({
        ...source,
        attachment_ref_id:
          object.object_type === 'email_attachment' ? source.attachment_ref_id : null,
      })
    }
    if (sources.length === 0) throw new Error('EMAIL_ATOMIC_UNIT_LINK_SOURCE_UNAVAILABLE')
    const participants = await new KyselyPreparedAtomicUnitEmailParticipantRepository(this.db).load(
      input.tenantId,
      sources
    )
    const subject = input.subjectObject
    const subjectRows =
      input.subjectObjectRefId || subject
        ? (
            await sql<{ id: string; object_type: 'contact' | 'user' }>`
        SELECT ref.id, ref.object_type FROM public.object_ref ref
        LEFT JOIN public.contact person ON person.tenant_id=ref.tenant_id
          AND ref.object_type='contact' AND person.id=ref.object_id
        WHERE ref.tenant_id=${input.tenantId}::uuid AND ref.object_type IN ('contact','user')
          AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
          AND ${
            input.subjectObjectRefId
              ? sql`ref.id::text=${input.subjectObjectRefId}`
              : sql`ref.object_type=${subject!.object_type} AND ref.object_id=${subject!.object_id}::uuid`
          }
          AND (ref.object_type='user' OR (person.deleted_at IS NULL AND person.id IS NOT NULL
            AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'person.tenant_id', contactIdColumn: 'person.id' })}))
      `.execute(this.db)
          ).rows
        : []
    const contactRefs = [
      ...new Set([
        ...participants.flatMap((participant) => participant.canonicalContactObjectRefIds),
        ...subjectRows.filter((ref) => ref.object_type === 'contact').map((ref) => ref.id),
      ]),
    ]
    const contactCompanies = contactRefs.length
      ? (
          await sql<{
            contactObjectRefId: string
            companyObjectRefId: string
          }>`
      SELECT contact_ref.id AS "contactObjectRefId", company_ref.id AS "companyObjectRefId"
      FROM public.contact_company employment
      JOIN public.contact person ON person.tenant_id=employment.tenant_id AND person.id=employment.contact_id
      JOIN public.object_ref contact_ref ON contact_ref.tenant_id=person.tenant_id
        AND contact_ref.object_type='contact' AND contact_ref.object_id=person.id
      JOIN public.company company ON company.tenant_id=employment.tenant_id AND company.id=employment.company_id
      JOIN public.object_ref company_ref ON company_ref.tenant_id=company.tenant_id
        AND company_ref.object_type='company' AND company_ref.object_id=company.id
      WHERE employment.tenant_id=${input.tenantId}::uuid AND employment.is_current
        AND employment.ended_at IS NULL AND person.deleted_at IS NULL AND company.deleted_at IS NULL
        AND contact_ref.id=ANY(${contactRefs}::uuid[])
        AND contact_ref.deleted_at IS NULL AND NOT contact_ref.no_ai_usage
        AND company_ref.deleted_at IS NULL AND NOT company_ref.no_ai_usage
        AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'person.tenant_id', contactIdColumn: 'person.id' })}
    `.execute(this.db)
        ).rows
      : []
    return planEmailAtomicUnitLinks({
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      unitId: input.unitId,
      evidence: sources.map((source) => ({
        threadObjectRefId: source.thread_ref_id,
        ...(source.attachment_ref_id
          ? { attachmentObjectRefId: source.attachment_ref_id }
          : { emailObjectRefId: source.email_ref_id }),
        senderAddressNorm: source.from_email_norm,
        senderUserObjectRefId: source.direction === 'outbound' ? source.user_ref_id : null,
      })),
      participants,
      subject: subjectRows[0]
        ? { objectRefId: subjectRows[0].id, objectType: subjectRows[0].object_type }
        : { addressNorm: input.subjectAddressNorm },
      contactCompanies,
    })
  }
}
