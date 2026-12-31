'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  EmptyState,
  PanelCard,
  Separator,
  Skeleton,
  cn,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  getInboundEmailMessageDetail,
  InboundEmailRequestError,
  isForbidden,
  type InboundEmailBand,
  type InboundEmailFactor,
  type InboundEmailMessageDetail,
  type InboundEmailTrustLevel,
} from '@/lib/api/settings-inbound-email'

import { AbsenceNotice } from './AbsenceNotice'
import styles from './inbound-email.module.css'
import {
  formatConfidence,
  formatDateTime,
  formatScore,
  SETTINGS_INBOUND_EMAIL_NAMESPACE,
  type InboundEmailFormatter,
  type InboundEmailTranslator,
} from './messages'
import { VerdictBadge, verdictSentence } from './VerdictBadge'

/**
 * One message, explained top to bottom in the order the system decided (spec §5).
 *
 * The invariant this component exists to hold: when a stage produced no result the block says so
 * and nothing is put in its place. No value is borrowed from a neighbouring stage, and nothing is
 * computed here — this surface carries decisions, it never makes them.
 */

const BAND_LABEL_KEY: Record<InboundEmailBand, string> = {
  high: 'rating.band.high',
  normal: 'rating.band.normal',
  low: 'rating.band.low',
}

const TRUST_LABEL_KEY: Record<InboundEmailTrustLevel, string> = {
  trusted: 'intake.trustLevel.trusted',
  mixed: 'intake.trustLevel.mixed',
  untrusted: 'intake.trustLevel.untrusted',
  unknown: 'intake.trustLevel.unknown',
}

/** Derived rather than imported: the API client does not re-export the advanced block type. */
type AdvancedBlock = InboundEmailMessageDetail['advanced']

const ADVANCED_GROUPS = [
  'blocking',
  'importance',
  'relevance',
  'routing',
  'autonomy',
  'lean',
  'read_only',
] as const

/** Look up a message key and report whether the catalogue actually had it. */
function lookup(t: InboundEmailTranslator, key: string): string | null {
  return t.has(key) ? t(key) : null
}

/** A machine code turned into a named factor, or null when the product has no name for it yet. */
export function factorLabel(code: string, t: InboundEmailTranslator): string | null {
  return lookup(t, `factor.${code}`)
}

function normaliseMachineValue(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, '_')
}

function NamedFactorList({ factors }: { factors: InboundEmailFactor[] }) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const format = useFormatter()
  if (factors.length === 0) {
    return <p className={styles.secondary}>{t('intake.noFactors')}</p>
  }
  const hasUnnamed = factors.some((factor) => factorLabel(factor.code, t) === null)
  return (
    <div className={styles.stack}>
      <ul className={styles.list}>
        {factors.map((factor) => {
          const label = factorLabel(factor.code, t)
          const score = formatScore(format, factor.value)
          return (
            <li key={factor.code} className={cn(styles.pair, styles.text)}>
              <span>
                {label ?? t('factor.unnamed')}
                {label ? null : (
                  <>
                    {' '}
                    <code className={styles.code}>{factor.code}</code>
                  </>
                )}
              </span>
              {score === null ? null : (
                <span className={cn(styles.secondary, styles.number)}>{score}</span>
              )}
            </li>
          )
        })}
      </ul>
      {hasUnnamed ? <p className={styles.meta}>{t('factor.unnamedNote')}</p> : null}
    </div>
  )
}

function CodeList({ codes }: { codes: string[] }) {
  if (codes.length === 0) return null
  return <NamedFactorList factors={codes.map((code) => ({ code, value: null }))} />
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.fact}>
      <dt className={styles.secondary}>{label}</dt>
      <dd className={styles.text}>{children}</dd>
    </div>
  )
}

function advancedValueText(
  value: unknown,
  t: InboundEmailTranslator,
  format: InboundEmailFormatter
): string {
  if (value === null || value === undefined) return t('advanced.notRecorded')
  if (typeof value === 'boolean') {
    return t(value ? 'advanced.value.true' : 'advanced.value.false')
  }
  if (typeof value === 'number') {
    return formatScore(format, value) ?? t('advanced.notRecorded')
  }
  if (typeof value === 'string') {
    return value.length > 0 ? value : t('advanced.notRecorded')
  }
  return JSON.stringify(value)
}

