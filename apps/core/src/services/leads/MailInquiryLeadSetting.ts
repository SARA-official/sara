import { sql, type Kysely } from 'kysely'
import { TenantSettingsService } from '../TenantSettingsService'
export const MAIL_INQUIRY_LEADS_SETTING = 'leads.from_mail_inquiries'
/** Explicit opt-in only; a missing or malformed value never activates business writes. */
export function mailInquiryLeadsEnabled(value: unknown): boolean {
  return value === true || Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as {enabled?:unknown}).enabled === true)
}
export async function readMailInquiryLeadSetting(db: Kysely<any>, tenantId: string) {
  return mailInquiryLeadsEnabled(await new TenantSettingsService(db).getSetting(tenantId, MAIL_INQUIRY_LEADS_SETTING))
}
/** Caller holds this transaction through the final write: a completed OFF wins over later creates. */
export async function admitMailInquiryLeadCreation(db: Kysely<any>, tenantId: string) {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`tenant-setting:${tenantId}:${MAIL_INQUIRY_LEADS_SETTING}`},0))`.execute(db)
  return readMailInquiryLeadSetting(db, tenantId)
}
