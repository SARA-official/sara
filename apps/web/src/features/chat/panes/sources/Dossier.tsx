'use client'

/**
 * The dossier result card.
 *
 * D-2: this is a card inside the conversation's 600px measure — not a fourth column and not an
 * overlay. It consumes a backend projection (`DossierView`) and renders it; it never reconstructs a
 * result from an agent run's internal structures (6C.4).
 *
 * Title, summary, facts, claims and quotations are stored content: verbatim, in their own language,
 * never translated and never re-formatted. Only the card's chrome is translated.
 */

import { useFormatter, useTranslations } from 'next-intl'
import { Button, Popover, PopoverTrigger, PopoverContent, SaraIcon } from '@/design-system'

import type {
  DossierEvidenceLink,
  DossierFact,
  DossierSourceRef,
  DossierView,
  EvidenceResearchLifecycleView,
} from './dossier-model'
import { GapPanel, type GapPanelItem } from './GapPanel'
import { MarkdownBody } from '../conversation/MarkdownBody'
import styles from './Dossier.module.css'

export interface DossierProps {
  dossier: DossierView
  /** A published running result is a partial view, never an empty/completed search verdict. */
  interim?: boolean
  /** Inline RunCard title: one line, with the complete stored title available by tap. */
  compactTitle?: boolean
  /** Retained for callers on the prior contract; lifecycle is shown only in the Details fold. */
  lifecycle?: EvidenceResearchLifecycleView
  /** Opens the 412px source peek for a citation. */
  onOpenSource: (ref: DossierSourceRef) => void
  /**
   * The one action offered beside the gaps — "Try that step again". Null when the backend has not
   * said the step can be retried.
   */
  onRetryGaps: (() => void) | null
  /** Export affordances. A null callback hides its affordance rather than showing a dead control. */
  onExportPdf: (() => void) | null
  onExportMarkdown: (() => void) | null
  onDismiss?: (() => void) | null
}

function toGapItem(gap: DossierView['gaps'][number]): GapPanelItem {
  return { id: gap.id, missing: gap.missing, needed: gap.needed ?? null }
}

