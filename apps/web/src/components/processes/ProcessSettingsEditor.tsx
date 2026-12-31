'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Input,
  Label,
  Skeleton,
  StateNotice,
  Switch,
  Textarea,
  cn,
  toast,
} from '@/design-system'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import {
  getYouTubeProcessSettings,
  ProcessSettingsError,
  processSettingsControl,
  saveYouTubeProcessSettings,
  saveProcessSettings,
  YouTubeProcessSettingsError,
  type YouTubeIntelligenceSettings,
  type ProcessCatalogEntry,
  type ProcessSettingsControl,
} from '@/lib/api/process-catalog'
import {
  MailRoutineSettingsApiError,
  mailRoutineSettingsApi,
  type MailRoutineSettingsResponse,
} from '@/lib/api/mail-routine'
import { isWorkspaceAdminTenant } from '@/components/settings/settings-route-policy'
import styles from './processes.module.css'

type Translate = ReturnType<typeof useTranslations>
type Flags = Record<string, boolean>

interface Draft {
  instruction: string
  sources: Flags
  writes: Flags
}

function sameFlags(left: Flags, right: Flags): boolean {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key])
}

/**
 * Editing state for a process whose settings are one stored document (instruction, source flags,
 * write flags) behind one endpoint named by the catalogue. Every save sends the whole document
 * with the revision it was read at; a revision conflict reloads the catalogue instead of
 * overwriting someone else's change. Returns `null` when the entry has no such document, so the
 * card keeps its plain rows.
 */
export function useProcessSettings(entry: ProcessCatalogEntry, onChanged?: () => void) {
  const control = useMemo(() => processSettingsControl(entry), [entry])
  const stored = useMemo<Draft | null>(
    () =>
      control
        ? {
            instruction: control.instruction,
            sources: control.sources,
            writes: control.writes,
          }
        : null,
    [control]
  )
  // The catalogue is read again after any save on the page, which hands this card a new but equal
  // entry. Only a real change of the stored document may replace what is being typed.
  const signature = control
    ? JSON.stringify([
        control.path,
        control.revision,
        control.isDefault,
        control.instruction,
        control.sources,
        control.writes,
      ])
    : null
  const [draft, setDraft] = useState<Draft | null>(stored)
  const [editingText, setEditingText] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<'conflict' | 'failed' | 'adminOnly' | null>(null)
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null)
  const hasControl = control !== null

  // A new revision (own save, reload after a conflict) replaces the draft.
  const storedRef = useRef(stored)
  storedRef.current = stored
  useEffect(() => {
    setDraft(storedRef.current)
    setEditingText(false)
  }, [signature])

  useEffect(() => {
    if (!hasControl) return
    let active = true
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
  }, [hasControl])

  const send = useCallback(
    async (
      current: ProcessSettingsControl,
      body: { operation: 'reset' } | ({ operation: 'set' } & Draft),
      successTitle: string
    ) => {
      setSaving(true)
      setNotice(null)
      try {
        await saveProcessSettings(current, body)
        toast.success({ title: successTitle, duration: 3000 })
        onChanged?.()
      } catch (error) {
        const status = error instanceof ProcessSettingsError ? error.status : 0
        if (error instanceof ProcessSettingsError && error.conflict) {
          setNotice('conflict')
          onChanged?.()
        } else if (status === 401 || status === 403) {
          setNotice('adminOnly')
        } else {
          setNotice('failed')
        }
      } finally {
        setSaving(false)
      }
    },
    [onChanged]
  )

  if (!control || !stored || !draft) return null

  return {
    control,
    stored,
    draft,
    editingText,
    saving,
    notice,
    /** `null` while the role is still unknown: values show, controls stay disabled. */
    canEdit: isAdmin === true,
    readOnlyReason: isAdmin === false,
    textDirty: draft.instruction !== stored.instruction,
    sourcesDirty: !sameFlags(draft.sources, stored.sources),
    writesDirty: !sameFlags(draft.writes, stored.writes),
    startEditingText: () => setEditingText(true),
    setInstruction: (instruction: string) => setDraft({ ...draft, instruction }),
    setSource: (key: string, value: boolean) =>
      setDraft({ ...draft, sources: { ...draft.sources, [key]: value } }),
    setWrite: (key: string, value: boolean) =>
      setDraft({ ...draft, writes: { ...draft.writes, [key]: value } }),
    cancel: () => {
      setDraft(stored)
      setEditingText(false)
      setNotice(null)
    },
    save: (successTitle: string) => send(control, { operation: 'set', ...draft }, successTitle),
    reset: (successTitle: string) => send(control, { operation: 'reset' }, successTitle),
  }
}

