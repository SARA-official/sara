'use client'

import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import type { TodayResponse } from '@sara/contracts'
import { AlertDialog, AlertDialogContent, Button, Card, SectionHeading, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, type IconName } from '@/design-system'
import { isMemoryObjectType, retractMemorySubjectUnit } from '@/lib/api/memory-inspection'

import type { TodayBriefLearned } from '../contract/brief'
import { shortTitle } from '../hygiene'

import { StandInfo } from './StandInfo'
import styles from './ListCard.module.css'

type State = 'confirmed' | 'hidden'

/** One icon-only action of a row: the canonical Button, its name for screen readers and the same text as tooltip. */
function RowAction({ icon, label, variant, tone, pressed, onClick }: {
  icon: IconName
  label: string
  variant: 'primary' | 'secondary' | 'ghost'
  tone: 'success' | 'amber' | 'alert'
  pressed?: boolean
  onClick?: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button iconOnly icon={icon} aria-label={label} aria-pressed={pressed} size="md" variant={variant} tone={tone} onClick={onClick} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * "What I learned": facts SARA picked up, confirmed or hidden by the reader (local state until S-31 gives
 * it a writer). A raw task dump is shown by its title. Entries have no stored language, so none is hidden
 * for it; the (i) says so, and why rows are missing.
 */
export function LearnedSection({ rows, id, counts, pending = false, total, onMore }: { rows: TodayBriefLearned[]; id: string; pending?: boolean; counts?: NonNullable<TodayResponse['source_counts']>['learnings']; total?: number; onMore?: () => Promise<void> }) {
  const t = useTranslations('today')
  const [state, setState] = useState<Record<string, State>>({})
  const [expanded, setExpanded] = useState(false)
  const queryClient = useQueryClient()
  const [retracting, setRetracting] = useState<TodayBriefLearned | null>(null)
  const [busy, setBusy] = useState(false)
  /* The existing governed retract of the memory UI (two-phase, history kept, never a delete). It needs
     the unit and its wiki subject; a row without an atomic unit (legacy store) or without a known subject
     has no such action. A failed retract leaves the row where it is (no inline error text). */
  const subjectOf = (row: TodayBriefLearned) => {
    const type = row.metadata?.primary_entity_type
    const id = row.metadata?.primary_entity_id
    return row.unit_id && type && isMemoryObjectType(type) && id ? { type, id } : null
  }
  const retract = async () => {
    const row = retracting
    const subject = row ? subjectOf(row) : null
    if (!row || !subject || !row.unit_id) return
    setBusy(true)
    try {
      await retractMemorySubjectUnit({ subjectType: subject.type, subjectId: subject.id, unitId: row.unit_id })
      await queryClient.invalidateQueries({ queryKey: ['today'] })
    } catch {
      // The row stays; nothing is drawn inline.
    } finally {
      setBusy(false)
      setRetracting(null)
    }
  }
  const set = (rowId: string, value: State | undefined) =>
    setState((current) => {
      const next = { ...current }
      if (value === undefined) delete next[rowId]
      else next[rowId] = value
      return next
    })
  const shown = rows.filter((row) => state[row.id] !== 'hidden').map((row) => ({ row, ...shortTitle(row.text) }))
  if (pending || (shown.length === 0 && !(total && rows.length < total) && !(counts && (counts.excluded_task_digest_count > 0 || counts.returned_count > 0)))) return null
  const visible = expanded ? shown : shown.slice(0, 5)
  const totalShown = (total ?? rows.length) - rows.filter(row => state[row.id] === 'hidden').length
  const toCheck = totalShown - rows.filter(row => state[row.id] === 'confirmed').length
  const hidden = totalShown - visible.length
  const reasons = [
    counts && counts.language_unknown_count > 0 ? t('stand.languageUnknownCount', { count: counts.language_unknown_count }) : t('stand.languageUnknown'),
    ...(counts && counts.excluded_task_digest_count > 0 ? [t('stand.taskDigests', { count: counts.excluded_task_digest_count })] : []),
  ].join(' · ')

  return (
    <section id={id} aria-label={t('learned.title')} className={styles.section} data-today-section="learned">
      <SectionHeading
        title={t('learned.title')}
        aside={<>{toCheck > 0 ? toCheck : null}<StandInfo parts={['start_learnings']} note={reasons} /></>}
        description={t('learned.description')}
      />
      {shown.length === 0 ? null : (
        <TooltipProvider delayDuration={300}>
        <Card>
          {visible.map(({ row, title, shortened }) => (
            <div key={row.id} className={styles.row}>
              <span className={styles.body}>
                <span className={styles.text}>{title}</span>
                {shortened ? null : <span className={styles.sub}>{t('learned.from', { source: row.source })}</span>}
              </span>
              <span className={styles.buttons}>
                <RowAction
                  icon="action.approve"
                  label={state[row.id] === 'confirmed' ? t('learned.undo') : t('learned.confirm')}
                 
                  variant="primary"
                  tone="success"
                  pressed={state[row.id] === 'confirmed'}
                  onClick={() => set(row.id, state[row.id] === 'confirmed' ? undefined : 'confirmed')}
                />
                <RowAction icon="action.edit" label={t('learned.correct')} variant="secondary" tone="amber" />
                {subjectOf(row) ? (
                  <RowAction icon="action.delete" label={t('learned.retract')} variant="ghost" tone="alert" onClick={() => setRetracting(row)} />
                ) : null}
                <RowAction icon="action.hideContext" label={t('learned.hide')} variant="ghost" tone="amber" onClick={() => set(row.id, 'hidden')} />
              </span>
            </div>
          ))}
        </Card>
        </TooltipProvider>
      )}
      {hidden > 0 || expanded ? (
        <Button size="sm" variant="ghost" appearance="link" flush className={styles.more} onClick={() => { if (rows.length < (total ?? rows.length) && onMore) { setExpanded(true); void onMore() } else setExpanded(value => !value) }}>
          {hidden > 0 ? t('showMore', { count: hidden }) : t('showLess')}
        </Button>
      ) : null}
      <AlertDialog open={retracting !== null} onOpenChange={(open) => { if (!open && !busy) setRetracting(null) }}>
        <AlertDialogContent
          title={t('learned.retractTitle')}
          description={t('learned.retractDescription')}
          cancelLabel={t('learned.retractCancel')}
          confirmLabel={t('learned.retract')}
          confirmLoading={busy}
          onConfirm={(event) => { event.preventDefault(); void retract() }}
        />
      </AlertDialog>
    </section>
  )
}
