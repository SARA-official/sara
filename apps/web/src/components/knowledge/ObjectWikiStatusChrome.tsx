'use client'

/**
 * Status chrome for the object wiki page.
 *
 * Everything here is bound to machine state — `generation.state`, `generation.reason`, the coverage
 * counters — and never to the model's prose (SOURCE decided 2026-08-26). A page that is
 * behind its units says so; a page written without the assistant says so; a page that is switched
 * off names the reason the route returned.
 *
 * Since an internal task a read never regenerates: the rewrite is a background job. So "behind its
 * units" and "being rewritten" are two different sentences here, and a rewrite that failed is said
 * out loud rather than left to look like an ordinary stale page.
 */

import { useFormatter, useTranslations } from 'next-intl'
import { Badge, type BadgeProps } from '@/design-system'
import {
  wikiOmissionReasonLabel,
  wikiGenerationReasonLabel,
  wikiVirtualSourceLabel,
} from '@/components/knowledge/wiki-code-labels'
import { cn } from '@/lib/utils'
import type { ObjectWikiGenerationState, ObjectWikiPage } from '@sara/contracts'
import styles from './knowledge.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export type ObjectWikiChromeState = 'loading' | ObjectWikiGenerationState['state']

export interface ObjectWikiStatusChromeProps {
  state: ObjectWikiChromeState
  generation?: ObjectWikiGenerationState | null
  coverage?: ObjectWikiPage['coverage'] | null
  /**
   * The page subject's family. Only the census sentence reads it: "conversations with this
   * contact" is false on a company page, whose threads are those its contacts take part in.
   * Absent keeps the contact wording, which is what every caller before the company family got.
   */
  subjectType?: ObjectWikiPage['subject']['object_type']
  className?: string
}

const BADGE_LOOK: Record<ObjectWikiChromeState, Pick<BadgeProps, 'tone' | 'icon'>> = {
  loading: { icon: false },
  current: { tone: 'success' },
  stale: { tone: 'warning' },
  regenerating: { tone: 'info', icon: 'status.running' },
  deterministic: { icon: false },
  disabled: { icon: 'status.blocked' },
  unavailable: { tone: 'danger' },
}

