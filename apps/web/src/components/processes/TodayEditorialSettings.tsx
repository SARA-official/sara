'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useAuth } from '@/lib/supabase/auth-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT } from '@/lib/active-workspace'
import {
  Button,
  Combobox,
  InfoPopover,
  Input,
  OptionSelect,
  ProcessPromptSettingsFields,
  Switch,
} from '@/design-system'
import { toast } from '@/lib/toast'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { isWorkspaceAdminTenant } from '@/components/settings/settings-route-policy'
import {
  applyThinkingChoice,
  currentThinkingState,
  thinkingChoices,
  type ThinkingChoice,
} from '@/lib/ai-thinking-level'
import {
  buildApprovedRuntimeModelOptions,
  createAiRuntimeBinding,
  getAiRuntimeBindings,
  getAiRuntimeCapabilities,
  getAiRuntimeProfiles,
  getAiRuntimeWorkloads,
  updateAiRuntimeBinding,
  updateAiRuntimeProfile,
  type ProviderCapabilityGroup,
  type RuntimeModelOption,
  type RuntimeProfile,
  type RuntimeProfileBinding,
} from '@/lib/api/ai-runtime'
import {
  TODAY_SYSTEM_C_WORKLOAD,
  getTodayEditorialSettings,
  updateTodayEditorialSettings,
  TodayEditorialSettingsError,
  type TodayEditorialSettingsEnvelope,
  type TodayEditorialSettingsFields,
} from '@/lib/api/today-editorial'
import { Field } from './ProcessCard'
import styles from './processes.module.css'

/** Visible default, not a ceiling; Core keeps the minimum gap and the token/USD fuses. */
export const SYSTEM_C_DEFAULT_RUNS_PER_DAY = 24
export const SYSTEM_C_MIN_INTERVAL_MINUTES = 10

export interface SystemCScheduleDraft {
  enabled: boolean
  maxRuns: string
  maxTokens: string
  intervalMinutes: string
  limitUsd: string
}

/** The stored `runtime_flags.schedule` as editable text; the cadence is OFF unless it says `enabled: true`. */
export function scheduleDraft(flags: Record<string, unknown> | undefined, effectiveTokenBudget?: number): SystemCScheduleDraft {
  const raw = flags?.schedule
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const text = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? String(value) : String(fallback)
  return {
    enabled: s.enabled === true,
    maxRuns: text(s.max_runs_per_day, SYSTEM_C_DEFAULT_RUNS_PER_DAY),
    maxTokens: typeof s.max_tokens_per_day === 'number' ? String(s.max_tokens_per_day) : effectiveTokenBudget === undefined ? '' : String(effectiveTokenBudget),
    intervalMinutes: text(s.min_interval_minutes, SYSTEM_C_MIN_INTERVAL_MINUTES),
    limitUsd: text(s.daily_limit_usd, 5),
  }
}

/** Validates the draft with Core's rules; null while any field is not an acceptable number. */
export function parseScheduleDraft(draft: SystemCScheduleDraft) {
  const maxTokens = /^\d+$/.test(draft.maxTokens.trim()) ? Number(draft.maxTokens.trim()) : NaN
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) return null
  const maxRuns = /^\d+$/.test(draft.maxRuns.trim()) ? Number(draft.maxRuns.trim()) : null
  const interval = /^\d{1,4}$/.test(draft.intervalMinutes.trim()) ? Number(draft.intervalMinutes.trim()) : null
  const limit = /^\d{1,4}([.,]\d{1,2})?$/.test(draft.limitUsd.trim())
    ? Number(draft.limitUsd.trim().replace(',', '.'))
    : null
  if (maxRuns === null || !Number.isInteger(maxRuns) || maxRuns < 1) return null
  if (interval === null || interval < SYSTEM_C_MIN_INTERVAL_MINUTES) return null
  if (limit === null || limit <= 0) return null
  return {
    enabled: draft.enabled,
    max_runs_per_day: maxRuns,
    max_tokens_per_day: maxTokens,
    min_interval_minutes: interval,
    daily_limit_usd: limit,
  }
}

