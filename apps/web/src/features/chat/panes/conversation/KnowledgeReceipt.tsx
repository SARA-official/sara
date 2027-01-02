'use client'

import { useLocale, useTranslations } from 'next-intl'
import type { ChatRunDetails, KnowledgeReceiptEntry } from '@/lib/api/chat-run-details'
import { objectTypeCitationLabel } from '@/lib/knowledge/citation-labels'
import styles from './KnowledgeReceipt.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** Receipts, not answer prose, are the only source of write counts. */
export function knowledgeReceiptSummary(details: ChatRunDetails | null | undefined) {
  const scratchpad = new Set<string>()
  const byKey = new Map<string, KnowledgeReceiptEntry>()
  const entries = [...(details?.tools.executed ?? []).flatMap(step => step.entries ?? []), ...(details?.memory_pass?.entries ?? [])]
  for (const entry of entries) {
    const saved = isSavedReceipt(entry)
    if (entry.kind === 'chat_note') {
      if (saved && entry.unit_id) scratchpad.add(entry.unit_id)
      continue
    }
    const key = entry.unit_id && !['rejected', 'unconfirmed'].includes(entry.action)
      ? `${entry.unit_id}:${saved ? 'saved' : entry.action === 'stored' ? 'history' : entry.action}`
      : JSON.stringify(entry)
    const previous = byKey.get(key)
    if (!previous) byKey.set(key, entry)
    else if ((!previous.fixed_rule && entry.fixed_rule) || (!previous.said_by && entry.said_by) ||
      (!previous.provenance?.source && entry.provenance?.source)) {
      byKey.set(key, { ...previous, fixed_rule: previous.fixed_rule ?? entry.fixed_rule,
        said_by: previous.said_by ?? entry.said_by,
        provenance: !previous.provenance?.source && entry.provenance?.source
          ? { ...entry.provenance, ...previous.provenance, source: entry.provenance.source }
          : previous.provenance })
    }
  }
  return { entries: [...byKey.values()], scratchpadCount: scratchpad.size }
}

export function knowledgeReceiptEntries(details: ChatRunDetails | null | undefined): KnowledgeReceiptEntry[] {
  return knowledgeReceiptSummary(details).entries
}

function valueText(value: unknown): string | null {
  if (value == null) return null
  if (typeof value === 'string') return value
  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (typeof record.text === 'string') return record.text
    if (record.type === 'string' && typeof record.value === 'string') return record.value
    if (record.fields && typeof record.fields === 'object') {
      const fields = record.fields as Record<string, unknown>
      for (const key of ['quote', 'note', 'preference', 'action', 'definition'])
        if (typeof fields[key] === 'string') return fields[key] as string
    }
  }
  return JSON.stringify(value) ?? null
}

function receiptDateFormatter(locale: string) {
  return { format: (value: Date) => formatDisplayStamp(locale, value, undefined, { style: STAMP.medium, plain: true }) }
}

function validityValues(from: string, until: string | null, format: ReturnType<typeof receiptDateFormatter>) {
  return {
    from: format.format(new Date(from)),
    endStyle: until === null ? 'withdrawal' : 'date',
    until: until === null ? '' : format.format(new Date(until)),
  }
}

export function fixedRuleLineValues(rule: NonNullable<KnowledgeReceiptEntry['fixed_rule']>, locale: string) {
  const dateOnly = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', dateStyle: 'medium' })
  const wording = rule.wording.replace(/(?<![\p{L}\d-])\d{4}-\d{2}-\d{2}(?![\p{L}\d-])/gu, iso => {
    const date = new Date(iso)
    return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso) ? dateOnly.format(date) : iso
  })
  return { number: rule.rule_number, wording,
    ...validityValues(rule.valid_from, rule.valid_until, receiptDateFormatter(locale)) }
}

function isSavedReceipt(entry: KnowledgeReceiptEntry) {
  return entry.action === 'updated' ? entry.activated !== false
    : (entry.action === 'stored' || entry.action === 'confirmed') && entry.activated === true
}

/** The sentences this turn saved after its answer. A numbered rule has its own line. */
export function savedAfterAnswer(details: ChatRunDetails | null | undefined): KnowledgeReceiptEntry[] {
  const entries = (details?.tools.executed ?? []).flatMap(step => step.after_answer ? step.entries ?? [] : [])
    .filter(entry => entry.unit_id && entry.wording && !entry.fixed_rule && isSavedReceipt(entry))
  return [...new Map(entries.map(entry => [entry.unit_id, entry])).values()]
}