export function Dossier({
  dossier,
  interim = false,
  compactTitle = false,
  onOpenSource,
  onRetryGaps,
  onExportPdf,
  onExportMarkdown,
  onDismiss = null,
}: DossierProps) {
  const t = useTranslations('chat')
  const format = useFormatter()
  const scope = dossier.sourceCoverage
  const emptyResult = dossier.coverage.sourceCount !== 0 ? '' : scope
    ? t('dossier.coverage.zeroSourcesReadable', {
        searched: scope.searchedSources === null ? t('dossier.coverage.notReported')
          : scope.searchedSources.join(', ') || t('dossier.coverage.noneReported'),
        skipped: scope.skippedSources === null ? t('dossier.coverage.notReported')
          : scope.skippedSources.map(entry => `${entry.source} (${entry.reason})`).join(', ')
            || t('dossier.coverage.noneReported'),
        scope: t(scope.complete === true ? 'dossier.coverage.scopeComplete'
          : scope.complete === false ? 'dossier.coverage.scopeNotComplete' : 'dossier.coverage.notReported'),
        nextStep: scope.nextStep ?? t('dossier.coverage.notReported'),
      })
    : t('dossier.coverage.zeroSources')

  const citation = (source: DossierSourceRef | null) =>
    source ? (
      <Button
        appearance="link"
        aria-label={t('dossier.sourceRefLabel', { ordinal: source.ordinal })}
        onClick={() => onOpenSource(source)}
        size="md"
        tone="accent"
        variant="ghost"
      >
        <span aria-hidden="true">#{source.ordinal}</span>
      </Button>
    ) : null

  return (
    <article
      className={styles.card}
      data-coverage={dossier.coverage.status}
      data-gap-count={dossier.gaps.length}
      data-sara-chat-dossier=""
    >
      <div className={styles.head}>
        <p className={styles.eyebrow}>
          <span className={styles.meta}>
            {dossier.report ? t(`run.reportKind.${dossier.report.kind}`) : interim ? t('run.interimResult')
              : dossier.coverage.status === 'unknown'
              ? t('dossier.metaUnknown')
              : t('dossier.meta', {
                  sources: dossier.coverage.sourceCount,
                  gaps: dossier.coverage.gapCount,
                })}
          </span>
          {onDismiss ? (
            <Button
              aria-label={t('run.dismiss')}
              icon="action.close"
              iconOnly
              onClick={onDismiss}
              size="md"
              variant="ghost"
            />
          ) : null}
        </p>
        {compactTitle ? (
          <details className={styles.titleDisclosure} data-research-title="">
            <summary className={styles.titleToggle}>
              <h2 className={styles.compactTitle}>{dossier.title}</h2>
              <span className={styles.titleChevron}>
                <SaraIcon decorative name="navigation.chevronRight" size="sm" />
              </span>
            </summary>
          </details>
        ) : <h2 className={styles.title}>{dossier.title}</h2>}
        {dossier.report ? (
          <>
            <p className={styles.meta}>{t('run.reportStand', {
              revision: dossier.report.revision,
              at: format.dateTime(new Date(dossier.report.at), {
                day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
                hourCycle: 'h23', timeZone: 'Europe/Vienna',
              }),
            })}</p>
            <MarkdownBody content={dossier.summary} />
            <section aria-label={t('run.reportCoverage')}>
              <p className={styles.coverage}>{t('run.reportCoverage')}</p>
              {(['threads', 'mails', 'attachments'] as const).map((kind) => {
                const bucket = dossier.report!.sourceReview[kind]
                return <p className={styles.coverage} key={kind}>{t('run.sourceReview.readRow', {
                  kind: t(`run.sourceReview.${kind}`),
                  reviewed: bucket.reviewed ?? t('run.sourceReview.unknown'),
                  discovered: bucket.discovered ?? t('run.sourceReview.unknown'),
                  pending: bucket.pending ?? t('run.sourceReview.unknown'),
                  unavailable: bucket.unavailable ?? t('run.sourceReview.unknown'),
                })}</p>
              })}
              <p className={styles.coverage}>{t(dossier.report.sourceReview.total_scope_known === true
                ? 'run.sourceReview.totalKnown' : 'run.sourceReview.totalUnknown')}</p>
            </section>
          </>
        ) : <p className={styles.summary}>{dossier.summary}</p>}
      </div>

      {dossier.facts.length > 0 ? (
        <section className={styles.section}>
          <h3 className={styles.sectionTitle}>{t('dossier.factsTitle')}</h3>
          <ul className={styles.facts}>
            {dossier.facts.map((fact: DossierFact) => (
              <li className={styles.fact} key={fact.id}>
                <span className={styles.factLabel}>{fact.label}</span>
                <span className={styles.factValue}>{fact.value}</span>
                {citation(fact.source)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {dossier.evidence.length > 0 ? (
        <section className={styles.section}>
          <h3 className={styles.sectionTitle}>{t('dossier.evidenceTitle')}</h3>
          <ol className={styles.evidence}>
            {dossier.evidence.map((link: DossierEvidenceLink) => (
              <li className={styles.link} key={link.id}>
                <p className={styles.claim}>{link.claim}</p>
                {link.quote ? (
                  <blockquote className={styles.quote}>
                    <p className={styles.quoteText}>{link.quote}</p>
                    <footer className={styles.quoteFooter}>
                      {link.attribution ? (
                        <span className={styles.attribution}>{link.attribution}</span>
                      ) : null}
                      {citation(link.source)}
                    </footer>
                  </blockquote>
                ) : (
                  <p className={styles.claimCitation}>{citation(link.source)}</p>
                )}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      <p className={styles.coverage}>
        {dossier.report ? t('dossier.coverage.report') : interim
          ? t('dossier.coverage.interim', { sources: dossier.coverage.sourceCount })
          : dossier.coverage.sourceCount === 0
          ? emptyResult
          : dossier.coverage.status === 'unknown'
            ? t('dossier.coverage.unknown')
          : dossier.coverage.status === 'complete'
            ? t('dossier.coverage.complete', { sources: dossier.coverage.sourceCount })
            : t('dossier.coverage.partial', {
                sources: dossier.coverage.sourceCount,
                gaps: dossier.coverage.gapCount,
              })}
      </p>

      {dossier.omittedFindingCount ? (
        <p className={styles.coverage}>
          {t('dossier.coverage.omittedFindings', { count: dossier.omittedFindingCount })}
        </p>
      ) : null}

      {dossier.gaps.length > 0 ? (
        <GapPanel items={dossier.gaps.map(toGapItem)} onRetry={onRetryGaps} />
      ) : null}

      <div className={styles.footer}>
        {dossier.coverageAudit ? (
          <Popover>
            <PopoverTrigger asChild>
              <Button iconOnly icon="status.info" size="md" variant="ghost" aria-label={t('dossier.coverage.auditLabel')} />
            </PopoverTrigger>
            <PopoverContent aria-label={t('dossier.coverage.auditLabel')}>
              <div className={styles.meta} data-research-coverage-audit="">{dossier.coverageAudit}</div>
            </PopoverContent>
          </Popover>
        ) : null}
        {dossier.byline ? <span className={styles.byline}>{dossier.byline}</span> : null}
        {dossier.coverage.sourceCount > 0 && (onExportPdf || onExportMarkdown) ? (
          <div aria-label={t('dossier.export.label')} className={styles.exports} role="group">
            {onExportPdf ? (
              <Button onClick={onExportPdf} size="md" variant="ghost">
                {t('dossier.export.pdf')}
              </Button>
            ) : null}
            {onExportMarkdown ? (
              <Button onClick={onExportMarkdown} size="md" variant="ghost">
                {t('dossier.export.markdown')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  )
}
