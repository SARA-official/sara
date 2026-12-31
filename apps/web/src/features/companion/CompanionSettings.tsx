'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@/design-system'
import {
  buildApprovedRuntimeModelOptions,
  createAiRuntimeBinding,
  createAiRuntimeProfile,
  getAiRuntimeBindings,
  getAiRuntimeCapabilities,
  getAiRuntimeProfiles,
  getAiRuntimeWorkloads,
  updateAiRuntimeBinding,
  updateAiRuntimeProfile,
  type ProviderCapabilityGroup,
  type RuntimeProfile,
  type RuntimeProfileBinding,
} from '@/lib/api/ai-runtime'
import { reasoningEffortChoices } from '@/lib/ai-thinking-level'
import { ThinkingLevelInfo, isThinkingAdjustmentWarning } from '@/components/settings/ThinkingLevelInfo'
import { CompanionPageContextSettings } from './CompanionPageContextSettings'
import { ModelSettingRow } from '@/features/proactive/ModelSettingRow'
import { SaraSettingsTabs } from '@/features/proactive/SaraSettingsTabs'
import { toast } from '@/lib/toast'
import styles from '@/features/proactive/ProactiveScreen.module.css'

const WORKLOAD = 'chat.companion'
const DEFAULT_VALUE = '__default__'
const EFFORT_AUTO = '__auto__'

interface Loaded {
  groups: ProviderCapabilityGroup[]
  profiles: RuntimeProfile[]
  bindings: RuntimeProfileBinding[]
  /** The profile the companion would use right now (its own, or the inherited chat one). */
  effective: RuntimeProfile | null
  effectiveModel: string | null
}

/**
 * Settings › SARA › Companion: model, thinking and effort for the companion panel. Without a choice
 * of its own the companion uses exactly what a new chat uses ("Standard"); choosing a model creates
 * the dedicated `chat.companion` profile and binding, choosing "Standard" switches that binding off
 * again. Every change is written at once, so the page carries no save button and no status text.
 */