export function savedKnowledgeReceiptCounts(entries: KnowledgeReceiptEntry[]) {
  const counts = { count: 0, owner: 0, sara: 0, other: 0, unknown: 0 }
  for (const entry of entries) {
    if (!entry.unit_id || !isSavedReceipt(entry)) continue
    const source = entry.said_by ?? entry.provenance?.source
    counts.count++
    if (source === 'owner' || source === 'sara') counts[source]++
    else if (source) counts.other++
    else counts.unknown++
  }
  return counts
}

type ReceiptTranslator = ((key: string, values?: Record<string, string | number>) => string) &
  { has: (key: string) => boolean }

const receiptReasons: Record<string, string> = {
  QUOTE_NOT_IN_OWNER_MESSAGE: 'quoteNotInMessage',
  QUOTE_NOT_IN_DELEGATE_MESSAGE: 'quoteNotInMessage',
  QUOTE_NOT_IN_SOURCE: 'quoteNotInSource',
  CHAT_ATOMIC_UNIT_SOURCE_QUOTE_MISMATCH: 'quoteNotInSource',
  SOURCE_NOT_A_STATEMENT: 'notStatement', KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED: 'unverified', KNOWLEDGE_RECEIPT_DETAIL_UNAVAILABLE: 'detailUnavailable', KNOWLEDGE_WRITE_NOT_ACCEPTED: 'notAccepted', CHAT_EXPLICIT_STATEMENT_QUOTE_STATEMENT_FROM_SOURCE_MESSAGE_REQUIRED: 'sourceStatementRequired',
  AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING: 'providerNotConnected',
  FIXED_RULE_NOT_CONFIRMED: 'fixedRuleNotConfirmed', FIXED_RULE_NOT_ACTIVE_VERBATIM: 'fixedRuleNotActive',
  FIXED_RULE_TARGET_STALE: 'fixedRuleTargetStale', OWNER_RETRACTION_KEPT: 'ownerRetractionKept' }

/** One reason text for the answer footer and the disclosure list, so both never disagree. */
export function receiptFailureReason(entry: KnowledgeReceiptEntry, t: ReceiptTranslator, all: ReceiptTranslator): string {
  if (entry.error_code === 'KNOWLEDGE_QUEUE_INTERRUPTED' && entry.missing_count)
    return t('reason.interrupted', { count: entry.missing_count })
  const reason = (entry.error_code && receiptReasons[entry.error_code]) || (entry.message && receiptReasons[entry.message])
  if (reason) return t(`reason.${reason}`)
  const errorKey = `errors.${entry.error_code}`
  if (entry.error_code && all.has(errorKey)) return all(errorKey)
  const action = entry.action === 'stored' && entry.activated !== true
    ? entry.activated === false ? 'historical' : 'unconfirmed' : entry.action
  if (action === 'historical') return t('reason.historical')
  // Diagnostic identifier formats are not human explanations; ordinary recorded text stays.
  const machineOnly = entry.message && /^(?:[A-Z0-9_.:-]+|[A-Za-z0-9]+(?:[_.:-][A-Za-z0-9]+)+|[A-Z]?[a-z]+(?:[A-Z][a-z0-9]+)+)$/.test(entry.message.trim())
  if (entry.message && !machineOnly) return entry.message
  if (entry.error_code === 'POLICY_DENIED') return t('reason.policyDenied')
  if (entry.error_code === 'SCHEMA_VALIDATION_FAILED') return t('reason.invalidInput')
  return t(action === 'unconfirmed' ? 'reason.unverified' : 'reason.unavailable')
}

