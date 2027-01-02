'use client'

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Button,
  Combobox,
  Field,
  Input,
  OptionSelect,
  Skeleton,
} from '@/design-system'
import { ACTIVE_WORKSPACE_CHANGE_EVENT } from '@/lib/active-workspace'
import { applyThinkingChoice, currentThinkingState, thinkingChoices, type ThinkingState } from '@/lib/ai-thinking-level'
import {
  buildApprovedRuntimeModelOptions,
  getAiRuntimeBindings,
  getAiRuntimeCapabilities,
  getAiRuntimeProfiles,
  getAiRuntimeWorkloads,
  type RuntimeModelOption,
  type RuntimeProfile,
  type RuntimeProfileBinding,
} from '@/lib/api/ai-runtime'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import {
  findWorkloadModel,
  saveWorkloadModel,
  WorkloadModelOverriddenError,
  type WorkloadModelRow,
} from '@/lib/api/workload-model'
import { isWorkspaceAdminTenant } from '@/components/settings/settings-route-policy'
import styles from './processes.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type Capabilities = Awaited<ReturnType<typeof getAiRuntimeCapabilities>>['data']

/** Only models that can do this kind of work. One that is unavailable stays visible with its reason. */
function modelOptionsFor(
  row: WorkloadModelRow,
  capabilities: Capabilities,
  copy: { capabilitiesUnknown: string; priceUnknown: string }
): RuntimeModelOption[] {
  if (row.model_kind === 'embedding')
    return capabilities.embedding_models.map((model) => ({
      value: model.model, label: `${model.label} · ${model.provider}`, searchText: `${model.label} ${model.model}`,
      provider: model.provider, protocol: 'openai_embeddings',
    }))
  if (row.model_kind === 'judgment')
    return capabilities.providers.flatMap((group) => group.models)
      .filter((model) => model.protocol === 'typesafe_systemone' && !model.deprecated)
      .map((model) => ({
        value: model.model, label: model.label, searchText: `${model.label} ${model.model}`,
        provider: model.provider, protocol: model.protocol, capability: model,
      }))
  return buildApprovedRuntimeModelOptions(capabilities.providers, copy).filter((option) =>
    option.protocol !== 'typesafe_systemone' &&
    !(row.workload === 'document.page_read' && option.catalogModel?.capabilities?.sees_images?.value === false))
}

/** The chat reads only model and thinking from its stored profile, so nothing else is offered there. */
const hasAdvanced = (row: WorkloadModelRow) => row.model_kind === 'text' && !row.setting_profile_key

const number = (value: string) => (value === '' ? null : Number(value))

/**
 * The model and the thinking of one piece of work: what really applies today, and the one control
 * that changes it. Every process on `/automations` uses this component.
 */
