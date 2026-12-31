/**
 * Human labels for the machine codes a wiki page carries.
 *
 * The page reports why something is not on it as a machine token — `unit_budget_exceeded`,
 * `HISTORICAL_READ_DISABLED:decision_missing` — and the panel used to interpolate that token
 * straight into "{count} left out: {reason}" and "Limits: {value}", in German too. The disclosure
 * existed and was unreadable, which is the same defect as no disclosure at the only step that
 * matters.
 *
 * Two rules decide every branch below, and they pull in opposite directions on purpose:
 *
 * 1. Owner rule #1 — never hide the reason. So a code with no label is NOT swallowed: it renders
 *    as a generic sentence that carries the raw token inside it, and the caller keeps the raw
 *    value on the element (`title`, `data-*`) so it can still be quoted in a bug report.
 * 2. A label is prose, not an escape hatch. Every code the contracts enumerate must have one in
 *    both catalogue languages, and `wiki-code-labels.test.ts` fails when one does not — which is
 *    what makes "add a reason in core" and "give it a label" one change rather than two.
 *
 * Pure functions over an injected translator, like `components/settings/semantic-memory/messages`:
 * the mapping is then testable without a provider tree, and the rendered-output tests still assert
 * the DOM rather than these return values.
 */

import type {
  WikiOmissionReason,
  WikiPageLimitationCode,
  WikiVirtualAbsenceReason,
  WikiVirtualSource,
} from '@sara/contracts'

/** The subset of the next-intl translator these helpers use. */
export interface WikiCodeTranslator {
  (key: string, values?: Record<string, string | number>): string
  has(key: string): boolean
}

/**
 * What a machine code looks like. Anything else is prose and is left alone.
 *
 * `limitations` is not a pure code channel: `ObjectWikiProjectionService` puts whole English
 * sentences in it ("Atomic Units are disabled because the governed decision store is
 * unavailable."), and running those through a code map would either lose them or wrap a finished
 * sentence in "no label for this code yet".
 */
const CODE_SHAPE = /^[A-Za-z][A-Za-z0-9_]*$/u

function labelled(t: WikiCodeTranslator, key: string): string | null {
  return t.has(key) ? t(key) : null
}

/** The generic sentence for a code this build has no label for. It CARRIES the raw token. */
function unlabelled(t: WikiCodeTranslator, code: string): string {
  return t('wiki.code.unknown', { code })
}

/**
 * The label for an omission reason (`WikiOmission.reason`), or the generic sentence naming it.
 *
 * The parameter is `string`, not `WikiOmissionReason`: a page persisted by an older build can
 * carry a reason this build has never heard of, and narrowing the type here would only move the
 * problem to a cast.
 */
export function wikiOmissionReasonLabel(t: WikiCodeTranslator, reason: string): string {
  if (!CODE_SHAPE.test(reason)) return reason
  return labelled(t, `wiki.reason.${reason}`) ?? unlabelled(t, reason)
}

/**
 * The label for one entry of `page.limitations`.
 *
 * Three shapes arrive here and all three have to survive: a plain code, a compound
 * `<HEAD>:<detail>` (the rollout state behind a denied historical read, the validator's free text
 * behind a rejected generation), and a finished English sentence. The compound is split on the
 * FIRST colon only — `GENERATION_REJECTED:$.summary: Required` has a colon in its detail — and
 * both halves are labelled independently, so a known head with an unknown detail still reads as a
 * sentence with the raw detail attached rather than as one unlabelled blob.
 */
export function wikiLimitationLabel(t: WikiCodeTranslator, limitation: string): string {
  const separator = limitation.indexOf(':')
  const head = separator === -1 ? limitation : limitation.slice(0, separator)
  const detail = separator === -1 ? null : limitation.slice(separator + 1).trim()
  if (!CODE_SHAPE.test(head)) return limitation

  const headLabel = labelled(t, `wiki.limitation.${head}`)
  if (detail === null || detail.length === 0) return headLabel ?? unlabelled(t, limitation)
  // An unknown HEAD makes the whole compound unreadable, so the generic sentence carries the whole
  // raw token rather than half of it.
  if (headLabel === null) return unlabelled(t, limitation)

  const detailLabel = CODE_SHAPE.test(detail)
    ? (labelled(t, `wiki.limitationDetail.${detail}`) ?? detail)
    : detail
  return t('wiki.code.compound', { head: headLabel, detail: detailLabel })
}

/** Generation state uses the same prose/compound/unknown-code disclosure contract. */
export function wikiGenerationReasonLabel(t: WikiCodeTranslator, reason: string): string {
  const separator = reason.indexOf(':')
  const head = separator < 0 ? reason : reason.slice(0, separator)
  if (!CODE_SHAPE.test(head)) return reason
  const label =
    labelled(t, `wiki.generationReason.${head}`) ?? labelled(t, `wiki.limitation.${head}`)
  if (!label) return unlabelled(t, reason)
  const detail = separator < 0 ? '' : reason.slice(separator + 1).trim()
  if (!detail) return label
  return t('wiki.code.compound', {
    head: label,
    detail: labelled(t, `wiki.limitationDetail.${detail}`) ?? detail,
  })
}

/** The key an omission reason is labelled under. Exported for the parity test, not for rendering. */
export function wikiOmissionReasonKey(reason: WikiOmissionReason): string {
  return `wiki.reason.${reason}`
}

/** The key a limitation code is labelled under. Exported for the parity test. */
export function wikiLimitationKey(code: WikiPageLimitationCode): string {
  return `wiki.limitation.${code}`
}

/**
 * The disclosure sentence for one virtual source (`coverage.virtual_sources`, AU6.initiative-wiki).
 *
 * An initiative page is computed from the canonical `initiative` record rather than from stored
 * units, and the page says so: how many facts were read from which record, which spec fields the
 * record did not carry (grouped by why), or — when the read failed — that it failed and why. The
 * provider key and the raw reason stay on the element's data attributes, not in the prose.
 */
export function wikiVirtualSourceLabel(t: WikiCodeTranslator, source: WikiVirtualSource): string {
  const sourceLabel =
    labelled(t, `wiki.virtualSource.source.${source.object_type}`) ?? source.object_type
  if (source.status !== 'read') {
    const reason = source.reason ?? ''
    const reasonLabel =
      (CODE_SHAPE.test(reason) ? labelled(t, `wiki.virtualSource.reason.${reason}`) : null) ??
      (reason.length > 0 ? unlabelled(t, reason) : unlabelled(t, 'unavailable'))
    return t('wiki.virtualSource.unavailable', { source: sourceLabel, reason: reasonLabel })
  }
  const parts = [t('wiki.virtualSource.read', { count: source.unit_count, source: sourceLabel })]
  const byReason = new Map<string, string[]>()
  for (const entry of source.absent) {
    const field = labelled(t, `wiki.virtualSource.field.${entry.field}`) ?? entry.field
    byReason.set(entry.reason, [...(byReason.get(entry.reason) ?? []), field])
  }
  for (const [reason, fields] of byReason) {
    const key = `wiki.virtualSource.absent.${reason}`
    parts.push(
      t.has(key)
        ? t(key, { fields: fields.join(', ') })
        : unlabelled(t, `${reason}: ${fields.join(', ')}`)
    )
  }
  return parts.join(' · ')
}

/** The key a virtual-absence reason is labelled under. Exported for the parity test. */
export function wikiVirtualAbsenceKey(reason: WikiVirtualAbsenceReason): string {
  return `wiki.virtualSource.absent.${reason}`
}
