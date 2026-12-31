'use client'

import Link from 'next/link'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  Card,
  Input,
  ListRow,
  PanelCard,
  Switch,
  cn,
} from '@/design-system'
import {
  getProcessCatalog,
  type ProcessCatalogAdjust,
  type ProcessCatalogEntry,
} from '@/lib/api/process-catalog'
import {
  getProposalAutomationSettings,
  updateProposalAutomationSettings,
  type ProposalFeatureKey,
} from '@/lib/api/proposal-automation'
import { AudioPresentationEditor } from './AudioPresentationSettings'
import { HintProcessSettings } from './HintProcessSettings'
import { MailVoiceRuleProposals } from './MailVoiceRuleProposals'
import { WorkloadModelSettings } from './WorkloadModelSettings'
import { ChatPromptPreview } from './ChatPromptPreview'
import { VoiceInputPrimaryModelSelector } from '@/components/settings/AIRuntimeModelSettingsPanel'
import {
  FlagsRow,
  InstructionRow,
  MailRoutineProcessSettingsEditor,
  SaveFailed,
  YouTubeProcessSettingsEditor,
  useLastRunText,
  useProcessSettings,
} from './ProcessSettingsEditor'
import { getVoiceInputSettings, updateVoiceInputModel } from '@/lib/api/voice-input'
import {
  buildVoiceInputModelOptions,
  getAiRuntimeCapabilities,
  type VoiceInputModelCapability,
} from '@/lib/api/ai-runtime'
import styles from './processes.module.css'

/** Unknown is a bare question mark, never a sentence. A field that does not apply is a dash. */
const UNKNOWN = '?'
const NOT_APPLICABLE = '–'

type Translate = ReturnType<typeof useTranslations>

function itemKey(id: string): string {
  return id.replace(/\./g, '_')
}

/** Core sends an English label; the catalogue of translated names wins where it has the entry. */
export function processName(t: Translate, entry: ProcessCatalogEntry): string {
  if (entry.group === 'proposals') {
    const area = entry.id.slice('proposals.'.length)
    return t('proposalName', { area: t.has(`areas.${area}`) ? t(`areas.${area}`) : area })
  }
  if (entry.calendar_sync) {
    return t('calendarSync.name', { provider: t(`calendarSync.providers.${entry.calendar_sync.provider}`) })
  }
  const key = `items.${itemKey(entry.id)}.name`
  return t.has(key) ? t(key) : entry.label
}

function processPurpose(t: Translate, entry: ProcessCatalogEntry): string {
  if (entry.group === 'proposals') {
    const area = entry.id.slice('proposals.'.length)
    return t('proposalPurpose', { area: t.has(`areas.${area}`) ? t(`areas.${area}`) : area })
  }
  const key = `items.${itemKey(entry.id)}.purpose`
  return t.has(key) ? t(key) : entry.purpose
}

function stateText(t: Translate, entry: ProcessCatalogEntry): string {
  if (entry.state.value === 'on') return t('state.on')
  if (entry.state.value === 'off') return t('state.off')
  return UNKNOWN
}

export function triggerText(t: Translate, entry: ProcessCatalogEntry, withDetail: boolean): string {
  const { kind, detail } = entry.trigger
  const detailKey = detail ? `triggerDetail.${detail}` : null
  const detailText = detailKey && t.has(detailKey) ? t(detailKey) : null
  if (!kind) return withDetail && detailText ? detailText : UNKNOWN
  const kindText = t(`triggerKind.${kind}`)
  return withDetail && detailText ? `${kindText} · ${detailText}` : kindText
}

export function executorText(t: Translate, entry: ProcessCatalogEntry): string {
  const { kind, agents } = entry.executor
  if (!kind) return UNKNOWN
  if (kind === 'ai_employee') {
    if (agents.length === 0) return UNKNOWN
    if (agents.length > 3) return t('executor.agentsCount', { count: agents.length })
    return agents.map((agent) => agent.name).join(', ')
  }
  if (kind === 'caller' && agents.length > 0) {
    return t('executor.callerAllowed', { names: agents.map((agent) => agent.name).join(', ') })
  }
  return t(`executor.${kind}`)
}

