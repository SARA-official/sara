/**
 * The one list of models a conversation may select.
 *
 * Both halves of the model picker read it: the list the composer offers (`/api/chat/engine-presets`)
 * and the check that refuses a selection (`resolveChatSettings`, the thread save and the message
 * send). A model that is offered therefore cannot be refused, and a refused model is not offered.
 *
 * It is every chat-capable text model the workspace's own active credentials serve (the tenant
 * catalog), except the ones an admin switched off ("Im Chat anbieten" off, `chat_models_hidden`),
 * plus the models switched on earlier (`chat_models`, kept valid) and the models of the enabled
 * `chat_preset.{auto,fast,deep}` profiles, which the admin configured as the workspace's answers.
 */
import { runtimeProfileService } from '../../ai-runtime/profiles'
import { getCapabilityByModel } from '../../ai-runtime/capabilities'
import { listProviderCapabilityGroups, resolveWireModelAlias } from '../../ai-runtime/capabilities/modelRegistry'
import type { RuntimeProfile } from '../../ai-runtime/profiles/types'
import { aiModelRuntimeResolver } from '../../services/AIModelRuntimeResolver'
import { listTenantCatalogModels, type TenantCatalogModel } from '../../services/ApiKeyService'
import { OperationError } from '../../utils/errors'

export type ChatEnginePresetKey = 'auto' | 'fast' | 'deep'
export const CHAT_PRESET_KEYS: readonly ChatEnginePresetKey[] = ['auto', 'fast', 'deep']

export interface SelectableChatModel {
  model: string
  native_model: string
  label: string
  provider: string
  /** Where the model runs, e.g. "Alibaba Token Plan"; tells two DeepSeek entries apart. */
  provider_label?: string | null
  /** False for a provider-listed model whose capabilities are not reviewed yet. */
  capabilities_verified?: boolean
}

/** A picker offer must also be usable by the post-reply memory pass without a profile override. */
export function hasChatOutputLimit(model: string): boolean {
  const maximum = getCapabilityByModel(model)?.maxOutputTokens
  return typeof maximum === 'number' && Number.isInteger(maximum) && maximum > 0
}

/** A selectable model must never enter the unconfigured 128000 context fallback. */
export function hasChatContextWindow(model: string): boolean {
  const window = getCapabilityByModel(model)?.contextWindow
  return typeof window === 'number' && Number.isInteger(window) && window >= 1_000 && window <= 2_000_000
}

function wireIdentity(model: string): string | null {
  const capability = getCapabilityByModel(model)
  return capability
    ? `${capability.provider}:${resolveWireModelAlias(capability.provider, capability.nativeModel ?? capability.model)}`
    : null
}

/** Pure union, so the preset half is testable without a database. */
export function mergeSelectableChatModels(
  offered: readonly SelectableChatModel[],
  presetProfiles: ReadonlyArray<Pick<RuntimeProfile, 'model' | 'is_enabled'> | null | undefined>
): SelectableChatModel[] {
  const models = [...offered]
  const seen = new Set(models.map((entry) => entry.model))
  const identities = new Set(models.flatMap((entry) => wireIdentity(entry.model) ?? []))
  for (const profile of presetProfiles) {
    if (!profile?.is_enabled || seen.has(profile.model)) continue
    const capability = getCapabilityByModel(profile.model)
    const identity = wireIdentity(profile.model)
    if (!capability || !identity || identities.has(identity)) continue
    seen.add(profile.model)
    identities.add(identity)
    models.push({
      model: profile.model,
      native_model: capability.nativeModel ?? capability.model,
      label: capability.label,
      provider: capability.provider,
      provider_label: listProviderCapabilityGroups().find((group) => group.provider === capability.provider)?.label ?? null,
    })
  }
  return models
}

export function readChatPresetProfiles(tenantId: string) {
  return runtimeProfileService.listProfiles(tenantId, CHAT_PRESET_KEYS.map(key => `chat_preset.${key}`))
}

