'use client'

import { useState, type FormEvent } from 'react'
import { useFormatter, useTranslations } from 'next-intl'

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
} from '@/design-system'

import styles from './DecisionsPanel.module.css'

/**
 * The decisions recorded by the workspace's installed dev-control plugin (D3, PLG-L06 partial).
 *
 * **Five outcomes are kept apart, and only one of them means there is nothing recorded:** not
 * loaded yet, the request failed, dev-control is not installed, dev-control is installed but too
 * old to store decisions, and the list loaded. A single empty state for all five tells the owner
 * the list is clear at the moment it knows least.
 *
 * Changing a decided decision is a new decision (the `answerDecision` rule of the decision
 * contract), so this surface only records; superseding happens by recording the replacement.
 *
 * PLG-L06: a decision can be *asked* -- two to four options, each with its consequence, and the
 * recipients it is asked of. An open asked decision shows one answer button per option; a decided
 * one shows which option was chosen. What an answer may be is the plugin's rule, not this page's.
 */

export const DECISIONS_NAMESPACE = 'settings.decisions' as const

export type DecisionStatusValue = 'proposed' | 'decided' | 'superseded'

export interface DecisionOptionView {
  readonly id: string
  readonly label: string
  readonly consequence?: string
}

export interface DecisionRecipientView {
  readonly kind: string
  readonly id: string
  readonly label: string
}

export interface DecisionAnswerView {
  readonly optionId: string
  readonly answeredBy: string
  readonly answeredAtMs: number
}

export interface DecisionView {
  readonly id: string
  readonly title: string
  readonly question: string
  readonly status: DecisionStatusValue
  readonly decision: string
  /** ISO timestamp; null while proposed. */
  readonly decidedAt: string | null
  /** Absent or empty for a decision recorded as text. */
  readonly options?: readonly DecisionOptionView[]
  readonly recipients?: readonly DecisionRecipientView[]
  readonly answer?: DecisionAnswerView | null
}

export type DecisionsLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly reason: string }
  | {
      readonly status: 'not-installed'
      /** The state of a dev-control installation that exists but is not active, if any. */
      readonly installationState: string | null
    }
  | { readonly status: 'update-required'; readonly requiredVersion: string }
  | {
      readonly status: 'loaded'
      readonly decisions: readonly DecisionView[]
      readonly truncated: boolean
    }

export type NewDecision =
  | {
      readonly kind: 'record'
      readonly title: string
      readonly status: DecisionStatusValue
      readonly decision: string
    }
  | {
      readonly kind: 'ask'
      readonly title: string
      readonly question: string
      readonly options: readonly { readonly label: string; readonly consequence: string }[]
      /** Free-text labels of whom the decision is asked. */
      readonly recipients: readonly string[]
    }

const STATUSES: readonly DecisionStatusValue[] = ['proposed', 'decided', 'superseded']
const MIN_OPTIONS = 2
const MAX_OPTIONS = 4

const Notice = ({ title, detail }: { title: string; detail: string }) => (
  <EmptyState state="empty" icon="navigation.decisions" title={title} description={detail} />
)

/** The list is on its way: the shape of the entries, and the sentence for assistive technology. */
const LoadingList = ({ title, detail }: { title: string; detail: string }) => (
  <div className={styles.list} role="status" aria-busy="true">
    <span className="sr-only">
      {title}. {detail}
    </span>
    {[0, 1, 2].map((row) => (
      <Card key={row} size="sm" aria-hidden="true">
        <div className={styles.entry}>
          <span className={styles.lineShort}>
            <Skeleton size="sm" />
          </span>
          <Skeleton size="xs" />
        </div>
      </Card>
    ))}
  </div>
)

