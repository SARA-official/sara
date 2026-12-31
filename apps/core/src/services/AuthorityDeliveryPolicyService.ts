import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { mutateEmailGateSettings } from './EmailGateSettingsMutationService'
import type { EmailMessageAssessmentResult } from './prepared-work/EmailAtomicUnitSemanticEnvelope'

export const AUTHORITY_DELIVERY_SETTINGS_KEY = 'email_assessment.authority_delivery'
export const authorityDeliverySendersSchema = z.array(z.string().trim().toLowerCase().email())

const configuredDefaultSenders = authorityDeliverySendersSchema.safeParse([
  process.env.SARA_AUTHORITY_DELIVERY_DEFAULT_ADDRESS,
])
export const AUTHORITY_DELIVERY_DEFAULT_SENDERS = configuredDefaultSenders.success
  ? configuredDefaultSenders.data
  : []
if (!configuredDefaultSenders.success) console.warn('AUTHORITY_DEFAULT_SENDER_UNCONFIGURED')

export interface AuthorityDeliverySettings { senders: string[] }

export function normalizeAuthorityDeliverySettings(value: unknown): AuthorityDeliverySettings {
  const parsed = z.object({ senders: authorityDeliverySendersSchema }).safeParse(value)
  return { senders: [...new Set(parsed.success ? parsed.data.senders : AUTHORITY_DELIVERY_DEFAULT_SENDERS)] }
}
export function authorityDeliveryRevision(settings: AuthorityDeliverySettings): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex')
}
export function isAuthorityDeliverySender(sender: string | null | undefined, settings: AuthorityDeliverySettings): boolean {
  return !!sender && settings.senders.includes(sender.trim().toLowerCase())
}

/** The one saved list consumed by intake, intent, and the existing assessment writer. */
export class AuthorityDeliveryPolicyService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}
  async getSettings(owner: { tenantId: string; userId: string }) {
    const row = await this.db.selectFrom('user_settings').select('value')
      .where('tenant_id', '=', owner.tenantId).where('user_id', '=', owner.userId)
      .where('key', '=', AUTHORITY_DELIVERY_SETTINGS_KEY).executeTakeFirst()
    return normalizeAuthorityDeliverySettings(row?.value)
  }
  async getView(owner: { tenantId: string; userId: string }) {
    const settings = await this.getSettings(owner)
    return { ...settings, defaults: [...AUTHORITY_DELIVERY_DEFAULT_SENDERS], revision: authorityDeliveryRevision(settings) }
  }
  async update(owner: { tenantId: string; userId: string }, senders: string[], expectedRevision: string) {
    const settings = await mutateEmailGateSettings({ db: this.db, ...owner,
      settingsKey: AUTHORITY_DELIVERY_SETTINGS_KEY,
      settings: { senders: authorityDeliverySendersSchema.parse(senders) }, expectedRevision,
      normalizeSettings: normalizeAuthorityDeliverySettings, getEffectiveSettings: value => value,
      getConfigHash: authorityDeliveryRevision })
    return { ...settings, defaults: [...AUTHORITY_DELIVERY_DEFAULT_SENDERS], revision: authorityDeliveryRevision(settings) }
  }
}

/** Explicit Austrian delivery deadline, including 24:00 and summer/winter time. No inferred 70 days. */
export function authorityDeliveryDeadline(text: string): string | null {
  const matches = [...text.matchAll(/(?:Ende\s+der\s+Abholfrist|Abholfrist|Fristende)\s*(?:am|:)?\s*(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*(?:um)?\s*(\d{1,2})[.:](\d{2})(?:\s*Uhr)?)?/gi)]
  const dates: number[] = []
  for (const match of matches) {
    const [, day, month, year, hour, minute] = match
    const y = Number(year), m = Number(month), d = Number(day), h = hour === undefined ? 24 : Number(hour), min = Number(minute ?? 0)
    const validDay = new Date(Date.UTC(y, m - 1, d))
    if (m < 1 || m > 12 || d < 1 || validDay.getUTCMonth() !== m - 1 || h > 24 || min > 59 || (h === 24 && min !== 0)) continue
    const local = Date.UTC(y, m - 1, d, h, min)
    let utc = local
    for (let i = 0; i < 2; i++) {
      const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(utc))
      const p = Object.fromEntries(parts.map(part => [part.type, part.value]))
      const represented = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second))
      utc = local - (represented - utc)
    }
    dates.push(utc)
  }
  // Multiple current deadlines remain reachable in the source; the earliest is actionable first.
  return dates.length ? new Date(Math.min(...dates)).toISOString() : null
}

/** Deterministic first-stage rule of the existing mail assessment, never a second model call. */
export function assessAuthorityDelivery(input: {
  sender: string | null; settings: AuthorityDeliverySettings; text: string; language: string | null;
  assessment: EmailMessageAssessmentResult; now: Date
}): EmailMessageAssessmentResult {
  if (!isAuthorityDeliverySender(input.sender, input.settings)) return input.assessment
  const original = input.assessment.status === 'complete' ? input.assessment.value : null
  const dueAt = authorityDeliveryDeadline(input.text) ?? original?.due_at ?? null
  const open = dueAt !== null && new Date(dueAt).getTime() > input.now.getTime()
  const de = !input.language || input.language.toLowerCase().startsWith('de')
  const reason = de
    ? open ? 'Behördliche Zustellung mit offener Abholfrist.' : dueAt ? 'Behördliche Zustellung; die Abholfrist ist abgelaufen.' : 'Behördliche Verständigung; keine offene Frist belegt.'
    : open ? 'Official delivery with an open collection deadline.' : dueAt ? 'Official delivery; the collection deadline has expired.' : 'Official notice; no open deadline established.'
  return { status: 'complete', provider: input.assessment.provider, model: input.assessment.model,
    value: { important: true, urgent: open, reason, due_at: dueAt,
      needs_decision: original?.needs_decision ?? false, decision_question: original?.decision_question ?? null } }
}