/** The model with the account that pays for it, for example "qwen3.8-flash · Token Plan". */
function modelText(entry: ProcessCatalogEntry, t: Translate): string {
  if (entry.model.adjust.mode === 'none') return NOT_APPLICABLE
  if (!entry.model.model) return UNKNOWN
  return entry.model.route
    ? `${entry.model.model} · ${t(`workloadModel.routes.${entry.model.route}`, { provider: entry.model.provider ?? '' })}`
    : entry.model.model
}

const LINK_LABEL_KEYS: Record<string, string> = {
  '/settings/ai': 'links.models',
  '/automations?process=model.default': 'links.defaultModel',
  '/automations?process=chat.utility': 'links.chatHelpers',
  '/settings/sara/proactive': 'links.proactive',
  '/settings/ai/prompts': 'links.prompts',
  '/ai-employees': 'links.employees',
  '/policies': 'links.policies',
  '/settings/workspace': 'links.workspace',
  '/settings/inbound-email': 'links.inboundEmail',
  '#saved-automations': 'links.saved',
}

export function AdjustMarker({ adjust, t }: { adjust: ProcessCatalogAdjust; t: Translate }) {
  if (adjust.mode === 'link') {
    const labelKey =
      LINK_LABEL_KEYS[adjust.href] ??
      (adjust.href.startsWith('/employees/') ? 'links.employee' : 'links.open')
    // The page opens an entry from its address when it loads, so a link to one is a real navigation.
    return adjust.href.startsWith('#') || adjust.href.startsWith('/automations?process=') ? (
      <a href={adjust.href}>{t(labelKey)}</a>
    ) : (
      <Link href={adjust.href}>{t(labelKey)}</Link>
    )
  }
  if (adjust.mode === 'code') return <span>{t('adjust.code')}</span>
  if (adjust.mode === 'platform') return <span>{t('adjust.platform')}</span>
  return null
}

export function Field({
  label,
  value,
  children,
}: {
  label: string
  value: ReactNode
  children?: ReactNode
}) {
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      <span className={styles.fieldValue}>{value}</span>
      <span className={styles.fieldAdjust}>{children}</span>
    </div>
  )
}

/**
 * The one real control today: on/off and the daily limit of a proposal area. The settings endpoint
 * replaces the stored document with what it is sent, so every save reads the current document
 * first and sends it back whole with one area changed.
 */
function ProposalControls({
  entry,
  onChanged,
  t,
}: {
  entry: ProcessCatalogEntry
  onChanged?: () => void
  t: Translate
}) {
  const feature = entry.id.slice('proposals.'.length) as ProposalFeatureKey
  const limitId = useId()
  const [enabled, setEnabled] = useState(entry.state.value === 'on')
  const [limit, setLimit] = useState(String(entry.limits?.daily_limit ?? 0))
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setEnabled(entry.state.value === 'on')
    setLimit(String(entry.limits?.daily_limit ?? 0))
  }, [entry.state.value, entry.limits?.daily_limit])

  const save = async (change: { enabled?: boolean; daily_limit?: number }) => {
    setSaving(true)
    setFailed(false)
    try {
      const { settings } = await getProposalAutomationSettings()
      await updateProposalAutomationSettings({
        ...settings,
        features: {
          ...settings.features,
          [feature]: { ...settings.features[feature], ...change },
        },
      })
      onChanged?.()
    } catch {
      setFailed(true)
      setEnabled(entry.state.value === 'on')
      setLimit(String(entry.limits?.daily_limit ?? 0))
    } finally {
      setSaving(false)
    }
  }

  const parsedLimit = /^\d{1,5}$/.test(limit.trim()) ? Number(limit.trim()) : null
  const limitValid = parsedLimit !== null && parsedLimit <= 10000
  const limitDirty = limitValid && parsedLimit !== (entry.limits?.daily_limit ?? 0)
  const known = entry.state.value !== null && entry.limits !== null

  return (
    <>
      <Field label={t('fields.state')} value={stateText(t, entry)}>
        {known ? (
          <Switch
            flush
            checked={enabled}
            disabled={saving}
            aria-label={t('controls.toggle', { name: processName(t, entry) })}
            onCheckedChange={(checked) => {
              setEnabled(checked)
              void save({ enabled: checked })
            }}
          />
        ) : null}
        {failed ? <SaveFailed t={t} /> : null}
      </Field>
      <Field
        label={t('fields.dailyLimit')}
        value={
          entry.limits
            ? entry.limits.daily_limit > 0
              ? t('limit.perDay', { count: entry.limits.daily_limit })
              : t('limit.unlimited')
            : UNKNOWN
        }
      >
        {known ? (
          <>
            <label htmlFor={limitId} className="sr-only">
              {t('controls.limitLabel', { name: processName(t, entry) })}
            </label>
            <span className={styles.numberCell}>
              <Input
                id={limitId}
                size="xs"
                inputMode="numeric"
                value={limit}
                disabled={saving}
                invalid={!limitValid}
                onChange={(event) => setLimit(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && limitDirty && parsedLimit !== null) {
                    void save({ daily_limit: parsedLimit })
                  }
                }}
              />
            </span>
            <Button
              variant="neutral"
              size="xs"
              loading={saving}
              disabled={saving || !limitDirty}
              onClick={() => {
                if (parsedLimit !== null) void save({ daily_limit: parsedLimit })
              }}
            >
              {t('controls.save')}
            </Button>
            <span>{t('limit.hint', { count: entry.limits?.global_daily_limit ?? 0 })}</span>
          </>
        ) : null}
      </Field>
    </>
  )
}

