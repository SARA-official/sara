import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { emailIndexSources, type EmailIndexScope } from './EmailIndexSource'
import { assertEmailIndexReleaseOwner, normalizeEmailIndexReleaseSettings } from './EmailIndexReleaseSettings'
import { emailIndexFolderMembership } from './EmailIndexFolderPolicy'
import { mailAdmitted, mailVerdictMatchesMessage, storedMailAdmission } from './EmailVerdict'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'

export function emailIndexOwnerWroteToSender(alias: string) {
  const mail = (column: string) => sql.ref(`${alias}.${column}`)
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.email_message sent
    WHERE sent.tenant_id=${mail('tenant_id')} AND sent.user_id=${mail('user_id')}
      AND sent.direction='outbound' AND sent.deleted_at IS NULL
      AND sent.to_emails_norm @> jsonb_build_array(${mail('from_email_norm')})
  )`
}

// Set-based discovery avoids testing every sent mail separately for every inbound candidate under RLS.
export function emailIndexSentRecipients(scope: EmailIndexScope) {
  return sql`SELECT DISTINCT recipient.address FROM public.email_message sent
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sent.to_emails_norm)='array'
      THEN sent.to_emails_norm ELSE '[]'::jsonb END) recipient(address)
    WHERE sent.tenant_id=${scope.tenantId}::uuid AND sent.user_id=${scope.userId}::uuid
      AND sent.direction='outbound' AND sent.deleted_at IS NULL`
}

/** Shared release order, including the correspondence check for the later own reply. */
export function emailIndexReleasePriority(ownerWroteToSender = emailIndexOwnerWroteToSender('m')) {
  return sql<number>`CASE WHEN m.direction='outbound' THEN 0
          WHEN m.direction='inbound' AND (${ownerWroteToSender} OR EXISTS (
            SELECT 1 FROM public.email_message reply
            WHERE reply.tenant_id=m.tenant_id AND reply.user_id=m.user_id AND reply.thread_id=m.thread_id
              AND reply.direction='outbound' AND reply.deleted_at IS NULL
              AND COALESCE(reply.sent_at,reply.received_at)>COALESCE(m.received_at,m.sent_at)
              AND ${emailMessageCorrespondencePredicate('reply')})) THEN 1
          WHEN m.direction='inbound' AND c.sender_kind='known_contact' THEN 2 ELSE 3 END`
}

// Keep PostgreSQL's timestamp text (including microseconds) intact across pages.
export type EmailIndexReleaseCursor={stage:number;message_at:string;id:string}
export type ReleaseResult={examined:number;approved:number;remaining:number;enabled:boolean;nextCursor?:EmailIndexReleaseCursor|null}
/** One quota and one hash-bound approval path for selected historical folders. */
export async function releaseSignalMails(db:Kysely<Database>,scope:EmailIndexScope,cutoff:Date,options:{afterCursor?:EmailIndexReleaseCursor}={}):Promise<ReleaseResult>{
  assertEmailIndexReleaseOwner(scope)
  return db.transaction().execute(async trx=>{
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`email_index_release:${scope.tenantId}:${scope.userId}`},0))`.execute(trx)
    const row=await trx.selectFrom('user_settings').select('value').where('tenant_id','=',scope.tenantId)
      .where('user_id','=',scope.userId).where('key','=','email_index_release').forUpdate().executeTakeFirst()
    const settings=normalizeEmailIndexReleaseSettings(row?.value)
    if(!settings.enabled||!settings.max_per_day||!settings.folders.length)return {examined:0,approved:0,remaining:0,enabled:false}
    const day=(await sql<{day:string}>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD') AS day`.execute(trx)).rows[0].day
    await sql`INSERT INTO public.email_index_release_day(tenant_id,user_id,release_day)
      VALUES(${scope.tenantId}::uuid,${scope.userId}::uuid,${day}::date) ON CONFLICT DO NOTHING`.execute(trx)
    const used=(await sql<{admitted:number}>`SELECT admitted FROM public.email_index_release_day
      WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND release_day=${day}::date FOR UPDATE`.execute(trx)).rows[0].admitted
    let remaining=Math.max(0,settings.max_per_day-used),approved=0
    if(!remaining)return {examined:0,approved:0,remaining:0,enabled:true}
    // The composite cursor drains already-approved/revoked prefixes in priority order.
    const after=options.afterCursor
    const candidates=(await sql<EmailIndexReleaseCursor>`/* email_index_release_candidates */
      WITH sent_recipients AS MATERIALIZED (${emailIndexSentRecipients(scope)}), ranked AS (
      SELECT m.id,COALESCE(m.received_at,m.sent_at) AS message_at,
        ${emailIndexReleasePriority(sql<boolean>`EXISTS (
          SELECT 1 FROM sent_recipients recipient WHERE recipient.address=to_jsonb(m.from_email_norm)
        )`)} AS stage
      FROM public.email_message m LEFT JOIN public.email_index_classification c
        ON ${mailVerdictMatchesMessage('c', 'm')}
      WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
        AND ${mailAdmitted(sql.ref<string | null>('c.admission'))}
        AND COALESCE(m.received_at,m.sent_at)<${cutoff}
        AND NOT EXISTS (SELECT 1 FROM public.email_index_release prior
          WHERE prior.tenant_id=m.tenant_id AND prior.user_id=m.user_id
            AND prior.email_message_id=m.id AND prior.source_hash=c.source_hash)
        AND ${emailIndexFolderMembership('m',settings.folders)}
      ) SELECT id,stage,message_at::text AS message_at FROM ranked
      ${after?sql`WHERE stage>${after.stage} OR (stage=${after.stage} AND
        (ranked.message_at<${after.message_at}::timestamptz OR
          (ranked.message_at=${after.message_at}::timestamptz AND id>${after.id}::uuid)))`:sql``}
      ORDER BY ranked.stage,ranked.message_at DESC,ranked.id LIMIT 500`.execute(trx)).rows
    const sources=candidates.length?(await emailIndexSources(scope,cutoff,{ids:candidates.map(c=>c.id),limit:candidates.length,pendingOnly:false}).execute(trx)).rows:[]
    const hashes=new Map(sources.map(s=>[s.id,s.source_hash]))
    let lastExamined:EmailIndexReleaseCursor|undefined
    for(const candidate of candidates){
      if(!remaining)break
      lastExamined={stage:candidate.stage,message_at:candidate.message_at,id:candidate.id}
      const hash=hashes.get(candidate.id)
      if(!hash)continue
      const fresh=emailIndexSources(scope,cutoff,{ids:[candidate.id],limit:1,pendingOnly:false})
      const inserted=await sql`/* email_index_release_approve */ INSERT INTO public.email_index_release
        (tenant_id,user_id,email_message_id,source_hash,release_day)
        SELECT ${scope.tenantId}::uuid,${scope.userId}::uuid,current_source.id,current_source.source_hash,${day}::date
        FROM (${fresh}) current_source JOIN public.email_message m
          ON m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid AND m.id=current_source.id
        WHERE current_source.id=${candidate.id}::uuid AND current_source.source_hash=${hash}
          AND ${emailIndexFolderMembership('m',settings.folders)}
          AND ${mailAdmitted(storedMailAdmission('m'))}
        ON CONFLICT DO NOTHING RETURNING email_message_id`.execute(trx)
      if(inserted.rows.length){approved++;remaining--}
    }
    if(approved)await sql`UPDATE public.email_index_release_day SET admitted=admitted+${approved}
      WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND release_day=${day}::date`.execute(trx)
    return {examined:candidates.length,approved,remaining,enabled:true,
      nextCursor:(candidates.length===500 || lastExamined?.id!==candidates[candidates.length-1]?.id)?lastExamined??null:null}
  })
}
