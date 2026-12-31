/**
 * The transcription model of "Audio → Präsentation", chosen on the process (owner feedback
 * 2026-10-09 15:17 Vienna): one model for the recording, another for the outline.
 *
 * What must hold: the default is the workspace's voice model and costs no lookup on the job path; a
 * PATCH stores only a model the voice registry can actually transcribe a stored recording with and
 * names the available ids when it refuses one; `null` puts the process back on the workspace model;
 * and the option list keeps a model this workspace has no key for VISIBLE and disabled, because a
 * silently shortened list is how an owner ends up believing a model does not exist.
 *
 * Harness: no database. The voice registry is the real one (a dependency-free constant list), the
 * tenant-settings store and the key lookup behind the option list are faked.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('./TenantSettingsService', () => ({
  TenantSettingMutationError: class TenantSettingMutationError extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message)
    }
  },
  TenantSettingsService: class {},
  tenantSettingsService: {},
}))

import {
  AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS,
  AudioPresentationSettingsError,
  AudioPresentationSettingsService,
  type AudioPresentationSettingsReferences,
  type AudioPresentationTranscriptionModelOption,
} from './AudioPresentationSettingsService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'

function build(
  initial: { value: Record<string, unknown>; revision: number } | null = null,
  references: AudioPresentationSettingsReferences | null = null
) {
  let record = initial
  const upserts: Array<{ value: Record<string, unknown> }> = []
  const service = new AudioPresentationSettingsService(
    {
      getSettingRecord: (async () => record) as never,
      upsertSetting: (async (input: { value: Record<string, unknown> }) => {
        upserts.push(input)
        record = { value: input.value, revision: (record?.revision ?? 0) + 1 }
        return input.value
      }) as never,
    },
    references
  )
  return { service, upserts }
}

const patch = (service: AudioPresentationSettingsService, body: Record<string, unknown>) =>
  service.update({
    tenantId: TENANT,
    userId: USER,
    expectedRevision: 0,
    patch: body as never,
  })

describe('the transcription model of Audio → Präsentation', () => {
  it('offers models that can transcribe a stored recording, and offers at least one', () => {
    expect(AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS.length).toBeGreaterThan(0)
    expect(AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS).not.toContain('')
  })

  it('defaults to the workspace voice model without any lookup', async () => {
    const { service } = build()

    const effective = await service.getEffective(TENANT)

    expect(effective.transcription_model).toEqual({
      value: null,
      is_default: true,
      options: null,
    })
    // The job path reads this before every transcription; it must work with no references wired.
    expect(await service.getTranscriptionModel(TENANT)).toBeNull()
  })

  it('stores a model the registry can transcribe with', async () => {
    const { service, upserts } = build()
    const model = AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS[0]!

    const next = await patch(service, { transcription_model: model })

    expect(upserts[0]!.value).toMatchObject({ transcription_model: model })
    expect(next.transcription_model.value).toBe(model)
    expect(next.transcription_model.is_default).toBe(false)
    expect(await service.getTranscriptionModel(TENANT)).toBe(model)
  })

  it('refuses a model the registry does not know and names the available ones', async () => {
    const { service, upserts } = build()

    await expect(patch(service, { transcription_model: 'gemini-99-ultra' })).rejects.toThrow(
      AudioPresentationSettingsError
    )
    await expect(patch(service, { transcription_model: 'gemini-99-ultra' })).rejects.toThrow(
      AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS[0]!
    )
    expect(upserts).toHaveLength(0)
    // A refusal leaves what was stored alone.
    expect(await service.getTranscriptionModel(TENANT)).toBeNull()
  })

  it('puts the process back on the workspace voice model for null', async () => {
    const { service, upserts } = build({
      value: { transcription_model: AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS[0]! },
      revision: 1,
    })

    const next = await patch(service, { transcription_model: null })

    expect(upserts[0]!.value).not.toHaveProperty('transcription_model')
    expect(next.transcription_model).toMatchObject({ value: null, is_default: true })
  })

  it('keeps a model this workspace has no key for in the list, disabled with its reason', async () => {
    const options: AudioPresentationTranscriptionModelOption[] = [
      {
        model: AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS[0]!,
        label: 'Callable one',
        provider: 'qwen',
        disabled: false,
        disabled_reason: null,
      },
      {
        model: 'a-model-without-a-key',
        label: 'Keyless one',
        provider: 'openai',
        disabled: true,
        disabled_reason: 'no_provider_key',
      },
    ]
    const { service } = build(null, {
      templateProblem: async () => null,
      profileProblem: async () => null,
      transcriptionModels: async () => options,
    })

    const effective = await service.getEffective(TENANT)

    expect(effective.transcription_model.options).toEqual(options)
    expect(effective.transcription_model.options).toHaveLength(2)
  })

  it('answers no option list rather than an empty one when the key lookup fails', async () => {
    const { service } = build(null, {
      templateProblem: async () => null,
      profileProblem: async () => null,
      transcriptionModels: async () => {
        throw new Error('tenant keys unreadable')
      },
    })

    const effective = await service.getEffective(TENANT)

    expect(effective.transcription_model.options).toBeNull()
  })

  it('ignores a stored id the registry no longer knows instead of sending it to a provider', async () => {
    const { service } = build({ value: { transcription_model: 'retired-model' }, revision: 1 })

    expect(await service.getTranscriptionModel(TENANT)).toBeNull()
  })
})