const AUDIO_PRESENTATION_ID = 'audio.presentation'
const YOUTUBE_ANALYSIS_ID = 'youtube.analysis'

/**
 * Trigger and execution of "Audio → Präsentation" in plain words. These two are not settings of
 * this page: they are how the feature works. The transcription model is not a fact any more — the
 * editor row below the card carries it as a choice.
 */
/** Time (Vienna), changed rows and the last error of the last successful calendar sync run. */
function CalendarSyncFacts({ entry, t }: { entry: ProcessCatalogEntry; t: Translate }) {
  const locale = useLocale()
  const facts = entry.calendar_sync
  if (!facts) return null
  const format = (iso: string | null) =>
    iso
      ? new Intl.DateTimeFormat(locale, {
          dateStyle: 'medium',
          timeStyle: 'medium',
          timeZone: 'Europe/Vienna',
        }).format(new Date(iso))
      : UNKNOWN
  const number = (value: number | null) => (value === null ? UNKNOWN : String(value))
  return (
    <>
      <Field label={t('calendarSync.lastSuccess')} value={format(facts.last_success_at)} />
      <Field
        label={t('calendarSync.changed')}
        value={
          facts.last_success_at
            ? t('calendarSync.changedValue', {
                changed: number(facts.changed),
                deleted: number(facts.deleted),
              })
            : NOT_APPLICABLE
        }
      />
      <Field
        label={t('calendarSync.errors')}
        value={
          facts.last_error_at
            ? `${format(facts.last_error_at)} · ${facts.last_error ?? UNKNOWN}`
            : t('calendarSync.noError', { count: number(facts.errors) })
        }
      />
    </>
  )
}

function AudioPresentationFacts({ entry, t }: { entry: ProcessCatalogEntry; t: Translate }) {
  const limits = entry.audio_presentation?.limits
  return (
    <>
      <Field label={t('fields.trigger')} value={t('audioPresentation.facts.trigger')} />
      <Field
        label={t('fields.executor')}
        value={
          limits
            ? t('audioPresentation.facts.executorWithLimit', {
                count: limits.max_parallel_jobs_per_worker,
              })
            : t('audioPresentation.facts.executor')
        }
      />
    </>
  )
}

