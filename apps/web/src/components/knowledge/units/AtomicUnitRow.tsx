'use client'

import type { ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import type { MemoryUnit } from '@/lib/api/memory-inspection'
import { Badge, TableCell, TableRow } from '@/design-system'

import {
  formatCompactValue,
  formatMemoryValue,
  formatUtcMinute,
} from '@/components/settings/memory/memory-shared'
import {
  confirmationStateLabel,
  locatorTypeLabel,
  objectTypeCitationLabel,
  sourceRoleLabel,
  supportStateLabel,
  trustTierLabel,
} from '@/lib/knowledge/citation-labels'
import { Disclosure } from '../Disclosure'
import styles from '../knowledge.module.css'

/**
 * One Atomic Unit, safe to show anyone who may read the object.
 *
 * Safe means: label, type, the stored value, when it was observed, how well it is supported, and
 * where it came from -- and nothing from the prompt or provider side of the runtime. Extracted from
 * the Settings memory panel so `/operations/knowledge` mounts the same component rather than a
 * second, quietly diverging copy of it.
 */

export interface AtomicUnitCitation {
  object_type: string
  object_id: string
  role?: string
  locator_type?: string
  trust_tier?: string
  observed_at: string
}

/** A citation names what it points at, in words, before it shows any identifier. */
export function UnitCitation({ citation }: { citation: AtomicUnitCitation }) {
  const locale = useLocale()
  const qualifier = citation.role
    ? sourceRoleLabel(citation.role, locale)
    : citation.locator_type
      ? locatorTypeLabel(citation.locator_type, locale)
      : null
  return (
    <span data-testid="atomic-unit-citation">
      <span>{objectTypeCitationLabel(citation.object_type, locale)}</span>
      {qualifier ? <span className="text-sara-color-text-muted"> · {qualifier}</span> : null}
      {citation.trust_tier ? (
        <span className="text-sara-color-text-muted">
          {' '}
          · {trustTierLabel(citation.trust_tier, locale)}
        </span>
      ) : null}
    </span>
  )
}

/**
 * `action` is an optional trailing cell. `/operations/knowledge` puts the "how is this indexed"
 * toggle there; the Settings memory panel passes nothing and keeps its six columns, so the two
 * surfaces stay one component instead of diverging into two.
 */
export function AtomicUnitRow({
  unit,
  action,
  responsive = false,
}: {
  unit: MemoryUnit
  action?: ReactNode
  responsive?: boolean
}) {
  const locale = useLocale()
  const t = useTranslations('settings.memoryInspection')
  const workingValue =
    unit.label_key === 'sara.working_note' &&
    unit.value &&
    typeof unit.value === 'object' &&
    'fields' in unit.value
      ? (unit.value.fields as { note?: string; reason?: string })
      : null
  const readableValue = workingValue
    ? { note: workingValue.note, reason: workingValue.reason }
    : unit.value
  const evidence = unit.evidence[0] ?? unit.sources[0] ?? null
  const citationCount = unit.evidence.length + unit.sources.length
  const cell = responsive ? 'block min-w-0 md:table-cell' : ''
  const label = (key: string) =>
    responsive ? (
      <span className={`${styles.meta} mb-1 block text-sara-color-text-muted md:hidden`}>
        {t(key)}
      </span>
    ) : null
  const kind =
    unit.kind ?? (unit.label_key === 'sara.working_note' ? 'working_method' : unit.unit_type)
  const type = t.has(`unitTypes.${kind}`) ? t(`unitTypes.${kind}`) : t('unitTypeUnknown')
  const labelKey = `unitLabels.${unit.label_key.split('.').join('_')}`
  const unitLabel = t.has(labelKey) ? t(labelKey) : type
  const originKey = `unitOrigins.${unit.origin_kind}`
  const origin = t.has(originKey) ? t(originKey) : t('unitOriginUnknown')
  const statement =
    unit.qualifiers &&
    typeof unit.qualifiers === 'object' &&
    'schema_id' in unit.qualifiers &&
    unit.qualifiers.schema_id === 'statement.v1'
      ? (unit.qualifiers as {
          fields?: {
            concept?: string
            subject_candidates?: { name: string }[]
            subject_unresolved?: { name?: string; candidate_count?: number }
          }
        })
      : null
  return (
    <TableRow
      className={responsive ? 'grid grid-cols-2 p-2 md:table-row md:p-0' : undefined}
      data-testid="memory-unit-row"
      data-excluded={unit.excluded_from_wiki || undefined}
    >
      <TableCell className={`${cell} align-top`}>
        {label('label')}
        <span className={`${styles.text} break-words`} data-label-key={unit.label_key}>
          {unitLabel}
        </span>
        <div className="mt-1 flex flex-wrap gap-1">
          {unit.excluded_from_wiki ? (
            <Badge size="xs" icon={false} data-testid="memory-unit-excluded">
              {t('excludedFromWiki')}
            </Badge>
          ) : null}
          {unit.contested ? (
            <Badge size="xs" tone="danger">
              {t('contested')}
            </Badge>
          ) : null}
        </div>
      </TableCell>
      <TableCell className={`${cell} ${styles.meta} align-top`}>
        {label('type')}
        {type}
      </TableCell>
      <TableCell className={`${cell} col-span-2 max-w-full align-top`}>
        {label('value')}
        <Disclosure
          label={
            <span className={`${styles.text} text-sara-color-text-primary [overflow-wrap:anywhere]`}>
              {formatCompactValue(unit.value)}
            </span>
          }
        >
          <div className={`${styles.text} space-y-2 text-sara-color-text-secondary`}>
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              {formatMemoryValue(readableValue)}
            </p>
            {statement?.fields?.concept ? (
              <p>
                {t('concept')}: {statement.fields.concept}
              </p>
            ) : null}
            {statement?.fields?.subject_unresolved && unit.subject_assignment ? (
              <p>
                {t('subjectAssigned', {
                  date: formatUtcMinute(unit.subject_assignment.at),
                  reason: t(
                    unit.subject_assignment.origin === 'merge'
                      ? 'subjectAssignedMerge'
                      : 'subjectAssignedCreate'
                  ),
                })}
              </p>
            ) : statement?.fields?.subject_unresolved ? (
              <p>
                {t('subjectUnresolved')}:{' '}
                {statement.fields.subject_candidates?.length
                  ? t('subjectProbably', {
                      names: statement.fields.subject_candidates
                        .map((candidate) => candidate.name)
                        .join(', '),
                    })
                  : statement.fields.subject_unresolved.name}
                {(statement.fields.subject_unresolved.candidate_count ?? 0) > 1
                  ? ` · ${t('subjectCandidates', { count: statement.fields.subject_unresolved.candidate_count! })}`
                  : ''}
              </p>
            ) : null}
            {!statement && unit.qualifiers && Object.keys(unit.qualifiers as object).length > 0 ? (
              <p
                className={`${styles.meta} whitespace-pre-wrap break-words [overflow-wrap:anywhere]`}
              >
                {t('qualifiers')}: {formatMemoryValue(unit.qualifiers)}
              </p>
            ) : null}
          </div>
        </Disclosure>
      </TableCell>
      <TableCell className={`${cell} ${styles.meta} align-top`}>
        {label('observed')}
        {formatUtcMinute(unit.observed_at)}
      </TableCell>
      <TableCell className={`${cell} ${styles.meta} align-top`}>
        {label('state')}
        <div>{supportStateLabel(unit.support_state, locale)}</div>
        <div className="text-sara-color-text-muted">
          {confirmationStateLabel(unit.confirmation_state, locale)}
        </div>
      </TableCell>
      <TableCell className={`${cell} ${styles.meta} col-span-2 max-w-full align-top`}>
        {label('provenance')}
        <div>
          {t('source')}: {t(`sourceLabels.${unit.provenance?.source ?? 'unknown'}`)}
          {unit.provenance?.source === 'record' && unit.provenance.object_type
            ? ` · ${objectTypeCitationLabel(unit.provenance.object_type, locale)}`
            : ''}
        </div>
        <div>
          {t('form')}: {t(`formLabels.${unit.provenance?.form ?? 'unknown'}`)}
        </div>
        <div>
          {t('origin')}:{' '}
          {unit.provenance?.origin ? t(`originLabels.${unit.provenance.origin}`) : origin}
        </div>
        {evidence ? (
          <Disclosure
            label={
              <>
                <UnitCitation citation={evidence} />
                {citationCount > 1 ? (
                  <span
                    className="text-sara-color-text-muted"
                    data-testid="atomic-unit-citation-more"
                  >
                    {' '}
                    {t('moreCitations', { count: citationCount - 1 })}
                  </span>
                ) : null}
              </>
            }
          >
            <ul className="space-y-1">
              {[...unit.evidence, ...unit.sources].map((citation, index) => (
                <li key={index}>
                  <UnitCitation citation={citation} />
                </li>
              ))}
            </ul>
          </Disclosure>
        ) : (
          <div className="mt-1 text-sara-color-text-muted" data-testid="atomic-unit-no-citation">
            {t('noSource')}
          </div>
        )}
      </TableCell>
      {action ? (
        <TableCell className={`${cell} ${styles.meta} col-span-2 align-top`}>
          {label('actions')}
          {action}
        </TableCell>
      ) : null}
    </TableRow>
  )
}
