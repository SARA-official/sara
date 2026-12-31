import { getProviderModelCapability } from '../../ai-runtime/capabilities/modelRegistry'
import { listProviderModelCapabilities } from '../../ai-runtime/capabilities'
import { runtimeProfileService } from '../../ai-runtime/profiles/RuntimeProfileService'
import type { RuntimeProfileInput } from '../../ai-runtime/profiles/types'
import { getDatabase } from '../../config/database'
import type { AudioPresentationOutlineModelOption } from '../AudioPresentationSettingsService'
import { tenantApiKeyService } from '../TenantApiKeyService'

/**
 * The model of the outline step, chosen ON THE PROCESS (Settings → Prozesse → "Audio →
 * Präsentation") instead of on the global AI page.
 *
 * WHY A PROFILE AND NOT A MODEL FIELD. The outline request resolves a runtime profile
 * (`audioPresentationOutlineModel.ts`): `outline_model_profile` names one, and `null` falls back to
 * the workspace's chat binding. So a chosen model is stored the same way — as the key of a runtime
 * profile — and the process setting keeps its one existing reference field. Nothing else in the
 * stored document changes shape.
 *
 * WHAT THIS OWNS. Exactly one runtime profile of this tenant, under the key below, created through
 * the same service `POST /api/ai-runtime/profiles` uses. It is a PROFILE, never a BINDING: the
 * chat's binding of `canonical_agent.chat` is not read, written or moved here, which is what lets
 * the chat stay on its own model while this process uses another one.
 */
export const AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY = 'process.audio_presentation.outline'
export const AUDIO_PRESENTATION_OUTLINE_PROFILE_LABEL = 'Audio → Präsentation: Gliederung'
const OUTLINE_PROFILE_DESCRIPTION =
  'Created by Settings → Prozesse → "Audio → Präsentation" for the outline model of this process. Not bound to any runtime key; the chat model is untouched.'

/** The chosen model cannot be used; the sentence is shown to the person who chose it. */
export class OutlineModelChoiceError extends Error {
  constructor(
    message: string,
    readonly code: 'VALIDATION_ERROR' = 'VALIDATION_ERROR'
  ) {
    super(message)
    this.name = 'OutlineModelChoiceError'
  }
}

function profileValues(provider: string, model: string, protocol: string): RuntimeProfileInput {
  return {
    profile_key: AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY,
    label: AUDIO_PRESENTATION_OUTLINE_PROFILE_LABEL,
    description: OUTLINE_PROFILE_DESCRIPTION,
    provider,
    model,
    protocol,
    is_enabled: true,
    is_system: false,
    // No limit of its own: the request applies the capability's and `outputLimit.ts`' answer, and
    // the process's own thinking choice is applied per request (`applyOutlineThinking`).
    max_tokens: null,
    temperature: null,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: {},
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'none',
    runtime_flags: {},
  }
}

/**
 * Points the process's own runtime profile at `provider/model` and returns its key, which is what
 * the setting stores. Idempotent: choosing the model that is already there writes nothing.
 *
 * Creates the profile when the tenant does not have it yet and switches its model when it does —
 * through `RuntimeProfileService`, never with hand-written SQL. A profile the owner switched off
 * under Settings → AI is switched back on, because choosing a model here is the explicit act that
 * asks this process to use it. NO binding row is written by any branch.
 */
export async function ensureOutlineModelProfile(input: {
  tenantId: string
  provider: string
  model: string
  actorUserId: string
  requestId: string
}): Promise<string> {
  const capability = getProviderModelCapability({
    provider: input.provider,
    model: input.model,
  })
  if (!capability) {
    throw new OutlineModelChoiceError(
      `The model ${input.provider}/${input.model} is not in the model registry, so this process cannot call it.`
    )
  }
  const audit = {
    actorUserId: input.actorUserId,
    requestId: input.requestId,
    reason: 'audio_presentation_outline_model',
  }
  const protocol = String(capability.protocol)
  const existing = await runtimeProfileService.getProfileByKey(
    input.tenantId,
    AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY
  )
  if (!existing) {
    await runtimeProfileService.createProfile(
      input.tenantId,
      profileValues(input.provider, input.model, protocol),
      audit
    )
    return AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY
  }
  const unchanged =
    existing.provider === input.provider &&
    existing.model === input.model &&
    existing.is_enabled &&
    existing.protocol === protocol
  if (unchanged) return AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY
  await runtimeProfileService.updateProfile(
    input.tenantId,
    existing.id,
    profileValues(input.provider, input.model, protocol),
    audit
  )
  return AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY
}

/**
 * The models this workspace could put on the process, and the one it has.
 *
 * The list is the model registry — every model SARA knows, not a subset. A model whose provider has
 * no active key of this tenant is listed DISABLED with a stable reason and never hidden: the owner
 * sees what exists and what is missing to use it. `price_note` is a stable code, set only where the
 * price catalogue currently carries a zero-rate CONTRACT price for that model (the "included in the
 * plan" case); the web turns it into a sentence. Labels come from the registry's own `label`, the
 * same one the AI settings page shows.
 */
export async function outlineModelChoices(input: {
  tenantId: string
  profileKey: string | null
}): Promise<{
  value: { provider: string; model: string } | null
  options: AudioPresentationOutlineModelOption[]
}> {
  const catalogue = listProviderModelCapabilities()
  const profile = input.profileKey
    ? await runtimeProfileService.getProfileByKey(input.tenantId, input.profileKey)
    : null
  const value = profile ? { provider: profile.provider, model: profile.model } : null

  const keys = await tenantApiKeyService.listTenantApiKeys(input.tenantId)
  // A provider is callable when the tenant has an active key stored under it. Both columns are
  // matched because a key can be stored under an alias (`provider_name`) of its `provider_type`.
  const configured = new Set(
    keys
      .filter((key) => key.is_active)
      .flatMap((key) => [key.provider_type, key.provider_name])
      .map((name) => String(name).trim().toLowerCase())
      .filter(Boolean)
  )

  const now = new Date()
  const models = catalogue.map((entry) => entry.model)
  const zeroRateContract = await getDatabase()
    .selectFrom('ai_pricing_version')
    .select(['resolved_provider', 'exact_model', 'rate_micros'])
    .where('source_kind', '=', 'contract')
    .where('exact_model', 'in', models)
    .where('effective_from', '<=', now)
    .where('effective_until', '>=', now)
    .where((either) =>
      either.or([either('scope', '=', 'platform'), either('tenant_id', '=', input.tenantId)])
    )
    .execute()
  const includedInPlan = new Set(
    zeroRateContract
      .filter((row) => Number(row.rate_micros) === 0)
      .map((row) => `${String(row.resolved_provider).toLowerCase()}:${row.exact_model.toLowerCase()}`)
  )

  const options: AudioPresentationOutlineModelOption[] = [
    {
      kind: 'workspace_default',
      provider: null,
      model: null,
      label: null,
      price_note: null,
      disabled: false,
      disabled_reason: null,
    },
    ...catalogue.map((entry): AudioPresentationOutlineModelOption => {
      const provider = String(entry.provider)
      const callable = configured.has(provider.toLowerCase())
      return {
        kind: 'model',
        provider,
        model: entry.model,
        label: entry.label,
        price_note: includedInPlan.has(`${provider.toLowerCase()}:${entry.model.toLowerCase()}`)
          ? 'contract_zero_rate'
          : null,
        disabled: !callable,
        disabled_reason: callable ? null : 'provider_key_missing',
      }
    }),
  ]
  return { value, options }
}
