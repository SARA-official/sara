'use client'

import Link from 'next/link'
import { useId, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { markdownToPlainText } from '@/components/markdown/markdown-renderer'
import { PreparedApprovalContent } from '@/features/chat/panes/conversation/ChatUserApprovalBlock'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { formatDisplayDate, formatDisplayStamp, formats } from '@/i18n/formats'

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ItemCard,
  MiniBars,
  OverlapChart,
  SaraIcon,
} from '@/design-system'

import type { UiLocale } from '@sara/contracts/src/locale'

import type { TodayBriefItem } from '../contract/brief'
import { formatMinutes } from '../format'
import { prettyStamps } from '../hygiene'
import { sourceRows } from '../sources'

import styles from './BriefItem.module.css'
import { SOURCE_ICON } from './source-icon'

const CHIP_TONE = { you: 'warning', prep: 'success', info: 'neutral', done: 'neutral' } as const

function deadlineText(item: TodayBriefItem, locale: UiLocale) {
  // A timed deadline is shown from its instant: stored entries carry a deadline_date whose offset was cut off.
  const value = item.deadline_date && item.deadline_date.length > 10 ? item.deadline_at ?? item.deadline_date : item.deadline_date
  if (!value) return item.editorial_built_at ? item.time_label ?? item.time : undefined
  const dayOnly = value.length === 10
  const wallTime = !dayOnly && !/(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  const date = new Date(wallTime ? `${value}Z` : value)
  if (Number.isNaN(date.getTime())) return undefined
  const zone = dayOnly || wallTime ? 'UTC' : item.deadline_time_zone
  if (dayOnly) return formatDisplayDate(locale, date, 'long', zone)
  // The zone is the deadline's own (UTC for a wall time without offset).
  return formatDisplayStamp(locale, date, zone, { style: formats.dateTime.long, separator: ' · ' })
}

export interface BriefItemProps {
  item: TodayBriefItem
  /** Open the existing Companion with the visible card context as an unsent draft. */
  onReference?: (reference: string, context?: { id: string; name: string; text: string }) => void
  onKeep?: () => Promise<void>
  deferLabel?: string
  /** Called with the action label (and the kind of the built-in actions) when a button is pressed. */
  onAct?: (label: string, kind?: 'done' | 'later' | 'hide') => void
  /** Detail sheet: render without card chrome. */
  flat?: boolean
  /** An open finished item: the top band folds it back. */
  onCollapse?: () => void
  /** "Später" on a System C entry needs a time the owner has set (working-day start); without one it is disabled. */
  deferAvailable?: boolean
  /** Existing canonical Button size chosen by the page viewport. */
  actionSize?: 'sm' | 'lg'
  /** The page resolved a durable C entry or notification target. */
  feedbackAvailable?: boolean
}

export function BriefItem({ item, onReference, onKeep, deferLabel, onAct, flat, onCollapse, deferAvailable = true, actionSize = 'sm', feedbackAvailable = true }: BriefItemProps) {
  const t = useTranslations('today')
  const preparedText = useTranslations('chat.userApproval.prepared')
  const discussion = useRef<() => string>(null)
  const decline = useRef<() => void>(null)
  const locale = useLocale()
  const panelId = useId()
  const [saving, setSaving] = useState(false)
  const [panel, setPanel] = useState<'details' | 'sources' | null>(null)
  const togglePanel = (next: 'details' | 'sources') => setPanel(current => current === next ? null : next)
  const shownSources = sourceRows(item, locale as UiLocale)
  const factCheck = item.fact_check
  const attention = item.section === 'call' || item.section === 'fix' || item.item_kinds?.includes('warning')
  const fmt = (minutes: number) => formatMinutes(minutes, locale)
  const fromC = Boolean(item.entry_ref && item.editorial_run_id)
  const taskQuestion = item.entry_kind === 'task_question'
  const fullText = item.paragraphs.join('\n\n')
  const plainText = (value: string) => prettyStamps(markdownToPlainText(value, 'plain'), locale as UiLocale)
  // Only the preview omits machine identifiers; Details always retains the original.
  const previewText = (value: string) => plainText(value).replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, '').replace(/\s+/g, ' ').trim()
  const repeatsQuestion = item.gap && (item.gap[0] === item.decision_question ||
    plainText(fullText) === plainText(item.gap[0]) ||
    item.paragraphs.some((paragraph) => plainText(paragraph) === plainText(item.gap![0])))
  const gap = taskQuestion && (repeatsQuestion || (item.gap?.[0].length ?? 0) > 300) ? undefined : item.gap
  const question = item.decision_question ?? gap?.[0]
  const summary = item.paragraphs.find((paragraph) => plainText(paragraph) !== (question ? plainText(question) : undefined))
  const preparedCaption = t('index.prep').toLocaleLowerCase(locale)
  const originalKicker = item.section === 'prep' && item.kicker?.trim().toLocaleLowerCase(locale) === preparedCaption ? undefined : item.kicker
  const kindKicker = item.item_kinds?.map(kind => t(`item.kinds.${kind}`)).join(' · ')
  const kicker = item.editorial_built_at ? kindKicker || originalKicker : [kindKicker, originalKicker].filter(Boolean).join(' · ')
  const detailChip = item.entry_kind !== 'sara_info' && item.chip &&
    !(item.section === 'prep' && item.chip.text.trim().toLocaleLowerCase(locale) === preparedCaption)
    ? item.chip : null
  // Stored business options remain separate from the same feedback controls on every card.
  const options = (item.decision_options ?? item.source_entries?.find((entry) => entry.decision_options?.length)?.decision_options ?? []).filter(
    (option) => option.label.trim().length > 0
  )
  const doneLabel = t('item.done')
  const laterLabel = t('item.later')
  const hideLabel = t('item.hide')
  const feedbackLabels = new Set([doneLabel, laterLabel, hideLabel])
  const approval = item.approval
  const keep = Boolean(onKeep && item.keep_as_is && options.some(option =>
    option.action_kind === 'keep_as_is' && option.label === item.keep_as_is?.option_label))
  const decision = !!approval || !!item.approval_unavailable ||
    (options.length >= 2 && (!item.item_kinds || item.item_kinds.includes('decision')))
  const editorialActions = !decision && !fromC ? item.actions.filter(action => !feedbackLabels.has(action.label)) : []
  // An editorial question already names the decision. Retain the producer's full wording in Details.
  const originalHeading = decision && !item.title.trim().endsWith('?') && item.decision_question &&
    !options.some(option => item.decision_question!.toLocaleLowerCase(locale).includes(option.label.toLocaleLowerCase(locale)))
    ? item.decision_question : item.title
  // Older editorial titles can include a verbatim, abbreviated Keep label.
  // Localize that choice in the options after the subject, without rewriting
  // the source title, action key or stored reply.
  const cleanup = options.some(option => option.action_kind === 'clean_up_declined_recurring_series')
  const keepLabel = options.find(option => option.action_kind === 'keep_as_is')?.label
  const separator = originalHeading.indexOf(':')
  const heading = cleanup && keepLabel && separator >= 0
    ? originalHeading.slice(0, separator + 1) + [...new Intl.Segmenter(locale, { granularity: 'word' })
      .segment(originalHeading.slice(separator + 1))].map(({ segment }) =>
        segment.toLocaleLowerCase(locale) === keepLabel.toLocaleLowerCase(locale) ? t('item.keepInQuestion') : segment).join('')
    : originalHeading
  const paragraphs = decision
    ? item.paragraphs.filter(value => plainText(value) !== plainText(heading) &&
      (!item.decision_question || plainText(value) !== plainText(item.decision_question)))
    : item.paragraphs
  const labelFor = (option: typeof options[number]) => option.action_kind === 'keep_as_is' ? t('item.keepAsIs') : option.label
  const questionText = item.decision_question && taskQuestion && !flat ? previewText(item.decision_question) : item.decision_question
  const date = item.card_date_at
  const deadline = item.deadline_status ? t(`item.deadlineStatus.${item.deadline_status}`) : deadlineText(item, locale as UiLocale)
  const nativeAction = item.href?.startsWith('/tasks?task=') && taskQuestion ? 'openTask'
    : item.href?.startsWith('/calendar?event=') ? 'openCalendar'
    : item.item_kinds?.includes('warning') && item.item_kinds.includes('task') && item.href?.startsWith('/settings/integrations?account=') ? 'openIntegrations'
    : undefined
  const expected = item.expected_text ? t('item.referenceLine', { label: t('item.expected'), text: plainText(item.expected_text) }) : undefined
  const proposal = item.proposal ? t('item.referenceLine', { label: t('item.proposal'), text: plainText(item.proposal) }) : undefined
  const openQuestion = gap ? t('item.referenceLine', { label: t('item.stillOpen'), text: [plainText(gap[0]), gap[1] ? plainText(gap[1]) : ''].filter(Boolean).join(' ') }) : undefined
  const cardText = [
    item.decision_question ? (taskQuestion ? previewText(item.decision_question) : plainText(item.decision_question)) : undefined,
    ...(taskQuestion ? (summary ? [previewText(summary)] : []) : item.paragraphs.map(plainText)),
    ...(item.points?.map(plainText) ?? []),
    ...(item.figures?.map(figure => t('item.referenceLine', { label: figure.label, text: figure.value })) ?? []),
    ...(item.bars?.map(bar => t('item.referenceLine', { label: bar.label, text: bar.text ?? String(bar.value) })) ?? []),
    ...(item.conflicts?.map(conflict => [conflict.day, conflict.overlapLabel, ...conflict.choices].join(' · ')) ?? []),
    expected, proposal, openQuestion,
  ].filter((value): value is string => Boolean(value?.trim()))
  const separateDeadline = deadline && (item.deadline_status || item.deadline_date || !cardText.some(line => line.includes(deadline)))
    ? t('item.referenceLine', { label: t('item.deadline'), text: deadline })
    : undefined
  const referenceText = [
    t('item.referenceHeading'),
    t('item.referenceTitle', { title: plainText(item.title) }),
    ...cardText,
    separateDeadline,
    item.carry ? plainText(item.carry) : undefined,
  ].filter(Boolean).join('\n\n') + '\n\n'
  const detailText = [`${t(`basis.${item.basis.kind}`)}`, item.basis.source ? prettyStamps(item.basis.source, locale as UiLocale) : '']
    .filter(Boolean)
    .join(' · ')

  const discuss = (request: string) => {
    const text = [
      referenceText.trimEnd(),
      discussion.current?.(),
      options.length ? t('item.options') : null, ...options.map(option => `• ${labelFor(option)}`),
      item.why_shown, detailText,
      t('item.sources', { count: shownSources.length }),
      ...shownSources.map(source => [source.name, source.meta].filter(Boolean).join(' · ')),
      ...(factCheck?.quotes.map(source => [source.quote, source.source_name].filter(Boolean).join(' · ')) ?? []),
    ].filter(Boolean).join('\n')
    onReference?.(request, { id: approval?.id ?? item.id, name: plainText(item.title), text })
  }

  const decisionButtons = decision ? options.map(option => {
    if (approval?.state === 'accepted' || approval?.result?.entries.some(entry => entry.reason === 'KEEP_AS_IS')) return null
    if (approval?.state === 'pending' && ((option.action_kind === 'clean_up_declined_recurring_series' &&
        approval.effects.some(effect => ['calendar_hide', 'calendar_silence', 'calendar_stop_reminders',
          'calendar_remove', 'calendar_remove_copy'].includes(effect.kind))) ||
        (option.action_kind === 'reply_to_organizer_first' && approval.effects.some(effect =>
          effect.kind === 'email_draft' && effect.target_ref.startsWith('calendar_event:'))))) return null
    if (option.action_kind === 'keep_as_is' && item.keep_as_is?.option_label === option.label && onKeep) {
      return (
        <Button key={option.label} size={actionSize} compactPadding variant="secondary" loading={saving}
          onClick={async () => {
            setSaving(true)
            try { await onKeep() } finally { setSaving(false) }
          }}>
          {t('item.keepAsIs')}
        </Button>
      )
    }
    const optionText = { option: labelFor(option) }
    const [label, request] = option.action_kind === 'clean_up_declined_recurring_series'
      ? [t('item.cleanup'), t('item.cleanupRequest', optionText)]
      : option.action_kind === 'reply_to_organizer_first'
        ? [t('item.organizer'), t('item.organizerRequest', optionText)]
        : [t('item.discussOption', optionText), t('item.optionRequest', optionText)]
    return onReference ? (
      <Button key={option.label} size={actionSize} compactPadding disabled={saving}
        variant={option.action_kind === 'clean_up_declined_recurring_series' ? 'primary' : 'ghost'}
        appearance={option.action_kind === 'reply_to_organizer_first' ? 'link' : 'default'}
        onClick={() => discuss(request)}>{label}</Button>
    ) : null
  }) : undefined

  // The lead always denotes the entry kind; provider provenance remains in source details.
  const leadKind = item.mark.kind === 'icon' ? item.mark.source : item.sources[0]?.kind ?? 'note'
  const lead = (
    <span className={styles.iconMark}>
      <SaraIcon name={SOURCE_ICON[leadKind]} size="md" decorative />
    </span>
  )

  return (
    <ItemCard
      typography="compact"
      layout="brief"
      flat={flat}
      onToggle={onCollapse}
      toggleLabel={onCollapse ? t('done.collapse') : undefined}
      tone={attention ? 'attention' : 'default'}
      lead={lead}
      kicker={kicker}
      meta={
        <>
          {date ? <time dateTime={date}>{formatDisplayDate(locale as UiLocale, date, 'long', 'Europe/Vienna')}</time> : null}
          {decision ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="compact" iconOnly icon="action.more" aria-label={t('item.more')} disabled={saving} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {keep && approval?.state === 'pending' ? (
                  <DropdownMenuItem disabled={saving} onSelect={() => decline.current?.()}>
                    {preparedText('decline')}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem disabled={!feedbackAvailable || !deferAvailable}
                  onSelect={() => onAct?.(laterLabel, 'later')}>{deferLabel ?? laterLabel}</DropdownMenuItem>
                <DropdownMenuItem disabled={!feedbackAvailable} onSelect={() => onAct?.(hideLabel, 'hide')}>{hideLabel}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span className={styles.headActions}>
              {shownSources.length || factCheck ? (
                <Button variant="ghost" size="compact" iconOnly icon="action.structureGrouped"
                  aria-label={t('item.sources', { count: shownSources.length })} aria-expanded={panel === 'sources'}
                  aria-controls={panel === 'sources' ? panelId + '-sources' : undefined} onClick={() => togglePanel('sources')} />
              ) : null}
              <Button variant="ghost" size="compact" iconOnly icon="status.info" aria-label={t('item.details')} aria-expanded={panel === 'details'}
                aria-controls={panel === 'details' ? panelId + '-details' : undefined} onClick={() => togglePanel('details')} />
            </span>
          )}
        </>
      }
      title={prettyStamps(heading, locale as UiLocale)}
      decisionQuestion={editorialActions.length > 0 && item.decision_question ? questionText : undefined}
      decisionActions={approval ? (
        <>
          {cleanup && !approval.calendar_choices && approval.state === 'pending' &&
            !approval.effects.some(effect => ['calendar_remove', 'calendar_remove_copy'].includes(effect.kind))
            ? <p>{preparedText('removalUnavailable')}</p> : null}
          <PreparedApprovalContent key={approval.revision} approval={approval} actionSize={actionSize}
            discussionRef={discussion} declineRef={keep ? decline : undefined} onBusy={setSaving} blocked={saving} />
          {decisionButtons}
        </>
      ) : decisionButtons ?? (editorialActions.length > 0 ? editorialActions.map((action) => (
        <Button key={action.label} size={actionSize} compactPadding variant="secondary" onClick={() => onAct?.(action.label)}>
          {action.label}
        </Button>
      )) : undefined)}
      actions={decision ? (
        <>
          {onReference ? <Button size={actionSize} compactPadding variant="neutral" disabled={saving}
            onClick={() => discuss(t('item.discussRequest'))}>{t('item.discuss')}</Button> : null}
          <Button size={actionSize} compactPadding variant="ghost" aria-expanded={panel === 'details'}
            aria-controls={panel === 'details' ? panelId + '-details' : undefined} onClick={() => togglePanel('details')}>
            {t('item.detailsSources', { count: shownSources.length })}
          </Button>
        </>
      ) : (
        <>
          <Button size={actionSize} compactPadding variant={editorialActions.length > 0 ? 'neutral' : 'primary'} disabled={!feedbackAvailable}
            onClick={() => onAct?.(doneLabel, 'done')}>{doneLabel}</Button>
          {onReference ? <Button size={actionSize} compactPadding variant="neutral" onClick={() => onReference(referenceText)}>
            {t('item.toSara')}
          </Button> : null}
          <Button size={actionSize} compactPadding variant="neutral" disabled={!feedbackAvailable || !deferAvailable}
            onClick={() => onAct?.(laterLabel, 'later')}>{laterLabel}</Button>
          <Button size={actionSize} variant="neutral" iconOnly icon="action.hideContext" aria-label={hideLabel}
            disabled={!feedbackAvailable} onClick={() => onAct?.(hideLabel, 'hide')} />
        </>
      )}
      footnote={item.carry}
      sources={
        panel ? (
          <div id={panelId + '-' + panel} className={styles.panel}>
            {panel === 'details' ? <>
              <h4>{t('item.details')}</h4>
              {decision ? (
                <>
                  {item.title !== heading ? <p>{item.title}</p> : null}
                  {item.decision_question && item.decision_question !== heading ? <p>{item.decision_question}</p> : null}
                  {options.length ? <ul className={styles.points}>{options.map(option => <li key={option.label}>{labelFor(option)}</li>)}</ul> : null}
                  {approval ? <>
                    <h4>{preparedText('reasonsTitle')}</h4>
                    {approval.effects.map(effect => <p key={effect.id}>
                      <strong>{effect.removed_source ? preparedText(`action.${effect.kind}`) : effect.calendar ? effect.calendar.target.title || preparedText('untitled') : effect.name}</strong>
                      {' '}{effect.removed_source ? preparedText('receiptOnly') : effect.reason_code ? preparedText(`explanation.${effect.reason_code}`) : effect.reason}
                    </p>)}
                  </> : null}
                  {item.expected_text ? <p>{item.expected_text}</p> : null}
                  {gap ? <p>{gap.join(' ')}</p> : null}
                </>
              ) : null}
              {detailChip ? <div><Badge size="xs" tone={CHIP_TONE[detailChip.tone]}>{detailChip.text}</Badge></div> : null}
              {taskQuestion && !flat && fullText ? <MarkdownBody content={fullText} images="alt" density="compact" /> : null}
              <p className={styles.detailLine}>{detailText}</p>
              {item.subscription_search_incomplete ? <p className={styles.detailLine}>{t('item.subscriptionSearchIncomplete')}</p> : null}
              {item.why_shown ? <p className={styles.detailLine}>
                <strong>{t('item.whyShown')}:</strong> {item.why_shown}
              </p> : null}
            </> : null}
            {panel === 'sources' || decision ? <>
              <h4>{t('item.sources', { count: shownSources.length })}</h4>
              {factCheck ? (
                <div data-testid="today-fact-check">
                  <p className={styles.detailLine}>{t(`item.factCheck.status.${factCheck.status}`)}</p>
                  {factCheck.source_certainty && t.has(`item.factCheck.certainty.${factCheck.source_certainty}`) ? (
                    <p className={styles.detailLine}>{t('item.factCheck.sourceCertainty', { certainty: t(`item.factCheck.certainty.${factCheck.source_certainty}`) })}</p>
                  ) : null}
                  {factCheck.quotes.map((source, index) => (
                    <p className={styles.detailLine} key={`${index}-${source.quote}`}>
                      {t('item.factCheck.sourceSays', { quote: source.quote })}{source.source_name ? ` (${source.source_name})` : null}
                    </p>
                  ))}
                  {factCheck.server_assignment_not_evidenced ? <p className={styles.detailLine}>{t('item.factCheck.serverAssignmentNotEvidenced')}</p> : null}
                </div>
              ) : null}
              <ul className={styles.sourceList}>
                {shownSources.map((source) => (
                  <li key={source.key} className={styles.source}>
                    <SaraIcon name={SOURCE_ICON[source.kind]} size="sm" decorative />
                    <span className={styles.sourceName}>{source.name}</span>
                    {source.meta ? <span className={styles.sourceMeta}>{source.meta}</span> : null}
                    {source.href ? (
                      <Button asChild variant="ghost" appearance="link" flush size={actionSize}>
                        <Link href={source.href} prefetch={false} aria-label={t('item.openMailNamed', { name: source.name })}>{t('item.openSource')}</Link>
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </> : null}
          </div>
        ) : null
      }
    >
      {!decision && item.decision_question && editorialActions.length === 0 ? <p className={styles.question}>{questionText}</p> : null}
      {taskQuestion ? (flat ? <MarkdownBody content={fullText} images="alt" density="compact" /> : summary ? (
        <p className={styles.summary}>{previewText(summary)}</p>
      ) : null) : paragraphs.slice(0, 1).map((paragraph) => (
        <p key={paragraph}>{prettyStamps(paragraph, locale as UiLocale)}</p>
      ))}
      <div className={styles.more}>
      {!taskQuestion && paragraphs.slice(1).map((paragraph) => (
        <p key={paragraph}>{prettyStamps(paragraph, locale as UiLocale)}</p>
      ))}
      {item.points ? (
        <ul className={styles.points}>
          {item.points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      ) : null}
      {item.figures ? (
        <dl className={styles.figures}>
          {item.figures.map((figure) => (
            <div key={figure.label} className={styles.figure}>
              <dt className={styles.figureValue}>{figure.value}</dt>
              <dd className={styles.figureLabel}>{figure.label}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {item.bars ? <MiniBars rows={item.bars} /> : null}
      {item.conflicts?.map((conflict) => (
        <OverlapChart
          key={conflict.id}
          day={conflict.day}
          overlapLabel={conflict.overlapLabel}
          from={conflict.from}
          to={conflict.to}
          overlap={conflict.overlap}
          bars={conflict.bars}
          formatTime={fmt}
        >
          {conflict.choices.map((choice) => (
            <Button key={choice} size="xs" variant="secondary">
              {choice}
            </Button>
          ))}
        </OverlapChart>
      ))}
      </div>
      {item.approval_unavailable ? <p role="status">
        {preparedText.has(`reasons.${item.approval_unavailable}`)
          ? preparedText(`reasons.${item.approval_unavailable}`) : preparedText('unavailable')}
      </p> : null}
      {separateDeadline ? <p>{separateDeadline}</p> : null}
      {nativeAction && item.href ? (
        <p>
          <Button asChild variant="ghost" appearance="link" flush size="xs" trailingIcon="navigation.forward">
            <Link href={item.href} prefetch={false}>{t(`item.${nativeAction}`)}</Link>
          </Button>
        </p>
      ) : null}
      {!decision && item.expected_text ? (
        <p>
          <strong>{t('item.expected')}:</strong> {item.expected_text}
        </p>
      ) : null}
      {item.proposal ? (
        <p>
          <strong>{t('item.proposal')}:</strong> {item.proposal}
        </p>
      ) : null}
      {!decision && gap ? (
        <p>
          <strong>{t('item.stillOpen')}:</strong> {taskQuestion && !flat ? previewText(gap[0]) : gap[0]}{gap[1] ? ` ${taskQuestion && !flat ? previewText(gap[1]) : gap[1]}` : ''}
        </p>
      ) : null}
    </ItemCard>
  )
}
