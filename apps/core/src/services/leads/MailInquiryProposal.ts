import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { NotificationService } from '../NotificationService'
import type { LeadIntakeScope } from '../LeadIntakeService'
import type { MailInquiryCandidate } from './MailInquiryCandidates'
import copy from './mail-inquiry-copy.json'

/** Called in the intake transaction: proposal and its one notification commit together. */
export async function createMailInquiryProposal(db: Kysely<Database>, scope: LeadIntakeScope,
  mail: MailInquiryCandidate): Promise<boolean> {
  const inserted = (await sql<{ id: string }>`INSERT INTO public.mail_inquiry_proposal
    (tenant_id,user_id,email_message_id,thread_id,reason,confidence)
    VALUES (${scope.tenantId}::uuid,${scope.userId}::uuid,${mail.emailMessageId}::uuid,${mail.threadId}::uuid,
      ${mail.classificationReason},${mail.inquiryConfidence})
    ON CONFLICT DO NOTHING RETURNING id`.execute(db)).rows[0]
  if (!inserted) return false
  const recipient = (await sql<{language:string|null}>`SELECT language FROM public.user_profiles
    WHERE user_id=${scope.userId}::uuid`.execute(db)).rows[0]
  const text = recipient?.language?.toLowerCase().startsWith('en') ? copy.en : copy.de
  const sender = mail.senderName?.trim() || mail.sender
  const info = await new NotificationService(db).notifySaraInfo({
    tenantId:scope.tenantId,userId:scope.userId,title:`${text.title}: ${sender}`,
    message:[mail.subject?.trim() || text.noSubject,mail.classificationReason?.trim()].filter(Boolean).join('\n'),
    sourceKey:mail.sourceRef,sourceLabel:text.source,entityType:'mail_inquiry_proposal',entityId:inserted.id,
    href:'/emails',urgency:'normal',needsDecision:true,decisionQuestion:text.question,
    options:[{label:text.confirm,action_kind:'lead_confirm'},{label:text.reject,action_kind:'lead_reject'}],
    provenance:{actor:'mail_processing',requested_by_user_id:scope.userId,operation_id:inserted.id},
  })
  if (!info.id) throw new Error('MAIL_INQUIRY_NOTIFICATION_NOT_SAVED')
  return true
}