export function KnowledgeReceiptDetails({ entries, failure, saving }: {
  entries: KnowledgeReceiptEntry[]; failure?: string | null; saving?: boolean
}) {
  const t = useTranslations('chat.knowledgeReceipt')
  const locale = useLocale()
  const all = useTranslations()
  const dateFormat = receiptDateFormatter(locale)
  if (!entries.length && !failure && !saving) return null
  const kinds: Record<string, string> = { fact: 'fact', observation: 'fact', rule: 'rule', constraint: 'rule', preference: 'preference', working_note: 'note', working_method: 'note' }
  const hasSavedEntries = entries.some(entry => entry.unit_id && isSavedReceipt(entry))
  return <section data-knowledge-receipt-details="" className={styles.details}>
    <h4>{t('details')}</h4>
    {saving ? <p>{t('saving')}</p> : null}
    {failure ? <p>{t(hasSavedEntries ? 'passFailedWithSavedEntries' : 'passFailed', { reason: t.has(`passReasons.${failure}`) ? t(`passReasons.${failure}`) : t('reason.unavailable') })}</p> : null}
    <ul>{entries.map((entry, index) => {
      const source = entry.provenance?.source ?? entry.said_by ?? 'unknown'
      const action = entry.action === 'stored' && entry.activated !== true
        ? entry.activated === false ? 'historical' : 'unconfirmed' : entry.action
      return <li key={`${entry.action}:${entry.unit_id ?? ''}:${index}`} data-knowledge-action={entry.action}
        data-knowledge-unit-id={entry.unit_id ?? undefined} data-source-message-id={entry.source.source_message_id ?? undefined}>
        <strong>{t(`action.${action}`)}</strong>{' · '}
        <span>{t(`kind.${kinds[entry.kind ?? ''] ?? 'knowledge'}`)}</span>
        {entry.action === 'withdrawn' && entry.withdrawn_at && entry.purge_at ? <>
          <p>{t('withdrawnValueInTrash')}</p>
          <p>{t(entry.withdrawn_by_viewer ? 'withdrawnBySelf' : 'withdrawnByOther', {
            date: dateFormat.format(new Date(entry.withdrawn_at)),
            until: dateFormat.format(new Date(entry.purge_at)),
          })}</p>
        </> : entry.fixed_rule
          ? <p data-fixed-rule-info="">{t('fixedRuleLine', fixedRuleLineValues(entry.fixed_rule, locale))}</p>
          : <p>{entry.wording ?? valueText(entry.value) ?? entry.source.source_quote ?? t('valueUnavailable')}</p>}
        {entry.source.source_quote ? <blockquote>{entry.source.source_quote}</blockquote> : null}
        <p>{t('source')}: {t(`sourceLabels.${source}`)}{entry.provenance?.source === 'record' && entry.provenance.object_type
          ? ` · ${objectTypeCitationLabel(entry.provenance.object_type, locale)}` : ''}</p>
        {!entry.fixed_rule && entry.valid_from && entry.valid_until !== undefined
          ? <p>{t('validity', validityValues(entry.valid_from, entry.valid_until, dateFormat))}</p> : null}
        {entry.saved_at ? <p>{t('savedAt', { date: dateFormat.format(new Date(entry.saved_at)) })}</p> : null}
        <p>{t('form')}: {t(`formLabels.${entry.provenance?.form ?? 'unknown'}`)}</p>
        <p>{t('origin')}: {entry.derivation && t.has(`derivations.${entry.derivation}`)
          ? t(`derivations.${entry.derivation}`) : t(`originLabels.${entry.provenance?.origin ?? 'unknown'}`)}</p>
        {entry.limitations?.some(l=>l.startsWith('POSSIBLE_DUPLICATE:')) ? <p>{t('possibleDuplicate')}</p> : null}
        {entry.limitations?.some(l=>l.startsWith('CHAT_RULE_SCOPE_REINTERPRETATION_V1:')) ? <p>{t('scopeReinterpreted')}</p> : null}
        {entry.scope ? <p>{t('scope')}: {t(`scopes.${entry.scope}`)}</p> : null}
        {entry.subject?.label ? <p>{t('subject')}: {entry.subject.label}</p> : null}
        {entry.relation && entry.relation !== 'new' ? <p>{t('relation')}: {t(`relations.${entry.relation}`)}</p> : null}
        {entry.sources?.slice(1).map((source, i) => source.quote ? <blockquote key={i}>{source.quote}</blockquote> : null)}
        {entry.subject_unresolved ? <p>{t('subjectUnresolved')}: {entry.subject_unresolved.name}{(entry.subject_unresolved.candidate_count ?? 0) > 1 ? ` · ${t('subjectCandidates', { count: entry.subject_unresolved.candidate_count! })}` : ''}</p> : null}
        {entry.error_code || entry.message || action === 'rejected' || action === 'unconfirmed'
          ? <p>{receiptFailureReason(entry, t, all)}</p> : null}
      </li>
    })}</ul>
  </section>
}
