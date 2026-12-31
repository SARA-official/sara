'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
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
  getInboundEmailExpertSettings,
  getInboundEmailMessageDetail,
  getInboundEmailMessages,
  InboundEmailRequestError,
  isForbidden,
  simulateInboundEmailExpert,
  updateInboundEmailExpertSettings,
  type InboundEmailExpertLane,
  type InboundEmailExpertLaneResponse,
  type InboundEmailExpertLaneResponseValue,
  type InboundEmailExpertSettingsPatchRequest,
  type InboundEmailExpertSettingsResponse,
  type InboundEmailSimulationDraftSettings,
} from '@/lib/api/settings-inbound-email'

import {
  diffExpertValues,
  getExpertConfirmations,
  getExpertFieldDefinition,
  parseExpertInput,
  rebaseExpertDraft,
  validateExpertDraft,
  type ExpertConfirmation,
  type ExpertValue,
} from './expert-settings'
import { InboundEmailExpertPreviewDrawer } from './InboundEmailExpertPreviewDrawer'
import styles from './inbound-email.module.css'
import { SETTINGS_INBOUND_EMAIL_NAMESPACE } from './messages'

const LANES: readonly InboundEmailExpertLane[] = ['intake', 'topic', 'rating']
const FORCED_ZERO_FIELDS = new Set(['assigned_cluster_bonus', 'high_similarity_cluster_bonus'])

type LaneMap = InboundEmailExpertSettingsResponse['lanes']
type DraftMap = Record<InboundEmailExpertLane, Record<string, ExpertValue>>
type PanelStatus = 'loading' | 'ready' | 'error' | 'forbidden'
type StaleReviewMap = Partial<Record<InboundEmailExpertLane, string[]>>

function toValueRecord(values: object): Record<string, ExpertValue> {
  return { ...(values as Record<string, ExpertValue>) }
}

function makeDrafts(lanes: LaneMap): DraftMap {
  return {
    intake: toValueRecord(lanes.intake.values),
    topic: toValueRecord(lanes.topic.values),
    rating: toValueRecord(lanes.rating.values),
  }
}

function toSimulationDraft(drafts: DraftMap): InboundEmailSimulationDraftSettings {
  const topic = Object.fromEntries(
    Object.entries(drafts.topic).filter(([field]) => !FORCED_ZERO_FIELDS.has(field))
  )
  return {
    intake: { ...drafts.intake },
    topic,
    rating: { ...drafts.rating },
  } as InboundEmailSimulationDraftSettings
}

function replaceLane(lanes: LaneMap, next: InboundEmailExpertLaneResponseValue): LaneMap {
  if (next.lane === 'intake') return { ...lanes, intake: next }
  if (next.lane === 'topic') return { ...lanes, topic: next }
  return { ...lanes, rating: next }
}

export interface InboundEmailExpertPanelProps {
  loadSettings?: (input?: { signal?: AbortSignal }) => Promise<InboundEmailExpertSettingsResponse>
  saveSettings?: (input: {
    patch: InboundEmailExpertSettingsPatchRequest
  }) => Promise<InboundEmailExpertLaneResponse>
  simulatePreview?: typeof simulateInboundEmailExpert
  /** @deprecated The Expert workbench now receives its paged rows from the canonical simulator. */
  loadMessages?: typeof getInboundEmailMessages
  /** @deprecated Detailed before/after facts now arrive in the canonical simulation response. */
  loadMessage?: typeof getInboundEmailMessageDetail
}