function editableSettings(envelope: TodayEditorialSettingsEnvelope): TodayEditorialSettingsFields {
  return {
    system_prompt: envelope.settings.system_prompt,
    include_sara_persona: envelope.settings.include_sara_persona,
    owner_importance_text: envelope.settings.owner_importance_text,
    preparation_from: envelope.settings.preparation_from,
    preparation_to: envelope.settings.preparation_to,
  }
}

/** Own user settings, separate from the existing model/schedule profile writer. */
export function TodayEditorialPromptSettings({ onChanged }: { onChanged?: () => void }) {
  const t = useTranslations('settings.processesPage.today.settings')
  const importanceId = useId()
  const [base, setBase] = useState<TodayEditorialSettingsEnvelope | null>(null)
  const [draft, setDraft] = useState<TodayEditorialSettingsFields | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const epoch = useRef(0)
  const pending = useRef<AbortController | null>(null)

  const load = useCallback(async () => {
    const current = ++epoch.current
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    try {
      const next = await getTodayEditorialSettings(controller.signal)
      if (current !== epoch.current) return
      setBase(next)
      setDraft(editableSettings(next))
    } catch (error) {
      if (current === epoch.current && !controller.signal.aborted)
        toast.error({ title: t(error instanceof TodayEditorialSettingsError &&
          error.code === 'OWNER_STATEMENT_CURRENT_UNAVAILABLE' ? 'ownerImportanceUnavailable' : 'promptLoadFailed') })
    } finally {
      if (current === epoch.current) setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
    const changed = () => {
      setBase(null)
      setDraft(null)
      setSaving(false)
      void load()
    }
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
    return () => {
      epoch.current++
      pending.current?.abort()
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
    }
  }, [load])

  async function save() {
    if (!base || !draft || loading || saving ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.preparation_from) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.preparation_to)) return
    const patch: Partial<TodayEditorialSettingsFields> = {}
    if (draft.preparation_from !== base.settings.preparation_from) patch.preparation_from = draft.preparation_from
    if (draft.preparation_to !== base.settings.preparation_to) patch.preparation_to = draft.preparation_to
    if (draft.system_prompt !== base.settings.system_prompt) patch.system_prompt = draft.system_prompt
    if (draft.include_sara_persona !== base.settings.include_sara_persona)
      patch.include_sara_persona = draft.include_sara_persona
    if (draft.owner_importance_text !== base.settings.owner_importance_text &&
      (draft.owner_importance_text.trim() || base.settings.owner_importance_text.trim())) {
      if (!draft.owner_importance_text.trim()) {
        toast.error({ title: t('ownerImportanceCannotClear') })
        return
      }
      if (draft.owner_importance_text.length > base.limits.owner_importance_text_chars) {
        toast.error({ title: t('ownerImportanceTooLong', { max: base.limits.owner_importance_text_chars }) })
        return
      }
      patch.owner_importance_text = draft.owner_importance_text
    }
    if (!Object.keys(patch).length) return
    if (patch.system_prompt !== undefined &&
      new TextEncoder().encode(patch.system_prompt).length > base.limits.system_prompt_bytes) {
      toast.error({ title: t('promptTooLong', { max: base.limits.system_prompt_bytes }) })
      return
    }
    const current = epoch.current
    const controller = new AbortController()
    pending.current = controller
    setSaving(true)
    try {
      const next = await updateTodayEditorialSettings(base.settings.config_revision, patch, controller.signal)
      if (current !== epoch.current) return
      setBase(next)
      setDraft(editableSettings(next))
      toast.confirmation({ title: t('promptSaved') })
      onChanged?.()
    } catch (error) {
      if (current !== epoch.current || controller.signal.aborted) return
      if (error instanceof TodayEditorialSettingsError && error.status === 409) {
        try {
          const fresh = await getTodayEditorialSettings(controller.signal)
          if (current !== epoch.current) return
          setBase(fresh)
          // Preserve edited fields while adopting concurrent changes to untouched fields.
          setDraft({ ...editableSettings(fresh), ...patch })
          toast.error({ title: t('promptConflict') })
        } catch (refreshError) {
          if (current === epoch.current && !controller.signal.aborted)
            toast.error({ title: t(refreshError instanceof TodayEditorialSettingsError &&
              refreshError.code === 'OWNER_STATEMENT_CURRENT_UNAVAILABLE' ? 'ownerImportanceUnavailable' : 'promptSaveFailed') })
        }
      } else {
        toast.error({ title: t(error instanceof TodayEditorialSettingsError &&
          error.code === 'OWNER_STATEMENT_CURRENT_UNAVAILABLE' ? 'ownerImportanceUnavailable' :
          error instanceof TodayEditorialSettingsError && error.code === 'OWNER_STATEMENT_TEXT_REQUIRED_MAX_8192'
            ? 'ownerImportanceInvalid' : 'promptSaveFailed') })
      }
    } finally {
      if (current === epoch.current) setSaving(false)
    }
  }

  if (!base || !draft) return (
    <div className={styles.promptSettings}>
      <div className={styles.actionRow}>
        <Button
          size="sm" hitArea="always"
          variant="neutral"
          loading={loading}
          disabled={loading}
          onClick={() => void load()}
        >
          {t('promptReload')}
        </Button>
      </div>
    </div>
  )

  const validWindow = /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.preparation_from) &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.preparation_to)
  const dirty = draft.preparation_from !== base.settings.preparation_from ||
    draft.preparation_to !== base.settings.preparation_to ||
    draft.system_prompt !== base.settings.system_prompt ||
    draft.include_sara_persona !== base.settings.include_sara_persona ||
    (draft.owner_importance_text !== base.settings.owner_importance_text &&
      Boolean(draft.owner_importance_text.trim() || base.settings.owner_importance_text.trim()))
  return (
    <div className={styles.promptSettings} data-system-c-prompt-settings>
      <Field label={t('preparationFrom')} value={draft.preparation_from}>
        <span className={styles.timeCell}>
          <Input
            size="xs"
            type="time"
            step={60}
            aria-label={t('preparationFrom')}
            value={draft.preparation_from}
            onChange={(event) => setDraft({ ...draft, preparation_from: event.target.value })}
            disabled={loading || saving}
            invalid={!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.preparation_from)}
          />
        </span>
      </Field>
      <Field label={t('preparationTo')} value={draft.preparation_to}>
        <span className={styles.timeCell}>
          <Input
            size="xs"
            type="time"
            step={60}
            aria-label={t('preparationTo')}
            value={draft.preparation_to}
            onChange={(event) => setDraft({ ...draft, preparation_to: event.target.value })}
            disabled={loading || saving}
            invalid={!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.preparation_to)}
          />
        </span>
      </Field>
      <Field
        label={t('defaultPrompt')}
        value={[t('ownInstructionHint'), base.settings.prompt_mode === 'legacy' ? t('legacyPromptWarning') : null].filter(Boolean).join(' ')}
      >
        <InfoPopover label={t('readDefaultPrompt')}>
          {base.default_system_prompt.split('\n').map((line, index) => <div key={index}>{line || <br />}</div>)}
        </InfoPopover>
      </Field>
      <ProcessPromptSettingsFields
        systemPromptLabel={t('systemPrompt')}
        systemPrompt={draft.system_prompt}
        onSystemPromptChange={(system_prompt) => setDraft({ ...draft, system_prompt })}
        includeSaraPersona={draft.include_sara_persona}
        personaLabel={t('includeSaraPersona')}
        onIncludeSaraPersonaChange={(include_sara_persona) => setDraft({ ...draft, include_sara_persona })}
        additionalTextField={{
          id: importanceId,
          label: t('ownerImportanceText'),
          value: draft.owner_importance_text,
          onChange: (owner_importance_text) => setDraft({ ...draft, owner_importance_text }),
        }}
        disabled={loading || saving}
      />
      <div className={styles.actionRow}>
        <Button
          size="sm" hitArea="always"
          variant="neutral"
          disabled={loading || saving || !draft.system_prompt}
          onClick={() => setDraft({ ...draft, system_prompt: '' })}
        >
          {t('resetOwnInstruction')}
        </Button>
        <Button
          size="sm" hitArea="always"
          disabled={loading || saving || !dirty || !validWindow}
          loading={saving}
          onClick={() => void save()}
        >
          {t('savePrompt')}
        </Button>
      </div>
    </div>
  )
}

