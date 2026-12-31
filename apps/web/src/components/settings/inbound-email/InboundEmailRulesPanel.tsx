'use client'

/**
 * The rules view (spec §6): five questions plus the leaning control. Operational values and exact
 * configuration live on the sibling Expert settings owner.
 *
 * Three things this panel is responsible for and must not delegate away:
 *
 * - **It never invents a mapping.** Every named position, every tuple and every diff comes from
 *   `scales.ts` (§6.1). This file contains no backend value.
 * - **It states both consequences of §6.3 before a save is confirmed.** The save button opens a
 *   confirmation that says history will be re-rated; the saver is unreachable without passing it.
 *   Simulation is offered alongside, and a partial simulation says so.
 * - **It never snaps a stored configuration to a preset.** A group that matches no position is
 *   rendered as Custom with its exact values, and stays there until the user picks something.
 *
 * Loader, saver and simulator are injected with real defaults, so the panel is testable without
 * mocking `fetch`.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'

import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  EmptyState,
  Label,
  PanelCard,
  Separator,
  Skeleton,
  StateNotice,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  getInboundEmailRules,
  isForbidden,
  simulateInboundEmailRules,
  updateInboundEmailRules,
  type InboundEmailRuleGroups,
  type InboundEmailRules,
  type InboundEmailRulesPatch,
  type InboundEmailSimulation,
} from '@/lib/api/settings-inbound-email'

import styles from './inbound-email.module.css'
import { NamedScale, type NamedScaleOption } from './NamedScale'
import { VerdictBadge } from './VerdictBadge'
import {
  formatCount,
  formatScore,
  SETTINGS_INBOUND_EMAIL_NAMESPACE,
  type InboundEmailFormatter,
  type InboundEmailTranslator,
} from './messages'
import {
  buildInboundEmailScales,
  cloneRuleGroups,
  CUSTOM_POSITION_ID,
  describeRelevanceSwitch,
  diffRuleGroups,
  isEmptyPatch,
  matchScalePosition,
  RELEVANCE_SWITCHES,
  SCALE_GROUP_IDS,
  applyRelevanceSwitch,
  type ScaleGroupId,
} from './scales'

export interface InboundEmailRulesPanelProps {
  /** Skips the initial request. Used by the route only when rules were already fetched. */
  initialRules?: InboundEmailRules | null
  loadRules?: (input?: { signal?: AbortSignal }) => Promise<InboundEmailRules>
  saveRules?: (input: { patch: InboundEmailRulesPatch }) => Promise<InboundEmailRules>
  simulate?: (input: { patch: InboundEmailRulesPatch }) => Promise<InboundEmailSimulation>
}

type PanelStatus = 'loading' | 'ready' | 'error' | 'forbidden'

/** Booleans and numbers are formatted; a raw machine value never reaches the screen. */
function formatRuleValue(
  value: unknown,
  t: InboundEmailTranslator,
  format: InboundEmailFormatter
): string {
  if (typeof value === 'boolean') {
    return t(value ? 'rules.value.on' : 'rules.value.off')
  }
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? formatCount(format, value)
      : (formatScore(format, value) ?? String(value))
  }
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return t('advanced.notRecorded')
  return JSON.stringify(value)
}

/**
 * Key/value rendering for exact values. Setting keys are machine names and are shown as such —
 * §6.2 is explicit that no user-facing label is invented for the operational values.
 */
