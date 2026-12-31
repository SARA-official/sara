'use client'

/**
 * "What SARA knows about X" — the object wiki page for a contact or an initiative.
 *
 * Presentational on purpose: every mode is reachable from props alone, so the design-system
 * catalogue and the Playwright fixture render the real component without a backend.
 */

import type { ReactNode } from 'react'
import { Card, Checkbox } from '@/design-system'
import { useTranslations } from 'next-intl'
import { PanelCard, Skeleton } from '@/design-system'

import { ActionableEmptyState } from '@/components/ux/ActionableEmptyState'
import { StructuredErrorCard } from '@/components/ux/StructuredErrorCard'
import { cn } from '@/lib/utils'
import {
  WIKI_SECTION_KEYS,
  type ObjectWikiPage,
  type WikiSectionKey,
  type WikiSectionOverflow,
} from '@sara/contracts'
import { ObjectWikiItem } from '@/components/knowledge/ObjectWikiItem'
import type {
  ObjectWikiItemActionInput,
  ObjectWikiItemActionState,
} from '@/components/knowledge/ObjectWikiItemActions'
import { ObjectWikiStatusChrome } from '@/components/knowledge/ObjectWikiStatusChrome'
import {
  wikiLimitationLabel,
  wikiOmissionReasonLabel,
} from '@/components/knowledge/wiki-code-labels'
import { Disclosure } from './Disclosure'
import styles from './knowledge.module.css'

export type ObjectWikiPanelMode =
  | 'loading'
  | 'ready'
  | 'pending'
  | 'error'
  | 'disabled'
  | 'forbidden'

export interface ObjectWikiPanelProps {
  mode: ObjectWikiPanelMode
  page?: ObjectWikiPage | null
  /** Used for the heading before the page is loaded, and when the route never answered. */
  displayName?: string
  message?: string | null
  /** Machine reason the route returned, shown verbatim next to the human sentence. */
  reason?: string | null
  onRetry?: () => void
  onReload?: () => void
  itemActionStates?: Record<string, ObjectWikiItemActionState>
  onItemAction?: (input: ObjectWikiItemActionInput) => void
  onDismissItemAction?: (itemKey: string) => void
  /** The AU4 atomic-context block, offered under a "Raw units" disclosure. */
  rawUnits?: ReactNode
  className?: string
  selection?: {
    selected: Set<string>
    toggle: (itemKey: string) => void
    label: (statement: string) => string
  }
}

/**
 * How many ids one disclosure lists before it says it stopped.
 *
 * The payload discloses up to 500 (`OBJECT_WIKI_MAX_DISCLOSED_IDS`), which is a wall of uuids in a
 * side panel. This is a second, SMALLER bound — and like the first one it is stated in the DOM, so
 * the reader is never left thinking a short list is the whole list.
 */
const MAX_LISTED_IDS = 50

/** Where a unit renders on this page: its statement, and the section that holds it. */
type UnitHome = { statement: string; section: WikiSectionKey }

/**
 * Every unit the page renders, mapped to the item that carries it.
 *
 * `recent_changes` and `sources` are VIEWS of items the page already carries (renderer v6), so a
 * unit's home is looked up in the other sections. This is what lets the continuation control below
 * show the entries a bounded view left out as statements rather than as bare uuids: nothing is
 * fetched, because nothing is missing — the view just did not list them.
 */
function unitHomes(page: ObjectWikiPage): Map<string, UnitHome> {
  const homes = new Map<string, UnitHome>()
  for (const section of page.sections) {
    if (section.key === 'recent_changes' || section.key === 'sources') continue
    for (const item of section.items) {
      for (const unitId of item.unit_ids) {
        if (!homes.has(unitId))
          homes.set(unitId, { statement: item.statement, section: section.key })
      }
    }
  }
  return homes
}

/**
 * One disclosed id list, rendered.
 *
 * A unit that is on the page is named by its statement and the section it sits in; one that is not
 * — an omitted unit, or a thread the page never read — is named by its raw id, because that id is
 * the only handle the reader has for asking about it. Both bounds are visible: this list's own cap
 * and the payload's `*_truncated`.
 */
