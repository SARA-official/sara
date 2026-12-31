/**
 * The palette's preset read models, and the one thing they must never do: throw.
 *
 * Both run inside a `useMemo` during `ChatScreen`'s render. A throw there is not a broken palette
 * section — it is a blank route. The declared transport type says "array or undefined", so this
 * suite exercises what the declared type cannot rule out: a list endpoint that answers with an
 * envelope, an error body, or null. The rule is the same one the rest of `data/` follows — when the
 * shape is not what was promised, the surface renders less.
 */

import { describe, expect, it } from 'vitest'

import type { ChatEnginePreset } from '@/lib/chat-queries'

import {
  enginePresetModelCode,
  toComposerEnginePresets,
  toComposerModelEntries,
  toComposerSkillEntries,
} from '../composer-read-model'

/** Every shape a list endpoint has been seen to answer with that is not a list. */
const NOT_A_LIST = [
  undefined,
  null,
  { data: [] },
  { error: { code: 'HTTP_500' } },
  '',
] as unknown as (readonly never[] | undefined)[]

describe('toComposerEnginePresets', () => {
  it('keeps the three known presets and drops a fourth', () => {
    const presets = [
      { preset: 'auto', model: 'gpt-x' },
      { preset: 'fast', model: '  ' },
      { preset: 'turbo', model: 'gpt-y' },
    ] as unknown as ChatEnginePreset[]

    expect(toComposerEnginePresets(presets)).toEqual([
      { key: 'auto', modelCode: 'gpt-x' },
      { key: 'fast', modelCode: null },
    ])
  })

  it.each(NOT_A_LIST)('renders nothing rather than throwing on %o', (value) => {
    expect(() => toComposerEnginePresets(value)).not.toThrow()
    expect(toComposerEnginePresets(value)).toEqual([])
  })
})

describe('enginePresetModelCode', () => {
  it('is null without a selection and null for a preset with no model', () => {
    const presets = [{ key: 'auto' as const, modelCode: null }]
    expect(enginePresetModelCode(presets, null)).toBeNull()
    expect(enginePresetModelCode(presets, 'auto')).toBeNull()
    expect(enginePresetModelCode(presets, 'deep')).toBeNull()
  })
})

describe('toComposerModelEntries', () => {
  it('uses the resolver choices rather than limiting selection to configured presets', () => {
    expect(
      toComposerModelEntries(
        [],
        [{ model: 'tenant-model', label: 'Tenant model', provider: 'tenant-provider' }]
      )
    ).toEqual([
      {
        id: 'tenant-model',
        label: 'Tenant model',
        description: 'tenant-model',
        keywords: ['tenant-model', 'tenant-provider'],
      },
    ])
    expect(
      toComposerSkillEntries([
        {
          id: 'skill-1',
          name: 'Thread summary',
          slug: 'thread-summary',
          description: 'Review a thread',
          version: 2,
        },
      ])
    ).toEqual([
      {
        id: 'skill-1',
        label: 'Thread summary',
        description: 'Review a thread',
        keywords: ['thread-summary'],
      },
    ])
  })
  it('offers configured preset models through their canonical preset keys', () => {
    const presets = [
      {
        preset: 'auto',
        label: 'Auto',
        model: 'sonnet-4',
        provider: 'anthropic',
        reasoning_effort: null,
      },
      {
        preset: 'deep',
        label: 'Deep',
        model: 'opus-4',
        provider: 'anthropic',
        reasoning_effort: 'high',
      },
      { preset: 'fast', label: 'Fast', model: '  ', provider: 'openai' },
    ] as ChatEnginePreset[]

    expect(toComposerModelEntries(presets)).toEqual([
      {
        id: 'auto',
        label: 'sonnet-4',
        description: 'Auto · anthropic',
        keywords: ['auto', 'Auto', 'anthropic'],
      },
      {
        id: 'deep',
        label: 'opus-4',
        description: 'Deep · anthropic · high',
        keywords: ['deep', 'Deep', 'anthropic', 'high'],
      },
    ])
  })

  it.each(NOT_A_LIST)('renders no model choices rather than throwing on %o', (value) => {
    expect(() => toComposerModelEntries(value)).not.toThrow()
    expect(toComposerModelEntries(value)).toEqual([])
  })
})