function WorkVoiceInputModelControl() {
  const t = useTranslations('settings.aiRuntime')
  const processT = useTranslations('settings.processesPage')
  const [model, setModel] = useState<string | null>(null)
  const [models, setModels] = useState<VoiceInputModelCapability[]>([])
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<'load' | 'save' | null>(null)

  useEffect(() => {
    let active = true
    Promise.all([getVoiceInputSettings(), getAiRuntimeCapabilities()])
      .then(([voice, capabilities]) => {
        if (!active) return
        setModel(voice.voice_input_model)
        setModels(capabilities.data.voice_input_models ?? [])
        setLoaded(true)
      })
      .catch(() => {
        if (active) setError('load')
      })
    return () => {
      active = false
    }
  }, [])

  const options = buildVoiceInputModelOptions(models ?? [], {
    unverified: t('core.voiceInput.unverified'),
    streaming_only: t('core.voiceInput.streamingOnly'),
  })

  const save = async (next: string | null) => {
    const previous = model
    setModel(next)
    setSaving(true)
    setError(null)
    try {
      const saved = await updateVoiceInputModel(next)
      setModel(saved.voice_input_model)
    } catch {
      setModel(previous)
      setError('save')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Field
      label={processT('audioPresentation.facts.workVoiceInputModel')}
      value={
        <>
          <span>{t('core.voiceInput.description')}</span>
          {error ? (
            <span>
              {processT(
                error === 'load'
                  ? 'audioPresentation.facts.workVoiceInputLoadFailed'
                  : 'audioPresentation.facts.workVoiceInputFailed'
              )}
            </span>
          ) : null}
        </>
      }
    >
      <span data-work-el="work-voice-input-model">
        <VoiceInputPrimaryModelSelector
          value={model}
          options={options}
          disabled={!loaded || saving}
          onValueChange={(next) => void save(next)}
        />
      </span>
    </Field>
  )
}

function ProcessDetail({
  entry,
  onChanged,
  t,
}: {
  entry: ProcessCatalogEntry
  onChanged?: () => void
  t: Translate
}) {
  const lastRunText = useLastRunText()
  const settings = useProcessSettings(entry, onChanged)
  const isProposal = entry.group === 'proposals' && entry.state.adjust.mode === 'control'
  // "Audio → Präsentation" states its fixed facts in plain words: no queue or workload key, no
  // source path, and no "Im Code festgelegt" — what can be set is set in the rows below, and what
  // cannot is said as what it is.
  const isAudio = entry.id === AUDIO_PRESENTATION_ID
  const isYouTube = entry.id === YOUTUBE_ANALYSIS_ID
  const isHints=entry.id==='lagebild.hint_judgment'||entry.id==='lagebild.hint_semantics'
  const isVoiceInput = entry.id === 'voice_input.transcription'
  // The entry that holds a model setting links to itself; every other one links to that entry.
  const holdsModelSetting = !isAudio && Boolean(entry.model.workload) && entry.model.adjust.mode === 'link' &&
    entry.model.adjust.href === `/automations?process=${entry.id}`
  const sources = entry.sources
    ? entry.sources
        .map((source) => (t.has(`sources.${source}`) ? t(`sources.${source}`) : source))
        .join(', ')
    : UNKNOWN

  return (
    <div data-process-detail={entry.id}>
      {isProposal ? (
        <ProposalControls entry={entry} onChanged={onChanged} t={t} />
      ) : isAudio ? (
        <Field
          label={t('fields.state')}
          value={`${stateText(t, entry)} · ${t('audioPresentation.facts.state')}`}
        />
      ) : (
        <Field label={t('fields.state')} value={stateText(t, entry)}>
          <AdjustMarker adjust={entry.state.adjust} t={t} />
        </Field>
      )}
      {entry.counts ? (
        <Field
          label={t('fields.counts')}
          value={t('counts', { total: entry.counts.total, enabled: entry.counts.enabled })}
        />
      ) : null}
      {isAudio ? <AudioPresentationFacts entry={entry} t={t} /> : null}
      <CalendarSyncFacts entry={entry} t={t} />
      {isAudio ? null : (
        <>
          <Field label={t('fields.trigger')} value={triggerText(t, entry, true)}>
            <AdjustMarker adjust={entry.trigger.adjust} t={t} />
          </Field>
          <Field
            label={t('fields.executor')}
            value={
              <>
                {executorText(t, entry)}
                {entry.executor.route_key ? (
                  <>
                    {' '}
                    <code>{t('executor.route', { key: entry.executor.route_key })}</code>
                  </>
                ) : null}
                {entry.executor.queue ? (
                  <>
                    {' '}
                    <code>{entry.executor.queue}</code>
                  </>
                ) : null}
              </>
            }
          >
            <AdjustMarker adjust={entry.executor.adjust} t={t} />
          </Field>
          <Field
            label={t('fields.model')}
            value={modelText(entry, t)}
          >
            {holdsModelSetting || isVoiceInput ? null : <AdjustMarker adjust={entry.model.adjust} t={t} />}
          </Field>
          {holdsModelSetting ? (
            <WorkloadModelSettings workload={entry.model.workload!} name={processName(t, entry)} onChanged={onChanged} />
          ) : null}
          {isVoiceInput ? <WorkVoiceInputModelControl /> : null}
          {isHints ? <HintProcessSettings workload={entry.id as 'lagebild.hint_judgment'|'lagebild.hint_semantics'} onChanged={onChanged} /> : null}
          {entry.id === 'mail.compose' ? <MailVoiceRuleProposals onChanged={onChanged} /> : null}
        </>
      )}
      {settings ? (
        <>
          <InstructionRow settings={settings} t={t} />
          <FlagsRow
            settings={settings}
            t={t}
            kind="sources"
            inactiveKeys={
              entry.id === 'company.setup' ? ['email', 'attachments_files', 'notes'] : undefined
            }
          />
          <FlagsRow settings={settings} t={t} kind="writes" />
        </>
      ) : (
        <>
          {entry.id === 'chat' ? <ChatPromptPreview /> : isHints ? null : isYouTube ? (
            <YouTubeProcessSettingsEditor onChanged={onChanged} />
          ) : entry.id === 'mail.compose' ? (
            <Field label={t('fields.instruction')} value={
              <span className={styles.preserved}>{entry.instruction.effective_text ?? UNKNOWN}</span>
            }>
              <AdjustMarker adjust={entry.instruction.adjust} t={t} />
            </Field>
          ) : entry.id === 'mail.routine' ? (
            <MailRoutineProcessSettingsEditor onChanged={onChanged} />
          ) : entry.id === 'audio.presentation' ? (
            // This process has its own stored settings and its templates; they replace the plain
            // "Anweisung" row. The workspace voice setting is passed in so the transcription row can
            // still name the model and its fallback while this process follows the workspace.
            <>
              <AudioPresentationEditor
                onChanged={onChanged}
                workspaceTranscription={entry.audio_presentation?.transcription ?? null}
              />
              <WorkVoiceInputModelControl />
            </>
          ) : (
            <Field
              label={t('fields.instruction')}
              value={
                entry.instruction.source ? t(`instruction.${entry.instruction.source}`) : UNKNOWN
              }
            >
              <AdjustMarker adjust={entry.instruction.adjust} t={t} />
            </Field>
          )}
          {isAudio ? (
            <>
              <Field label={t('fields.sources')} value={t('audioPresentation.facts.sources')} />
              <Field label={t('fields.writes')} value={t('audioPresentation.facts.writes')} />
            </>
          ) : (
            <>
              <Field label={t('fields.sources')} value={sources}>
                {entry.sources ? <span>{t('adjust.code')}</span> : null}
              </Field>
              <Field
                label={t('fields.writes')}
                value={entry.writes ? t(`writes.${entry.writes}`) : UNKNOWN}
              >
                {entry.writes ? <AdjustMarker adjust={entry.writes_adjust} t={t} /> : null}
              </Field>
            </>
          )}
        </>
      )}
      {entry.id === 'chat' ? (
        <Field label={t('sharedVoice.title')} value={
          <span className={styles.preserved} data-shared-sara-voice>{entry.shared_voice ?? UNKNOWN}</span>
        }>
          <span>{t('sharedVoice.readOnly')}</span>
        </Field>
      ) : null}
      {entry.id === 'mail.routine' ? null : (
        <Field label={t('fields.lastRun')} value={lastRunText(entry, t)} />
      )}
      {isAudio ? null : (
        <Field label={t('fields.definedIn')} value={<code>{entry.defined_in}</code>} />
      )}
    </div>
  )
}

export interface ProcessCardProps {
  entry: ProcessCatalogEntry
  /** Called after a setting was saved, so the owner of the list can read the catalogue again. */
  onChanged?: () => void
  /** `row`: a list row that opens its detail in place. `card`: a bordered card with the detail open. */
  variant?: 'row' | 'card'
  /** Open the row and bring it into view once, for a deep link such as `?process=company.setup`. */
  focused?: boolean
}

/**
 * One built-in process: what it is, whether it is on, what triggers it, who runs it and with which
 * model, and for every field either the working control, a link to the page that owns the
 * setting, or the plain statement that it is fixed in code.
 */
export function ProcessCard({
  entry,
  onChanged,
  variant = 'row',
  focused = false,
}: ProcessCardProps) {
  const t = useTranslations('settings.processesPage')
  const lastRunText = useLastRunText()
  const [open, setOpen] = useState(focused)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const detailId = useId()

  useEffect(() => {
    if (!focused) return
    setOpen(true)
    rowRef.current?.scrollIntoView({ block: 'start' })
  }, [focused])
  const name = processName(t, entry)
  const purpose = processPurpose(t, entry)
  const badge =
    entry.availability === 'not_released' ? (
      <Badge size="xs" icon={false}>
        {t('notReleased')}
      </Badge>
    ) : null
  const state = (
    <span
      className={cn(styles.cell, styles.state)}
      data-state={entry.state.value ?? ''}
      data-empty={entry.state.value === null}
    >
      {stateText(t, entry)}
    </span>
  )

  if (variant === 'card') {
    return (
      <PanelCard
        as="h3"
        title={name}
        description={purpose}
        actions={
          <>
            {badge}
            {state}
          </>
        }
        data-process-card={entry.id}
        aria-label={name}
      >
        <ProcessDetail entry={entry} onChanged={onChanged} t={t} />
      </PanelCard>
    )
  }

  return (
    <div ref={rowRef} className={styles.anchor} data-process-row={entry.id}>
      <ListRow
        divider="none"
        density="compact"
        expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={styles.columns}>
          <span className={styles.nameBlock}>
            <span className={styles.nameLine}>
              <span className={styles.name}>{name}</span>
              {badge}
            </span>
            <span className={styles.subline}>{purpose}</span>
            {/* The model column has no room in a narrow list; the model itself stays readable. */}
            {entry.model.model ? (
              <span className={cn(styles.subline, styles.narrowOnly)}>{modelText(entry, t)}</span>
            ) : null}
          </span>
          {state}
          <span className={cn(styles.cell, styles.optional)} data-empty={!entry.trigger.kind}>
            {triggerText(t, entry, false)}
          </span>
          <span className={cn(styles.cell, styles.optional)}>{executorText(t, entry)}</span>
          <span className={cn(styles.cell, styles.optional)}>{modelText(entry, t)}</span>
          <span className={cn(styles.cell, styles.optional)} data-empty={!entry.last_run_at}>
            {lastRunText(entry, t)}
          </span>
        </span>
      </ListRow>
      <div id={detailId} hidden={!open}>
        {open ? (
          <Card size="sm" className={styles.detail}>
            <ProcessDetail entry={entry} onChanged={onChanged} t={t} />
          </Card>
        ) : null}
      </div>
    </div>
  )
}

/**
 * The same card for another page that knows only the process id, for example
 * `<ProcessCardById processId="company.setup" />` on the company page. It reads the catalogue
 * itself and renders nothing while loading or when the viewer may not read it.
 */
export function ProcessCardById({ processId }: { processId: string }) {
  const [entry, setEntry] = useState<ProcessCatalogEntry | null>(null)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    getProcessCatalog(controller.signal)
      .then((catalog) => {
        setEntry(catalog.entries.find((candidate) => candidate.id === processId) ?? null)
      })
      .catch(() => {
        if (!controller.signal.aborted) setEntry(null)
      })
    return () => controller.abort()
  }, [processId, version])

  if (!entry) return null
  return (
    <ProcessCard entry={entry} variant="card" onChanged={() => setVersion((value) => value + 1)} />
  )
}
