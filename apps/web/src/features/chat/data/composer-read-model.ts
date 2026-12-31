/**
 * Transport rows → the composer's palette shapes.
 *
 * The composer is presentational: it never fetches and never imports the transport. Everything it
 * shows arrives as a view model. Models come from the canonical resolver's tenant credential
 * choices; active skills come from the existing Capability Engine. Older responses retain their
 * preset-backed model choices until Core and Web have both been published.
 */

import type { ChatEnginePreset, ChatEnginePresetsResponse } from '@/lib/chat-queries'

import type {
  ComposerEnginePreset,
  ComposerEnginePresetKey,
  ComposerPaletteEntry,
} from '../panes/composer/contract'

/** The three preset keys the composer knows. A fourth from a newer backend is simply not shown. */
const PRESET_KEYS: readonly ComposerEnginePresetKey[] = ['auto', 'fast', 'deep']

/**
 * A list, or nothing.
 *
 * The declared transport types say "array or undefined", and a query that has not resolved yet says
 * undefined — but a list endpoint that answers with an envelope, an error body, or `null` says
 * neither, and `.flatMap` on that throws inside a `useMemo` during render, which React turns into a
 * blank screen for the whole route. A palette section that cannot be built is a section that is not
 * offered; it is never a reason for the conversation to disappear.
 */
function asRows<T>(value: readonly T[] | undefined): readonly T[] {
  return Array.isArray(value) ? value : []
}

function isPresetKey(value: unknown): value is ComposerEnginePresetKey {
  return PRESET_KEYS.indexOf(value as ComposerEnginePresetKey) >= 0
}

/**
 * The workspace's configured engine presets. An empty list is the normal state for a workspace
 * where no admin has set any up; the composer then shows no engine chip rather than a default it
 * invented.
 */
export function toComposerEnginePresets(
  presets: readonly ChatEnginePreset[] | undefined
): ComposerEnginePreset[] {
  return asRows(presets).flatMap((preset) => {
    if (!isPresetKey(preset.preset)) return []
    const modelCode = preset.model?.trim() ? preset.model : null
    return [{ key: preset.preset, modelCode }]
  })
}

/** The model code a preset currently resolves to, or null when it is not configured. */
export function enginePresetModelCode(
  presets: readonly ComposerEnginePreset[],
  key: ComposerEnginePresetKey | null
): string | null {
  if (!key) return null
  return presets.find((preset) => preset.key === key)?.modelCode ?? null
}

/**
 * Resolver-authorized model choices. Preset rows remain a compatibility read of older responses.
 */
export function toComposerModelEntries(
  presets: readonly ChatEnginePreset[] | undefined,
  models?: ChatEnginePresetsResponse['models']
): ComposerPaletteEntry[] {
  if (Array.isArray(models)) {
    return models.map((model) => ({
      id: model.model,
      label: model.label,
      description: `${model.native_model} · ${model.provider}`,
      keywords: [model.native_model, model.provider],
    }))
  }
  return asRows(presets).flatMap((preset) => {
    if (!isPresetKey(preset.preset) || !preset.model?.trim()) return []

    const details = [preset.label?.trim(), preset.provider?.trim(), preset.reasoning_effort?.trim()]
      .filter((value): value is string => Boolean(value))
      .join(' · ')

    return [
      {
        id: preset.preset,
        label: preset.model,
        description: details || null,
        keywords: [
          preset.preset,
          preset.label,
          preset.provider,
          preset.reasoning_effort ?? '',
        ].filter((value): value is string => Boolean(value?.trim())),
      },
    ]
  })
}

export function toComposerSkillEntries(
  skills: ChatEnginePresetsResponse['skills']
): ComposerPaletteEntry[] {
  return asRows(skills).map((skill) => ({
    id: skill.id,
    label: skill.name,
    description: skill.description,
    keywords: [skill.slug],
  }))
}