export function InboundEmailExpertPanel({
  loadSettings = getInboundEmailExpertSettings,
  saveSettings = updateInboundEmailExpertSettings,
  simulatePreview = simulateInboundEmailExpert,
}: InboundEmailExpertPanelProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const tc = useTranslations('settings.inboundEmailExpertCanonical')
  const [settings, setSettings] = useState<InboundEmailExpertSettingsResponse | null>(null)
  const [drafts, setDrafts] = useState<DraftMap | null>(null)
  const [status, setStatus] = useState<PanelStatus>('loading')
  const [error, setError] = useState<string | null>(null)
  const [savingLane, setSavingLane] = useState<InboundEmailExpertLane | null>(null)
  const [savedLane, setSavedLane] = useState<InboundEmailExpertLane | null>(null)
  const [confirmLane, setConfirmLane] = useState<InboundEmailExpertLane | null>(null)
  const [staleReviews, setStaleReviews] = useState<StaleReviewMap>({})

  const refresh = useCallback(async () => {
    setStatus('loading')
    setError(null)
    try {
      const next = await loadSettings()
      setSettings(next)
      setDrafts(makeDrafts(next.lanes))
      setStaleReviews({})
      setStatus('ready')
    } catch (caught) {
      if (isForbidden(caught)) {
        setStatus('forbidden')
        return
      }
      setError(caught instanceof Error ? caught.message : t('state.error'))
      setStatus('error')
    }
  }, [loadSettings, t])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const changes = useMemo(() => {
    if (!settings || !drafts) return null
    return Object.fromEntries(
      LANES.map((lane) => [
        lane,
        diffExpertValues(
          toValueRecord(settings.lanes[lane].values),
          drafts[lane],
          settings.lanes[lane].editable_fields
        ),
      ])
    ) as Record<InboundEmailExpertLane, Record<string, ExpertValue>>
  }, [drafts, settings])

  const confirmations = useMemo(() => {
    if (!settings || !changes) return null
    return Object.fromEntries(
      LANES.map((lane) => [
        lane,
        getExpertConfirmations(lane, toValueRecord(settings.lanes[lane].values), changes[lane]),
      ])
    ) as Record<InboundEmailExpertLane, ExpertConfirmation[]>
  }, [changes, settings])

  const simulationDraft = useMemo(() => (drafts ? toSimulationDraft(drafts) : null), [drafts])
  const simulationDraftKey = useMemo(
    () => (simulationDraft ? JSON.stringify(simulationDraft) : ''),
    [simulationDraft]
  )

  const saveLane = useCallback(
    async (lane: InboundEmailExpertLane) => {
      if (!settings || !drafts || !changes || Object.keys(changes[lane]).length === 0) return
      const validation = validateExpertDraft(lane, drafts[lane])
      if (validation) {
        setError(t(`expert.validation.${validation}`))
        return
      }
      setConfirmLane(null)
      setSavingLane(lane)
      setSavedLane(null)
      setError(null)
      try {
        const patch = {
          lane,
          expected_revision: settings.lanes[lane].revision,
          changes: changes[lane],
        } as InboundEmailExpertSettingsPatchRequest
        const response = await saveSettings({ patch })
        if (response.lane.lane !== lane) throw new Error(t('expert.wrongStageResponse'))
        setSettings((current) =>
          current ? { ...current, lanes: replaceLane(current.lanes, response.lane) } : current
        )
        setDrafts((current) =>
          current ? { ...current, [lane]: toValueRecord(response.lane.values) } : current
        )
        setStaleReviews((current) => {
          const next = { ...current }
          delete next[lane]
          return next
        })
        setSavedLane(lane)
      } catch (caught) {
        if (caught instanceof InboundEmailRequestError && caught.status === 409) {
          try {
            const latest = await loadSettings()
            const nextDrafts = {} as DraftMap
            const nextReviews: StaleReviewMap = {}
            for (const candidate of LANES) {
              const rebased = rebaseExpertDraft({
                previousStored: toValueRecord(settings.lanes[candidate].values),
                latestStored: toValueRecord(latest.lanes[candidate].values),
                draft: drafts[candidate],
                editableFields: latest.lanes[candidate].editable_fields,
              })
              nextDrafts[candidate] = rebased.draft
              if (candidate === lane || rebased.conflictingFields.length > 0) {
                nextReviews[candidate] = rebased.conflictingFields
              }
            }
            setSettings(latest)
            setDrafts(nextDrafts)
            setStaleReviews(nextReviews)
            setError(null)
          } catch {
            setError(t('expert.staleRefreshFailed'))
          }
        } else {
          setError(caught instanceof Error ? caught.message : t('expert.saveFailed'))
        }
      } finally {
        setSavingLane(null)
      }
    },
    [changes, drafts, loadSettings, saveSettings, settings, t]
  )

  if (status === 'loading') {
    return (
      <div className={styles.page} role="status" aria-label={t('expert.loading')}>
        <Card className={styles.stack}>
          <Skeleton size="sm" className={styles.skeletonTitle} />
          <div className={cn(styles.grid, styles.gridTwo)}>
            {[0, 1, 2, 3].map((index) => (
              <Skeleton key={index} className={styles.skeletonBlock} />
            ))}
          </div>
        </Card>
        <div className={cn(styles.grid, styles.gridTwo)}>
          {[0, 1, 2, 3, 4, 5].map((index) => (
            <Skeleton key={index} className={styles.skeletonBlock} />
          ))}
        </div>
      </div>
    )
  }

  if (status === 'forbidden') {
    return (
      <EmptyState
        state="forbidden"
        title={t('state.forbidden')}
        description={t('state.forbiddenDescription')}
      />
    )
  }

  if (status === 'error' || !settings || !drafts || !changes || !confirmations) {
    return (
      <Alert tone="danger" icon="status.error">
        <div className={styles.rowBetween}>
          <span>{error ?? t('state.error')}</span>
          <Button variant="secondary" size="sm" onClick={() => void refresh()}>
            {t('state.errorRetry')}
          </Button>
        </div>
      </Alert>
    )
  }

  if (!settings.mailbox.connected) {
    return (
      <SettingsGroup
        padded
        title={t('overview.recent')}
        description={t('overview.empty.noMailbox')}
        wrapDescription
      >
        <div className={styles.row}>
          <Button asChild variant="secondary" size="sm">
            <Link href="/settings/integrations">{t('overview.empty.connect')}</Link>
          </Button>
        </div>
      </SettingsGroup>
    )
  }

  const formatValue = (field: string, value: ExpertValue) => {
    if (value === null || value === '') return t('expert.value.notSet')
    if (typeof value === 'boolean') return t(value ? 'expert.value.on' : 'expert.value.off')
    if (t.has(`expert.option.${field}.${value}`)) return t(`expert.option.${field}.${value}`)
    return String(value)
  }

  const setDraftValue = (lane: InboundEmailExpertLane, field: string, value: ExpertValue) => {
    setSavedLane(null)
    setDrafts((current) =>
      current ? { ...current, [lane]: { ...current[lane], [field]: value } } : current
    )
  }

  return (
    <div className={styles.page}>
      <SettingsGroup
        padded
        title={t('expert.pipeline.heading')}
        description={t('expert.pipeline.description')}
        wrapDescription
      >
        <ol className={cn(styles.steps, styles.grid, styles.gridTwo)}>
          {(['security', 'intake', 'topic', 'rating'] as const).map((step, index) => (
            <li key={step} className={styles.cell}>
              <PanelCard
                as="h3"
                tone="inset"
                className={styles.fill}
                title={`${index + 1}. ${t(`expert.pipeline.${step}.heading`)}`}
                description={t(`expert.pipeline.${step}.description`)}
              />
            </li>
          ))}
        </ol>
        <Alert icon="status.info">
          <AlertDescription>{t('expert.pipeline.enrichment')}</AlertDescription>
        </Alert>
        <div className={styles.links}>
          <Link className={styles.link} href="/settings/inbound-email/rules">
            {t('expert.rulesLink')}
          </Link>
          <Link className={styles.link} href="/operations/email-gate">
            {t('expert.operationsLink')}
          </Link>
        </div>
      </SettingsGroup>

      {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}

      {LANES.map((lane) => {
        const laneSettings = settings.lanes[lane]
        const laneDraft = drafts[lane]
        const laneChanges = changes[lane]
        const laneConfirmations = confirmations[lane]
        const isSaving = savingLane === lane
        const validation = validateExpertDraft(lane, laneDraft)
        const hasChanges = Object.keys(laneChanges).length > 0
        return (
          <section key={lane} className={styles.stack}>
            <div className={styles.stackTight}>
              <h2 className={styles.sectionTitle}>{t(`expert.stage.${lane}.heading`)}</h2>
              <p className={styles.secondary}>{t(`expert.stage.${lane}.description`)}</p>
              <p className={styles.code}>
                <span className={styles.codeLine}>
                  {t('expert.configVersion')}: {laneSettings.config_version}
                </span>
                <span className={styles.codeLine}>
                  {t('expert.revision')}: {laneSettings.revision}
                </span>
              </p>
            </div>
            <div className={cn(styles.grid, styles.gridTwo)}>
              {laneSettings.editable_fields.map((field: string) => {
                const definition = getExpertFieldDefinition(lane, field)
                if (!definition) return null
                const inputId = `expert-${lane}-${field}`
                const description = tc.has(`fieldDescription.${field}`)
                  ? tc(`fieldDescription.${field}`)
                  : t.has(`expert.field.${field}.description`)
                    ? t(`expert.field.${field}.description`)
                    : null
                const fieldChanged = Object.prototype.hasOwnProperty.call(laneChanges, field)
                return (
                  <Card key={field} className={styles.fieldCard}>
                    <div className={styles.fieldHead}>
                      <div className={cn(styles.stackTight, styles.fieldText)}>
                        <Label htmlFor={inputId}>
                          <strong className={styles.strong}>
                            {t(`expert.field.${field}.label`)}
                          </strong>
                        </Label>
                        {description ? <p className={styles.secondary}>{description}</p> : null}
                      </div>
                      {definition.kind === 'boolean' ? (
                        <Switch
                          id={inputId}
                          checked={Boolean(laneDraft[field])}
                          disabled={isSaving}
                          onCheckedChange={(value) => setDraftValue(lane, field, value)}
                        />
                      ) : null}
                      {definition.kind === 'number' ||
                      definition.kind === 'text' ||
                      definition.kind === 'mailbox' ? (
                        <div className={styles.fieldControl} data-kind={definition.kind}>
                          <Input
                            size="sm"
                            id={inputId}
                            type={definition.kind === 'number' ? 'number' : 'text'}
                            min={definition.min}
                            max={definition.max}
                            step={definition.step}
                            value={String(laneDraft[field] ?? '')}
                            disabled={isSaving}
                            onChange={(event) =>
                              setDraftValue(
                                lane,
                                field,
                                parseExpertInput(definition, event.target.value)
                              )
                            }
                          />
                        </div>
                      ) : null}
                      {definition.kind === 'select' ? (
                        <div className={styles.fieldControl} data-kind="select">
                          <Select
                            value={String(laneDraft[field] ?? '')}
                            disabled={isSaving}
                            onValueChange={(value) =>
                              setDraftValue(lane, field, parseExpertInput(definition, value))
                            }
                          >
                            <SelectTrigger size="sm" fill id={inputId}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {definition.options?.map((option) => (
                                <SelectItem key={String(option)} value={String(option)}>
                                  {t.has(`expert.option.${field}.${option}`)
                                    ? t(`expert.option.${field}.${option}`)
                                    : String(option)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ) : null}
                    </div>
                    <dl className={styles.fieldFoot}>
                      {fieldChanged ? (
                        <>
                          <div className={styles.fieldValue}>
                            <dt>{t('expert.stored')}</dt>
                            <dd>{formatValue(field, toValueRecord(laneSettings.values)[field])}</dd>
                          </div>
                          <div className={styles.fieldValue} data-changed="true">
                            <dt>{t('expert.current')}</dt>
                            <dd>{formatValue(field, laneDraft[field])}</dd>
                          </div>
                        </>
                      ) : (
                        <div className={styles.fieldValue}>
                          <dt>{t('expert.default')}</dt>
                          <dd>{formatValue(field, laneDraft[field])}</dd>
                        </div>
                      )}
                    </dl>
                  </Card>
                )
              })}
            </div>

            {laneSettings.read_only_fields.length > 0 ? (
              <Accordion type="single" collapsible variant="card">
                <AccordionItem value="diagnostics">
                  <AccordionTrigger description={tc('stage.diagnosticsDescription')}>
                    {tc('stage.diagnostics')}
                  </AccordionTrigger>
                  <AccordionContent>
                    <Table appearance="quiet">
                      <TableHeader>
                        <TableRow>
                          <TableHead>{tc('stage.diagnostics')}</TableHead>
                          {(['stored', 'default', 'effective'] as const).map((label) => (
                            <TableHead key={label} numeric>
                              {t(`expert.${label}`)}
                            </TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {laneSettings.read_only_fields.map((field: string) => (
                          <TableRow key={field}>
                            <TableCell className={styles.subjectCell}>
                              <span className={styles.row}>
                                {t(`expert.field.${field}.label`)}
                                {FORCED_ZERO_FIELDS.has(field) ? (
                                  <Badge size="xs" icon={false}>
                                    {t('expert.readOnly.forcedZero')}
                                  </Badge>
                                ) : null}
                              </span>
                            </TableCell>
                            {(['values', 'defaults', 'effective_values'] as const).map((source) => (
                              <TableCell key={source} numeric>
                                {formatValue(field, toValueRecord(laneSettings[source])[field])}
                              </TableCell>
                            ))}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            ) : null}

            {validation ? (
              <Alert tone="danger" icon="status.error">
                <AlertDescription>{t(`expert.validation.${validation}`)}</AlertDescription>
              </Alert>
            ) : null}
            {staleReviews[lane] ? (
              <Alert tone="warning" icon="status.warning">
                <AlertDescription>
                  {staleReviews[lane]?.length
                    ? t('expert.stale.conflicts', {
                        fields: staleReviews[lane]
                          ?.map((field) => t(`expert.field.${field}.label`))
                          .join(', '),
                      })
                    : t('expert.stale.rebased')}
                </AlertDescription>
              </Alert>
            ) : null}
            {savedLane === lane ? (
              <Alert tone="success" icon="status.success">
                <AlertDescription>{t('expert.saved')}</AlertDescription>
              </Alert>
            ) : null}
            <div className={styles.row}>
              <Button
                variant="secondary"
                size="sm"
                loading={isSaving}
                disabled={savingLane !== null || Boolean(validation) || !hasChanges}
                onClick={() =>
                  laneConfirmations.length > 0 ? setConfirmLane(lane) : void saveLane(lane)
                }
              >
                {t('expert.saveStage')}
              </Button>
              {hasChanges ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isSaving}
                  onClick={() => {
                    setDrafts({ ...drafts, [lane]: toValueRecord(laneSettings.values) })
                    setStaleReviews((current) => {
                      const next = { ...current }
                      delete next[lane]
                      return next
                    })
                  }}
                >
                  {t('expert.discard')}
                </Button>
              ) : (
                <span className={styles.secondary}>{t('expert.noChanges')}</span>
              )}
            </div>
          </section>
        )
      })}

      {simulationDraft ? (
        <InboundEmailExpertPreviewDrawer
          draftSettings={simulationDraft}
          draftKey={simulationDraftKey}
          simulate={simulatePreview}
        />
      ) : null}

      <AlertDialog
        open={confirmLane !== null}
        onOpenChange={(open) => !open && setConfirmLane(null)}
      >
        <AlertDialogContent
          title={t('expert.confirm.heading')}
          description={t('expert.confirm.description')}
          cancelLabel={t('expert.confirm.cancel')}
          confirmLabel={t('expert.confirm.save')}
          confirmTone="primary"
          onConfirm={() => confirmLane && void saveLane(confirmLane)}
        >
          <ul className={cn(styles.bullets, styles.text)}>
            {(confirmLane ? confirmations[confirmLane] : []).map((confirmation) => (
              <li key={confirmation}>{t(`expert.confirm.${confirmation}`)}</li>
            ))}
          </ul>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
