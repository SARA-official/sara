import { describe, expect, it } from 'vitest'

import type { PresentationTemplateRecord } from '@/lib/api/presentation-templates'

import { parseAudioLimitMb, profileOptionLabel } from './AudioPresentationSettings'
import { draftOf, patchOf, templateProblems } from './PresentationTemplates'

const record: PresentationTemplateRecord = {
  kind: 'data',
  name: 'Business',
  description: 'Neutral deck',
  colours: {
    background: '#FFFFFF',
    title: '#1B2A41',
    body: '#22303F',
    accent: '#2F6FED',
    muted: '#6B7785',
    figureFrameBorder: '#D5DBE3',
  },
  heading_font: 'Segoe UI',
  body_font: 'Segoe UI',
  logo_asset_id: null,
  footer_text: null,
  slide_size: '16:9',
  layout_hints: {
    title: { use: 'allow', hint: 'Opening slide' },
    bullets: { use: 'prefer', hint: '' },
    figure: { use: 'allow', hint: '' },
    split: { use: 'allow', hint: '' },
    table: { use: 'allow', hint: '' },
    metrics: { use: 'avoid', hint: '' },
  },
  outline_instruction: 'Structure the talk as a management summary.',
}

describe('parseAudioLimitMb', () => {
  it('accepts whole MB from 1 up to the technical maximum', () => {
    expect(parseAudioLimitMb('300', 5120)).toBe(300)
    expect(parseAudioLimitMb(' 5120 ', 5120)).toBe(5120)
    expect(parseAudioLimitMb('1', 5120)).toBe(1)
  })

  it('refuses everything else instead of rounding or capping it', () => {
    for (const raw of ['', '0', '5121', '1.5', '-3', '300 MB', 'abc']) {
      expect(parseAudioLimitMb(raw, 5120)).toBeNull()
    }
  })
})

describe('template draft', () => {
  it('keeps exactly the colour keys of the record and leaves out kind', () => {
    const draft = draftOf(record)
    expect(Object.keys(draft.colours)).toEqual(Object.keys(record.colours))
    expect('kind' in draft).toBe(false)
    expect(templateProblems(draft)).toEqual([])
  })

  it('sends an empty footer as no footer and trims texts', () => {
    const patch = patchOf({ ...draftOf(record), name: '  Mine ', footer_text: '   ' })
    expect(patch.name).toBe('Mine')
    expect(patch.footer_text).toBeNull()
  })

  it('names every broken rule', () => {
    const draft = draftOf(record)
    expect(
      templateProblems({
        ...draft,
        name: ' ',
        colours: { ...draft.colours, accent: 'blue' },
        heading_font: 'Arial, sans-serif',
        footer_text: 'x'.repeat(101),
        layout_hints: { ...draft.layout_hints, table: { use: 'allow', hint: 'x'.repeat(501) } },
        outline_instruction: '',
      })
    ).toEqual(['name', 'colours', 'headingFont', 'footer', 'hints', 'outline'])
  })
})

describe('profileOptionLabel', () => {
  it('shows the label the AI settings page shows, with the model', () => {
    expect(
      profileOptionLabel({
        label: 'Gründlich',
        profile_key: 'chat_preset.deep',
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      })
    ).toBe('Gründlich · deepseek-v4-pro')
  })

  it('never shows a technical key as the name of a profile', () => {
    for (const label of ['canonical_agent.chat', 'default.fast_chat', '']) {
      expect(
        profileOptionLabel({
          label,
          profile_key: 'canonical_agent.chat',
          model: 'qwen3.8-flash',
          provider: 'alibaba',
        })
      ).toBe('qwen3.8-flash (alibaba)')
    }
  })
})