function DisclosedIds({
  ids,
  truncated,
  homes,
  testId,
}: {
  ids: readonly string[]
  truncated: boolean
  homes: Map<string, UnitHome>
  testId: string
}) {
  const t = useTranslations('knowledge')
  const listed = ids.slice(0, MAX_LISTED_IDS)
  const unlisted = ids.length - listed.length

  return (
    <div className="mt-1 min-w-0">
      <ul className="min-w-0 space-y-1" data-testid={testId}>
        {listed.map((id) => {
          const home = homes.get(id)
          return (
            <li key={id} className={`${styles.meta} break-words text-sara-color-text-muted`}>
              {home
                ? t('wiki.disclosure.entry', {
                    statement: home.statement,
                    section: t(`wiki.section.${home.section}`),
                  })
                : t('wiki.disclosure.unknownEntry', { id })}
            </li>
          )
        })}
      </ul>
      {unlisted > 0 ? (
        <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
          {t('wiki.disclosure.listCapped', { count: unlisted })}
        </p>
      ) : null}
      {truncated ? (
        <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
          {t('wiki.disclosure.payloadTruncated')}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The rest of a bounded view, on demand.
 *
 * Not a fetch: `more.unit_ids` names units that are already on this page, so the continuation is
 * resolved from the payload the reader already has. The control exists because the alternative —
 * dropping `more` on the floor, which is what this panel did before — turned a
 * disclosed cut into a silent one at the last step.
 */
function SectionOverflow({
  overflow,
  homes,
  sectionKey,
}: {
  overflow: WikiSectionOverflow
  homes: Map<string, UnitHome>
  sectionKey: WikiSectionKey
}) {
  const t = useTranslations('knowledge')
  return (
    <Disclosure
      className="mt-2"
      data-testid={`object-wiki-section-more-${sectionKey}`}
      label={t('wiki.section.more', { count: overflow.count })}
    >
      <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
        {t('wiki.section.moreDescription')}
      </p>
      <DisclosedIds
        ids={overflow.unit_ids}
        truncated={overflow.unit_ids_truncated === true}
        homes={homes}
        testId={`object-wiki-section-more-units-${sectionKey}`}
      />
    </Disclosure>
  )
}

export function ObjectWikiPanel({
  mode,
  page,
  displayName,
  message,
  reason,
  onRetry,
  onReload,
  itemActionStates,
  onItemAction,
  onDismissItemAction,
  rawUnits,
  className,
  selection,
}: ObjectWikiPanelProps) {
  const t = useTranslations('knowledge')
  const name = page?.subject.display_name || displayName || ''
  // Behind its units, whether or not the background rewrite has started: item actions stay closed
  // in both cases, because the head an action cites can still move.
  const stale = page?.generation.state === 'stale' || page?.generation.state === 'regenerating'
  // The whole section, not just its items: `more` is the disclosure that the view was cut, and
  // mapping to `section.items` here is exactly how it used to be lost.
  const sections = page
    ? new Map(page.sections.map((section) => [section.key, section]))
    : new Map<string, ObjectWikiPage['sections'][number]>()
  const homes = page ? unitHomes(page) : new Map<string, UnitHome>()
  const omissions = page?.coverage.omitted ?? []
  const narrativeExcluded = page?.coverage.narrative_excluded ?? null
  const nothingRecorded =
    Boolean(page) && !page?.summary && page?.sections.every((section) => section.items.length === 0)
  // "There is nothing" and "we did not look at all of it" are different statements and used to
  // render identically. An empty page whose coverage is not complete is the
  // second one, and saying the first would be a claim the page has no basis for.
  const notEverythingRead = Boolean(page) && page?.coverage.complete === false
  const reading = mode === 'loading'
  const readingLabel = t('wiki.status.loading')

  return (
    <PanelCard
      size="lg"
      data-testid="object-wiki-panel"
      data-mode={mode}
      className={cn('min-w-0', className)}
      title={t('wiki.title', { name })}
    >
      <div className={styles.stack}>
        <ObjectWikiStatusChrome
          state={mode === 'ready' && page ? page.generation.state : 'loading'}
          generation={mode === 'ready' ? page?.generation : null}
          coverage={mode === 'ready' ? page?.coverage : null}
          subjectType={page?.subject.object_type}
          className={mode === 'ready' ? undefined : 'sr-only'}
        />
        {mode === 'ready' && page ? (
          <ObjectWikiAttribution attribution={page.coverage.attribution ?? null} name={name} />
        ) : null}

        {reading ? (
          <div className={styles.stack} data-testid="object-wiki-loading" aria-busy="true">
            <p className="sr-only" role="status">
              {readingLabel}
            </p>
            <div className="w-3/4">
              <Skeleton size="sm" />
            </div>
            <Skeleton size="sm" />
            <div className="w-5/6">
              <Skeleton size="sm" />
            </div>
            <Skeleton size="lg" />
          </div>
        ) : null}

        {mode === 'pending' ? (
          <div role="status" aria-live="polite" data-testid="object-wiki-pending">
            <p className={styles.strong}>{t('wiki.status.creating')}</p>
            <p className={`${styles.text} mt-1 text-sara-color-text-muted`}>
              {t('wiki.status.creatingDescription')}
            </p>
          </div>
        ) : null}

        {mode === 'error' ? (
          <div role="alert" aria-live="assertive" data-testid="object-wiki-error">
            <StructuredErrorCard
              title={t('wiki.error.title')}
              message={message?.trim() || t('wiki.error.title')}
              details={reason}
              onRetry={onRetry}
              retryLabel={t('wiki.error.retry')}
            />
          </div>
        ) : null}

        {mode === 'forbidden' ? (
          <ActionableEmptyState
            title={t('wiki.forbidden.title')}
            description={message?.trim() || t('wiki.forbidden.description', { name })}
          />
        ) : null}

        {mode === 'disabled' ? (
          <div className="space-y-2" data-testid="object-wiki-disabled">
            <ActionableEmptyState
              title={t('wiki.disabled.title')}
              description={message?.trim() || t('wiki.disabled.description')}
            />
            {reason ? (
              <p
                className={`${styles.meta} text-sara-color-text-muted`}
                data-testid="object-wiki-disabled-reason"
              >
                {t('wiki.status.reason', { reason })}
              </p>
            ) : null}
          </div>
        ) : null}

        {mode === 'ready' && page ? (
          <>
            {page.left_out ? (
              <p className={`${styles.meta} text-sara-color-text-muted`} data-testid="object-wiki-left-out">
                {t('wiki.page.leftOut', { count: page.left_out.entries })}
              </p>
            ) : null}
            {page.summary ? (
              <section className="min-w-0" data-testid="object-wiki-summary">
                <h3 className={`${styles.strong} text-sara-color-text-primary`}>
                  {t('wiki.summaryHeading')}
                </h3>
                <p className={`${styles.reading} mt-1 text-sara-color-text-secondary`}>
                  {page.summary.statement}
                </p>
              </section>
            ) : null}

            {nothingRecorded ? (
              <div
                data-testid={notEverythingRead ? 'object-wiki-empty-partial' : 'object-wiki-empty'}
              >
                <ActionableEmptyState
                  title={notEverythingRead ? t('wiki.empty.partialTitle') : t('wiki.empty.title')}
                  description={
                    notEverythingRead
                      ? t('wiki.empty.partialDescription', { name })
                      : t('wiki.empty.description', { name })
                  }
                />
              </div>
            ) : null}

            {WIKI_SECTION_KEYS.map((key) => {
              const section = sections.get(key)
              const items = section?.items ?? []
              const more = section?.more
              return (
                <section key={key} className="min-w-0" data-testid={`object-wiki-section-${key}`}>
                  <h3 className={`${styles.strong} text-sara-color-text-primary`}>
                    {t(`wiki.section.${key}`)}
                  </h3>
                  {items.length === 0 ? (
                    <p className={`${styles.text} mt-1 text-sara-color-text-muted`}>
                      {t('wiki.section.empty')}
                    </p>
                  ) : (
                    <ul className="mt-2 min-w-0">
                      {items.map((item) => (
                        <ObjectWikiItem
                          key={item.item_key}
                          item={item}
                          actionsEnabled={page.actions.enabled}
                          actionsReason={page.actions.reason}
                          stale={stale}
                          actionState={itemActionStates?.[item.item_key]}
                          onAction={onItemAction ?? (() => undefined)}
                          onReload={onReload}
                          onDismiss={onDismissItemAction}
                          selection={
                            selection && item.unit_heads.length > 0 ? (
                              <Checkbox
                                aria-label={selection.label(item.statement)}
                                checked={selection.selected.has(item.item_key)}
                                disabled={
                                  !page.actions.enabled ||
                                  stale ||
                                  itemActionStates?.[item.item_key]?.phase === 'in_flight'
                                }
                                onCheckedChange={() => selection.toggle(item.item_key)}
                              />
                            ) : null
                          }
                        />
                      ))}
                    </ul>
                  )}
                  {more ? <SectionOverflow overflow={more} homes={homes} sectionKey={key} /> : null}
                </section>
              )
            })}

            {omissions.length > 0 || (narrativeExcluded && narrativeExcluded.count > 0) ? (
              <Card size="sm" className="min-w-0" data-testid="object-wiki-omissions">
                <h3 className={`${styles.strong} text-sara-color-text-primary`}>
                  {t('wiki.omissions.heading')}
                </h3>
                {omissions.map((omission) => (
                  <Disclosure
                    key={omission.reason}
                    className="mt-2"
                    data-testid={`object-wiki-omission-${omission.reason}`}
                    label={
                      /*
                        An omission that names threads counts CONVERSATIONS, not units, and calling
                        193 conversations "193 units" would be a second false statement inside the
                        disclosure that exists to remove the first. The id list
                        the producer attached is what tells the two apart -- no second enum.
                      */
                      t(
                        omission.thread_ids && omission.thread_ids.length > 0
                          ? 'wiki.omissions.reasonThreads'
                          : 'wiki.omissions.reason',
                        {
                          count: omission.count,
                          reason: wikiOmissionReasonLabel(t, omission.reason),
                        }
                      )
                    }
                  >
                    {omission.unit_ids && omission.unit_ids.length > 0 ? (
                      <DisclosedIds
                        ids={omission.unit_ids}
                        truncated={omission.unit_ids_truncated === true}
                        homes={homes}
                        testId={`object-wiki-omission-units-${omission.reason}`}
                      />
                    ) : (
                      <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                        {t('wiki.omissions.noIds')}
                      </p>
                    )}
                    {omission.thread_ids && omission.thread_ids.length > 0 ? (
                      <>
                        <p className={`${styles.meta} mt-2 text-sara-color-text-muted`}>
                          {t('wiki.omissions.threadsHeading')}
                        </p>
                        <DisclosedIds
                          ids={omission.thread_ids}
                          truncated={omission.thread_ids_truncated === true}
                          homes={homes}
                          testId={`object-wiki-omission-threads-${omission.reason}`}
                        />
                      </>
                    ) : null}
                  </Disclosure>
                ))}
                {narrativeExcluded && narrativeExcluded.count > 0 ? (
                  <Disclosure
                    className="mt-2 min-w-0"
                    data-testid="object-wiki-narrative-excluded"
                    label={
                      <>
                        {t('wiki.omissions.narrativeExcluded', { count: narrativeExcluded.count })}
                      </>
                    }
                  >
                    <DisclosedIds
                      ids={narrativeExcluded.unit_ids}
                      truncated={narrativeExcluded.unit_ids_truncated === true}
                      homes={homes}
                      testId="object-wiki-narrative-excluded-units"
                    />
                  </Disclosure>
                ) : null}
              </Card>
            ) : null}

            {page.limitations_truncated ||
            /^object-wiki-renderer\.v[1-8]$/.test(page.generation.renderer_version) ? (
              <p
                className={`${styles.text} text-sara-color-text-muted`}
                data-testid="object-wiki-page-content-incomplete"
              >
                {page.limitations_truncated
                  ? t('wiki.completeness.pageLimitations')
                  : t('wiki.completeness.legacy')}
              </p>
            ) : null}

            {page.limitations.length > 0 ? (
              // `limitations` is machine state — `HISTORICAL_READ_DISABLED:decision_missing` — and
              // it used to be joined into "Limits: …" verbatim. Each entry is
              // labelled now, compound codes on both halves; an unlabelled one still carries its
              // raw token, and the whole raw list stays on the element for a bug report.
              <p
                className={`${styles.meta} min-w-0 break-words text-sara-color-text-muted`}
                data-testid="object-wiki-limitations"
                data-limitation-codes={page.limitations.join(' ')}
              >
                {t('wiki.page.limitations', {
                  value: page.limitations
                    .map((limitation) => wikiLimitationLabel(t, limitation))
                    .join(', '),
                })}
              </p>
            ) : null}
          </>
        ) : null}

        {rawUnits ? (
          <Disclosure
            className="min-w-0"
            data-testid="object-wiki-raw-units"
            label={<>{t('wiki.rawUnits.toggle')}</>}
          >
            <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
              {t('wiki.rawUnits.description')}
            </p>
            <div className="mt-3 min-w-0">{rawUnits}</div>
          </Disclosure>
        ) : null}
      </div>
    </PanelCard>
  )
}

/**
 * Who the statements under "What SARA knows about X" are recorded as belonging to (ledger issue
 * 0949).
 *
 * The page is assembled from every thread the contact took part in, with no author filter (owner
 * decision), so the heading is broader than it reads. This
 * is the consumer that makes the producer's census a disclosure rather than a field nobody sees:
 * without it the page carried the numbers and still told the reader that all of it was hers.
 *
 * Two shapes, and the difference between them is the point:
 * - everything attributed to the subject -> ONE positive sentence, no caveat block. A page that
 *   stamps every reader with a warning is worth as little as one that stamps none.
 * - anything else -> the caveat block, one line per class that is actually non-zero.
 *
 * Absent census (`null`) renders nothing at all: a page persisted before this field existed does
 * not say, and "does not say" must never be shown as "all attributed".
 */
function ObjectWikiAttribution({
  attribution,
  name,
}: {
  attribution: NonNullable<ObjectWikiPage['coverage']['attribution']> | null
  name: string
}) {
  const t = useTranslations('knowledge')
  if (!attribution) return null
  const { total, subject, other, unresolved, unattributed } = attribution
  const caveat = other > 0 || unresolved > 0 || unattributed > 0
  return (
    <Card
      size="sm"
      className="min-w-0"
      data-testid="object-wiki-attribution"
      data-total={total}
      data-subject={subject}
      data-other={other}
      data-unresolved={unresolved}
      data-unattributed={unattributed}
    >
      {total === 0 ? (
        <p className={`${styles.meta} text-sara-color-text-muted`}>{t('wiki.attribution.empty')}</p>
      ) : caveat ? (
        <div data-testid="object-wiki-attribution-caveat">
          <h3 className={`${styles.strong} text-sara-color-text-primary`}>
            {t('wiki.attribution.heading')}
          </h3>
          {subject > 0 ? (
            <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
              {t('wiki.attribution.subject', { count: subject, total, name })}
            </p>
          ) : null}
          {unattributed > 0 ? (
            <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
              {t('wiki.attribution.unattributed', { count: unattributed, total, name })}
            </p>
          ) : null}
          {unresolved > 0 ? (
            <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
              {t('wiki.attribution.unresolved', { count: unresolved, total, name })}
            </p>
          ) : null}
          {other > 0 ? (
            <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
              {t('wiki.attribution.other', {
                count: other,
                total,
                name,
                section: t('wiki.section.environment'),
              })}
            </p>
          ) : null}
        </div>
      ) : (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="object-wiki-attribution-clean"
        >
          {t('wiki.attribution.allSubject', { count: subject, name })}
        </p>
      )}
    </Card>
  )
}