/** A timestamp the projection recorded, or null when it is absent or unparseable. */
function parsedTime(value: string | null | undefined): Date | null {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * The input fingerprint is a 64-character sha256 hex; a status line is not the place for all of it.
 * The shortened form carries the ellipsis so the reader can see it IS shortened, and the full value
 * stays one attribute (and one hover) away — the same rule this file already follows for omission
 * reason codes: labelling or shortening a code must never make it unrecoverable.
 */
function shortFingerprint(value: string): string {
  return value.length > 12 ? `${value.slice(0, 12)}\u2026` : value
}

export function ObjectWikiStatusChrome({
  state,
  generation,
  coverage,
  subjectType,
  className,
}: ObjectWikiStatusChromeProps) {
  const t = useTranslations('knowledge')
  const format = useFormatter()

  const generatedAtValid = parsedTime(generation?.generated_at)
  const unitCount = coverage?.unit_count ?? 0
  const regeneration = generation?.regeneration ?? null
  // `null` means nothing is stored, which is not the same answer as "behind by 0" — so it stays
  // `null` all the way to the render and gets its own sentence there. Coercing it to 0 (which this
  // file did until 's follow-up) hid the counter line entirely and turned "we do
  // not know how far behind this page is" into the much stronger "it is not behind".
  const unitsBehind = regeneration?.units_newer_than_page ?? null

  function sentence(): string {
    switch (state) {
      case 'loading':
        return t('wiki.status.loading')
      case 'current':
        return generatedAtValid
          ? t('wiki.status.current', {
              relative: format.relativeTime(generatedAtValid),
              count: unitCount,
            })
          : t('wiki.status.currentUnknownTime', { count: unitCount })
      case 'stale': {
        // `stale` now means: behind its units and nothing is rewriting it. A rewrite that failed is
        // named with the reason the job recorded, never hidden behind the plain stale sentence.
        if (regeneration?.status === 'failed') {
          return regeneration.last_error_reason
            ? t('wiki.status.staleFailed', { reason: regeneration.last_error_reason })
            : t('wiki.status.staleFailedUnknownReason')
        }
        return t('wiki.status.stale')
      }
      case 'regenerating': {
        if (regeneration?.status === 'running') {
          const startedAt = parsedTime(regeneration.started_at)
          return startedAt
            ? t('wiki.status.regeneratingRunning', { relative: format.relativeTime(startedAt) })
            : t('wiki.status.regeneratingRunningUnknownTime')
        }
        if (regeneration?.status === 'queued') {
          const queuedAt = parsedTime(regeneration.queued_at)
          return queuedAt
            ? t('wiki.status.regeneratingQueued', { relative: format.relativeTime(queuedAt) })
            : t('wiki.status.regeneratingQueuedUnknownTime')
        }
        // The job block says neither queued nor running: say only what the state itself carries.
        return t('wiki.status.regenerating')
      }
      case 'deterministic':
        // Since 0851 this state also covers a page that has never been written and whose rewrite is
        // not running -- including one whose rewrite failed. "Assistant rendering is off" would be
        // the wrong sentence there, and a failed rewrite must never read as a deliberate setting.
        if (regeneration?.status === 'failed') {
          const failedAt = parsedTime(regeneration.last_error_at)
          return failedAt
            ? t('wiki.status.notWrittenFailed', {
                relative: format.relativeTime(failedAt),
                reason: regeneration.last_error_reason ?? '',
              })
            : t('wiki.status.notWrittenFailedUnknownTime', {
                reason: regeneration.last_error_reason ?? '',
              })
        }
        return t('wiki.status.deterministic')
      case 'disabled':
        return t('wiki.status.disabled')
      case 'unavailable':
      default:
        return t('wiki.status.unavailable')
    }
  }

  // The census. It rides in the same counter line as the units and the sources
  // because it is the denominator for both: "7 units" over one conversation and "7 units" over all
  // 194 of them are different pages, and only this fragment tells them apart.
  const participation = coverage?.participation ?? null

  const coverageParts: string[] = []
  if (coverage) {
    coverageParts.push(t('wiki.coverage.units', { count: coverage.unit_count }))
    coverageParts.push(t('wiki.coverage.sources', { count: coverage.source_count }))
    if (participation) {
      coverageParts.push(
        t('wiki.coverage.participation', {
          covered: participation.covered,
          considered: participation.considered,
        })
      )
    }
    if (coverage.contested_count > 0) {
      coverageParts.push(t('wiki.coverage.contested', { count: coverage.contested_count }))
    }
    // The reason is a machine token (`unit_budget_exceeded`), and it used to be interpolated here
    // verbatim — in German too. It is labelled now; a token this build has no
    // label for still reaches the reader inside the generic sentence, never dropped.
    for (const omission of coverage.omitted) {
      coverageParts.push(
        t('wiki.coverage.omitted', {
          count: omission.count,
          reason: wikiOmissionReasonLabel(t, omission.reason),
        })
      )
    }
  }

  return (
    <div
      className={cn(`${styles.text} flex flex-col gap-2`, className)}
      data-testid="object-wiki-status"
      data-state={state}
      role="status"
      aria-label={t('wiki.status.label')}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge size="xs" {...BADGE_LOOK[state]}>
          {t(`wiki.status.badge.${state}`)}
        </Badge>
        <span className="text-sara-color-text-muted">{sentence()}</span>
      </div>

      {/*
        The page's own age, said once, in the same place, in EVERY state. It used to appear only in
        the `current` sentence and inside the units-behind line, so a `stale`, `deterministic`,
        `disabled` or `unavailable` page told the reader it was behind its units without ever saying
        by how long — and nothing sweeps for stale pages, so that difference is the whole staleness
        question. The absolute timestamp is deliberate: the `current` sentence already gives the
        relative one, and "written 9 Sept at 10:14" is the falsifiable half.
      */}
      {state !== 'loading' ? (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="object-wiki-generated-at"
          data-generated-at={generation?.generated_at ?? ''}
        >
          {generatedAtValid
            ? t('wiki.status.generatedAt', {
                datetime: formatDisplayStamp(null, generatedAtValid, undefined, { style: STAMP.medium, plain: true }),
              })
            : t('wiki.status.generatedAtUnknown')}
        </p>
      ) : null}

      {generation?.reason ? (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="object-wiki-status-reason"
          data-reason-code={generation.reason}
        >
          {t('wiki.status.reason', { reason: wikiGenerationReasonLabel(t, generation.reason) })}
        </p>
      ) : null}

      {unitsBehind !== null && unitsBehind > 0 ? (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="object-wiki-units-behind"
        >
          {generatedAtValid
            ? t('wiki.status.unitsBehind', {
                count: unitsBehind,
                relative: format.relativeTime(generatedAtValid),
              })
            : t('wiki.status.unitsBehindUnknownTime', { count: unitsBehind })}
        </p>
      ) : null}

      {/*
        Nothing is stored for the counter. That is a third answer, not the second one: `current`
        already carries "not behind" in its own badge, so this sentence is only worth making where
        being behind is actually in question.
      */}
      {generation && unitsBehind === null && state !== 'loading' && state !== 'current' ? (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="object-wiki-units-behind-unknown"
        >
          {t('wiki.status.unitsBehindUnknown')}
        </p>
      ) : null}

      {coverageParts.length > 0 ? (
        <p
          className={`${styles.meta} min-w-0 break-words text-sara-color-text-muted`}
          data-testid="object-wiki-coverage"
          // The raw codes stay one attribute away, so a labelled sentence is still quotable in a
          // bug report. Labelling a token must not make it unrecoverable.
          data-omitted-reasons={coverage?.omitted.map((omission) => omission.reason).join(' ')}
        >
          {coverageParts.join(' · ')}
        </p>
      ) : null}

      {coverage?.virtual_sources?.map((source) => (
        // A page computed from a canonical record says so (AU6.initiative-wiki): which record,
        // how many facts, what the record did not carry — or that it could not be read. The
        // producer discloses it; without this line the disclosure would exist and never be seen.
        <p
          key={source.provider_key}
          className={`${styles.meta} min-w-0 break-words text-sara-color-text-muted`}
          data-testid="object-wiki-virtual-source"
          data-provider-key={source.provider_key}
          data-status={source.status}
          data-reason={source.reason}
          data-absent={source.absent.map((entry) => `${entry.field}:${entry.reason}`).join(' ')}
        >
          {wikiVirtualSourceLabel(t, source)}
        </p>
      ))}

      {/*
        Two different incompletenesses, said separately. "Not every unit reached
        this page" is about the units the page WAS given; the census sentence is about the material
        it was never given, which is the statement the page used not to make at all.
      */}
      {participation && participation.omitted > 0 ? (
        <p
          className={`${styles.meta} min-w-0 break-words text-sara-color-text-muted`}
          data-testid="object-wiki-participation"
          data-considered={participation.considered}
          data-covered={participation.covered}
          data-omitted={participation.omitted}
        >
          {t(
            subjectType === 'company'
              ? 'wiki.coverage.participationIncompleteCompany'
              : 'wiki.coverage.participationIncomplete',
            {
              covered: participation.covered,
              considered: participation.considered,
              omitted: participation.omitted,
            }
          )}
        </p>
      ) : null}

      {coverage && !coverage.complete ? (
        <p className={`${styles.meta} text-sara-color-text-muted`}>
          {t('wiki.coverage.incomplete')}
        </p>
      ) : null}

      {generation ? (
        <p
          className={`${styles.meta} flex flex-wrap gap-x-2 text-sara-color-text-muted`}
          data-testid="object-wiki-counters"
        >
          <span>
            {t('wiki.coverage.counters', {
              accepted: generation.llm_items_accepted,
              deterministic: generation.deterministic_items,
              dropped: Object.values(generation.llm_items_dropped).reduce(
                (total, count) => total + count,
                0
              ),
            })}
          </span>
          {generation.model ? (
            <span>
              {t('wiki.status.model', {
                provider: generation.model.provider,
                model: generation.model.name,
              })}
            </span>
          ) : null}
          {/*
            Which input version produced this page. Both values were on the wire and neither had a
            consumer anywhere in the app — `wiki.status.renderer` was a translated string with no
            call site at all. "Generated three days ago" is only falsifiable once the reader can
            name the inputs and the renderer it was generated FROM.
          */}
          <span data-testid="object-wiki-renderer">
            {t('wiki.status.renderer', { version: generation.renderer_version })}
          </span>
          <span
            data-testid="object-wiki-fingerprint"
            data-fingerprint={generation.fingerprint ?? ''}
            title={generation.fingerprint ?? undefined}
          >
            {generation.fingerprint
              ? t('wiki.status.fingerprint', {
                  fingerprint: shortFingerprint(generation.fingerprint),
                })
              : t('wiki.status.fingerprintUnknown')}
          </span>
        </p>
      ) : null}
    </div>
  )
}