export type ProcessSettingsState = NonNullable<ReturnType<typeof useProcessSettings>>

type YouTubeDraft = Pick<
  YouTubeIntelligenceSettings,
  | 'enabled'
  | 'chat_delay_seconds'
  | 'background_delay_seconds'
  | 'audio_download_max_bytes'
  | 'caption_max_bytes'
  | 'player_max_bytes'
  | 'network_timeout_ms'
  | 'acquisition_deadline_ms'
  | 'audio_download_deadline_ms'
  | 'circuit_cooldown_ms'
>

const YOUTUBE_NUMERIC_LIMITS: Record<Exclude<keyof YouTubeDraft, 'enabled' | 'chat_delay_seconds' | 'background_delay_seconds'>, [number, number]> = {
  audio_download_max_bytes: [1048576, 5120 * 1048576],
  caption_max_bytes: [1024, 128 * 1048576],
  player_max_bytes: [1024, 32 * 1048576],
  network_timeout_ms: [1000, 120000],
  acquisition_deadline_ms: [2000, 300000],
  audio_download_deadline_ms: [10000, 3600000],
  circuit_cooldown_ms: [1000, 86400000],
}

function youtubeDraft(settings: YouTubeIntelligenceSettings): YouTubeDraft {
  return {
    enabled: settings.enabled,
    chat_delay_seconds: [...settings.chat_delay_seconds],
    background_delay_seconds: [...settings.background_delay_seconds],
    audio_download_max_bytes: settings.audio_download_max_bytes,
    caption_max_bytes: settings.caption_max_bytes,
    player_max_bytes: settings.player_max_bytes,
    network_timeout_ms: settings.network_timeout_ms,
    acquisition_deadline_ms: settings.acquisition_deadline_ms,
    audio_download_deadline_ms: settings.audio_download_deadline_ms,
    circuit_cooldown_ms: settings.circuit_cooldown_ms,
  }
}