/**
 * What a stage's `matches_current` is allowed to say. `null` is neither of the other two: the row
 * stamped no hash, so the comparison has no answer and the UI says that rather than picking one.
 */
function matchesCurrentText(matches: boolean | null, t: InboundEmailTranslator): string {
  if (matches === null) return t('advanced.currentValues.unknown')
  return t(matches ? 'advanced.currentValues.unchanged' : 'advanced.currentValues.changed')
}

function AdvancedDisclosure({
  advanced,
  recordedStatuses,
}: {
  advanced: AdvancedBlock
  recordedStatuses: Array<{ stageKey: string; status: string | null }>
}) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const format = useFormatter()
  const timestamps: Array<{ key: string; value: string | null }> = [
    { key: 'advanced.field.receivedAt', value: advanced.timestamps.received_at },
    { key: 'advanced.field.intakeProcessedAt', value: advanced.timestamps.intake_processed_at },
    { key: 'advanced.field.topicProcessedAt', value: advanced.timestamps.topic_processed_at },
    { key: 'advanced.field.ratingProcessedAt', value: advanced.timestamps.rating_processed_at },
  ]

  // Only a stage that positively differs earns the sentence. A stage that recorded no hash cannot
  // support the claim, and the verdict and the evidence above are unaffected either way — which is
  // why this stays inside the disclosure.
  const anyStageChanged = advanced.configuration.some((entry) => entry.matches_current === false)

  return (
    <Accordion type="single" collapsible variant="card">
      <AccordionItem value="advanced">
        <AccordionTrigger description={t('advanced.description')}>
          {t('advanced.heading')}
        </AccordionTrigger>
        <AccordionContent contentClassName={styles.stackLoose}>
          <section className={styles.stack}>
            <h3 className={styles.strong}>{t('advanced.effectiveValues')}</h3>
            {anyStageChanged ? (
              <Alert
                tone="info"
                icon="status.info"
                data-testid="inbound-email-advanced-config-changed"
              >
                <AlertDescription>{t('advanced.currentValues.changedNotice')}</AlertDescription>
              </Alert>
            ) : null}
            {ADVANCED_GROUPS.map((group) => {
              const entries = Object.entries(advanced.effective_values[group])
              return (
                <PanelCard key={group} as="h4" tone="inset" title={t(`advanced.group.${group}`)}>
                  {entries.length === 0 ? (
                    <p className={styles.meta}>{t('advanced.noValues')}</p>
                  ) : (
                    <dl className={styles.facts}>
                      {entries.map(([key, value]) => (
                        <div key={key} className={styles.pair}>
                          <dt>
                            <code className={styles.code}>{key}</code>
                          </dt>
                          <dd className={cn(styles.meta, styles.number)}>
                            {advancedValueText(value, t, format)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </PanelCard>
              )
            })}
          </section>

          <section className={styles.stack}>
            <h3 className={styles.strong}>{t('advanced.configuration')}</h3>
            {advanced.configuration.map((entry) => (
              <PanelCard
                key={entry.stage}
                as="h4"
                tone="inset"
                title={t(`advanced.stage.${entry.stage}`)}
              >
                <dl className={styles.facts}>
                  <Field label={t('advanced.field.configHash')}>
                    {entry.config_hash ?? t('advanced.notRecorded')}
                  </Field>
                  <Field label={t('advanced.field.configVersion')}>
                    {entry.config_version ?? t('advanced.notRecorded')}
                  </Field>
                  <Field label={t('advanced.field.laneVersion')}>
                    {entry.lane_version ?? t('advanced.notRecorded')}
                  </Field>
                  <Field label={t('advanced.currentValues.label')}>
                    {matchesCurrentText(entry.matches_current, t)}
                  </Field>
                </dl>
              </PanelCard>
            ))}
          </section>

          {recordedStatuses.length > 0 ? (
            <section className={styles.stack}>
              <h3 className={styles.strong}>{t('advanced.recordedStatus')}</h3>
              <dl className={styles.facts}>
                {recordedStatuses.map((entry) => (
                  <Field key={entry.stageKey} label={t(entry.stageKey)}>
                    {entry.status ?? t('advanced.notRecorded')}
                  </Field>
                ))}
              </dl>
            </section>
          ) : null}

          <section className={styles.stack}>
            <h3 className={styles.strong}>{t('advanced.timestamps')}</h3>
            <dl className={styles.facts}>
              {timestamps.map((entry) => (
                <Field key={entry.key} label={t(entry.key)}>
                  {formatDateTime(format, entry.value) ?? t('advanced.notRecorded')}
                </Field>
              ))}
            </dl>
          </section>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

export interface InboundEmailMessagePanelProps {
  /** Empty or unusable ids render the not-found state rather than calling the API. */
  messageId: string
  loadMessage?: typeof getInboundEmailMessageDetail
}

function isUsableId(messageId: string): boolean {
  const trimmed = messageId.trim()
  return trimmed.length > 0 && trimmed.length <= 200
}

export function InboundEmailMessagePanel({
  messageId,
  loadMessage = getInboundEmailMessageDetail,
}: InboundEmailMessagePanelProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const format = useFormatter()
  const usableId = isUsableId(messageId)
  const [detail, setDetail] = useState<InboundEmailMessageDetail | null>(null)
  const [loading, setLoading] = useState(usableId)
  const [error, setError] = useState<unknown>(null)

  const load = useCallback(async () => {
    if (!usableId) return
    setLoading(true)
    setError(null)
    try {
      setDetail(await loadMessage({ id: messageId.trim() }))
    } catch (caught) {
      setError(caught)
    } finally {
      setLoading(false)
    }
  }, [loadMessage, messageId, usableId])

  useEffect(() => {
    void load()
  }, [load])

  const notFound = !usableId || (error instanceof InboundEmailRequestError && error.status === 404)

  if (notFound) {
    return (
      <EmptyState
        state="empty"
        icon="entity.email"
        title={t('state.notFound')}
        description={t('state.notFoundDescription')}
      />
    )
  }

  /* A forbidden state must not offer the action it forbids: no retry here. */
  if (isForbidden(error)) {
    return (
      <EmptyState
        state="forbidden"
        title={t('state.forbidden')}
        description={t('state.forbiddenDescription')}
      />
    )
  }

  if (loading && !detail) {
    return (
      <div className={styles.page} role="status" aria-label={t('state.loadingMessage')}>
        {[0, 1, 2].map((index) => (
          <Card key={index} className={styles.stack}>
            <Skeleton size="sm" className={styles.skeletonTitle} />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </Card>
        ))}
      </div>
    )
  }

  if (error && !detail) {
    return (
      <Alert tone="danger" icon="status.error">
        <div className={styles.rowBetween}>
          <span>
            {error instanceof Error && error.message.trim().length > 0
              ? error.message
              : t('state.error')}
          </span>
          <Button
            variant="secondary"
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => void load()}
          >
            {t('state.errorRetry')}
          </Button>
        </div>
      </Alert>
    )
  }

  if (!detail) return null

  const sender =
    detail.message.sender.name ?? detail.message.sender.address ?? t('overview.unknownSender')
  const subject = detail.message.subject?.trim()

  const recordedStatuses = [
    detail.intake
      ? null
      : { stageKey: 'advanced.stage.intake', status: detail.intake_absence?.source_status ?? null },
    detail.topic
      ? null
      : { stageKey: 'advanced.stage.topic', status: detail.topic_absence?.source_status ?? null },
    detail.rating
      ? null
      : { stageKey: 'advanced.stage.rating', status: detail.rating_absence?.source_status ?? null },
  ].filter((entry): entry is { stageKey: string; status: string | null } => entry !== null)

  const spamAction = detail.security.action
  const spamActionLabel = spamAction
    ? (lookup(t, `security.actionValue.${normaliseMachineValue(spamAction)}`) ?? spamAction)
    : null
  const spamScore = formatScore(format, detail.security.score)

  return (
    <div className={styles.page}>
      {/* 1. Verdict */}
      <SettingsGroup
        padded
        title={t('verdict.heading')}
        description={verdictSentence(detail.verdict, t)}
        wrapDescription
      >
        <VerdictBadge verdict={detail.verdict} confidence={detail.confidence} />
        <Separator />
        <dl className={styles.facts}>
          <Field label={t('overview.column.sender')}>{sender}</Field>
          <Field label={t('overview.column.subject')}>
            {subject && subject.length > 0 ? subject : t('overview.noSubject')}
          </Field>
          <Field label={t('overview.column.received')}>
            {formatDateTime(format, detail.message.received_at) ?? t('advanced.notRecorded')}
          </Field>
          <Field label={t('message.excerpt')}>
            {detail.message.excerpt ?? t('message.noExcerpt')}
          </Field>
        </dl>
        <p className={styles.meta}>{t('message.excerptNote')}</p>
      </SettingsGroup>

      {/* 2. Security check */}
      <SettingsGroup
        padded
        title={t('security.heading')}
        description={t(
          detail.security.checked ? 'security.spamChecked' : 'security.spamNotChecked'
        )}
        wrapDescription
      >
        {spamScore === null ? null : (
          <p className={styles.text}>{t('security.score', { value: spamScore })}</p>
        )}
        {spamActionLabel === null ? null : (
          <p className={styles.text}>{t('security.action', { value: spamActionLabel })}</p>
        )}
        <p className={styles.text}>
          {t(`security.authentication.${detail.security.authentication.result}`)}
        </p>
        {detail.security.authentication.mechanisms.length > 0 ? (
          <div className={styles.stack}>
            <h3 className={styles.strong}>{t('security.mechanisms')}</h3>
            <dl className={styles.facts}>
              {detail.security.authentication.mechanisms.map((mechanism) => (
                <Field
                  key={mechanism.name}
                  label={
                    lookup(t, `security.mechanismName.${normaliseMachineValue(mechanism.name)}`) ??
                    mechanism.name
                  }
                >
                  {lookup(
                    t,
                    `security.mechanismResult.${normaliseMachineValue(mechanism.result)}`
                  ) ?? mechanism.result}
                </Field>
              ))}
            </dl>
          </div>
        ) : null}
      </SettingsGroup>

      {/* 3. Intake check */}
      <SettingsGroup
        padded
        title={t('intake.heading')}
      >
        {detail.intake ? (
          <>
            <VerdictBadge verdict={detail.intake.verdict} confidence={detail.intake.confidence} />
            <section className={styles.stack}>
              <div className={styles.row}>
                <h3 className={styles.strong}>{t('intake.trust')}</h3>
                <Badge size="xs" icon={false}>
                  {t(TRUST_LABEL_KEY[detail.intake.trust.level])}
                </Badge>
                {formatScore(format, detail.intake.trust.score) === null ? null : (
                  <span className={styles.meta}>
                    {t('intake.scoreValue', {
                      value: formatScore(format, detail.intake.trust.score) ?? '',
                    })}
                  </span>
                )}
              </div>
              <p className={styles.meta}>{t('intake.factors')}</p>
              <NamedFactorList factors={detail.intake.trust.factors} />
            </section>
            <Separator />
            <section className={styles.stack}>
              <div className={styles.row}>
                <h3 className={styles.strong}>{t('intake.relevance')}</h3>
                {formatScore(format, detail.intake.relevance.score) === null ? null : (
                  <span className={styles.meta}>
                    {t('intake.scoreValue', {
                      value: formatScore(format, detail.intake.relevance.score) ?? '',
                    })}
                  </span>
                )}
              </div>
              <p className={styles.meta}>{t('intake.factors')}</p>
              <NamedFactorList factors={detail.intake.relevance.factors} />
            </section>
            {detail.intake.reasons.length > 0 ? (
              <>
                <Separator />
                <section className={styles.stack}>
                  <h3 className={styles.strong}>{t('intake.reasons')}</h3>
                  <CodeList codes={detail.intake.reasons} />
                </section>
              </>
            ) : null}
          </>
        ) : (
          <AbsenceNotice block="intake" absence={detail.intake_absence} />
        )}
      </SettingsGroup>

      {/* 4. Topic match */}
      <SettingsGroup
        padded
        title={t('topic.heading')}
      >
        {detail.topic ? (
          <>
            {detail.topic.best_match ? (
              <>
                <dl className={styles.facts}>
                  <Field label={t('topic.bestMatch')}>{detail.topic.best_match.name}</Field>
                </dl>
                {formatScore(format, detail.topic.score) === null ? null : (
                  <p className={styles.secondary}>
                    {t('topic.score', {
                      value: formatScore(format, detail.topic.score) ?? '',
                    })}
                  </p>
                )}
              </>
            ) : (
              <p className={styles.secondary}>{t('topic.noMatch')}</p>
            )}
            {detail.topic.route_decision ? (
              <p className={styles.text}>
                {lookup(
                  t,
                  `topic.routeDecision.${normaliseMachineValue(detail.topic.route_decision)}`
                ) ?? detail.topic.route_decision}
              </p>
            ) : null}
            {detail.topic.candidates.length > 0 ? (
              <section className={styles.stack}>
                <h3 className={styles.strong}>{t('topic.otherCandidates')}</h3>
                <ul className={styles.list}>
                  {detail.topic.candidates.map((candidate) => (
                    <li key={candidate.hat.id} className={cn(styles.pair, styles.text)}>
                      <span>{candidate.hat.name}</span>
                      {formatScore(format, candidate.score) === null ? null : (
                        <span className={cn(styles.secondary, styles.number)}>
                          {formatScore(format, candidate.score)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        ) : (
          <AbsenceNotice block="topic" absence={detail.topic_absence} />
        )}
      </SettingsGroup>

      {/* 5. Rating — absent means absent. Nothing here falls back to the intake check. */}
      <SettingsGroup
        padded
        title={t('rating.heading')}
      >
        {detail.rating ? (
          <>
            <dl className={styles.facts}>
              <Field label={t('rating.importance')}>
                {detail.rating.importance.band
                  ? t(BAND_LABEL_KEY[detail.rating.importance.band])
                  : t('advanced.notRecorded')}
                {formatScore(format, detail.rating.importance.score) === null ? null : (
                  <span className={cn(styles.meta, styles.inlineNote)}>
                    {t('rating.scoreValue', {
                      value: formatScore(format, detail.rating.importance.score) ?? '',
                    })}
                  </span>
                )}
              </Field>
              <Field label={t('rating.urgency')}>
                {detail.rating.urgency.band
                  ? t(BAND_LABEL_KEY[detail.rating.urgency.band])
                  : t('advanced.notRecorded')}
                {formatScore(format, detail.rating.urgency.score) === null ? null : (
                  <span className={cn(styles.meta, styles.inlineNote)}>
                    {t('rating.scoreValue', {
                      value: formatScore(format, detail.rating.urgency.score) ?? '',
                    })}
                  </span>
                )}
              </Field>
              <Field label={t('rating.handledBy')}>
                {detail.rating.handled_by ? detail.rating.handled_by.name : t('rating.noHandledBy')}
                {formatScore(format, detail.rating.handled_by_score) === null ? null : (
                  <span className={cn(styles.meta, styles.inlineNote)}>
                    {t('rating.scoreValue', {
                      value: formatScore(format, detail.rating.handled_by_score) ?? '',
                    })}
                  </span>
                )}
              </Field>
            </dl>

            {detail.rating.takeover ? (
              <>
                <Separator />
                <section className={styles.stack}>
                  {detail.rating.takeover.status === 'suggested' ? (
                    <>
                      <h3 className={styles.strong}>{t('rating.takeover.heading')}</h3>
                      {detail.rating.takeover.agent ? (
                        <dl className={styles.facts}>
                          <Field label={t('rating.takeover.agent')}>
                            {detail.rating.takeover.agent.name}
                          </Field>
                        </dl>
                      ) : null}
                      {formatConfidence(format, detail.rating.takeover.confidence) ===
                      null ? null : (
                        <p className={styles.secondary}>
                          {t('rating.takeover.confidence', {
                            value:
                              formatConfidence(format, detail.rating.takeover.confidence) ?? '',
                          })}
                        </p>
                      )}
                    </>
                  ) : (
                    <p className={styles.secondary}>
                      {t(`rating.takeover.${detail.rating.takeover.status}`)}
                    </p>
                  )}
                  {detail.rating.takeover.reasons.length > 0 ? (
                    <div className={styles.stack}>
                      <h4 className={styles.strong}>{t('rating.takeover.reasons')}</h4>
                      <CodeList codes={detail.rating.takeover.reasons} />
                    </div>
                  ) : null}
                </section>
              </>
            ) : null}
          </>
        ) : (
          <AbsenceNotice block="rating" absence={detail.rating_absence} />
        )}
      </SettingsGroup>

      {/* 6. Advanced — collapsed by default, complete when opened. */}
      <AdvancedDisclosure advanced={detail.advanced} recordedStatuses={recordedStatuses} />
    </div>
  )
}