export function WorkloadModelSettings({
  workload,
  name,
  onChanged,
}: {
  workload: string
  /** Name of the process, stored as the label of its own profile. */
  name: string
  onChanged?: () => void
}) {
  const t = useTranslations('settings.processesPage.workloadModel')
  const thinkingT = useTranslations('settings.aiRuntime.core.thinking.options')
  const runtimeT = useTranslations('settings.aiRuntime.shared')
  const baseId = useId()
  const sequence = useRef(0)
  const [row, setRow] = useState<WorkloadModelRow | null>(null)
  const [stored, setStored] = useState<RuntimeProfile | null>(null)
  const [binding, setBinding] = useState<RuntimeProfileBinding | null>(null)
  const [options, setOptions] = useState<RuntimeModelOption[]>([])
  const [model, setModel] = useState('')
  const [thinking, setThinking] = useState<ThinkingState | null>(null)
  const [advanced, setAdvanced] = useState({ temperature: '', max_tokens: '', top_p: '' })
  const [admin, setAdmin] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  async function load() {
    const current = ++sequence.current
    const stale = () => current !== sequence.current
    setLoading(true)
    setError(null)
    try {
      const editable = isWorkspaceAdminTenant(await getCurrentTenant())
      if (stale()) return
      setAdmin(editable)
      if (!editable) return
      const [capabilities, profiles, bindings, projection] = await Promise.all([
        getAiRuntimeCapabilities(), getAiRuntimeProfiles(), getAiRuntimeBindings(), getAiRuntimeWorkloads(),
      ])
      if (stale()) return
      const next = findWorkloadModel(projection.data, workload)
      if (!next) throw new Error(t('unavailable'))
      const choices = modelOptionsFor(next, capabilities.data, {
        capabilitiesUnknown: runtimeT('capabilitiesUnknown'), priceUnknown: runtimeT('priceUnknown'),
      })
      const effective = next.effective
      const profile = profiles.data.find((item) => item.id === effective.profile_id) ?? null
      const values = profile ?? (effective.status === 'resolved' ? effective.editor_profile : undefined)
      const capability = choices.find((option) => option.value === effective.model)?.capability ?? profile?.capability
      setRow(next)
      setStored(profile)
      setBinding(bindings.data.find((item) => item.id === effective.binding_id) ?? null)
      setOptions(choices)
      setModel(effective.model ?? '')
      setThinking(effective.status === 'resolved'
        ? currentThinkingState(effective.thinking ?? values, capability) : null)
      setAdvanced({
        temperature: values?.temperature?.toString() ?? '',
        max_tokens: values?.max_tokens?.toString() ?? '',
        top_p: values?.top_p?.toString() ?? '',
      })
    } catch (cause) {
      if (!stale()) setError(cause instanceof Error ? cause.message : t('unavailable'))
    } finally {
      if (!stale()) setLoading(false)
    }
  }

  useEffect(() => {
    const reload = () => {
      setRow(null)
      setSaved(false)
      void load()
    }
    reload()
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, reload)
    return () => {
      sequence.current++
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, reload)
    }
  }, [workload])

  const option = options.find((candidate) => candidate.value === model && !candidate.disabled)
  const effective = row?.effective
  const capability = option?.capability ?? (model === stored?.model ? stored?.capability : null) ?? null
  const choices = row?.thinking_locked ? [] : thinkingChoices(capability)
  // A level the newly picked model does not offer falls back to that model's own default.
  const shownThinking = thinking === 'custom' || (thinking && choices.includes(thinking))
    ? thinking : choices.length ? (thinking === 'off' ? choices[0]! : 'provider_default') : null

  async function save() {
    if (!row || !option?.provider || !option.protocol) return
    const current = sequence.current
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      const base = effective?.status === 'resolved' ? effective.thinking : undefined
      const fields = { thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null, thinking_config: {}, ...base }
      await saveWorkloadModel({
        workload,
        label: name,
        patch: {
          provider: option.provider,
          model: option.value,
          protocol: option.protocol as RuntimeProfile['protocol'],
          ...(hasAdvanced(row) ? {
            temperature: number(advanced.temperature),
            max_tokens: number(advanced.max_tokens),
            top_p: number(advanced.top_p),
          } : {}),
          ...(choices.length && shownThinking && shownThinking !== 'custom'
            ? applyThinkingChoice(fields, capability, shownThinking) : {}),
        },
      })
      if (current !== sequence.current) return
      await load()
      setSaved(true)
      onChanged?.()
    } catch (cause) {
      if (current !== sequence.current) return
      setError(cause instanceof WorkloadModelOverriddenError ? t('overridden')
        : cause instanceof Error ? cause.message : t('saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  if (loading && !row)
    return (
      <div className={styles.form} role="status" aria-busy="true" aria-label={t('loading')}>
        <Skeleton />
        <Skeleton />
      </div>
    )
  const failure = error ? (
    <Alert tone="danger" density="compact" icon="status.error">
      <div className={styles.inline}>
        <span>{error}</span>
        <Button variant="neutral" size="xs" hitArea="always" onClick={() => void load()}>{t('retry')}</Button>
      </div>
    </Alert>
  ) : null
  if (admin === false) return <p className={styles.text}>{t('adminRequired')}</p>
  if (!row || !effective) return failure

  const workloadName = (key: string) => (t.has(`names.${key.replace(/\./g, '_')}`) ? t(`names.${key.replace(/\./g, '_')}`) : key)
  const list = (keys: string[]) => keys.map(workloadName).join(', ')
  const routeName = (route: 'token_plan' | 'typesafe' | 'direct', provider: string) => t(`routes.${route}`, { provider })
  const lastCall = row.last_call
  const notes: ReactNode[] = [
    effective.status === 'disabled'
      ? t(row.model_kind === 'judgment' ? 'switchedOff' : 'notConfigured')
      : row.credential_missing ? t('credentialMissing', { provider: effective.provider })
        : row.configured_route ? t('route', { route: routeName(row.configured_route, effective.provider) }) : null,
    lastCall ? t(lastCall.fallback_from ? 'lastCallFallback' : 'lastCall', {
      time: formatDisplayStamp(null, lastCall.at, undefined, { style: STAMP.medium, plain: true }),
      model: lastCall.model, route: routeName(lastCall.route, lastCall.provider), from: lastCall.fallback_from ?? '',
    }) : null,
    row.follows ? t.rich('followsWork', { name: workloadName(row.follows),
      link: (text) => <a href="/automations?process=chat">{text}</a> }) : null,
    effective.source === 'workspace_default'
      ? t.rich('followsDefault', { link: (text) => <a href="/automations?process=model.default">{text}</a> }) : null,
    binding?.scope_type === 'user' ? t('onlyYou') : null,
    row.shared_with?.length ? t('sharedWith', { names: list(row.shared_with) }) : null,
    row.followers?.length ? t('followers', { names: list(row.followers) }) : null,
    row.model_kind === 'embedding' ? t('embeddingWarning') : null,
    row.thinking_locked ? t('thinkingLocked') : null,
    shownThinking && shownThinking !== 'off' && row.default_max_tokens
      ? t('thinkingCounts', { tokens: row.default_max_tokens }) : null,
    t.has(`hints.${workload.replace(/\./g, '_')}`) ? t(`hints.${workload.replace(/\./g, '_')}`) : null,
  ].filter(Boolean)
  const shownOptions = model && !options.some((candidate) => candidate.value === model)
    ? [{ value: model, label: model, searchText: model, description: runtimeT('savedModelUnavailable'), disabled: true }, ...options]
    : options
  const temperatureOff = Boolean(shownThinking && shownThinking !== 'off' &&
    capability?.disabledParamsWhenThinking?.includes('temperature'))
  const maxTokensValid = advanced.max_tokens === '' ||
    (Number.isInteger(Number(advanced.max_tokens)) && Number(advanced.max_tokens) >= 1)

  return (
    <div className={styles.form} data-workload-model={workload}>
      {notes.map((note, index) => <p key={index} className={styles.text}>{note}</p>)}
      {failure}
      <Field label={t('model')} controlId={`${baseId}-model`}>
        <Combobox
          size="sm"
          label={t('model')}
          value={model || null}
          options={shownOptions}
          onValueChange={(value) => { if (value) setModel(value) }}
          disabled={saving}
          placeholder={t('model')}
          searchLabel={t('search')}
          searchPlaceholder={t('search')}
          emptyMessage={runtimeT('noModels')}
        />
      </Field>
      {choices.length && shownThinking ? (
        <Field label={t('thinking')} controlId={`${baseId}-thinking`}>
          <OptionSelect
            id={`${baseId}-thinking`}
            size="sm"
            value={shownThinking}
            disabled={saving}
            onValueChange={(value) => setThinking(value as ThinkingState)}
            options={[...choices, ...(shownThinking === 'custom' ? ['custom' as const] : [])].map((choice) => ({
              value: choice,
              label: choice === 'provider_default' ? t('thinkingDefault') : thinkingT(choice),
              disabled: choice === 'custom',
            }))}
          />
        </Field>
      ) : null}
      {hasAdvanced(row) ? (
        <Accordion variant="plain" type="single" collapsible>
          <AccordionItem value="advanced">
            <AccordionTrigger>{t('advanced')}</AccordionTrigger>
            <AccordionContent>
              <div className={styles.formGrid}>
                {(['temperature', 'max_tokens', 'top_p'] as const).map((key) => (
                  <Field key={key} label={t(key)}>
                    <Input
                      size="sm"
                      type="number"
                      step={key === 'max_tokens' ? '1' : 'any'}
                      min={key === 'max_tokens' ? '1' : undefined}
                      value={advanced[key]}
                      disabled={saving || (key === 'temperature' && temperatureOff)}
                      onChange={(event) => setAdvanced((old) => ({ ...old, [key]: event.target.value }))}
                    />
                  </Field>
                ))}
              </div>
              <p className={styles.editorNotice}>{t('unset')}</p>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
      <div className={styles.actionRow}>
        <Button size="sm" loading={saving} disabled={saving || !option || !maxTokensValid} onClick={() => void save()}>
          {t('save')}
        </Button>
        {saved ? <span className={styles.editorNotice} role="status">{t('saved')}</span> : null}
      </div>
    </div>
  )
}