/** Tenant-owned YouTube limits, read from and saved through the existing settings endpoint. */
export function YouTubeProcessSettingsEditor({ onChanged }: { onChanged?: () => void }) {
  const t = useTranslations('settings.processesPage')
  const inputId = useId()
  const [revision, setRevision] = useState<number | null>(null)
  const [draft, setDraft] = useState<YouTubeDraft | null>(null)
  const [stored, setStored] = useState<YouTubeDraft | null>(null)
  const [editable, setEditable] = useState(false)
  const [moduleEnabled, setModuleEnabled] = useState<boolean | null>(null)
  const [audioFallbackEnabled, setAudioFallbackEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<'failed' | 'conflict' | null>(null)

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    try {
      const result = await getYouTubeProcessSettings(signal)
      if (signal?.aborted) return
      const next = youtubeDraft(result.effective)
      setRevision(result.revision)
      setDraft(next)
      setStored(next)
      setEditable(result.editable)
      setModuleEnabled(result.module_enabled)
      setAudioFallbackEnabled(result.effective.audio_fallback)
      setNotice(null)
    } catch {
      // Without a stored value the editor shows the failure in its place.
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const numericValid = !!draft && Object.entries(YOUTUBE_NUMERIC_LIMITS).every(([key, [min, max]]) => {
    const value = draft[key as keyof typeof YOUTUBE_NUMERIC_LIMITS]
    return Number.isSafeInteger(value) && value >= min && value <= max
  })
  const rangesValid = !!draft &&
    [
      draft.chat_delay_seconds[0],
      draft.chat_delay_seconds[1],
      draft.background_delay_seconds[0],
      draft.background_delay_seconds[1],
    ].every((value) => Number.isSafeInteger(value) && value >= 1 && value <= 86400) &&
    draft.chat_delay_seconds[0] < draft.chat_delay_seconds[1] &&
    draft.background_delay_seconds[0] < draft.background_delay_seconds[1]
  const deadlinesValid = !!draft && draft.acquisition_deadline_ms >= draft.network_timeout_ms
  const dirty = !!draft && !!stored && JSON.stringify(draft) !== JSON.stringify(stored)
  const valid = numericValid && rangesValid && deadlinesValid

  const save = async () => {
    if (!draft || revision === null || !dirty || !valid || !editable) return
    setSaving(true)
    setNotice(null)
    try {
      const result = await saveYouTubeProcessSettings(revision, draft)
      const next = youtubeDraft(result.effective)
      setRevision(result.revision)
      setDraft(next)
      setStored(next)
      setAudioFallbackEnabled(result.effective.audio_fallback)
      onChanged?.()
    } catch (error) {
      if (error instanceof YouTubeProcessSettingsError && error.conflict) {
        await load()
        setNotice('conflict')
      } else {
        setNotice('failed')
      }
    } finally {
      setSaving(false)
    }
  }

  const numberInput = (
    key: keyof typeof YOUTUBE_NUMERIC_LIMITS,
    value: number,
    update: (value: number) => void,
    id?: string
  ) => (
    <span className={styles.numberCell}>
      <Input
        id={id}
        size="xs"
        type="number"
        min={YOUTUBE_NUMERIC_LIMITS[key][0]}
        max={YOUTUBE_NUMERIC_LIMITS[key][1]}
        step={1}
        value={value}
        disabled={!editable || saving || loading}
        aria-label={t(`youtube.fields.${key}`)}
        onChange={(event) => update(event.currentTarget.value === '' ? 0 : Number(event.currentTarget.value))}
      />
    </span>
  )

  const delayInput = (value: number, update: (value: number) => void) => (
    <span className={styles.numberCell}>
      <Input
        size="xs"
        type="number"
        min={1}
        max={86400}
        step={1}
        value={value}
        disabled={!editable || saving || loading}
        aria-label={t('youtube.delayValue')}
        onChange={(event) => update(event.currentTarget.value === '' ? 0 : Number(event.currentTarget.value))}
      />
    </span>
  )

  const rangeRow = (key: 'chat_delay_seconds' | 'background_delay_seconds') => (
    <div className={cn(styles.field, styles.fieldWide)} key={key}>
      <span className={styles.fieldLabel}>{t(`youtube.fields.${key}`)}</span>
      <div className={styles.editorCell}>
        {draft ? <div className={styles.inline}>
          {delayInput(draft[key][0], (value) => setDraft({ ...draft, [key]: [value, draft[key][1]] }))}
          <span>–</span>
          {delayInput(draft[key][1], (value) => setDraft({ ...draft, [key]: [draft[key][0], value] }))}
          <span>{t('youtube.seconds')}</span>
          <span className={styles.editorNotice}>{t('youtube.allowedRange', { min: 1, max: 86400 })}</span>
        </div> : null}
      </div>
    </div>
  )

  if (loading && !draft) return <LoadingFields label={t('youtube.loading')} />
  if (!draft) {
    return (
      <Alert
        tone="danger"
        density="compact"
        icon="status.error"
        description={t('youtube.loadFailed')}
      />
    )
  }

  return (
    <div data-youtube-process-settings>
      <div className={cn(styles.field, styles.fieldWide)}>
        <span className={styles.fieldLabel}>{t('fields.state')}</span>
        <div className={styles.inline}>
          <Switch flush checked={draft.enabled} disabled={!editable || saving} aria-label={t('youtube.enabled')} onCheckedChange={(enabled) => setDraft({ ...draft, enabled })} />
          <span>{draft.enabled ? t('state.on') : t('state.off')}</span>
        <span className={styles.editorNotice}>
          {t('youtube.moduleFlag', {
            state: moduleEnabled ? t('youtube.moduleOn') : t('youtube.moduleOff'),
          })}
        </span>
        </div>
      </div>
      {rangeRow('chat_delay_seconds')}
      {rangeRow('background_delay_seconds')}
      {(Object.keys(YOUTUBE_NUMERIC_LIMITS) as Array<keyof typeof YOUTUBE_NUMERIC_LIMITS>).map((key) => (
        <div className={cn(styles.field, styles.fieldWide)} key={key}>
          <label className={styles.fieldLabel} htmlFor={`${inputId}-${key}`}>{t(`youtube.fields.${key}`)}</label>
          <div className={styles.inline}>
            {numberInput(key, draft[key] as number, (value) => setDraft({ ...draft, [key]: value }), `${inputId}-${key}`)}
            {key.includes('_bytes') ? <span>{t('youtube.bytes')}</span> : key.endsWith('_ms') ? <span>{t('youtube.milliseconds')}</span> : null}
            <span className={styles.editorNotice}>
              {t('youtube.allowedRange', {
                min: YOUTUBE_NUMERIC_LIMITS[key][0],
                max: YOUTUBE_NUMERIC_LIMITS[key][1],
              })}
            </span>
          </div>
        </div>
      ))}
      <div className={cn(styles.field, styles.fieldWide)}>
        <span className={styles.fieldLabel}>{t('youtube.audioFallback')}</span>
        <span className={styles.inline}>{audioFallbackEnabled ? t('youtube.on') : t('youtube.off')}</span>
      </div>
      <p className={styles.fieldNote}>
        {t('youtube.demoDelivery', {
          state: audioFallbackEnabled ? t('youtube.on') : t('youtube.off'),
        })}
      </p>
      <div className={cn(styles.field, styles.fieldWide)}>
        <span className={styles.fieldLabel} />
        <div className={styles.editorActions}>
          <Button size="xs" hitArea="always" loading={saving} disabled={!editable || !dirty || !valid || saving} onClick={() => void save()}>
            {t('controls.save')}
          </Button>
          {!editable ? <span className={styles.editorNotice}>{t('editor.adminOnly')}</span> : null}
          {!valid ? <span className={cn(styles.editorNotice, styles.error)}>{t('youtube.validation')}</span> : null}
          {notice === 'conflict' ? <span className={styles.editorNotice} role="status">{t('editor.conflict')}</span> : null}
          {notice === 'failed' ? <SaveFailed t={t} /> : null}
        </div>
      </div>
      <p className={styles.fieldNote}>{t('youtube.waitExplanation')}</p>
    </div>
  )
}

/** Placeholder rows in the shape of the fields that are being read. */
function LoadingFields({ label }: { label: string }) {
  return (
    <div className={styles.loadingRows} role="status" aria-busy="true" aria-label={label}>
      <Skeleton />
      <Skeleton />
      <Skeleton />
    </div>
  )
}

const MAIL_ROUTINE_TEXT_LIMIT = 12_000

/** The user's saved mail routine instruction; saves only update the setting endpoint. */
export function MailRoutineProcessSettingsEditor({ onChanged }: { onChanged?: () => void }) {
  const t = useTranslations('settings.processesPage')
  const locale = useLocale()
  const timeZone = useTimeZone()
  const instructionId = useId()
  const instructionRef = useRef<HTMLTextAreaElement | null>(null)
  const [response, setResponse] = useState<MailRoutineSettingsResponse | null>(null)
  const [text, setText] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [notice, setNotice] = useState<'saved' | 'conflict' | 'failed' | null>(null)
  const [reviewRequired, setReviewRequired] = useState(false)

  const load = useCallback(async (preserveDraft = false) => {
    setLoading(true)
    try {
      const result = await mailRoutineSettingsApi.get()
      setResponse(result)
      if (!preserveDraft) {
        setText(result.settings.text)
        // A new instruction defaults on when first saved. Existing off settings stay off.
        setEnabled(result.settings.updated_at === null ? true : result.settings.enabled)
      }
      setLoadFailed(false)
      return result
    } catch {
      setLoadFailed(true)
      return null
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const area = instructionRef.current
    if (!area) return
    area.style.height = 'auto'
    area.style.height = `${Math.max(area.scrollHeight + 2, 50)}px`
  }, [text, response])

  const tooLong = text.length > MAIL_ROUTINE_TEXT_LIMIT
  const enabledWithoutInstruction = enabled && !text.trim()
  const valid = !tooLong && !enabledWithoutInstruction
  const dirty = Boolean(
    response &&
      (text !== response.settings.text || enabled !== response.settings.enabled)
  )
  const updatedAt = response?.settings.updated_at
  const updatedDate = updatedAt ? new Date(updatedAt) : null
  const updatedAtText = updatedDate && !Number.isNaN(updatedDate.getTime())
    ? new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone,
      }).format(updatedDate)
    : t('mailRoutine.notSaved')

  const save = async () => {
    if (!response || !dirty || !valid || saving || loading || reviewRequired) return
    setSaving(true)
    setNotice(null)
    try {
      const saved = await mailRoutineSettingsApi.update(response.revision, {
        text,
        enabled,
        draft_target: 'work_results',
      })
      setResponse(saved)
      setText(saved.settings.text)
      setEnabled(saved.settings.enabled)
      setReviewRequired(false)
      setNotice('saved')
      onChanged?.()
    } catch (error) {
      if (
        error instanceof MailRoutineSettingsApiError &&
        error.status === 409 &&
        error.code === 'MAIL_ROUTINE_SETTINGS_STALE'
      ) {
        setReviewRequired(true)
        setNotice('conflict')
        const latest = await load(true)
        if (latest) onChanged?.()
        else setNotice('failed')
      } else {
        setNotice('failed')
      }
    } finally {
      setSaving(false)
    }
  }

  if (loading && !response) {
    return <LoadingFields label={t('mailRoutine.loading')} />
  }
  if (!response) {
    return (
      <Alert tone="danger" density="compact" icon="status.error">
        <div className={styles.inline}>
          <span>{loadFailed ? t('mailRoutine.loadFailed') : t('controls.failed')}</span>
          <Button size="xs" variant="neutral" hitArea="always" onClick={() => void load()}>
            {t('mailRoutine.reload')}
          </Button>
        </div>
      </Alert>
    )
  }

  return (
    <div data-mail-routine-editor>
      <div className={cn(styles.field, styles.fieldWide)}>
        <label className={styles.fieldLabel} htmlFor={instructionId}>
          {t('mailRoutine.instruction')}
        </label>
        <div className={styles.editorCell}>
          <Textarea
            ref={instructionRef}
            id={instructionId}
            size="sm"
            aria-label={t('mailRoutine.instruction')}
            value={text}
            disabled={saving || loading}
            onChange={(event) => setText(event.currentTarget.value)}
          />
          <div className={styles.editorActions}>
            <span>{t('mailRoutine.lastSaved', { date: updatedAtText })}</span>
          </div>
        </div>
      </div>
      <div className={cn(styles.field, styles.fieldWide)}>
        <span className={styles.fieldLabel}>{t('mailRoutine.enabledLabel')}</span>
        <div className={styles.editorCell}>
          <div className={styles.inline}>
            <Switch
              flush
              checked={enabled}
              disabled={saving || loading}
              aria-label={t('mailRoutine.enabledLabel')}
              onCheckedChange={(nextEnabled) => setEnabled(nextEnabled)}
            />
            <span>{enabled ? t('state.on') : t('state.off')}</span>
          </div>
          <p className={styles.editorNotice}>{t('mailRoutine.draftDestination')}</p>
        </div>
      </div>
      {reviewRequired ? (
        <div className={cn(styles.field, styles.fieldWide)}>
          <span className={styles.fieldLabel}>{t('mailRoutine.currentSettings')}</span>
          <div className={styles.editorCell}>
            {loadFailed ? (
              <div>
                <p className={cn(styles.editorNotice, styles.error)} role="alert">
                  {t('mailRoutine.loadFailed')}
                </p>
                <Button
                  size="xs"
                  variant="neutral"
                  onClick={() => void load(true)}
                >
                  {t('mailRoutine.reload')}
                </Button>
              </div>
            ) : (
              <>
                <p className={styles.instructionBlock}>
                  {response.settings.text || t('mailRoutine.emptyInstruction')}
                </p>
                <p className={styles.editorNotice}>
                  {t('mailRoutine.currentEnabled', {
                    state: response.settings.enabled ? t('state.on') : t('state.off'),
                  })}
                  {' · '}
                  {t('mailRoutine.lastSaved', { date: updatedAtText })}
                </p>
              </>
            )}
            <div className={styles.editorActions}>
              {!loadFailed ? <span>{t('mailRoutine.conflict')}</span> : null}
              <Button
                size="xs"
                variant="neutral"
                disabled={loading || loadFailed}
                onClick={() => {
                  setReviewRequired(false)
                  setNotice(null)
                }}
              >
                {t('mailRoutine.reviewed')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      <div className={cn(styles.field, styles.fieldWide)}>
        <span className={styles.fieldLabel} />
        <div className={styles.editorCell}>
          {tooLong ? (
            <p className={cn(styles.editorNotice, styles.error)} role="alert">
              {t('mailRoutine.tooLong', { count: text.length, max: MAIL_ROUTINE_TEXT_LIMIT })}
            </p>
          ) : null}
          {enabledWithoutInstruction ? (
            <p className={cn(styles.editorNotice, styles.error)} role="alert">
              {t('mailRoutine.instructionRequired')}
            </p>
          ) : null}
          <div className={styles.editorActions}>
            <Button
              size="xs"
              loading={saving}
              disabled={!dirty || !valid || saving || loading || reviewRequired || loadFailed}
              onClick={() => void save()}
            >
              {t('controls.save')}
            </Button>
            {notice === 'saved' ? (
              <span className={styles.editorNotice} role="status">{t('mailRoutine.saved')}</span>
            ) : null}
            {notice === 'conflict' ? (
              <span className={styles.editorNotice} role="status">{t('mailRoutine.conflict')}</span>
            ) : null}
            {notice === 'failed' ? <SaveFailed t={t} /> : null}
          </div>
          <p className={styles.editorNotice}>{t('mailRoutine.legacyNote')}{' '}
            <Link href={response.legacy_triage.editor_location}>{t('mailRoutine.legacyLink')}</Link>
          </p>
        </div>
      </div>
    </div>
  )
}

/** A failed save stays beside its form until the next attempt; a toast would be gone after seconds. */
export function SaveFailed({ t }: { t: Translate }) {
  return <StateNotice kind="error" message={t('controls.failed')} />
}

function Notice({ settings, t }: { settings: ProcessSettingsState; t: Translate }) {
  if (settings.notice === 'conflict') {
    return (
      <span className={styles.editorNotice} role="status">
        {t('editor.conflict')}
      </span>
    )
  }
  if (settings.notice === 'failed') return <SaveFailed t={t} />
  if (settings.notice === 'adminOnly' || settings.readOnlyReason) {
    return <span className={styles.editorNotice}>{t('editor.adminOnly')}</span>
  }
  return null
}

function SaveActions({
  settings,
  t,
  visible,
}: {
  settings: ProcessSettingsState
  t: Translate
  visible: boolean
}) {
  if (!visible) return null
  return (
    <>
      <Button
        size="xs"
        loading={settings.saving}
        disabled={settings.saving}
        onClick={() => void settings.save(t('editor.saved'))}
      >
        {t('controls.save')}
      </Button>
      <Button
        size="xs"
        variant="ghost"
        disabled={settings.saving}
        onClick={settings.cancel}
      >
        {t('editor.cancel')}
      </Button>
    </>
  )
}

/** Row "Anweisung": the effective text in full, editable in place. */
export function InstructionRow({ settings, t }: { settings: ProcessSettingsState; t: Translate }) {
  const labelId = useId()
  const blockRef = useRef<HTMLDivElement | null>(null)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const [minHeight, setMinHeight] = useState<number | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
  const { control, draft, editingText } = settings

  useEffect(() => {
    setConfirmReset(false)
  }, [control.revision, editingText])

  // The textarea takes the box of the text it replaces and then grows with its content, so
  // switching between reading and editing moves nothing else on the card.
  useEffect(() => {
    const area = areaRef.current
    if (!editingText || !area) return
    area.style.height = 'auto'
    area.style.height = `${Math.max(area.scrollHeight + 2, minHeight ?? 0)}px`
  }, [editingText, draft.instruction, minHeight])

  return (
    <div className={cn(styles.field, styles.fieldWide)} data-process-setting="instruction">
      <span id={labelId} className={styles.fieldLabel}>
        {t('fields.instruction')}
      </span>
      <div className={styles.editorCell}>
        {editingText ? (
          <Textarea
            ref={areaRef}
            aria-labelledby={labelId}
            size="sm"
            style={minHeight ? { minHeight } : undefined}
            value={draft.instruction}
            disabled={settings.saving}
            onChange={(event) => settings.setInstruction(event.target.value)}
          />
        ) : (
          <div ref={blockRef} className={styles.instructionBlock}>
            {control.instruction}
          </div>
        )}
        <div className={styles.editorActions}>
          {editingText ? (
            <SaveActions settings={settings} t={t} visible />
          ) : confirmReset ? (
            <>
              <span>{t('editor.resetQuestion')}</span>
              <Button
                size="xs"
                variant="neutral"
                disabled={settings.saving}
                onClick={() => void settings.reset(t('editor.resetDone'))}
              >
                {t('editor.resetConfirm')}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={settings.saving}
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
                disabled={!settings.canEdit || settings.saving}
                onClick={() => {
                  setMinHeight(blockRef.current?.getBoundingClientRect().height ?? null)
                  settings.startEditingText()
                }}
              >
                {t('editor.edit')}
              </Button>
              {control.isDefault ? (
                <Badge size="xs" icon={false}>
                  {t('editor.default')}
                </Badge>
              ) : (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!settings.canEdit || settings.saving}
                  onClick={() => setConfirmReset(true)}
                >
                  {t('editor.reset')}
                </Button>
              )}
            </>
          )}
          <Notice settings={settings} t={t} />
        </div>
      </div>
    </div>
  )
}

/** Rows "Quellen" and "Schreibt": one checkbox per stored flag. */
export function FlagsRow({
  settings,
  t,
  kind,
  inactiveKeys = [],
}: {
  settings: ProcessSettingsState
  t: Translate
  kind: 'sources' | 'writes'
  inactiveKeys?: readonly string[]
}) {
  const baseId = useId()
  const flags = kind === 'sources' ? settings.draft.sources : settings.draft.writes
  const dirty = kind === 'sources' ? settings.sourcesDirty : settings.writesDirty
  const set = kind === 'sources' ? settings.setSource : settings.setWrite
  const labelSpace = kind === 'sources' ? 'sources' : 'writeFlags'

  return (
    <div className={cn(styles.field, styles.fieldWide)} data-process-setting={kind}>
      <span className={styles.fieldLabel}>{t(`fields.${kind}`)}</span>
      <div className={styles.editorCell}>
        <div className={styles.editorChecks}>
          {Object.keys(flags).map((key) => {
            const id = `${baseId}-${key}`
            const labelKey = `${labelSpace}.${key}`
            return (
              <span key={key} className={styles.editorCheck}>
                <Checkbox
                  flush
                  size="sm"
                  id={id}
                  checked={flags[key]}
                  disabled={!settings.canEdit || settings.saving}
                  onCheckedChange={(checked) => set(key, checked === true)}
                />
                <Label htmlFor={id}>
                  {t.has(labelKey) ? t(labelKey) : key}
                  {inactiveKeys.includes(key) ? ` · ${t('editor.notActiveYet')}` : ''}
                </Label>
              </span>
            )
          })}
          <SaveActions settings={settings} t={t} visible={dirty} />
        </div>
      </div>
    </div>
  )
}

/** "Letzter Lauf" with the result of that run where the catalogue reports one. */
export function useLastRunText(): (entry: ProcessCatalogEntry, t: Translate) => string {
  const locale = useLocale()
  return useCallback(
    (entry, t) => {
      const known = entry.last_run_result !== undefined
      if (!entry.last_run_at) return known ? t('lastRun.never') : '?'
      const date = new Date(entry.last_run_at)
      if (Number.isNaN(date.getTime())) return '?'
      const when = new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(date)
      const resultKey = entry.last_run_result ? `lastRun.result.${entry.last_run_result}` : null
      return resultKey && t.has(resultKey) ? `${when} · ${t(resultKey)}` : when
    },
    [locale]
  )
}
