'use client'

import { useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import type { WikiChangeReport, WikiItem, WikiSourceCitation } from '@sara/contracts'
import { Button, Field, Textarea } from '@/design-system'
import { wikiLimitationLabel } from '@/lib/knowledge/wiki-code-labels'
import styles from '../detail.module.css'
import local from './dossier.module.css'
import { parsedTime, statementTone } from './dossier-model'
import { TextAction } from '../DetailBlocks'

export interface ItemActionInput {
  itemKey: string
  action: 'confirm' | 'correct' | 'withdraw'
  unitId: string
  unitHead: { head_key_hash: string; head_version: number }
  correctionText?: string
}

export interface ItemActionState {
  phase: 'idle' | 'in_flight' | 'applied' | 'conflict' | 'failed'
  message?: string | null
  report?: WikiChangeReport | null
}

const CORRECTION_MAX_LENGTH = 4000

/** Shared by statements and the read-only summary; always peeks through an admitted home item. */
export function DossierSourceChip({
  source,
  ordinal,
  onPeek,
}: {
  source: WikiSourceCitation
  ordinal?: number
  onPeek: () => void
}) {
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  return (
    <Button
      variant="neutral"
      size="3xs"
      shape="pill"
      title={source.label}
      aria-label={
        ordinal !== undefined
          ? t3('sourceChip', { n: ordinal, label: source.label })
          : t3('sourceChipUnnumbered', { label: source.label })
      }
      onClick={onPeek}
    >
      {ordinal !== undefined ? `#${ordinal}` : '#'}
    </Button>
  )
}

/** "Observed 5 Sept 2026", "Valid until …": the item's own time, never an invented relative one. */
function ItemTime({ item }: { item: WikiItem }) {
  const wiki = useTranslations('knowledge')
  const format = useFormatter()
  const day = (value: Date) => format.dateTime(value, { dateStyle: 'medium' })
  const from = parsedTime(item.valid_from)
  const until = parsedTime(item.valid_until)
  const observed = parsedTime(item.observed_at)
  if (from || until) {
    return (
      <span>
        {from ? (
          <time dateTime={item.valid_from ?? undefined} title={item.valid_from ?? undefined}>
            {wiki('wiki.item.validFrom', { value: day(from) })}
          </time>
        ) : null}
        {from && until ? ' · ' : null}
        {until ? (
          <time dateTime={item.valid_until ?? undefined} title={item.valid_until ?? undefined}>
            {wiki('wiki.item.validUntil', { value: day(until) })}
          </time>
        ) : null}
      </span>
    )
  }
  if (observed)
    return (
      <time dateTime={item.observed_at ?? undefined} title={item.observed_at ?? undefined}>
        {wiki('wiki.item.observedAt', { value: day(observed) })}
      </time>
    )
  return <span>{wiki('wiki.item.noTime')}</span>
}

/**
 * One statement: state dot and its written label, the text in SARA's voice, a meta line (state,
 * kind, time, numbered sources) and — where Core allows it — confirm / correct / withdraw.
 */
export function DossierStatement({
  item,
  ordinalBySource,
  onPeek,
  actionsAvailable = false,
  state,
  onAction,
  onReload,
  peekItem,
  view = false,
}: {
  item: WikiItem
  ordinalBySource: Map<string, number>
  onPeek: (source: WikiSourceCitation, item: WikiItem | null) => void
  /** Page-level: Core enables actions, a projection exists and the page is not behind. */
  actionsAvailable?: boolean
  state?: ItemActionState
  onAction?: (input: ItemActionInput) => void
  onReload?: () => void
  /** The home item a view copy (`recent_changes`) peeks through; `null` when none owns its units. */
  peekItem?: WikiItem | null
  view?: boolean
}) {
  const t = useTranslations('crm.contactsV2.dossier')
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const wiki = useTranslations('knowledge')
  const [editing, setEditing] = useState(false)
  const [withdrawing, setWithdrawing] = useState(false)
  const [technical, setTechnical] = useState(false)
  const [correction, setCorrection] = useState('')
  const tone = statementTone(item)
  const target = item.unit_heads[0]
  const busy = state?.phase === 'in_flight' || state?.phase === 'applied'
  const showActions = !view && actionsAvailable && Boolean(onAction)

  function act(action: ItemActionInput['action'], correctionText?: string) {
    if (!target || !onAction) return
    onAction({
      itemKey: item.item_key,
      action,
      unitId: target.unit_id,
      unitHead: { head_key_hash: target.head_key_hash, head_version: target.head_version },
      correctionText,
    })
    setEditing(false)
    setWithdrawing(false)
  }

  const stateLabel = [
    wiki(`wiki.item.support.${item.support_state}`),
    wiki(`wiki.item.confirmation.${item.confirmation_state}`),
    ...(item.contested ? [wiki('wiki.item.contested')] : []),
  ].join(' · ')
  const multiUnit = item.unit_ids.length > 1

  return (
    <li
      className={local.statement}
      data-testid={view ? 'dossier-view-item' : 'dossier-item'}
      data-item-key={item.item_key}
      data-tone={tone}
      data-support={item.support_state}
      data-confirmation={item.confirmation_state}
    >
      <span
        className={styles.dot}
        data-dot
        data-tone={tone === 'default' ? undefined : tone}
        aria-hidden
      />
      <div className={local.statementBody}>
        <p className={local.statementText}>{item.statement}</p>
        {item.statement_truncated ? <p className={local.note}>{t('statementTruncated')}</p> : null}
        <div className={local.meta}>
          <span className={local.stateLabel}>{stateLabel}</span>
          <span>{t3(`type.${item.section}`)}</span>
          {item.rendering === 'deterministic' ? (
            <span title={t3('asRecordedHint')}>{wiki('wiki.item.verbatim')}</span>
          ) : null}
          <ItemTime item={item} />
          {item.sources.length ? (
            item.sources.map((source) => (
              <DossierSourceChip
                key={source.source_ref}
                source={source}
                ordinal={ordinalBySource.get(source.source_ref)}
                onPeek={() => onPeek(source, view ? (peekItem ?? null) : item)}
              />
            ))
          ) : (
            <span>{t('sourceUnknown')}</span>
          )}
          <span className={local.reveal} data-open={technical || undefined}>
            <TextAction aria-expanded={technical} onClick={() => setTechnical((value) => !value)}>
              {wiki('wiki.item.technical.toggle')}
            </TextAction>
          </span>
        </div>
        {item.limitations.length ? (
          <p className={local.note}>
            {wiki('wiki.item.limitations', {
              value: item.limitations.map((code) => wikiLimitationLabel(wiki, code)).join('; '),
            })}
            {item.limitations_truncated ? ` · ${wiki('wiki.completeness.itemLimitations')}` : null}
          </p>
        ) : item.limitations_truncated ? (
          <p className={local.note}>{wiki('wiki.completeness.itemLimitations')}</p>
        ) : null}
        {view && peekItem === null ? <p className={local.note}>{t3('viewWithoutHome')}</p> : null}
        {technical ? (
          <div className={local.technical}>
            <p>
              {wiki('wiki.item.technical.itemKey')}: {item.item_key}
            </p>
            <p>
              {wiki('wiki.item.technical.rendering')}: {item.rendering}
            </p>
            <p>
              {wiki('wiki.item.technical.unitIds')}: {item.unit_ids.join(', ') || '—'}
            </p>
            <p>
              {wiki('wiki.item.technical.headVersions')}:{' '}
              {item.unit_heads.length
                ? item.unit_heads.map((head) => `${head.unit_id} v${head.head_version}`).join(', ')
                : '—'}
            </p>
            {item.original_statements?.map((original, index) => (
              <p key={`${original.unit_id}-${index}`}>
                {wiki('wiki.item.verbatim')} ({original.unit_id}): {original.statement}
              </p>
            ))}
            {target ? (
              <p>{wiki('wiki.item.technical.actionTarget', { unit: target.unit_id })}</p>
            ) : null}
            {item.last_revision_id ? (
              <p>{t3('lastRevision', { id: item.last_revision_id })}</p>
            ) : null}
          </div>
        ) : null}

        {editing ? (
          <div className={local.form}>
            {multiUnit ? (
              <p>{wiki('wiki.actions.multiUnitNote', { count: item.unit_ids.length })}</p>
            ) : null}
            <Field label={t('correction')}>
              <Textarea
                size="sm"
                value={correction}
                maxLength={CORRECTION_MAX_LENGTH}
                onChange={(event) => setCorrection(event.target.value)}
              />
            </Field>
            <div className={local.formRow}>
              <Button
                variant="neutral"
                size="sm"
                disabled={!correction.trim()}
                onClick={() => act('correct', correction.trim())}
              >
                {t('saveCorrection')}
              </Button>
              <TextAction onClick={() => setEditing(false)}>{t('cancel')}</TextAction>
            </div>
          </div>
        ) : null}
        {withdrawing ? (
          <div className={local.form}>
            <p>{t('withdrawQuestion')}</p>
            {multiUnit ? (
              <p>{wiki('wiki.actions.multiUnitNote', { count: item.unit_ids.length })}</p>
            ) : null}
            <div className={local.formRow}>
              <Button variant="neutral" size="sm" onClick={() => act('withdraw')}>
                {t('confirmWithdraw')}
              </Button>
              <TextAction onClick={() => setWithdrawing(false)}>{t('cancel')}</TextAction>
            </div>
          </div>
        ) : null}
        {state?.phase === 'in_flight' ? (
          <p className={local.itemState} role="status">
            {t('actionPending')}
          </p>
        ) : null}
        {state?.phase === 'applied' ? (
          <p className={local.itemState} role="status">
            {t3('actionApplied')}
            {state.report
              ? ` ${t3('actionReport', {
                  revision: state.report.revision_id,
                  before: state.report.before.head_version,
                  after: state.report.after.head_version,
                })}`
              : null}
          </p>
        ) : null}
        {state?.phase === 'conflict' || state?.phase === 'failed' ? (
          <p className={local.itemState} role="alert">
            {state.phase === 'conflict' ? wiki('wiki.actions.conflict') : null}{' '}
            {state.message ?? t('actionFailed')}{' '}
            {onReload ? (
              <TextAction onClick={onReload}>{wiki('wiki.actions.reload')}</TextAction>
            ) : null}
          </p>
        ) : null}
      </div>
      {showActions ? (
        target ? (
          <span className={local.itemActions}>
            <Button
              variant="neutral"
              size="2xs"
              leadingIcon="action.approve"
              data-testid="dossier-confirm"
              disabled={busy}
              title={t3('confirmHint')}
              onClick={() => act('confirm')}
            >
              {t('confirm')}
            </Button>
            <Button
              variant="neutral"
              size="2xs"
              disabled={busy}
              title={t3('correctHint')}
              aria-expanded={editing}
              onClick={() => {
                setWithdrawing(false)
                setEditing((value) => !value)
              }}
            >
              {t('correct')}
            </Button>
            <Button
              variant="neutral"
              size="2xs"
              disabled={busy}
              title={t3('withdrawHint')}
              aria-expanded={withdrawing}
              onClick={() => {
                setEditing(false)
                setWithdrawing((value) => !value)
              }}
            >
              {t('withdraw')}
            </Button>
          </span>
        ) : (
          <span className={local.historical}>{wiki('wiki.actions.disabledHistorical')}</span>
        )
      ) : null}
    </li>
  )
}
