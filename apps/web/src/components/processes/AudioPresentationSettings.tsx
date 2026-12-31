'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import Link from 'next/link'
import {
  Badge,
  Button,
  Checkbox,
  Input,
  Label,
  OptionSelect,
  Skeleton,
  Textarea,
  cn,
  toast,
} from '@/design-system'
import { thinkingChoices } from '@/lib/ai-thinking-level'
import { getAiRuntimeProfiles, type RuntimeProfile } from '@/lib/api/ai-runtime'
import {
  AudioPresentationSettingsApiError,
  audioPresentationSettingsApi,
  isAudioPresentationRevisionConflict,
  type AudioPresentationOutlineModelOption,
  type AudioPresentationOutputFormat,
  type AudioPresentationSettings,
  type AudioPresentationSettingsPatch,
  type AudioPresentationTranscriptionModelOption,
} from '@/lib/api/audio-presentation-settings'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { NBSP } from '@/lib/file-size'
import {
  presentationTemplatesApi,
  templateUseGuard,
  type PresentationTemplate,
} from '@/lib/api/presentation-templates'
import type { ProcessCatalogEntry } from '@/lib/api/process-catalog'
import { isWorkspaceAdminTenant } from '@/components/settings/settings-route-policy'
import { MasterProblemNotice } from './PresentationMasterEditor'
import { PresentationTemplatesSection } from './PresentationTemplates'
import local from './audioPresentation.module.css'
import styles from './processes.module.css'

type Translate = ReturnType<typeof useTranslations>
type Notice = { kind: 'adminOnly' } | { kind: 'failed'; reason: string | null } | null
/** A save that met a newer revision: the change is kept until the person decides. */
type Conflict = { field: string; patch: AudioPresentationSettingsPatch }

/** A profile label written for people; a label that is only the technical key is not one. */
const TECHNICAL_NAME = /^[a-z0-9]+([._-][a-z0-9]+)+$/

/**
 * What the model select shows for a runtime profile: the label the AI settings page shows for it
 * (`profile.label`) with its model. Where a profile has no label of its own — the stored label is
 * the technical key — the model and its provider are the name, never the key.
 */
export function profileOptionLabel(profile: {
  label: string
  profile_key: string
  model: string
  provider: string
}): string {
  const label = profile.label.trim()
  const technical =
    label.length === 0 || label === profile.profile_key || TECHNICAL_NAME.test(label)
  return technical ? `${profile.model} (${profile.provider})` : `${label} · ${profile.model}`
}

const OUTPUT_FORMATS: AudioPresentationOutputFormat[] = ['pptx', 'pdf']
const WORKSPACE_DEFAULT = '__workspace_default__'

/**
 * What the model select shows for one catalogue entry: the label the model registry gives it —
 * provider and model where it gives none — plus the tariff note of a model that costs nothing
 * extra, plus the plain reason Core refuses a disabled one. A disabled model stays in the list.
 */
export function outlineModelOptionText(
  option: AudioPresentationOutlineModelOption,
  t: Translate
): string {
  const base =
    option.kind === 'model'
      ? option.label?.trim() || `${option.provider}/${option.model}`
      : t('audioPresentation.workspaceModel')
  const withPrice =
    option.price_note === 'contract_zero_rate'
      ? t('audioPresentation.modelPriceNote', { label: base })
      : base
  const reasonKey = `audioPresentation.modelDisabledReason.${option.disabled_reason}`
  return option.disabled && option.disabled_reason && t.has(reasonKey)
    ? t('audioPresentation.modelDisabled', { label: withPrice, reason: t(reasonKey) })
    : withPrice
}

/** Whole MB between 1 and the technical maximum, or `null` for anything else. */
export function parseAudioLimitMb(raw: string, technicalMax: number): number | null {
  const text = raw.trim()
  if (!/^\d{1,6}$/.test(text)) return null
  const value = Number(text)
  return value >= 1 && value <= technicalMax ? value : null
}

/**
 * What the transcription model select shows for one catalogue entry: the label the model registry
 * gives it — the model itself where it gives none — plus the plain reason Core refuses a disabled
 * one. A disabled model stays in the list.
 */
export function transcriptionModelOptionText(
  option: AudioPresentationTranscriptionModelOption,
  t: Translate
): string {
  const base = option.label.trim() || option.model
  const reasonKey = `audioPresentation.modelDisabledReason.${option.disabled_reason}`
  return option.disabled && option.disabled_reason && t.has(reasonKey)
    ? t('audioPresentation.modelDisabled', { label: base, reason: t(reasonKey) })
    : base
}

