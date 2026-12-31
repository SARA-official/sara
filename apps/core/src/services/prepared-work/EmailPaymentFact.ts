import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { EmailPaymentFact } from './EmailAtomicUnitSemanticEnvelope'
import copy from './email-payment-copy.json'
import { mailboxProcessingAccountPredicate } from '../MailboxReadAccess'

const normalize = (value: string | null) => value?.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() || null

/** No model-issued key. Incomplete identities stay source-scoped rather than merging unknowns. */
export function emailPaymentKey(fact: EmailPaymentFact, messageId: string): string {
  const counterparty = normalize(fact.counterparty), reference = fact.reference?.trim() || null
  const identity = counterparty && reference ? ['reference', counterparty, reference]
    : counterparty && fact.amount_minor !== null && fact.currency && fact.due_at
      ? ['amount_due', counterparty, fact.amount_minor, fact.currency, fact.due_at]
      : ['unresolved_source', messageId]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

export function emailPaymentText(fact: EmailPaymentFact, language: string | null) {
  const locale = language?.toLowerCase().startsWith('de') ? 'de' : 'en'
  const text = copy[locale]
  let money = text.unknown
  if (fact.amount_minor !== null) {
    if (fact.currency) {
      const formatter = new Intl.NumberFormat(locale, { style: 'currency', currency: fact.currency })
      const precision = formatter.resolvedOptions().maximumFractionDigits
      if (precision === undefined) throw new Error('EMAIL_PAYMENT_CURRENCY_SCALE_UNAVAILABLE')
      const minor = BigInt(Math.abs(fact.amount_minor)), scale = 10n ** BigInt(precision)
      const integer = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(minor / scale)
      money = formatter.formatToParts(fact.amount_minor < 0 ? -0 : 0).map(part =>
        part.type === 'integer' ? integer : part.type === 'fraction'
          ? String(minor % scale).padStart(precision, '0') : part.value).join('')
    } else money = `${fact.amount_minor} ${text.minorUnits} (${text.unknown})`
  }
  const due = fact.due_at ? new Intl.DateTimeFormat(locale, { timeZone: 'UTC', dateStyle: 'medium' })
    .format(new Date(`${fact.due_at}T00:00:00Z`)) : text.unknown
  const title = fact.kind === 'none' ? text.invoice : text[fact.kind]
  return { title, sourceLabel: text.source,
    message: `${title}. ${text.counterparty}: ${fact.counterparty ?? text.unknown}. ${text.amount}: ${money}. ${text.due}: ${due}. ${text.reference}: ${fact.reference ?? text.unknown}.` }
}

export interface EmailPaymentResultIdentity {
  payment_key: string
  id: string
  created_at: Date | string
  state: 'neu' | 'eingeordnet' | 'angezeigt' | 'an_A_uebergeben' | 'erledigt'
}

/** Existing authorized source only. This lookup does not grant access to a mail or a result. */
export async function readEmailPaymentResult(db: Kysely<Database>, scope: {
  tenantId: string; userId: string; emailMessageId: string
}): Promise<EmailPaymentResultIdentity | null> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(scope.emailMessageId)) return null
  return (await sql<EmailPaymentResultIdentity>`
    SELECT fact.payment_key,result.id,result.created_at,result.state
    FROM public.email_payment_fact fact
    JOIN public.email_message message ON message.tenant_id=fact.tenant_id AND message.id=fact.email_message_id
      AND message.user_id=fact.user_id AND message.deleted_at IS NULL
    JOIN public.object_ref object ON object.tenant_id=message.tenant_id AND object.object_type='email_message'
      AND object.object_id=message.id AND object.source_hash=fact.source_hash
      AND NOT object.no_ai_usage AND object.deleted_at IS NULL
    JOIN public.integration_account account ON account.tenant_id=message.tenant_id AND account.id=message.source_account_id
      AND account.user_id=message.user_id AND ${mailboxProcessingAccountPredicate('account', sql<string>`message.user_id`, false)}
    JOIN public.b_result result ON result.tenant_id=fact.tenant_id AND result.user_id=fact.user_id AND result.id=fact.result_id
      AND result.producer_kind='mail_processing' AND result.source_ref='sara.info:payment:'||fact.payment_key
    WHERE fact.tenant_id=${scope.tenantId}::uuid AND fact.user_id=${scope.userId}::uuid
      AND fact.email_message_id=${scope.emailMessageId}::uuid AND fact.kind<>'none'
      AND NOT EXISTS (SELECT 1 FROM public.object_ref thread_policy
        WHERE thread_policy.tenant_id=message.tenant_id AND thread_policy.object_type='email_thread'
          AND thread_policy.object_id=message.thread_id AND (thread_policy.no_ai_usage OR thread_policy.deleted_at IS NOT NULL))
  `.execute(db)).rows[0] ?? null
}
