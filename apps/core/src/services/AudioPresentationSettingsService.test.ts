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

import { AUDIO_UPLOAD_DEFAULT_MAX_MB, AUDIO_UPLOAD_TECHNICAL_MAX_MB } from '@sara/contracts'
import {
  AUDIO_PRESENTATION_DEFAULT_INSTRUCTION,
  AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS,
  AudioPresentationSettingsError,
  AudioPresentationSettingsService,
  audioUploadLimitMessage,
  type AudioPresentationSettingsReferences,
} from './AudioPresentationSettingsService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'

function build(
  initial: { value: Record<string, unknown>; revision: number } | null = null,
  references: AudioPresentationSettingsReferences | null = null
) {
  let record = initial
  const upserts: any[] = []
  const service = new AudioPresentationSettingsService(
    {
    getSettingRecord: (async () => record) as any,
    upsertSetting: (async (input: any) => {
      upserts.push(input)
      record = { value: input.value, revision: (record?.revision ?? 0) + 1 }
      return input.value
    }) as any,
    },
    references
  )
  return { service, upserts }
}

describe('AudioPresentationSettingsService', () => {
  it('answers the default of 300 MB and names the technical ceiling while nothing is set', async () => {
    const { service } = build()
    expect(await service.getEffective(TENANT)).toEqual({
      revision: 0,
      max_audio_upload_mb: {
        value: 300,
        default_value: AUDIO_UPLOAD_DEFAULT_MAX_MB,
        is_default: true,
        technical_max: AUDIO_UPLOAD_TECHNICAL_MAX_MB,
      },
      default_template: { value: 'business', default_value: 'business', is_default: true },
      // The default instruction is part of the answer: the page shows it, nothing is hidden in code.
      instruction: {
        effective_text: AUDIO_PRESENTATION_DEFAULT_INSTRUCTION,
        default_text: AUDIO_PRESENTATION_DEFAULT_INSTRUCTION,
        is_default: true,
        max_chars: AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS,
      },
      outputs: { value: ['pdf', 'pptx'], default_value: ['pdf', 'pptx'], is_default: true },
      outline_model_profile: { value: null, is_default: true },
      // The document alone answers this: no lookup of the model, so no value and no options.
      outline_model: { value: null, is_default: true, profile_key: null, options: null },
      // Off by default; without a lookup of the outline model there are no options to offer.
      outline_thinking: {
        value: 'off',
        default_value: 'off',
        is_default: true,
        options: null,
        model: null,
      },
      // The document alone answers this too: no key lookup, so no list of models to choose from.
      transcription_model: { value: null, is_default: true, options: null },
      existing_transcript_mode: { value: 'ask', default_value: 'ask', is_default: true },
      editor_location: '/automations?process=audio.presentation',
    })
    expect(await service.getMaxAudioUpload(TENANT)).toEqual({ mb: 300, bytes: 300 * 1024 * 1024 })
  })

  it('stores 1 GB and applies it at the next read', async () => {
    const { service, upserts } = build()
    const next = await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 0,
      patch: { max_audio_upload_mb: 1024 },
    })
    expect(next.max_audio_upload_mb).toMatchObject({ value: 1024, is_default: false })
    expect(next.revision).toBe(1)
    expect(upserts[0]).toMatchObject({
      tenantId: TENANT,
      key: 'audio_presentation',
      value: { max_audio_upload_mb: 1024 },
      actorId: USER,
      expectedRevision: 0,
    })
    expect((await service.getMaxAudioUpload(TENANT)).bytes).toBe(1024 * 1024 * 1024)
  })

  it('changes only the named field and keeps fields a later version adds', async () => {
    const { service, upserts } = build({
      value: { max_audio_upload_mb: 500, default_template: 'minutes' },
      revision: 4,
    })
    await service.update({ tenantId: TENANT, userId: USER, expectedRevision: 4, patch: {} })
    expect(upserts[0].value).toEqual({ max_audio_upload_mb: 500, default_template: 'minutes' })
    await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 5,
      patch: { max_audio_upload_mb: null },
    })
    expect(upserts[1].value).toEqual({ default_template: 'minutes' })
    expect((await service.getEffective(TENANT)).max_audio_upload_mb.is_default).toBe(true)
  })

  it('refuses a value above the technical ceiling with a message that names it, never caps it', async () => {
    const { service, upserts } = build()
    const attempt = service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 0,
      patch: { max_audio_upload_mb: AUDIO_UPLOAD_TECHNICAL_MAX_MB + 1 },
    })
    await expect(attempt).rejects.toBeInstanceOf(AudioPresentationSettingsError)
    await expect(attempt).rejects.toThrow(String(AUDIO_UPLOAD_TECHNICAL_MAX_MB))
    expect(upserts).toHaveLength(0)
  })

  it('ignores a stored value that is not a valid limit', async () => {
    const { service } = build({ value: { max_audio_upload_mb: 'viel' }, revision: 1 })
    expect((await service.getEffective(TENANT)).max_audio_upload_mb).toMatchObject({
      value: 300,
      is_default: true,
    })
  })

  it('stores template, instruction, outputs and outline profile and answers them as effective', async () => {
    const { service, upserts } = build({ value: { max_audio_upload_mb: 500 }, revision: 2 })
    const next = await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 2,
      patch: {
        default_template: ' minutes ',
        instruction: 'Nur Beschlüsse und Aufgaben.',
        outputs: ['pptx', 'pdf', 'pptx'],
        outline_model_profile: 'default.fast_chat',
      },
    })
    expect(upserts[0].value).toEqual({
      max_audio_upload_mb: 500,
      default_template: 'minutes',
      instruction: 'Nur Beschlüsse und Aufgaben.',
      outputs: ['pdf', 'pptx'],
      outline_model_profile: 'default.fast_chat',
    })
    expect(next).toMatchObject({
      revision: 3,
      max_audio_upload_mb: { value: 500 },
      default_template: { value: 'minutes', is_default: false },
      instruction: {
        effective_text: 'Nur Beschlüsse und Aufgaben.',
        default_text: AUDIO_PRESENTATION_DEFAULT_INSTRUCTION,
        is_default: false,
      },
      outputs: { value: ['pdf', 'pptx'], is_default: false },
      outline_model_profile: { value: 'default.fast_chat', is_default: false },
    })
  })

  it('stores the existing transcript choice policy and can return it to ask', async () => {
    const { service, upserts } = build()
    const next = await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 0,
      patch: { existing_transcript_mode: 'reuse' },
    })
    expect(upserts[0].value).toEqual({ existing_transcript_mode: 'reuse' })
    expect(next.existing_transcript_mode).toEqual({
      value: 'reuse',
      default_value: 'ask',
      is_default: false,
    })
    const reset = await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 1,
      patch: { existing_transcript_mode: 'ask' },
    })
    expect(upserts[1].value).toEqual({ existing_transcript_mode: 'ask' })
    expect(reset.existing_transcript_mode).toEqual({
      value: 'ask',
      default_value: 'ask',
      is_default: false,
    })
    const backToDefault = await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 2,
      patch: { existing_transcript_mode: null },
    })
    expect(upserts[2].value).toEqual({})
    expect(backToDefault.existing_transcript_mode).toEqual({
      value: 'ask',
      default_value: 'ask',
      is_default: true,
    })
  })

  it('puts each field back to its default with null, one at a time', async () => {
    const { service, upserts } = build({
      value: {
        default_template: 'pitch',
        instruction: 'x',
        outputs: ['pdf'],
        outline_model_profile: 'p',
      },
      revision: 1,
    })
    const next = await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 1,
      patch: { instruction: null, outputs: null, outline_model_profile: null },
    })
    expect(upserts[0].value).toEqual({ default_template: 'pitch' })
    expect(next.instruction.is_default).toBe(true)
    expect(next.outputs).toMatchObject({ value: ['pdf', 'pptx'], is_default: true })
    expect(next.outline_model_profile).toEqual({ value: null, is_default: true })
    expect(next.default_template.value).toBe('pitch')
  })

  it('refuses values it cannot honour and says what is allowed', async () => {
    const references: AudioPresentationSettingsReferences = {
      templateProblem: async (_tenant, key) =>
        key === 'gala' ? 'There is no presentation template with the key "gala".' : null,
      profileProblem: async (_tenant, key) =>
        key === 'off' ? 'The runtime profile "off" is switched off.' : null,
    }
    const { service, upserts } = build(null, references)
    const patch = (value: Record<string, unknown>) =>
      service.update({ tenantId: TENANT, userId: USER, expectedRevision: 0, patch: value })

    await expect(patch({ outputs: [] })).rejects.toThrow('pdf, pptx')
    await expect(patch({ outputs: ['docx'] })).rejects.toBeInstanceOf(AudioPresentationSettingsError)
    await expect(patch({ instruction: '   ' })).rejects.toThrow('send null')
    await expect(
      patch({ instruction: 'x'.repeat(AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS + 1) })
    ).rejects.toThrow(String(AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS))
    await expect(patch({ default_template: 'gala' })).rejects.toThrow('"gala"')
    await expect(patch({ outline_model_profile: 'off' })).rejects.toThrow('switched off')
    expect(upserts).toHaveLength(0)

    await patch({ default_template: 'minutes', outline_model_profile: 'default.fast_chat' })
    expect(upserts).toHaveLength(1)
  })

  it('ignores stored values of the new fields that are not valid', async () => {
    const { service } = build({
      value: { default_template: 7, instruction: '', outputs: ['gif'], outline_model_profile: {} },
      revision: 1,
    })
    expect(await service.getEffective(TENANT)).toMatchObject({
      default_template: { value: 'business', is_default: true },
      instruction: { is_default: true },
      outputs: { value: ['pdf', 'pptx'], is_default: true },
      outline_model_profile: { value: null, is_default: true },
    })
  })

  it('offers the thinking choices of the outline model and stores one of them', async () => {
    const asked: Array<string | null> = []
    const references: AudioPresentationSettingsReferences = {
      templateProblem: async () => null,
      profileProblem: async () => null,
      thinkingOptions: async (_tenant, profileKey) => {
        asked.push(profileKey)
        return { provider: 'qwen', model: 'qwen3.8-flash', options: ['off', 'provider_default', 'low'] }
      },
    }
    const { service, upserts } = build(null, references)
    expect((await service.getEffective(TENANT)).outline_thinking).toEqual({
      value: 'off',
      default_value: 'off',
      is_default: true,
      options: ['off', 'provider_default', 'low'],
      model: { provider: 'qwen', model: 'qwen3.8-flash' },
    })
    const patch = (value: Record<string, unknown>) =>
      service.update({ tenantId: TENANT, userId: USER, expectedRevision: 0, patch: value })

    // A level this model does not offer is refused with what it does offer; nothing is stored.
    await expect(patch({ outline_thinking: 'max' })).rejects.toThrow('off, provider_default, low')
    await expect(patch({ outline_thinking: 'deep' })).rejects.toThrow('off, provider_default, low, medium, high, max')
    expect(upserts).toHaveLength(0)

    const next = await patch({ outline_thinking: 'low', outline_model_profile: 'default.fast_chat' })
    expect(upserts[0].value).toEqual({
      outline_model_profile: 'default.fast_chat',
      outline_thinking: 'low',
    })
    expect(next.outline_thinking).toMatchObject({ value: 'low', is_default: false })
    // The options are those of the profile that is in force after the same PATCH.
    expect(asked).toContain('default.fast_chat')

    const reset = await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 1,
      patch: { outline_thinking: null },
    })
    expect(reset.outline_thinking).toMatchObject({ value: 'off', is_default: true })
  })

  it('does not look the outline model up when only the upload limit is asked for', async () => {
    let lookups = 0
    const { service } = build(null, {
      templateProblem: async () => null,
      profileProblem: async () => null,
      thinkingOptions: async () => {
        lookups += 1
        return { provider: 'p', model: 'm', options: [] }
      },
    })
    expect(await service.getMaxAudioUpload(TENANT)).toEqual({ mb: 300, bytes: 300 * 1024 * 1024 })
    expect(lookups).toBe(0)
  })

  it('reports the options as unknown when the outline model cannot be read', async () => {
    const { service } = build({ value: { outline_thinking: 'medium' }, revision: 1 }, {
      templateProblem: async () => null,
      profileProblem: async () => null,
      thinkingOptions: async () => {
        throw new Error('no binding')
      },
    })
    expect((await service.getEffective(TENANT)).outline_thinking).toEqual({
      value: 'medium',
      default_value: 'off',
      is_default: false,
      options: null,
      model: null,
    })
  })

  it('tells a refused upload the limit and where to change it', () => {
    const message = audioUploadLimitMessage(300)
    expect(message).toContain('300 MB')
    expect(message).toContain('Audio → Präsentation')
    expect(message).toContain('/automations?process=audio.presentation')
  })
})