function NoticeLine({ notice, t }: { notice: Notice; t: Translate }) {
  if (!notice) return null
  if (notice.kind === 'adminOnly') {
    return <span className={styles.editorNotice}>{t('editor.adminOnly')}</span>
  }
  return (
    <span className={cn(styles.editorNotice, styles.error)} role="alert">
      {notice.reason
        ? t('audioPresentation.failedWith', { reason: notice.reason })
        : t('controls.failed')}
    </span>
  )
}

/**
 * The editable rows of "Präsentation" inside its process card: transcription model,
 * outline model, default template, instruction, outputs, audio size limit, and the templates
 * themselves. Replaces the plain instruction/sources/writes rows of the card for this one process.
 *
 * Every save is one PATCH of the field that changed with the revision it was read at; a revision
 * conflict reloads the stored values instead of overwriting someone else's change.
 */
/**
 * What the workspace's own voice setting resolves to — the sentence the read-only facts row carried
 * before the select replaced it. Shown only while this process follows the workspace model: once a
 * model is chosen here, that model is what runs and its own fallback is not this row's claim.
 */
type AudioPresentationWorkspaceTranscription = NonNullable<
  NonNullable<ProcessCatalogEntry['audio_presentation']>['transcription']
>

function workspaceVoiceText(
  t: Translate,
  transcription: AudioPresentationWorkspaceTranscription | null | undefined
): string | null {
  if (!transcription) return null
  if (transcription.model) {
    const fallback = transcription.fallback_model
    return fallback && fallback !== transcription.model
      ? t('audioPresentation.facts.transcriptionWithFallback', {
          model: transcription.model,
          fallback,
        })
      : transcription.model
  }
  return transcription.ready === false ? t('audioPresentation.facts.transcriptionMissing') : null
}