function CreateDecisionForm({ onCreate }: { onCreate: (decision: NewDecision) => Promise<void> }) {
  const t = useTranslations(DECISIONS_NAMESPACE)
  const [kind, setKind] = useState<NewDecision['kind']>('ask')
  const [title, setTitle] = useState('')
  const [status, setStatus] = useState<DecisionStatusValue>('decided')
  const [decision, setDecision] = useState('')
  const [question, setQuestion] = useState('')
  const emptyOptions = () =>
    Array.from({ length: MIN_OPTIONS }, () => ({ label: '', consequence: '' }))
  const [options, setOptions] = useState(emptyOptions)
  const [recipients, setRecipients] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const recipientLabels = recipients
    .split(',')
    .map((label) => label.trim())
    .filter((label) => label.length > 0)
  const filledOptions = options
    .map((option) => ({ label: option.label.trim(), consequence: option.consequence.trim() }))
    .filter((option) => option.label.length > 0)

  const incomplete =
    title.trim().length === 0 ||
    (kind === 'record'
      ? status === 'decided' && decision.trim().length === 0
      : question.trim().length === 0 ||
        filledOptions.length < MIN_OPTIONS ||
        recipientLabels.length === 0)

  const setOption = (index: number, field: 'label' | 'consequence', value: string) =>
    setOptions((current) =>
      current.map((option, at) => (at === index ? { ...option, [field]: value } : option))
    )

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (incomplete || busy) return
    setBusy(true)
    setFailed(false)
    try {
      await onCreate(
        kind === 'record'
          ? { kind, title: title.trim(), status, decision: decision.trim() }
          : {
              kind,
              title: title.trim(),
              question: question.trim(),
              options: filledOptions,
              recipients: recipientLabels,
            }
      )
      setTitle('')
      setDecision('')
      setStatus('decided')
      setQuestion('')
      setOptions(emptyOptions())
      setRecipients('')
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <form
        method="post"
        onSubmit={submit}
        className={styles.form}
        aria-label={t('create.ariaLabel')}
      >
        <div className={styles.choice}>
          <span className={styles.label} aria-hidden="true">
            {t('create.kind')}
          </span>
          <SegmentedControl
            label={t('create.kind')}
            value={kind}
            onValueChange={(value) => setKind(value as NewDecision['kind'])}
            options={[
              { value: 'ask', label: t('create.kindAsk') },
              { value: 'record', label: t('create.kindRecord') },
            ]}
          />
        </div>
        <Field label={t('create.title')}>
          <Input
            value={title}
            maxLength={500}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t('create.titlePlaceholder')}
          />
        </Field>
        {kind === 'record' ? (
          <>
            <div className={styles.choice}>
              <span className={styles.label} aria-hidden="true">
                {t('create.status')}
              </span>
              <Select
                value={status}
                onValueChange={(value) => setStatus(value as DecisionStatusValue)}
              >
                <SelectTrigger aria-label={t('create.status')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STATUSES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {t(`status.${value}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Field label={t('create.decision')}>
              <Textarea
                rows={3}
                value={decision}
                maxLength={4000}
                onChange={(event) => setDecision(event.target.value)}
                placeholder={t('create.decisionPlaceholder')}
              />
            </Field>
          </>
        ) : (
          <>
            <Field label={t('create.question')}>
              <Textarea
                rows={2}
                value={question}
                maxLength={4000}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder={t('create.questionPlaceholder')}
              />
            </Field>
            <fieldset className={styles.options}>
              <legend className={styles.label}>{t('create.options')}</legend>
              {options.map((option, index) => (
                <div key={index} className={styles.option}>
                  <Input
                    aria-label={t('create.optionLabel', { number: index + 1 })}
                    value={option.label}
                    maxLength={500}
                    onChange={(event) => setOption(index, 'label', event.target.value)}
                    placeholder={t('create.optionLabel', { number: index + 1 })}
                  />
                  <Input
                    aria-label={t('create.optionConsequence', { number: index + 1 })}
                    value={option.consequence}
                    maxLength={2000}
                    onChange={(event) => setOption(index, 'consequence', event.target.value)}
                    placeholder={t('create.consequencePlaceholder')}
                  />
                </div>
              ))}
              {options.length < MAX_OPTIONS ? (
                <div>
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.create"
                    onClick={() =>
                      setOptions((current) => [...current, { label: '', consequence: '' }])
                    }
                  >
                    {t('create.addOption')}
                  </Button>
                </div>
              ) : null}
            </fieldset>
            <Field label={t('create.recipients')} description={t('create.recipientsPlaceholder')}>
              <Input
                value={recipients}
                maxLength={2000}
                onChange={(event) => setRecipients(event.target.value)}
              />
            </Field>
          </>
        )}
        <div>
          <Button type="submit" loading={busy} disabled={incomplete}>
            {t(kind === 'ask' ? 'create.submitAsk' : 'create.submit')}
          </Button>
        </div>
        {failed ? (
          <Alert
            density="compact"
            tone="danger"
            icon="status.error"
            description={t('create.failed')}
          />
        ) : null}
      </form>
    </Card>
  )
}

/** A raw id is not a name; this shortens it so it reads as "some id", not as a stray UUID. */
function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id
}

function DecisionCard({
  decision,
  onAnswer,
  currentUserId,
}: {
  decision: DecisionView
  onAnswer?: (decisionId: string, optionId: string) => Promise<void>
  currentUserId?: string | null
}) {
  const t = useTranslations(DECISIONS_NAMESPACE)
  const format = useFormatter()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const options = decision.options ?? []
  const recipients = decision.recipients ?? []
  const chosen = decision.answer?.optionId ?? null
  const answerable = onAnswer !== undefined && decision.status === 'proposed' && options.length > 1

  const answer = async (optionId: string) => {
    if (!onAnswer || busy) return
    setBusy(true)
    setFailed(false)
    try {
      await onAnswer(decision.id, optionId)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <li data-testid={`decision-${decision.id}`}>
      <Card size="sm">
        <div className={styles.entry}>
          <div className={styles.head}>
            <span className={styles.title}>{decision.title}</span>
            <Badge
              size="xs"
              tone={
                decision.status === 'proposed'
                  ? 'warning'
                  : decision.status === 'decided'
                    ? 'success'
                    : 'neutral'
              }
              icon={decision.status === 'superseded' ? false : undefined}
            >
              {decision.status === 'proposed' && options.length > 1
                ? t('open')
                : t(`status.${decision.status}`)}
              {decision.decidedAt === null
                ? ''
                : decision.status === 'decided'
                  ? ` · ${format.dateTime(new Date(decision.decidedAt), { dateStyle: 'medium' })}`
                  : ` · ${t('decidedAt', {
                      date: format.dateTime(new Date(decision.decidedAt), { dateStyle: 'medium' }),
                    })}`}
            </Badge>
          </div>
          {decision.question.length === 0 ? null : (
            <p className={styles.quiet}>{decision.question}</p>
          )}
          {recipients.length === 0 ? null : (
            <p className={styles.quiet}>
              {t('askedOf', {
                recipients: recipients.map((recipient) => recipient.label).join(', '),
              })}
            </p>
          )}
          {decision.answer === null || decision.answer === undefined ? null : (
            <p className={styles.quiet}>
              {t('answeredBy', {
                name:
                  currentUserId !== null &&
                  currentUserId !== undefined &&
                  decision.answer.answeredBy === currentUserId
                    ? t('answeredByYou')
                    : shortId(decision.answer.answeredBy),
                date: format.dateTime(new Date(decision.answer.answeredAtMs), {
                  dateStyle: 'medium',
                }),
              })}
            </p>
          )}
          {options.length === 0 ? (
            decision.decision.length === 0 ? null : (
              <p
                className={styles.text}
                data-superseded={decision.status === 'superseded' || undefined}
              >
                {decision.decision}
              </p>
            )
          ) : (
            <ul className={styles.answers}>
              {options.map((option) => (
                <li
                  key={option.id}
                  className={styles.answer}
                  data-chosen={option.id === chosen || undefined}
                >
                  <div className={styles.answerText}>
                    <p className={styles.answerLabel}>
                      <span className={styles.text}>{option.label}</span>
                      {option.id === chosen ? (
                        <Badge size="xs" tone="success">
                          {t('chosen')}
                        </Badge>
                      ) : null}
                    </p>
                    {option.consequence ? (
                      <p className={styles.quiet}>
                        {t('consequence', { consequence: option.consequence })}
                      </p>
                    ) : null}
                  </div>
                  {answerable ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => void answer(option.id)}
                      aria-label={t('answerWith', { option: option.label })}
                    >
                      {t('answer')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {failed ? (
            <Alert
              density="compact"
              tone="danger"
              icon="status.error"
              description={t('answerFailed')}
            />
          ) : null}
        </div>
      </Card>
    </li>
  )
}

export function DecisionsPanel({
  state,
  onCreate,
  onAnswer,
  currentUserId,
}: {
  state: DecisionsLoadState
  onCreate?: (decision: NewDecision) => Promise<void>
  onAnswer?: (decisionId: string, optionId: string) => Promise<void>
  /** The session user's id, resolved by the caller. Used only to render "you" for an own answer. */
  currentUserId?: string | null
}) {
  const t = useTranslations(DECISIONS_NAMESPACE)
  if (state.status === 'loading') {
    return <LoadingList title={t('loading.title')} detail={t('loading.detail')} />
  }
  if (state.status === 'failed') {
    return (
      <Notice title={t('failed.title')} detail={t('failed.detail', { reason: state.reason })} />
    )
  }
  if (state.status === 'not-installed') {
    return (
      <Notice
        title={t('notInstalled.title')}
        detail={
          state.installationState === null
            ? t('notInstalled.detail')
            : t('notInstalled.inactive', { state: state.installationState })
        }
      />
    )
  }
  if (state.status === 'update-required') {
    return (
      <Notice
        title={t('updateRequired.title')}
        detail={t('updateRequired.detail', { version: state.requiredVersion })}
      />
    )
  }

  return (
    <div className={styles.panel}>
      {onCreate ? <CreateDecisionForm onCreate={onCreate} /> : null}

      {state.decisions.length === 0 ? (
        <Notice title={t('empty.title')} detail={t('empty.detail')} />
      ) : (
        <ul className={styles.list} data-testid="decision-list">
          {state.decisions.map((decision) => (
            <DecisionCard
              key={decision.id}
              decision={decision}
              currentUserId={currentUserId}
              {...(onAnswer ? { onAnswer } : {})}
            />
          ))}
        </ul>
      )}
      {state.truncated ? (
        <p className={styles.quiet} data-testid="truncated">
          {t('truncated')}
        </p>
      ) : null}
    </div>
  )
}