function ValueList({
  values,
  className,
  mono = true,
}: {
  values: Record<string, unknown>
  className?: string
  mono?: boolean
}) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const format = useFormatter()
  const keys = Object.keys(values).sort()
  return (
    <dl className={cn(styles.list, className)}>
      {keys.map((key) => (
        <div key={key} className={styles.pair}>
          <dt className={mono ? styles.code : styles.secondary}>{key}</dt>
          <dd className={cn(styles.text, styles.number)}>
            {formatRuleValue(values[key], t, format)}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function InboundEmailRulesPanel({
  initialRules = null,
  loadRules = getInboundEmailRules,
  saveRules = updateInboundEmailRules,
  simulate = simulateInboundEmailRules,
}: InboundEmailRulesPanelProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const [rules, setRules] = useState<InboundEmailRules | null>(initialRules)
  const [draft, setDraft] = useState<InboundEmailRuleGroups | null>(
    initialRules ? cloneRuleGroups(initialRules.values) : null
  )
  const [status, setStatus] = useState<PanelStatus>(initialRules ? 'ready' : 'loading')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const [confirmOpen, setConfirmOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const [simulating, setSimulating] = useState(false)
  const [simulation, setSimulation] = useState<InboundEmailSimulation | null>(null)
  const [simulateError, setSimulateError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setStatus('loading')
    setErrorMessage(null)
    try {
      const next = await loadRules()
      setRules(next)
      setDraft(cloneRuleGroups(next.values))
      setStatus('ready')
    } catch (caught) {
      if (isForbidden(caught)) {
        setStatus('forbidden')
        return
      }
      setErrorMessage(caught instanceof Error ? caught.message : t('state.error'))
      setStatus('error')
    }
  }, [loadRules, t])

  useEffect(() => {
    if (!initialRules) void refresh()
  }, [initialRules, refresh])

  const scales = useMemo(() => (rules ? buildInboundEmailScales(rules.defaults) : null), [rules])

  const patch = useMemo<InboundEmailRulesPatch>(
    () => (rules && draft ? diffRuleGroups(rules.values, draft) : {}),
    [rules, draft]
  )
  const nothingToSave = isEmptyPatch(patch)

  /**
   * Which groups were already custom when the page loaded. A group in this set keeps a Custom
   * position on its scale even after the user picks a preset, so choosing one is reversible and
   * the stored values are never lost by accident.
   */
  const loadedCustomGroups = useMemo(() => {
    if (!rules || !scales) return new Set<ScaleGroupId>()
    return new Set(
      SCALE_GROUP_IDS.filter(
        (group) => matchScalePosition(scales[group], rules.values[group]) === CUSTOM_POSITION_ID
      )
    )
  }, [rules, scales])

  const selectPosition = useCallback(
    (group: ScaleGroupId, positionId: string) => {
      if (!rules || !scales || !draft) return
      setSaved(false)
      setSimulation(null)
      setSimulateError(null)
      if (positionId === CUSTOM_POSITION_ID) {
        // Restore what was stored. Nothing is invented and nothing is snapped.
        setDraft({ ...draft, [group]: { ...rules.values[group] } })
        return
      }
      const position = scales[group].positions.find((candidate) => candidate.id === positionId)
      if (!position) return
      setDraft({ ...draft, [group]: { ...position.values } })
    },
    [draft, rules, scales]
  )

  const toggleRelevanceSwitch = useCallback(
    (switchId: string, enabled: boolean) => {
      if (!rules || !draft) return
      const definition = RELEVANCE_SWITCHES.find((candidate) => candidate.id === switchId)
      if (!definition) return
      setSaved(false)
      setSimulation(null)
      setSimulateError(null)
      setDraft({
        ...draft,
        relevance: applyRelevanceSwitch(
          definition,
          draft.relevance,
          rules.defaults.relevance,
          enabled
        ),
      })
    },
    [draft, rules]
  )

  const discard = useCallback(() => {
    if (!rules) return
    setDraft(cloneRuleGroups(rules.values))
    setSaved(false)
    setSaveError(null)
    setSimulation(null)
    setSimulateError(null)
  }, [rules])

  /** Only reachable from the confirmation dialog, which is where §6.3 is stated. */
  const confirmSave = useCallback(async () => {
    if (!rules || nothingToSave) return
    setConfirmOpen(false)
    setSaving(true)
    setSaveError(null)
    try {
      const next = await saveRules({ patch })
      setRules(next)
      setDraft(cloneRuleGroups(next.values))
      setSimulation(null)
      setSaved(true)
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : t('rules.saveFailed'))
    } finally {
      setSaving(false)
    }
  }, [nothingToSave, patch, rules, saveRules, t])

  const runSimulation = useCallback(async () => {
    if (nothingToSave) return
    setSimulating(true)
    setSimulateError(null)
    setSimulation(null)
    try {
      setSimulation(await simulate({ patch }))
    } catch (caught) {
      setSimulateError(caught instanceof Error ? caught.message : t('rules.simulate.failed'))
    } finally {
      setSimulating(false)
    }
  }, [nothingToSave, patch, simulate, t])

  if (status === 'loading') {
    return (
      <Card className={styles.stackLoose} data-testid="inbound-email-rules-skeleton">
        <Skeleton size="lg" />
        <Skeleton size="lg" />
        <Skeleton size="lg" />
      </Card>
    )
  }

  if (status === 'forbidden') {
    // A forbidden state must not offer the action it forbids: there is no save control below.
    return (
      <EmptyState
        state="forbidden"
        title={t('state.forbidden')}
        description={t('state.forbiddenDescription')}
      />
    )
  }

  if (status === 'error' || !rules || !draft || !scales) {
    return (
      <Alert tone="danger" icon="status.error">
        <div className={styles.rowBetween}>
          <span>{errorMessage ?? t('state.error')}</span>
          <Button variant="secondary" size="sm" onClick={() => void refresh()}>
            {t('state.errorRetry')}
          </Button>
        </div>
      </Alert>
    )
  }

  if (!rules.mailbox.connected) {
    // No mailbox is an empty state with a route onward, not an error (§8).
    return (
      <SettingsGroup
        padded
        title={t('overview.empty.noMailbox')}
      >
        <div className={styles.row}>
          <Button asChild variant="secondary" size="sm">
            <Link href="/settings/integrations">{t('overview.empty.connect')}</Link>
          </Button>
        </div>
      </SettingsGroup>
    )
  }

  const scaleOptions = (group: ScaleGroupId): NamedScaleOption[] => {
    const options: NamedScaleOption[] = scales[group].positions.map((position) => ({
      id: position.id,
      label: t(position.labelKey),
      description: t(position.descriptionKey),
    }))
    if (loadedCustomGroups.has(group)) {
      options.push({
        id: CUSTOM_POSITION_ID,
        label: t('rules.custom'),
        description: t('rules.customDescription'),
      })
    }
    return options
  }

  const rerateDisclosure =
    typeof rules.rerate_estimate === 'number'
      ? t('rules.rerate.withCount', { count: rules.rerate_estimate })
      : t('rules.rerate.withoutCount')

  return (
    <div className={styles.page}>
      <SettingsGroup
        padded
        title={t('rules.heading')}
        description={t('rules.description')}
        wrapDescription
      >
        <div className={styles.stackLoose}>
          {SCALE_GROUP_IDS.map((group) => {
            const selected = matchScalePosition(scales[group], draft[group])
            const isCustom = selected === CUSTOM_POSITION_ID
            return (
              <div key={group} className={styles.stack}>
                <NamedScale
                  id={`inbound-email-rules-${group}`}
                  label={t(scales[group].questionKey)}
                  description={group === 'lean' ? t('rules.lean.description') : undefined}
                  options={scaleOptions(group)}
                  value={selected}
                  onValueChange={(positionId) => selectPosition(group, positionId)}
                  disabled={saving}
                />
                {isCustom ? (
                  <PanelCard
                    as="h3"
                    tone="inset"
                    title={t('rules.custom')}
                    description={t('rules.customValues')}
                  >
                    <ValueList values={draft[group]} />
                  </PanelCard>
                ) : null}
                <Separator />
              </div>
            )
          })}

          {/* Not a scale: each switch is the shipped bonus or zero (§6.2). */}
          <div className={styles.stack}>
            <div className={styles.stackTight}>
              <p className={styles.strong}>{t('rules.relevance.question')}</p>
              <p className={styles.secondary}>{t('rules.relevance.description')}</p>
            </div>
            <div className={styles.dividedList}>
              {RELEVANCE_SWITCHES.map((definition) => {
                const state = describeRelevanceSwitch(
                  definition,
                  draft.relevance,
                  rules.defaults.relevance
                )
                const switchId = `inbound-email-rules-relevance-${definition.id}`
                return (
                  <div key={definition.id} className={styles.settingRow}>
                    <div className={styles.stackTight}>
                      <Label htmlFor={switchId}>{t(definition.labelKey)}</Label>
                      <p id={`${switchId}-description`} className={styles.secondary}>
                        {t(definition.descriptionKey)}
                      </p>
                      {state.matchesPreset ? null : (
                        <PanelCard
                          as="h3"
                          tone="inset"
                          title={t('rules.custom')}
                          description={t('rules.customValues')}
                        >
                          <ValueList values={state.values} />
                        </PanelCard>
                      )}
                    </div>
                    <Switch
                      id={switchId}
                      checked={state.enabled}
                      disabled={saving}
                      aria-describedby={`${switchId}-description`}
                      onCheckedChange={(next) => toggleRelevanceSwitch(definition.id, next)}
                    />
                  </div>
                )
              })}
            </div>
          </div>

          <p className={styles.secondary}>
            {t('rules.roles.note')}{' '}
            {/* The canonical owner of role management is /hats. The settings path is a
                compatibility alias, and linking to it would send users through a redirect. */}
            <Link href="/hats" className={styles.link}>
              {t('rules.roles.link')}
            </Link>
          </p>
        </div>
      </SettingsGroup>

      <SettingsGroup
        padded
        title={t('rules.expert.heading')}
        description={t('rules.expert.description')}
        wrapDescription
      >
        <div className={styles.row}>
          <Button asChild variant="secondary" size="sm">
            <Link href="/settings/inbound-email/expert">{t('rules.expert.link')}</Link>
          </Button>
        </div>
      </SettingsGroup>

      {saveError ? <Alert tone="danger" icon="status.error" description={saveError} /> : null}

      {saved ? <Alert tone="success" icon="status.success" description={t('rules.saved')} /> : null}

      <div className={styles.row}>
        <Button
          size="sm"
          loading={saving}
          disabled={nothingToSave}
          onClick={() => setConfirmOpen(true)}
        >
          {t('rules.save')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          loading={simulating}
          disabled={nothingToSave || saving}
          onClick={() => void runSimulation()}
        >
          {t('rules.simulate.action')}
        </Button>
        <Button variant="ghost" size="sm" disabled={nothingToSave || saving} onClick={discard}>
          {t('rules.reset')}
        </Button>
        {nothingToSave ? <p className={styles.secondary}>{t('rules.unchanged')}</p> : null}
      </div>

      {/*
        §6.3, first consequence. The save button opens this; there is no path to the saver that
        does not pass through the sentence below.
      */}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent
          title={t('rules.rerate.heading')}
          description={rerateDisclosure}
          cancelLabel={t('rules.rerate.cancel')}
          confirmLabel={t('rules.rerate.confirm')}
          confirmTone="primary"
          onConfirm={() => void confirmSave()}
        />
      </AlertDialog>

      {simulateError ? (
        <Alert tone="danger" icon="status.error" description={simulateError} />
      ) : null}

      {simulation ? (
        <SettingsGroup
        padded
        title={t('rules.simulate.heading')}
        description={t('rules.simulate.notSaved')}
        wrapDescription
      >
          <p className={styles.text}>
            {simulation.changed_count > 0
              ? t('rules.simulate.changed', {
                  count: simulation.changed_count,
                  total: simulation.sample_size,
                })
              : t('rules.simulate.none', { total: simulation.sample_size })}
          </p>

          {/*
            §6.3, second consequence, honestly: a preview that does not cover every changed group
            says so, and names each group it could not cover.
          */}
          {simulation.unsupported_groups.length > 0 ? (
            <Alert tone="warning" icon="status.warning">
              <AlertTitle>{t('rules.simulate.partial')}</AlertTitle>
              <AlertDescription>
                <ul className={styles.bullets}>
                  {simulation.unsupported_groups.map((entry) => (
                    <li key={entry.group}>
                      {t(`rules.simulate.unsupported.${entry.reason}`, {
                        group: t(`rules.simulate.groupName.${entry.group}`),
                      })}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}

          {simulation.rows.length === 0 ? (
            <StateNotice kind="empty" message={t('rules.simulate.empty')} />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('rules.simulate.column.message')}</TableHead>
                  <TableHead>{t('rules.simulate.before')}</TableHead>
                  <TableHead>{t('rules.simulate.after')}</TableHead>
                  <TableHead>{t('rules.simulate.column.change')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {simulation.rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className={styles.subjectCell}>
                      <p className={styles.strong}>{row.subject ?? t('overview.noSubject')}</p>
                      <p className={styles.meta}>
                        {row.sender.name ?? row.sender.address ?? t('overview.unknownSender')}
                      </p>
                    </TableCell>
                    <TableCell>
                      <VerdictBadge
                        verdict={row.before.verdict}
                        confidence={row.before.confidence}
                      />
                    </TableCell>
                    <TableCell>
                      {row.after ? (
                        <VerdictBadge
                          verdict={row.after.verdict}
                          confidence={row.after.confidence}
                        />
                      ) : (
                        t('advanced.notRecorded')
                      )}
                    </TableCell>
                    <TableCell>
                      {row.changed
                        ? t('rules.simulate.rowChanged')
                        : t('rules.simulate.rowUnchanged')}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}

          <div className={styles.row}>
            <Button variant="ghost" size="sm" onClick={() => setSimulation(null)}>
              {t('rules.simulate.dismiss')}
            </Button>
          </div>
        </SettingsGroup>
      ) : null}
    </div>
  )
}