export function AudioPresentationEditor({
  onChanged,
  workspaceTranscription,
}: {
  onChanged?: () => void
  /** The workspace voice setting from the process catalogue; the row names it while it is followed. */
  workspaceTranscription?: AudioPresentationWorkspaceTranscription | null
}) {
  const t = useTranslations('settings.processesPage')
  const tThinking = useTranslations('settings.aiRuntime.core.thinking.options')
  const locale = useLocale()
  const baseId = useId()
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [settings, setSettings] = useState<AudioPresentationSettings | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [templates, setTemplates] = useState<PresentationTemplate[] | null>(null)
  const [templatesState, setTemplatesState] = useState<'loading' | 'ready' | 'forbidden' | 'error'>(
    'loading'
  )
  const [profiles, setProfiles] = useState<RuntimeProfile[] | null>(null)
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ field: string; notice: Notice } | null>(null)

  const [instructionDraft, setInstructionDraft] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
  const [outputsDraft, setOutputsDraft] = useState<AudioPresentationOutputFormat[] | null>(null)
  const [gotenbergDraft, setGotenbergDraft] = useState<string | null>(null)
  const [limitDraft, setLimitDraft] = useState<string | null>(null)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const blockRef = useRef<HTMLDivElement | null>(null)
  const [minHeight, setMinHeight] = useState<number | null>(null)

  const loadSettings = useCallback(async () => {
    try {
      setSettings(await audioPresentationSettingsApi.get())
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  const loadTemplates = useCallback(async () => {
    try {
      const { templates: list } = await presentationTemplatesApi.list({ includeDeleted: true })
      setTemplates(list)
      setTemplatesState('ready')
    } catch (error) {
      const status = (error as { status?: number } | null)?.status
      setTemplatesState(status === 401 || status === 403 ? 'forbidden' : 'error')
    }
  }, [])

  useEffect(() => {
    let active = true
    void loadSettings()
    void loadTemplates()
    void getAiRuntimeProfiles()
      .then((result) => {
        if (active) setProfiles(result.data)
      })
      .catch(() => {
        if (active) setProfiles(null)
      })
    void getCurrentTenant()
      .then((tenant) => {
        if (active) setIsAdmin(isWorkspaceAdminTenant(tenant))
      })
      .catch(() => {
        if (active) setIsAdmin(false)
      })
    return () => {
      active = false
    }
  }, [loadSettings, loadTemplates])

  // The textarea takes the box of the text it replaces and grows with its content.
  useEffect(() => {
    const area = areaRef.current
    if (instructionDraft === null || !area) return
    area.style.height = 'auto'
    area.style.height = `${Math.max(area.scrollHeight + 2, minHeight ?? 0)}px`
  }, [instructionDraft, minHeight])

  const save = useCallback(
    async (
      field: string,
      patch: AudioPresentationSettingsPatch,
      successTitle: string,
      /** Set when saving again after a conflict: the revision that was read in between. */
      revision?: number
    ) => {
      if (!settings) return false
      setSaving(true)
      setNotice(null)
      setConflict(null)
      try {
        setSettings(await audioPresentationSettingsApi.update(revision ?? settings.revision, patch))
        toast.success({ title: successTitle, duration: 3000 })
        onChanged?.()
        return true
      } catch (error) {
        const status = error instanceof AudioPresentationSettingsApiError ? error.status : 0
        if (isAudioPresentationRevisionConflict(error)) {
          // Someone else saved in between. The stored values are read again so the page shows
          // them, but what the person typed stays in its field and is offered for saving again.
          setConflict({ field, patch })
          await loadSettings()
        } else if (status === 401 || status === 403) {
          setNotice({ field, notice: { kind: 'adminOnly' } })
        } else {
          setNotice({
            field,
            notice: {
              kind: 'failed',
              reason: status === 400 && error instanceof Error ? error.message : null,
            },
          })
        }
        return false
      } finally {
        setSaving(false)
      }
    },
    [settings, onChanged, loadSettings]
  )

  if (!settings) {
    return (
      <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="loading">
        <span className={cn(styles.fieldLabel, local.labelWrap)}>
          {t('audioPresentation.settings')}
        </span>
        {loadFailed ? (
          <span className={cn(styles.fieldValue, styles.error)} role="alert">
            {t('audioPresentation.loadFailed')}
          </span>
        ) : (
          <div role="status" aria-busy="true" aria-label={t('audioPresentation.loading')}>
            <Skeleton />
          </div>
        )}
      </div>
    )
  }

  const canEdit = isAdmin === true
  const disabled = !canEdit || saving
  const noticeFor = (field: string) => (notice?.field === field ? notice.notice : null)
  const clearDraft = (field: string) => {
    if (field === 'instruction') setInstructionDraft(null)
    if (field === 'outputs') setOutputsDraft(null)
    if (field === 'limit') setLimitDraft(null)
    if (field === 'gotenberg') setGotenbergDraft(null)
  }
  /** The conflict line of one row: what happened, and the two ways on. */
  const conflictFor = (field: string) =>
    conflict?.field === field ? (
      <span className={local.conflict} role="alert" data-audio-presentation-conflict={field}>
        <span>{t('audioPresentation.conflict.text')}</span>
        <Button
          size="xs"
          disabled={saving}
          onClick={() =>
            void save(field, conflict.patch, t('editor.saved'), settings.revision).then((ok) => {
              if (ok) clearDraft(field)
            })
          }
        >
          {t('audioPresentation.conflict.saveMine')}
        </Button>
        <Button
          size="xs"
          variant="neutral"
          disabled={saving}
          onClick={() => {
            clearDraft(field)
            setConflict(null)
          }}
        >
          {t('audioPresentation.conflict.discard')}
        </Button>
      </span>
    ) : null
  const number = (value: number) => new Intl.NumberFormat(locale).format(value)
  const liveTemplates = (templates ?? []).filter((template) => template.deleted_at === null)

  // --- Standardvorlage ---------------------------------------------------------------------
  const defaultKey = settings.default_template.value
  const defaultKnown = liveTemplates.some((template) => template.key === defaultKey)
  const defaultTemplate = liveTemplates.find((template) => template.key === defaultKey) ?? null
  const templateSelectId = `${baseId}-template`

  // --- Anweisung ---------------------------------------------------------------------------
  const maxChars = settings.instruction.max_chars
  const editingText = instructionDraft !== null
  const instructionLength = (instructionDraft ?? settings.instruction.effective_text).length
  const instructionTrimmed = (instructionDraft ?? '').trim()
  const instructionValid = instructionTrimmed.length >= 1 && instructionTrimmed.length <= maxChars
  const instructionLabelId = `${baseId}-instruction`

  // --- Ausgaben ----------------------------------------------------------------------------
  const outputs = outputsDraft ?? settings.outputs.value
  const outputsDirty =
    outputsDraft !== null &&
    (outputsDraft.length !== settings.outputs.value.length ||
      outputsDraft.some((format) => !settings.outputs.value.includes(format)))

  // --- Transkriptionsmodell ----------------------------------------------------------------
  const transcriptionModel = settings.transcription_model ?? null
  const transcriptionOptions = transcriptionModel?.options ?? null
  const transcriptionValue = transcriptionModel?.value ?? null
  const selectedTranscriptionModel = transcriptionValue ?? WORKSPACE_DEFAULT
  /** Named while this process follows the workspace model; a chosen model speaks for itself. */
  const workspaceVoice = workspaceVoiceText(t, workspaceTranscription)
  /** A stored model the catalogue does not list stays visible as its own entry, never as default. */
  const transcriptionKnown =
    transcriptionValue === null ||
    (transcriptionOptions ?? []).some((option) => option.model === transcriptionValue)
  const transcriptionSelectId = `${baseId}-transcription`
  const transcriptModeId = `${baseId}-existing-transcript-mode`

  // --- Modell ------------------------------------------------------------------------------
  const outlineModel = settings.outline_model
  const modelOptions = outlineModel.options
  const modelValue = outlineModel.value
  const selectedModel = modelValue
    ? `${modelValue.provider}/${modelValue.model}`
    : WORKSPACE_DEFAULT
  const usableProfiles = (profiles ?? []).filter((profile) => profile.is_enabled)
  /** A stored model the catalogue does not list stays visible as its own entry, never as default. */
  const modelKnown =
    modelValue === null ||
    (modelOptions ?? []).some(
      (option) =>
        option.kind === 'model' &&
        option.provider === modelValue.provider &&
        option.model === modelValue.model
    )
  const modelSelectId = `${baseId}-model`

  // --- Denken (only once Core's read carries the field) ------------------------------------
  const thinking = settings.outline_thinking ?? null
  const thinkingSelectId = `${baseId}-thinking`
  // The capability fallback of the thinking list follows the profile Core resolved the model to.
  const selectedProfile = usableProfiles.find(
    (profile) => profile.profile_key === outlineModel.profile_key
  )
  // Core's own list wins; otherwise the levels the chosen model's capability record declares
  // (the vocabulary of the AI settings page). The stored value is always among the options.
  const thinkingOptions = thinking
    ? Array.from(
        new Set([
          ...(thinking.options ?? thinkingChoices(selectedProfile?.capability ?? null)),
          thinking.value,
        ])
      )
    : []

  // --- Audiogröße --------------------------------------------------------------------------
  const limit = settings.max_audio_upload_mb
  const limitText = limitDraft ?? String(limit.value)
  const parsedLimit = parseAudioLimitMb(limitText, limit.technical_max)
  const limitDirty = parsedLimit !== null && parsedLimit !== limit.value
  const limitId = `${baseId}-limit`

  return (
    <>
      {isAdmin === false ? (
        <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="read-only">
          <span className={cn(styles.fieldLabel, local.labelWrap)}>
            {t('audioPresentation.settings')}
          </span>
          <span className={styles.fieldValue}>{t('audioPresentation.readOnly')}</span>
        </div>
      ) : null}

      <div
        className={cn(styles.field, styles.fieldWide)}
        data-audio-presentation="existing-transcript-mode"
      >
        <label htmlFor={transcriptModeId} className={cn(styles.fieldLabel, local.labelWrap)}>
          {t('audioPresentation.existingTranscriptMode')}
        </label>
        <div className={styles.editorCell}>
          <div className={local.inline}>
            <span className={local.choice}>
              <OptionSelect
                id={transcriptModeId}
                size="xs"
                value={settings.existing_transcript_mode.value}
                disabled={disabled}
                onValueChange={(value) =>
                  void save(
                    'existingTranscriptMode',
                    { existing_transcript_mode: value as 'ask' | 'reuse' | 'fresh' },
                    t('editor.saved')
                  )
                }
                options={(['ask', 'reuse', 'fresh'] as const).map((value) => ({
                  value,
                  label: t(`audioPresentation.existingTranscriptModeOption.${value}`),
                }))}
              />
            </span>
            {settings.existing_transcript_mode.is_default ? (
              <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
            ) : (
              <Button
                size="xs"
                variant="neutral"
                disabled={disabled}
                onClick={() =>
                  void save(
                    'existingTranscriptMode',
                    { existing_transcript_mode: null },
                    t('editor.resetDone')
                  )
                }
              >
                {t('audioPresentation.restoreDefault')}
              </Button>
            )}
            <NoticeLine notice={noticeFor('existingTranscriptMode')} t={t} />
            {conflictFor('existingTranscriptMode')}
          </div>
          <span className={cn(local.hint, local.hintBlock)}>
            {t('audioPresentation.existingTranscriptModeHint')}
          </span>
        </div>
      </div>

      {transcriptionModel ? (
        <div
          className={cn(styles.field, styles.fieldWide)}
          data-audio-presentation="transcription"
        >
          <label
            htmlFor={transcriptionSelectId}
            className={cn(styles.fieldLabel, local.labelWrap)}
          >
            {t('audioPresentation.transcriptionModel')}
          </label>
          <div className={styles.editorCell}>
            <div className={local.inline}>
              <span className={local.choice}>
                <OptionSelect
                  id={transcriptionSelectId}
                  size="xs"
                  value={selectedTranscriptionModel}
                  disabled={disabled || transcriptionOptions === null}
                  onValueChange={(value) =>
                    void save(
                      'transcription',
                      { transcription_model: value === WORKSPACE_DEFAULT ? null : value },
                      t('editor.saved')
                    )
                  }
                  options={[
                    { value: WORKSPACE_DEFAULT, label: t('audioPresentation.workspaceVoiceModel') },
                    ...(!transcriptionKnown && transcriptionValue
                      ? [{ value: transcriptionValue, label: t('audioPresentation.modelMissing') }]
                      : []),
                    ...(transcriptionOptions ?? []).map((option) => ({
                      value: option.model,
                      label: transcriptionModelOptionText(option, t),
                      disabled: option.disabled,
                    })),
                  ]}
                />
              </span>
              {transcriptionOptions === null ? (
                <span className={local.hint}>
                  {t('audioPresentation.modelCatalogueUnavailable')}
                </span>
              ) : null}
              {transcriptionModel.is_default ? (
                <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
              ) : null}
              <NoticeLine notice={noticeFor('transcription')} t={t} />
              {conflictFor('transcription')}
            </div>
            {/* One pipeline, three sources: a text or a document source is never transcribed, so
                this block says outright that its settings reach the recordings only. */}
            <span className={cn(local.hint, local.hintBlock)}>
              {t('audioPresentation.transcriptionRecordingsOnlyHint')}
            </span>
            <span className={cn(local.hint, local.hintBlock)}>
              {t('audioPresentation.transcriptionModelScopeHint')}
            </span>
            <span className={cn(local.hint, local.hintBlock)}>
              {t('audioPresentation.transcriptionModelOnceHint')}
            </span>
            {transcriptionModel.is_default && workspaceVoice ? (
              <span className={cn(local.hint, local.hintBlock)}>{workspaceVoice}</span>
            ) : null}
            <span className={cn(local.hint, local.hintBlock)}>
              <Link href="/settings/ai">{t('links.models')}</Link>
            </span>
          </div>
        </div>
      ) : null}

      <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="model">
        <label htmlFor={modelSelectId} className={cn(styles.fieldLabel, local.labelWrap)}>
          {t('audioPresentation.outlineModel')}
        </label>
        <div className={styles.editorCell}>
          <div className={local.inline}>
            <span className={local.choice}>
              <OptionSelect
                id={modelSelectId}
                size="xs"
                value={selectedModel}
                disabled={disabled || modelOptions === null}
                onValueChange={(value) => {
                  // The entry value is `provider/model`; split at the first slash so a model name
                  // that carries one itself stays whole.
                  const slash = value.indexOf('/')
                  if (value !== WORKSPACE_DEFAULT && slash < 1) return
                  void save(
                    'model',
                    {
                      outline_model:
                        value === WORKSPACE_DEFAULT
                          ? null
                          : { provider: value.slice(0, slash), model: value.slice(slash + 1) },
                    },
                    t('editor.saved')
                  )
                }}
                options={[
                  { value: WORKSPACE_DEFAULT, label: t('audioPresentation.workspaceModel') },
                  ...(!modelKnown && modelValue
                    ? [{ value: selectedModel, label: t('audioPresentation.modelMissing') }]
                    : []),
                  ...(modelOptions ?? [])
                    .filter((option) => option.kind === 'model')
                    .map((option) => ({
                      value: `${option.provider}/${option.model}`,
                      label: outlineModelOptionText(option, t),
                      disabled: option.disabled,
                    })),
                ]}
              />
            </span>
            {modelOptions === null ? (
              <span className={local.hint}>{t('audioPresentation.modelCatalogueUnavailable')}</span>
            ) : null}
            {outlineModel.is_default ? (
              <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
            ) : null}
            <NoticeLine notice={noticeFor('model')} t={t} />
            {conflictFor('model')}
          </div>
          <span className={cn(local.hint, local.hintBlock)}>
            {t('audioPresentation.outlineModelHint')}
          </span>
        </div>
      </div>

      {thinking ? (
        <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="thinking">
          <label htmlFor={thinkingSelectId} className={cn(styles.fieldLabel, local.labelWrap)}>
            {t('audioPresentation.outlineThinking')}
          </label>
          <div className={styles.editorCell}>
            <div className={local.inline}>
              <span className={local.choice}>
                <OptionSelect
                  id={thinkingSelectId}
                  size="xs"
                  value={thinking.value}
                  disabled={disabled}
                  onValueChange={(value) =>
                    void save('thinking', { outline_thinking: value }, t('editor.saved'))
                  }
                  options={thinkingOptions.map((option) => ({
                    value: option,
                    label: tThinking.has(option) ? tThinking(option) : option,
                  }))}
                />
              </span>
              {thinking.is_default === true ? (
                <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
              ) : thinking.is_default === false ? (
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={disabled}
                  onClick={() =>
                    void save('thinking', { outline_thinking: null }, t('editor.resetDone'))
                  }
                >
                  {t('audioPresentation.restoreDefault')}
                </Button>
              ) : null}
              <NoticeLine notice={noticeFor('thinking')} t={t} />
              {conflictFor('thinking')}
            </div>
            <span className={cn(local.hint, local.hintBlock)}>
              {t('audioPresentation.outlineThinkingHint')}
            </span>
          </div>
        </div>
      ) : null}

      <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="template">
        <label htmlFor={templateSelectId} className={cn(styles.fieldLabel, local.labelWrap)}>
          {t('audioPresentation.defaultTemplate')}
        </label>
        <div className={styles.editorCell}>
          <div className={local.inline}>
            <span className={local.choice}>
              <OptionSelect
                id={templateSelectId}
                size="xs"
                value={defaultKey}
                disabled={disabled || templatesState !== 'ready'}
                onValueChange={(value) =>
                  void save('template', { default_template: value }, t('editor.saved'))
                }
                options={[
                  ...(!defaultKnown
                    ? [
                        {
                          value: defaultKey,
                          label:
                            templatesState === 'ready'
                              ? t('audioPresentation.templateMissing', { key: defaultKey })
                              : defaultKey,
                        },
                      ]
                    : []),
                  ...liveTemplates.map((template) => {
                    // One owner of the rule (`templateUseGuard`, the port of Core's
                    // `masterTemplateProblem`): an uploaded master whose zones nobody confirmed, or
                    // that serves no bullets page, cannot become the default, and the entry says so
                    // instead of letting the save fail or a deck render in an unapproved template.
                    const guard = templateUseGuard(template)
                    const reason =
                      guard.reasonKey && template.key !== defaultKey ? t(guard.reasonKey) : null
                    return {
                      value: template.key,
                      label: reason ? `${template.name} · ${reason}` : template.name,
                      disabled: guard.disabled,
                    }
                  }),
                ]}
              />
            </span>
            {settings.default_template.is_default ? (
              <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
            ) : (
              <Button
                size="xs"
                variant="neutral"
                disabled={disabled}
                onClick={() =>
                  void save('template', { default_template: null }, t('editor.resetDone'))
                }
              >
                {t('audioPresentation.restoreDefault')}
              </Button>
            )}
            <NoticeLine notice={noticeFor('template')} t={t} />
            {conflictFor('template')}
          </div>
          {/* The plain sentence for the stored default, when it is an unusable master: a disabled
              entry alone would leave the owner with a default that cannot render and no reason. */}
          {defaultTemplate?.native ? <span className={cn(local.hint, local.hintBlock)}>
            {t('audioPresentation.templates.native.outputs')}
          </span> : null}
          {defaultTemplate && !defaultTemplate.native ? (
            <MasterProblemNotice
              kind={defaultTemplate.kind}
              master={defaultTemplate.master}
              t={t}
            />
          ) : null}
          <span className={cn(local.hint, local.hintBlock)}>
            {t('audioPresentation.defaultTemplateHint')}
          </span>
        </div>
      </div>

      <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="instruction">
        <span id={instructionLabelId} className={cn(styles.fieldLabel, local.labelWrap)}>
          {t('fields.instruction')}
        </span>
        <div className={styles.editorCell}>
          {editingText ? (
            <Textarea
              ref={areaRef}
              aria-labelledby={instructionLabelId}
              size="sm"
              style={minHeight ? { minHeight } : undefined}
              value={instructionDraft ?? ''}
              disabled={saving}
              invalid={!instructionValid}
              onChange={(event) => setInstructionDraft(event.target.value)}
            />
          ) : (
            <div ref={blockRef} className={styles.instructionBlock}>
              {settings.instruction.effective_text}
            </div>
          )}
          <div className={styles.editorActions}>
            {editingText ? (
              <>
                <Button
                  size="xs"
                  loading={saving}
                  disabled={saving || !instructionValid}
                  onClick={() =>
                    void save(
                      'instruction',
                      { instruction: instructionTrimmed },
                      t('editor.saved')
                    ).then((ok) => {
                      if (ok) setInstructionDraft(null)
                    })
                  }
                >
                  {t('controls.save')}
                </Button>
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={saving}
                  onClick={() => {
                    setInstructionDraft(null)
                    setNotice(null)
                    setConflict(null)
                  }}
                >
                  {t('editor.cancel')}
                </Button>
              </>
            ) : confirmReset ? (
              <>
                <span>{t('editor.resetQuestion')}</span>
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={saving}
                  onClick={() =>
                    void save('instruction', { instruction: null }, t('editor.resetDone')).then(
                      () => setConfirmReset(false)
                    )
                  }
                >
                  {t('editor.resetConfirm')}
                </Button>
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={saving}
                  onClick={() => setConfirmReset(false)}
                >
                  {t('editor.cancel')}
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={disabled}
                  onClick={() => {
                    setMinHeight(blockRef.current?.getBoundingClientRect().height ?? null)
                    setInstructionDraft(settings.instruction.effective_text)
                  }}
                >
                  {t('editor.edit')}
                </Button>
                {settings.instruction.is_default ? (
                  <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
                ) : (
                  <Button
                    size="xs"
                    variant="neutral"
                    disabled={disabled}
                    onClick={() => setConfirmReset(true)}
                  >
                    {t('audioPresentation.restoreDefault')}
                  </Button>
                )}
              </>
            )}
            <span
              className={instructionLength > maxChars ? styles.error : undefined}
              data-audio-presentation-count=""
            >
              {t('audioPresentation.charCount', {
                count: number(instructionLength),
                max: number(maxChars),
              })}
            </span>
            <NoticeLine notice={noticeFor('instruction')} t={t} />
          </div>
          {conflictFor('instruction')}
          <span className={cn(local.hint, local.hintBlock)}>
            {t('audioPresentation.instructionHint')}
          </span>
        </div>
      </div>

      {settings.gotenberg_url ? (
        <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="gotenberg">
          <label htmlFor={`${baseId}-gotenberg`} className={cn(styles.fieldLabel, local.labelWrap)}>
            {t('audioPresentation.gotenbergUrl')}
          </label>
          <div className={styles.editorCell}>
            <div className={local.inline}>
              <span className={local.choice}>
                <Input id={`${baseId}-gotenberg`} type="url" size="xs"
                  value={gotenbergDraft ?? settings.gotenberg_url.value} disabled={disabled}
                  onChange={event => setGotenbergDraft(event.target.value)} />
              </span>
              {gotenbergDraft !== null ? <Button size="xs" hitArea="always" disabled={disabled}
                onClick={() => void save('gotenberg', { gotenberg_url: gotenbergDraft }, t('editor.saved')).then(ok => { if (ok) setGotenbergDraft(null) })}>
                {t('editor.save')}
              </Button> : null}
              {!settings.gotenberg_url.is_default ? <Button size="xs" hitArea="always" variant="neutral" disabled={disabled}
                onClick={() => void save('gotenberg', { gotenberg_url: null }, t('editor.resetDone')).then(ok => { if (ok) setGotenbergDraft(null) })}>
                {t('audioPresentation.restoreDefault')}
              </Button> : <Badge size="xs" icon={false}>{t('editor.default')}</Badge>}
            </div>
            <span className={cn(local.hint, local.hintBlock)}>{t('audioPresentation.gotenbergHint')}</span>
            <NoticeLine notice={noticeFor('gotenberg')} t={t} />
            {conflictFor('gotenberg')}
          </div>
        </div>
      ) : null}

      <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="outputs">
        <span className={cn(styles.fieldLabel, local.labelWrap)}>
          {t('audioPresentation.outputs')}
        </span>
        <div className={styles.editorCell}>
          <div className={styles.editorChecks}>
            {OUTPUT_FORMATS.map((format) => {
              const id = `${baseId}-output-${format}`
              const checked = outputs.includes(format)
              return (
                <span key={format} className={styles.editorCheck}>
                  <Checkbox
                    flush
                    size="sm"
                    id={id}
                    checked={checked}
                    disabled={disabled}
                    onCheckedChange={(next) =>
                      setOutputsDraft(
                        next === true
                          ? OUTPUT_FORMATS.filter(
                              (entry) => entry === format || outputs.includes(entry)
                            )
                          : outputs.filter((entry) => entry !== format)
                      )
                    }
                  />
                  <Label htmlFor={id}>{t(`audioPresentation.output.${format}`)}</Label>
                </span>
              )
            })}
            {outputsDirty ? (
              <>
                <Button
                  size="xs"
                  loading={saving}
                  disabled={saving || outputs.length === 0}
                  onClick={() =>
                    void save('outputs', { outputs }, t('editor.saved')).then((ok) => {
                      if (ok) setOutputsDraft(null)
                    })
                  }
                >
                  {t('controls.save')}
                </Button>
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={saving}
                  onClick={() => {
                    setOutputsDraft(null)
                    setConflict(null)
                  }}
                >
                  {t('editor.cancel')}
                </Button>
              </>
            ) : null}
            {outputsDirty ? null : settings.outputs.is_default ? (
              <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
            ) : (
              <Button
                size="xs"
                variant="neutral"
                disabled={disabled}
                onClick={() => void save('outputs', { outputs: null }, t('editor.resetDone'))}
              >
                {t('audioPresentation.restoreDefault')}
              </Button>
            )}
            {outputs.length === 0 ? (
              <span className={cn(styles.editorNotice, styles.error)} role="alert">
                {t('audioPresentation.outputsAtLeastOne')}
              </span>
            ) : null}
            <NoticeLine notice={noticeFor('outputs')} t={t} />
          </div>
          {conflictFor('outputs')}
        </div>
      </div>

      <div className={cn(styles.field, styles.fieldWide)} data-audio-presentation="limit">
        <label htmlFor={limitId} className={cn(styles.fieldLabel, local.labelWrap)}>
          {t('audioPresentation.maxAudio')}
        </label>
        <div className={styles.editorCell}>
          <div className={local.inline}>
            <span className={styles.numberCell}>
              <Input
                id={limitId}
                size="xs"
                inputMode="numeric"
                value={limitText}
                disabled={disabled}
                invalid={parsedLimit === null}
                onChange={(event) => setLimitDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && limitDirty && parsedLimit !== null) {
                    void save('limit', { max_audio_upload_mb: parsedLimit }, t('editor.saved')).then(
                      (ok) => {
                        if (ok) setLimitDraft(null)
                      }
                    )
                  }
                }}
              />
            </span>
            <span>{t('audioPresentation.mb')}</span>
            <Button
              size="xs"
              loading={saving}
              disabled={disabled || !limitDirty}
              onClick={() => {
                if (parsedLimit === null) return
                void save('limit', { max_audio_upload_mb: parsedLimit }, t('editor.saved')).then(
                  (ok) => {
                    if (ok) setLimitDraft(null)
                  }
                )
              }}
            >
              {t('controls.save')}
            </Button>
            {limit.is_default ? (
              <Badge size="xs" icon={false}>{t('editor.default')}</Badge>
            ) : (
              <Button
                size="xs"
                variant="neutral"
                disabled={disabled}
                onClick={() =>
                  void save('limit', { max_audio_upload_mb: null }, t('editor.resetDone')).then(
                    () => setLimitDraft(null)
                  )
                }
              >
                {t('audioPresentation.restoreDefault')}
              </Button>
            )}
            <NoticeLine notice={noticeFor('limit')} t={t} />
            {conflictFor('limit')}
          </div>
          <span
            className={cn(local.hint, local.hintBlock, parsedLimit === null && styles.error)}
            role={parsedLimit === null ? 'alert' : undefined}
          >
            {t('audioPresentation.maxAudioHint', {
              defaultValue: `${number(limit.default_value)}${NBSP}MB`,
              max: `${number(limit.technical_max)}${NBSP}MB`,
            })}
          </span>
        </div>
      </div>

      <PresentationTemplatesSection
        templates={templates}
        state={templatesState}
        canEdit={canEdit}
        defaultTemplateKey={defaultKey}
        onReload={loadTemplates}
      />
    </>
  )
}