export function CompanionSettings() {
  const t = useTranslations('settings.proactive')
  const c = useTranslations('settings.companion')
  const thinkingT = useTranslations('settings.aiRuntime.core.thinking.options')
  const [data, setData] = useState<Loaded | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const [capabilities, profileList, bindingList, projection] = await Promise.all([
        getAiRuntimeCapabilities(),
        getAiRuntimeProfiles(),
        getAiRuntimeBindings(),
        getAiRuntimeWorkloads(),
      ])
      const row = projection.data.workloads.find((item) => item.workload === WORKLOAD)
      const effectiveId = row?.effective.status === 'resolved' ? row.effective.profile_id : null
      setData({
        groups: capabilities.data.providers,
        profiles: profileList.data,
        bindings: bindingList.data,
        effective: profileList.data.find((item) => item.id === effectiveId) ?? null,
        effectiveModel: row?.effective.status === 'resolved' ? row.effective.model : null,
      })
    } catch {
      toast({ variant: 'destructive', title: c('loadFailed') })
    }
  }, [c])
  useEffect(() => {
    void load()
  }, [load])

  const options = useMemo(
    () =>
      buildApprovedRuntimeModelOptions(data?.groups ?? [], {
        capabilitiesUnknown: '',
        priceUnknown: '',
      }).filter((option) => !option.disabled),
    [data?.groups]
  )
  const ownBinding = data?.bindings.find(
    (item) => item.runtime_key === WORKLOAD && item.scope_type === 'global' && item.is_active
  )
  const ownProfile = ownBinding ? data?.profiles.find((item) => item.id === ownBinding.profile_id) : undefined
  const selected = ownProfile ? ownProfile.model : DEFAULT_VALUE
  const shown = ownProfile ?? data?.effective ?? null
  const capability = options.find((option) => option.value === (ownProfile?.model ?? ''))?.capability
    ?? shown?.capability ?? null
  const hasThinking = Boolean(capability && (capability.supportsThinking || capability.supportsReasoning))
  const thinkingOn = shown ? (capability?.supportsThinking ? shown.thinking_enabled : shown.reasoning_enabled) : false
  const efforts = capability?.supportsReasoning ? reasoningEffortChoices(capability) : []
  const showEffort = hasThinking && thinkingOn && efforts.length > 0

  /** Writes the dedicated profile (create or update) and makes sure its binding is active. */
  const write = async (fields: Partial<RuntimeProfile>) => {
    if (!data || busy) return
    const base = ownProfile ?? data.effective
    if (!base) return
    setBusy(true)
    try {
      const patch = {
        provider: base.provider,
        model: base.model,
        protocol: base.protocol,
        ...fields,
      }
      const dedicated = data.profiles.find((item) => item.profile_key === WORKLOAD)
      const profile = dedicated
        ? (await updateAiRuntimeProfile(dedicated.id, patch)).data
        : (
            await createAiRuntimeProfile({
              provider: patch.provider,
              model: patch.model,
              protocol: patch.protocol,
              temperature: base.temperature,
              max_tokens: base.max_tokens,
              top_p: base.top_p,
              presence_penalty: base.presence_penalty,
              frequency_penalty: base.frequency_penalty,
              response_format: base.response_format,
              reasoning_enabled: fields.reasoning_enabled ?? base.reasoning_enabled,
              reasoning_effort: fields.reasoning_effort ?? base.reasoning_effort,
              thinking_enabled: fields.thinking_enabled ?? base.thinking_enabled,
              thinking_config: base.thinking_config,
              tool_mode: base.tool_mode,
              runtime_flags: base.runtime_flags,
              profile_key: WORKLOAD,
              label: c('profileName'),
              description: null,
              is_system: false,
              is_enabled: true,
            })
          ).data
      const existing = data.bindings.find(
        (item) => item.runtime_key === WORKLOAD && item.scope_type === 'global'
      )
      if (existing) await updateAiRuntimeBinding(existing.id, { profile_id: profile.id, is_active: true })
      else
        await createAiRuntimeBinding({
          runtime_key: WORKLOAD,
          scope_type: 'global',
          scope_id: null,
          profile_id: profile.id,
          priority: 100,
          condition: {},
          is_active: true,
        })
      await load()
    } catch {
      toast({ variant: 'destructive', title: c('saveFailed') })
    } finally {
      setBusy(false)
    }
  }

  const chooseModel = async (value: string) => {
    if (!data || busy) return
    if (value === DEFAULT_VALUE) {
      if (!ownBinding) return
      setBusy(true)
      try {
        await updateAiRuntimeBinding(ownBinding.id, { is_active: false })
        await load()
      } catch {
        toast({ variant: 'destructive', title: c('saveFailed') })
      } finally {
        setBusy(false)
      }
      return
    }
    const option = options.find((item) => item.value === value)
    if (!option?.provider || !option.protocol) return
    // A new model starts from its own provider defaults for thinking and effort.
    await write({
      provider: option.provider,
      model: option.value,
      protocol: option.protocol,
      thinking_enabled: false,
      reasoning_enabled: false,
      reasoning_effort: null,
    })
  }

  const setThinking = (checked: boolean) =>
    write(
      capability?.supportsThinking
        ? {
            thinking_enabled: checked,
            reasoning_enabled: checked && Boolean(capability.supportsReasoning),
            reasoning_effort: checked && capability.supportsReasoning ? shown?.reasoning_effort ?? null : null,
          }
        : { thinking_enabled: false, reasoning_enabled: checked, reasoning_effort: checked ? shown?.reasoning_effort ?? null : null }
    )

  const disabled = busy || !data
  return (
    <div className="flex h-full min-h-0 flex-col">
      <SaraSettingsTabs active="companion" />
      <div className={styles.settingsScroll}>
        <div className={styles.settingsForm}>
          <ModelSettingRow
            label={t('model')}
            value={selected}
            disabled={disabled}
            options={[
              { value: DEFAULT_VALUE, label: c('standard'), description: data?.effectiveModel && !ownProfile ? data.effectiveModel : undefined },
              ...options.map((option) => ({
                value: option.value,
                label: option.label,
                description: option.description,
                searchText: option.searchText,
              })),
            ]}
            searchLabel={t('searchModels')}
            searchPlaceholder={t('searchModels')}
            emptyMessage={t('noModels')}
            onValueChange={(value) => void chooseModel(value)}
          />
          {hasThinking ? (
            <label className={styles.activityOption}>
              <Switch
                flush
                checked={thinkingOn}
                disabled={disabled || !ownProfile}
                onCheckedChange={(checked) => void setThinking(checked)}
              />
              <span>{c('thinking')}</span>
            </label>
          ) : null}
          {!showEffort && shown?.warnings?.some(isThinkingAdjustmentWarning) ? (
            <ThinkingLevelInfo label={c('thinking')} storedValue={shown.reasoning_effort} warnings={shown.warnings} />
          ) : null}
          {showEffort ? (
            <section className={styles.field}>
              <div className={`${styles.fieldLabel} flex items-center gap-2`}>
                <span>{c('effort')}</span>
                <ThinkingLevelInfo label={c('effort')} storedValue={shown?.reasoning_effort} warnings={shown?.warnings} />
              </div>
              <Select
                value={shown?.reasoning_effort ?? EFFORT_AUTO}
                disabled={disabled || !ownProfile}
                onValueChange={(value) =>
                  void write({ reasoning_effort: value === EFFORT_AUTO ? null : value })
                }
              >
                <SelectTrigger className={styles.fieldControl} aria-label={c('effort')}>
                  <SelectValue>{shown?.reasoning_effort && !efforts.some(entry => entry.value === shown.reasoning_effort) ? shown.reasoning_effort : undefined}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={EFFORT_AUTO}>{c('effortAuto')}</SelectItem>
                  {efforts.map((effort) => (
                    <SelectItem key={effort.value} value={effort.value}>
                      {thinkingT(effort.level)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </section>
          ) : null}
          <CompanionPageContextSettings />
        </div>
      </div>
    </div>
  )
}