/**
 * Model, thinking and cadence of the Today editorial run, on the same profile/binding writer as
 * the other AI processes. Nothing is written while loading; a failed read or save shows the stored
 * values again, never a sentence. Admins only; everyone else sees nothing here.
 */
export function TodayEditorialSettings({ onChanged }: { onChanged?: () => void }) {
  const t = useTranslations('settings.processesPage.today.settings')
  const { user, loading: authLoading } = useAuth()
  const scopeEpoch = useRef(0)
  const baseId = useId()
  const [groups, setGroups] = useState<ProviderCapabilityGroup[]>([])
  const [profile, setProfile] = useState<RuntimeProfile | null>(null)
  const [bindings, setBindings] = useState<RuntimeProfileBinding[]>([])
  const [effectiveTokenBudget, setEffectiveTokenBudget] = useState<number | undefined>()
  const [bindingId, setBindingId] = useState<string | null>(null)
  const [model, setModel] = useState('')
  /** What applies now. Without a choice of its own the work follows the default model of the workspace. */
  const [effectiveModel, setEffectiveModel] = useState('')
  const [followsDefault, setFollowsDefault] = useState(false)
  const [thinking, setThinking] = useState<ThinkingChoice | 'custom' | null>(null)
  const [schedule, setSchedule] = useState<SystemCScheduleDraft>(scheduleDraft(undefined))
  const [admin, setAdmin] = useState(false)
  const [saving, setSaving] = useState(false)
  const [announce, setAnnounce] = useState('')

  const load = useCallback(async () => {
    const scope = scopeEpoch.current
    try {
      const allowed = isWorkspaceAdminTenant(await getCurrentTenant())
      if (scope !== scopeEpoch.current) return
      setAdmin(allowed)
      if (!allowed) return
      const [p, b, c, w, editorial] = await Promise.all([
        getAiRuntimeProfiles(),
        getAiRuntimeBindings(),
        getAiRuntimeCapabilities(),
        getAiRuntimeWorkloads(),
        getTodayEditorialSettings().catch(() => null),
      ])
      if (scope !== scopeEpoch.current) return
      const resolution = w.data.workloads.find((row) => row.workload === TODAY_SYSTEM_C_WORKLOAD)?.effective
      if (resolution?.status !== 'resolved') return setProfile(null)
      const found = p.data.find((row) => row.id === resolution.profile_id) ?? null
      setEffectiveTokenBudget(editorial?.budget?.limit_tokens)
      setGroups(c.data.providers)
      setBindings(b.data)
      setBindingId(resolution.binding_id)
      setProfile(found)
      if (found) {
        setModel(resolution.model)
        setEffectiveModel(resolution.model)
        setFollowsDefault(resolution.source === 'workspace_default')
        const capability =
          (resolution.model === found.model ? found.capability : null) ??
          c.data.providers.flatMap((g) => g.models).find((m) => m.model === resolution.model) ?? null
        setThinking(currentThinkingState(found, capability))
        setSchedule(scheduleDraft(resolution.editor_profile?.runtime_flags ?? found.runtime_flags, editorial?.budget?.limit_tokens))
      }
    } catch {
      if (scope === scopeEpoch.current) setProfile(null)
    }
  }, [])

  useEffect(() => {
    scopeEpoch.current++
    setProfile(null)
    setAdmin(false)
    if (user?.id) void load()
    const changed = () => {
      scopeEpoch.current++
      setProfile(null)
      setAdmin(false)
      if (user?.id) void load()
    }
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
    return () => {
      scopeEpoch.current++
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
    }
  }, [user?.id, authLoading, load])

  if (!admin || !profile) return null

  const options: RuntimeModelOption[] = buildApprovedRuntimeModelOptions(groups).filter((o) => !o.disabled)
  const modelOptions = options.some((o) => o.value === model)
    ? options
    : [{ value: model, label: model, searchText: model, disabled: true }, ...options]
  const selected = options.find((o) => o.value === model)
  const capability = selected?.capability ?? profile.capability ?? null
  const choices: Array<ThinkingChoice | 'custom'> = Array.from(
    new Set([...thinkingChoices(capability), ...(thinking ? [thinking] : [])])
  )
  const parsed = parseScheduleDraft(schedule)
  // Only the field that is wrong is marked, not all four.
  const fieldValid = (field: 'maxRuns' | 'maxTokens' | 'intervalMinutes' | 'limitUsd') =>
    parseScheduleDraft({
      enabled: schedule.enabled,
      maxRuns: '1',
      maxTokens: '1',
      intervalMinutes: String(SYSTEM_C_MIN_INTERVAL_MINUTES),
      limitUsd: '1',
      [field]: schedule[field],
    }) !== null
  const modelChanged = model !== effectiveModel
  const dirty = modelChanged || thinking !== currentThinkingState(profile, capability) ||
    JSON.stringify(parsed) !== JSON.stringify(parseScheduleDraft(scheduleDraft(profile.runtime_flags, effectiveTokenBudget)))

  async function save() {
    const option = options.find((o) => o.value === model)
    if (!profile || !option?.provider || !option.protocol || !parsed) return
    const scope = scopeEpoch.current
    const keepsFollowing = followsDefault && !modelChanged
    setSaving(true)
    setAnnounce('')
    try {
      const fresh = (await getAiRuntimeProfiles()).data.find((row) => row.id === profile.id) ?? profile
      if (scope !== scopeEpoch.current) return
      const base = { ...fresh, provider: option.provider, model: option.value, protocol: option.protocol }
      const withThinking =
        thinking && thinking !== 'custom' && option.capability
          ? applyThinkingChoice(base, option.capability, thinking)
          : base
      const oldSchedule =
        fresh.runtime_flags.schedule && typeof fresh.runtime_flags.schedule === 'object'
          ? (fresh.runtime_flags.schedule as Record<string, unknown>)
          : {}
      const saved = (
        await updateAiRuntimeProfile(profile.id, {
          ...(keepsFollowing ? {} : {
            provider: withThinking.provider, model: withThinking.model, protocol: withThinking.protocol,
          }),
          thinking_enabled: withThinking.thinking_enabled,
          reasoning_enabled: withThinking.reasoning_enabled,
          reasoning_effort: withThinking.reasoning_effort,
          thinking_config: withThinking.thinking_config,
          runtime_flags: { ...fresh.runtime_flags, schedule: { ...oldSchedule, ...parsed } },
        })
      ).data
      // Saving the schedule alone must not pin the model of work that follows the default.
      if (!keepsFollowing) {
        const binding = bindings.find((b) => b.id === bindingId && b.runtime_key === TODAY_SYSTEM_C_WORKLOAD)
        if (binding) await updateAiRuntimeBinding(binding.id, { profile_id: saved.id, is_active: true })
        else
          await createAiRuntimeBinding({
            runtime_key: TODAY_SYSTEM_C_WORKLOAD,
            scope_type: 'global',
            scope_id: null,
            profile_id: saved.id,
            priority: 100,
            condition: {},
            is_active: true,
          })
      }
      const actual = (await getAiRuntimeWorkloads()).data.workloads.find(
        (row) => row.workload === TODAY_SYSTEM_C_WORKLOAD
      )?.effective
      if (actual?.status !== 'resolved' || actual.profile_id !== saved.id || actual.model !== option.value)
        throw new Error('overridden')
      await load()
      onChanged?.()
    } catch {
      // The stored values come back; the announcement is for assistive technology only.
      setAnnounce(t('saveFailed'))
      await load()
    } finally {
      setSaving(false)
    }
  }

  const thinkingId = `${baseId}-thinking`
  const runsId = `${baseId}-runs`
  const tokensId = `${baseId}-tokens`
  const intervalId = `${baseId}-interval`
  const limitId = `${baseId}-limit`
  return (
    <div data-today-editorial-settings>
      <TodayEditorialPromptSettings onChanged={onChanged} />
      <Field label={t('model')} value={model}>
        <span className={styles.growCell}>
          <Combobox
            size="xs"
            value={model}
            options={modelOptions}
            onValueChange={(value) => { if (value) setModel(value) }}
            disabled={saving}
            label={t('model')}
            searchLabel={t('search')}
            emptyMessage={t('noModels')}
            placeholder={t('model')}
            searchPlaceholder={t('search')}
          />
        </span>
      </Field>
      <Field
        label={t('thinking')}
        value={thinking ? (t.has(`thinkingChoice.${thinking}`) ? t(`thinkingChoice.${thinking}`) : thinking) : '?'}
      >
        {choices.length > 0 ? (
          <>
            <label htmlFor={thinkingId} className="sr-only">
              {t('thinking')}
            </label>
            <span className={styles.growCell}>
              <OptionSelect
                id={thinkingId}
                size="xs"
                value={thinking ?? ''}
                disabled={saving}
                onValueChange={(value) => setThinking(value as ThinkingChoice)}
                options={choices.map((choice) => ({
                  value: choice,
                  label: t.has(`thinkingChoice.${choice}`) ? t(`thinkingChoice.${choice}`) : choice,
                  disabled: choice === 'custom',
                }))}
              />
            </span>
          </>
        ) : null}
      </Field>
      <Field label={t('cadence')} value={schedule.enabled ? t('cadenceOn') : t('cadenceOff')}>
        <Switch
          flush
          checked={schedule.enabled}
          disabled={saving}
          aria-label={t('cadenceToggle')}
          onCheckedChange={(enabled) => setSchedule((old) => ({ ...old, enabled }))}
        />
      </Field>
      <Field label={t('maxTokens')} value={schedule.maxTokens || '?'}>
        <label htmlFor={tokensId} className="sr-only">{t('maxTokens')}</label>
        <span className={styles.numberCell}>
          <Input
            size="xs"
            id={tokensId}
            inputMode="numeric"
            value={schedule.maxTokens}
            placeholder="?"
            disabled={saving}
            invalid={!fieldValid('maxTokens')}
            onChange={(event) => setSchedule((old) => ({ ...old, maxTokens: event.target.value }))}
          />
        </span>
        <span>{t('maxTokensHint')}</span>
      </Field>
      <Field label={t('maxRuns')} value={t('perDay', { count: parsed?.max_runs_per_day ?? 0 })}>
        <label htmlFor={runsId} className="sr-only">
          {t('maxRuns')}
        </label>
        <span className={styles.numberCell}>
          <Input
            size="xs"
            id={runsId}
            inputMode="numeric"
            value={schedule.maxRuns}
            disabled={saving}
            invalid={!fieldValid('maxRuns')}
            onChange={(event) => setSchedule((old) => ({ ...old, maxRuns: event.target.value }))}
          />
        </span>
        <span>{t('maxRunsHint')}</span>
      </Field>
      <Field label={t('interval')} value={t('minutes', { count: parsed?.min_interval_minutes ?? 0 })}>
        <label htmlFor={intervalId} className="sr-only">
          {t('interval')}
        </label>
        <span className={styles.numberCell}>
          <Input
            size="xs"
            id={intervalId}
            inputMode="numeric"
            value={schedule.intervalMinutes}
            disabled={saving}
            invalid={!fieldValid('intervalMinutes')}
            onChange={(event) => setSchedule((old) => ({ ...old, intervalMinutes: event.target.value }))}
          />
        </span>
        <span>{t('intervalHint', { min: SYSTEM_C_MIN_INTERVAL_MINUTES })}</span>
      </Field>
      <Field label={t('dailyLimit')} value={parsed ? t('usdPerDay', { value: parsed.daily_limit_usd }) : '?'}>
        <label htmlFor={limitId} className="sr-only">
          {t('dailyLimit')}
        </label>
        <span className={styles.numberCell}>
          <Input
            size="xs"
            id={limitId}
            inputMode="decimal"
            value={schedule.limitUsd}
            disabled={saving}
            invalid={!fieldValid('limitUsd')}
            onChange={(event) => setSchedule((old) => ({ ...old, limitUsd: event.target.value }))}
          />
        </span>
        <Button
          size="xs"
          loading={saving}
          disabled={saving || !dirty || !parsed || !selected}
          onClick={() => void save()}
        >
          {t('save')}
        </Button>
      </Field>
      <span className="sr-only" role="status" aria-live="polite">
        {announce}
      </span>
    </div>
  )
}
