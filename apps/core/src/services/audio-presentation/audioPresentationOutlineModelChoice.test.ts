/**
 * The model of "Audio → Präsentation" is chosen ON THE PROCESS. These tests hold the two things
 * that must not break: the process's own runtime profile is created/switched idempotently through
 * `RuntimeProfileService` and NO BINDING IS EVER WRITTEN (so the chat keeps its model), and the
 * option list is the whole registry with a model this workspace cannot call listed disabled rather
 * than hidden.
 *
 * Harness: no database, no provider. The registry (`listProviderModelCapabilities`) is the real one
 * so the list is asserted against reality; the profile service, the tenant key list and the price
 * read are faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { listProviderModelCapabilities } from '../../ai-runtime/capabilities'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'

const state = vi.hoisted(() => ({
  profiles: new Map<string, Record<string, unknown>>(),
  created: [] as Array<Record<string, unknown>>,
  updated: [] as Array<{ id: string; patch: Record<string, unknown> }>,
  bindingCalls: 0,
  apiKeys: [] as Array<{ provider_type: string; provider_name: string; is_active: boolean }>,
  prices: [] as Array<{ resolved_provider: string; exact_model: string; rate_micros: string }>,
  stored: null as Record<string, unknown> | null,
  upserts: [] as Array<Record<string, unknown>>,
}))

vi.mock('../../ai-runtime/profiles/RuntimeProfileService', () => ({
  runtimeProfileService: {
    getProfileByKey: vi.fn(async (_tenantId: string, key: string) => state.profiles.get(key) ?? null),
    createProfile: vi.fn(async (_tenantId: string, input: Record<string, unknown>) => {
      state.created.push(input)
      const row = { id: `profile-${state.created.length}`, ...input }
      state.profiles.set(String(input.profile_key), row)
      return row
    }),
    updateProfile: vi.fn(
      async (_tenantId: string, id: string, patch: Record<string, unknown>) => {
        state.updated.push({ id, patch })
        const existing = [...state.profiles.values()].find((row) => row.id === id)
        const next = { ...existing, ...patch }
        state.profiles.set(String(next.profile_key), next)
        return next
      }
    ),
    // The write path that must stay untouched: a binding would move the chat's model.
    createBinding: vi.fn(async () => {
      state.bindingCalls += 1
      return {}
    }),
    updateBinding: vi.fn(async () => {
      state.bindingCalls += 1
      return {}
    }),
    deleteBinding: vi.fn(async () => {
      state.bindingCalls += 1
    }),
  },
}))
vi.mock('../TenantApiKeyService', () => ({
  tenantApiKeyService: { listTenantApiKeys: vi.fn(async () => state.apiKeys) },
}))
vi.mock('../../config/database', () => {
  const query: Record<string, unknown> = {}
  for (const method of ['select', 'where', 'orderBy', 'limit']) query[method] = () => query
  query.execute = async () => state.prices
  return { getDatabase: () => ({ selectFrom: () => query }) }
})

import {
  AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY,
  OutlineModelChoiceError,
  ensureOutlineModelProfile,
  outlineModelChoices,
} from './audioPresentationOutlineModelChoice'
import {
  AudioPresentationSettingsError,
  AudioPresentationSettingsService,
} from '../AudioPresentationSettingsService'

const catalogue = listProviderModelCapabilities()
const [first, second] = catalogue

function choose(model = first!) {
  return ensureOutlineModelProfile({
    tenantId: TENANT_ID,
    provider: String(model.provider),
    model: model.model,
    actorUserId: USER_ID,
    requestId: 'request-1',
  })
}

beforeEach(() => {
  state.profiles.clear()
  state.created = []
  state.updated = []
  state.bindingCalls = 0
  state.apiKeys = []
  state.prices = []
  state.stored = null
  state.upserts = []
})

describe('ensureOutlineModelProfile', () => {
  it('creates the process profile for the chosen model and writes no binding', async () => {
    const key = await choose()

    expect(key).toBe(AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY)
    expect(state.created).toHaveLength(1)
    expect(state.created[0]).toMatchObject({
      profile_key: AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY,
      provider: String(first!.provider),
      model: first!.model,
      is_enabled: true,
    })
    expect(String(state.created[0]!.protocol).length).toBeGreaterThan(0)
    // The one thing that would move the chat's model.
    expect(state.bindingCalls).toBe(0)
  })

  it('is idempotent: choosing the model that is already there writes nothing', async () => {
    await choose()
    await choose()

    expect(state.created).toHaveLength(1)
    expect(state.updated).toHaveLength(0)
    expect(state.bindingCalls).toBe(0)
  })

  it('switches the model of the same profile instead of creating a second one', async () => {
    await choose(first!)
    const key = await choose(second!)

    expect(key).toBe(AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY)
    expect(state.created).toHaveLength(1)
    expect(state.updated).toHaveLength(1)
    expect(state.updated[0]!.patch).toMatchObject({ model: second!.model })
    expect([...state.profiles.keys()]).toEqual([AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY])
    expect(state.bindingCalls).toBe(0)
  })

  it('switches a profile the owner turned off back on, without a binding', async () => {
    await choose()
    state.profiles.set(AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY, {
      ...state.profiles.get(AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY)!,
      is_enabled: false,
    })

    await choose()

    expect(state.updated).toHaveLength(1)
    expect(state.updated[0]!.patch).toMatchObject({ is_enabled: true })
    expect(state.bindingCalls).toBe(0)
  })

  it('refuses a model that is not in the registry', async () => {
    await expect(
      ensureOutlineModelProfile({
        tenantId: TENANT_ID,
        provider: 'qwen',
        model: 'no-such-model',
        actorUserId: USER_ID,
        requestId: 'request-1',
      })
    ).rejects.toBeInstanceOf(OutlineModelChoiceError)
    expect(state.created).toHaveLength(0)
    expect(state.bindingCalls).toBe(0)
  })
})

describe('outlineModelChoices', () => {
  it('lists the workspace default first and every model of the registry, never a subset', async () => {
    state.apiKeys = [
      {
        provider_type: String(first!.provider),
        provider_name: String(first!.provider),
        is_active: true,
      },
    ]

    const { value, options } = await outlineModelChoices({ tenantId: TENANT_ID, profileKey: null })

    expect(value).toBeNull()
    expect(options[0]).toMatchObject({ kind: 'workspace_default', disabled: false })
    expect(options).toHaveLength(catalogue.length + 1)
    const listed = options.find((option) => option.model === first!.model)
    expect(listed).toMatchObject({
      kind: 'model',
      provider: String(first!.provider),
      label: first!.label,
      disabled: false,
      disabled_reason: null,
    })
  })

  it('lists a model whose provider has no key as disabled with the reason, not hidden', async () => {
    const withoutKey = catalogue.find(
      (entry) => String(entry.provider) !== String(first!.provider)
    )!
    state.apiKeys = [
      {
        provider_type: String(first!.provider),
        provider_name: String(first!.provider),
        is_active: true,
      },
    ]

    const { options } = await outlineModelChoices({ tenantId: TENANT_ID, profileKey: null })

    expect(options.some((option) => option.model === withoutKey.model)).toBe(true)
    expect(options.find((option) => option.model === withoutKey.model)).toMatchObject({
      disabled: true,
      disabled_reason: 'provider_key_missing',
    })
  })

  it('notes a zero-rate contract price and nothing else', async () => {
    state.prices = [
      {
        resolved_provider: String(first!.provider),
        exact_model: first!.model,
        rate_micros: '0',
      },
      {
        resolved_provider: String(second!.provider),
        exact_model: second!.model,
        rate_micros: '3000000',
      },
    ]

    const { options } = await outlineModelChoices({ tenantId: TENANT_ID, profileKey: null })

    expect(options.find((option) => option.model === first!.model)?.price_note).toBe(
      'contract_zero_rate'
    )
    expect(options.find((option) => option.model === second!.model)?.price_note).toBeNull()
  })

  it('reports the model the stored profile reference points at', async () => {
    await choose(second!)

    const { value } = await outlineModelChoices({
      tenantId: TENANT_ID,
      profileKey: AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY,
    })

    expect(value).toEqual({ provider: String(second!.provider), model: second!.model })
  })
})

describe('the settings PATCH that stores the choice', () => {
  function serviceWith(references: Record<string, unknown>) {
    const settings = {
      getSettingRecord: async () =>
        state.stored === null ? null : { revision: 3, value: state.stored },
      upsertSetting: async (input: { value: Record<string, unknown> }) => {
        state.stored = input.value
        state.upserts.push(input.value)
      },
    }
    return new AudioPresentationSettingsService(settings as never, references as never)
  }

  const patch = (service: AudioPresentationSettingsService, body: Record<string, unknown>) =>
    service.update({
      tenantId: TENANT_ID,
      userId: USER_ID,
      expectedRevision: 3,
      requestId: 'request-1',
      patch: body as never,
    })

  it('stores the key of the ensured profile, not the model itself', async () => {
    const ensured: Array<Record<string, unknown>> = []
    const service = serviceWith({
      ensureOutlineModelProfile: async (input: Record<string, unknown>) => {
        ensured.push(input)
        return AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY
      },
      profileProblem: async () => null,
    })

    await patch(service, {
      outline_model: { provider: String(first!.provider), model: first!.model },
    })

    expect(ensured).toHaveLength(1)
    expect(ensured[0]).toMatchObject({ provider: String(first!.provider), model: first!.model })
    expect(state.stored).toMatchObject({
      outline_model_profile: AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY,
    })
  })

  it('puts the process back on the workspace default model for null', async () => {
    state.stored = { outline_model_profile: AUDIO_PRESENTATION_OUTLINE_PROFILE_KEY }
    const service = serviceWith({ profileProblem: async () => null })

    await patch(service, { outline_model: null })

    expect(state.stored).not.toHaveProperty('outline_model_profile')
  })

  it('answers a refused model with the sentence for the person and stores nothing', async () => {
    const service = serviceWith({
      ensureOutlineModelProfile: async () => {
        throw new OutlineModelChoiceError('The model x/y is not in the model registry.')
      },
      profileProblem: async () => null,
    })

    await expect(patch(service, { outline_model: { provider: 'x', model: 'y' } })).rejects.toThrow(
      AudioPresentationSettingsError
    )
    expect(state.upserts).toHaveLength(0)
  })

  it('refuses a model choice when no catalogue is wired', async () => {
    const service = serviceWith({ profileProblem: async () => null })

    await expect(
      patch(service, { outline_model: { provider: 'qwen', model: 'qwen3.8-max' } })
    ).rejects.toThrow(AudioPresentationSettingsError)
  })
})