export async function listSelectableChatModels(
  tenantId: string,
  _userId?: string,
  profiles?: RuntimeProfile[] | null | Promise<RuntimeProfile[]>,
  catalogRead: Promise<readonly TenantCatalogModel[]> = listTenantCatalogModels({ tenantId })
): Promise<SelectableChatModel[]> {
  const [{ offered, hidden }, catalog, rows] = await Promise.all([
    aiModelRuntimeResolver.readChatModelOptions(tenantId),
    catalogRead,
    profiles ?? readChatPresetProfiles(tenantId),
  ])
  const presetProfiles = CHAT_PRESET_KEYS.map(key => rows.find(row => row.profile_key === `chat_preset.${key}`))
  const shown = catalog.filter((row) => !hidden.some((entry) =>
    entry.credential_id === row.credential_id && entry.native_model === row.id))
  const fromCatalog = catalogChatModels(shown)
  const known = new Set(fromCatalog.map((entry) => entry.model))
  const local = new Set(shown.filter(hasLocalChatCapacity).map(row => row.selection_model))
  return mergeSelectableChatModels(
    [...fromCatalog, ...offered.filter((entry) => !known.has(entry.model))],
    presetProfiles
  ).filter(entry => local.has(entry.model) || (hasChatOutputLimit(entry.model) && hasChatContextWindow(entry.model)))
}

export function hasLocalChatCapacity(row: TenantCatalogModel): boolean {
  if (!row.approved_endpoint_mode) return false
  const window = row.capabilities.context_window.value
  const output = row.max_output_tokens
  return row.capabilities.tools.value === true &&
    typeof window === 'number' && Number.isInteger(window) && window >= 1_000 && window <= 2_000_000 &&
    typeof output === 'number' && Number.isInteger(output) && output > 0
}

/**
 * Models a settings card may PREVIEW: everything the workspace's own credentials serve for chat.
 * An admin choosing the workspace's chat model is not limited to the models already offered in
 * conversations; the preview only reports what thinking and effort that model supports. Saving a
 * conversation selection and sending still use the stricter `listSelectableChatModels`.
 */
export function catalogChatModels(catalog: readonly TenantCatalogModel[]): SelectableChatModel[] {
  return catalog.flatMap((row) =>
    row.chat_available && row.selection_model && row.chat_provider && row.catalog_verified && row.modality === 'text' &&
      (row.approved_endpoint_mode ? hasLocalChatCapacity(row) : hasChatOutputLimit(row.selection_model) && hasChatContextWindow(row.selection_model))
      ? [{
          model: row.selection_model, native_model: row.id, label: row.label, provider: row.chat_provider,
          provider_label: row.provider_label ?? listProviderCapabilityGroups().find(group => group.provider === row.chat_provider)?.label ?? null,
          capabilities_verified: row.capabilities_verified,
        }]
      : []
  )
}

export async function listPreviewChatModels(
  tenantId: string,
  userId?: string,
  profiles?: RuntimeProfile[] | null
): Promise<SelectableChatModel[]> {
  const catalogRead = listTenantCatalogModels({ tenantId })
  const [selectable, catalog] = await Promise.all([
    listSelectableChatModels(tenantId, userId, profiles, catalogRead),
    catalogRead,
  ])
  const seen = new Set(selectable.map((entry) => entry.model))
  return [...selectable, ...catalogChatModels(catalog).filter((entry) => !seen.has(entry.model))]
}

/** Refuses a stored or requested model the workspace cannot use, with the same error the send gives. */
export async function assertChatModelSelectable(
  tenantId: string,
  userId: string,
  model: string | undefined
): Promise<void> {
  if (!model) return
  const models = await listSelectableChatModels(tenantId, userId)
  if (!models.some((entry) => entry.model === model)) {
    throw new OperationError(
      'Das gewählte Chat-Modell ist in diesem Workspace nicht verfügbar.',
      'CHAT_MODEL_UNAVAILABLE',
      400
    )
  }
}
