/**
 * The transcription block of the "Präsentation" process says whose settings these are.
 *
 * One pipeline serves three sources — a recording, pasted text, and a document whose text is
 * stored in full — and only a recording is transcribed. The block itself is unchanged; what it
 * carries is one plain sentence naming that, read here from the real German catalogue, so a key
 * that does not resolve shows up in this suite instead of on the page.
 *
 * The section's own two strings are pinned against both catalogues at the end: the label the
 * process keeps its id under (`audio.presentation`, unchanged) and the description that lists the
 * three sources. The wording is not pinned, only what a reader must find in it.
 */

import { fireEvent, render as testingRender, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '@/../messages/de/settings.json'
import enSettings from '@/../messages/en/settings.json'

import { AudioPresentationEditor } from '../AudioPresentationSettings'
import { getAiRuntimeProfiles } from '@/lib/api/ai-runtime'
import {
  audioPresentationSettingsApi,
  type AudioPresentationSettings,
} from '@/lib/api/audio-presentation-settings'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { presentationTemplatesApi } from '@/lib/api/presentation-templates'

vi.mock('@/lib/api/audio-presentation-settings', () => ({
  AudioPresentationSettingsApiError: class AudioPresentationSettingsApiError extends Error {
    status = 0
  },
  audioPresentationSettingsApi: { get: vi.fn(), update: vi.fn() },
  isAudioPresentationRevisionConflict: () => false,
}))
vi.mock('@/lib/api/presentation-templates', async (importActual) => ({
  // The real module, with only the api faked: the editor now also reads `templateUseGuard` from it
  // (and `MasterProblemNotice` reads `masterTemplateProblem`), and a mock that names one export
  // would leave the others undefined.
  ...(await importActual<typeof import('@/lib/api/presentation-templates')>()),
  presentationTemplatesApi: { list: vi.fn() },
}))
vi.mock('@/lib/api/ai-runtime', () => ({ getAiRuntimeProfiles: vi.fn() }))
vi.mock('@/lib/api/current-tenant', () => ({ getCurrentTenant: vi.fn() }))
vi.mock('@/components/settings/settings-route-policy', () => ({
  isWorkspaceAdminTenant: () => true,
}))
// The DAM client is never reached here, but the master editor imports it.
vi.mock('@/lib/api/assets', () => ({
  assetsAPI: { fetchAssetFile: vi.fn(), uploadDirect: vi.fn() },
}))
// The templates section is another subject; this one renders the rows above it.
vi.mock('../PresentationTemplates', () => ({ PresentationTemplatesSection: () => null }))

const RECORDINGS_ONLY = 'Die Transkriptions-Einstellungen gelten nur für Aufnahmen.'
const MODEL_SCOPE =
  'Gilt nur für diese Präsentation. Sprachnotizen bleiben auf dem Workspace-Modell.'

/** Every row the editor renders, with the transcription catalogue present. */
function settings(): AudioPresentationSettings {
  return {
    revision: 4,
    existing_transcript_mode: { value: 'ask', default_value: 'ask', is_default: true },
    max_audio_upload_mb: { value: 300, default_value: 300, is_default: true, technical_max: 5120 },
    default_template: { value: 'minutes', default_value: 'minutes', is_default: true },
    instruction: {
      effective_text: 'Gliedere die Besprechung.',
      default_text: 'Gliedere die Besprechung.',
      is_default: true,
      max_chars: 2000,
    },
    outputs: { value: ['pptx', 'pdf'], default_value: ['pptx', 'pdf'], is_default: true },
    outline_model: {
      value: null,
      is_default: true,
      profile_key: null,
      options: [
        {
          kind: 'workspace_default',
          provider: null,
          model: null,
          label: null,
          price_note: null,
          disabled: false,
          disabled_reason: null,
        },
      ],
    },
    transcription_model: {
      value: null,
      is_default: true,
      options: [
        {
          model: 'whisper-1',
          label: 'Whisper',
          provider: 'openai',
          disabled: false,
          disabled_reason: null,
        },
      ],
    },
    editor_location: '/automations?process=audio.presentation',
  }
}

function renderEditor() {
  return testingRender(<AudioPresentationEditor />, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

describe('the transcription block of the presentation process', () => {
  // jsdom has no layout: the select scrolls its chosen entry into view when it opens.
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
  })

  beforeEach(() => {
    vi.mocked(audioPresentationSettingsApi.get).mockResolvedValue(settings())
    vi.mocked(presentationTemplatesApi.list).mockResolvedValue({ templates: [] })
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [] })
    vi.mocked(getCurrentTenant).mockResolvedValue(null)
  })

  it('says that the transcription settings reach the recordings only, at that block', async () => {
    renderEditor()

    const sentence = await screen.findByText(RECORDINGS_ONLY)
    expect(sentence.closest('[data-audio-presentation="transcription"]')).not.toBeNull()
  })

  it('keeps the block it was added to: the model scope and the once-only note still stand', async () => {
    renderEditor()

    await screen.findByText(RECORDINGS_ONLY)
    expect(screen.getByText(MODEL_SCOPE)).toBeInTheDocument()
    expect(
      screen.getByText('Eine bereits transkribierte Aufnahme wird nicht neu transkribiert.')
    ).toBeInTheDocument()
    /* One block, one select: the sentence is a hint, not a second control. */
    expect(screen.getByLabelText('Modell für die Transkription')).toBeInTheDocument()
  })

  it('renders no transcription sentence while Core’s read carries no transcription row', async () => {
    /* The row — and with it the sentence — exists only where Core's read carries the field. */
    vi.mocked(audioPresentationSettingsApi.get).mockResolvedValue({
      ...settings(),
      transcription_model: undefined,
    })
    renderEditor()

    expect(await screen.findByText('Modell für die Gliederung')).toBeInTheDocument()
    expect(screen.queryByText(RECORDINGS_ONLY)).not.toBeInTheDocument()
  })

  it('exposes all three existing-transcript modes and saves each selected value', async () => {
    vi.mocked(audioPresentationSettingsApi.update).mockImplementation(async (revision, patch) => {
      const value = patch.existing_transcript_mode ?? 'ask'
      return {
        ...settings(),
        revision: revision + 1,
        existing_transcript_mode: {
          value,
          default_value: 'ask',
          is_default: value === 'ask',
        },
      }
    })
    renderEditor()

    const select = await screen.findByLabelText('Wenn bereits ein Transkript vorliegt')
    const labels = deSettings.processesPage.audioPresentation.existingTranscriptModeOption
    for (const value of ['reuse', 'fresh', 'ask'] as const) {
      await waitFor(() => expect(select).toBeEnabled())
      fireEvent.keyDown(select, { key: 'ArrowDown' })
      await screen.findByRole('listbox')
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        labels.ask,
        labels.reuse,
        labels.fresh,
      ])
      fireEvent.keyDown(screen.getByRole('option', { name: labels[value] }), { key: 'Enter' })
      await waitFor(() =>
        expect(audioPresentationSettingsApi.update).toHaveBeenLastCalledWith(expect.any(Number), {
          existing_transcript_mode: value,
        })
      )
    }
  })

  it('restores the workspace default for an overridden mode', async () => {
    vi.mocked(audioPresentationSettingsApi.get).mockResolvedValue({
      ...settings(),
      existing_transcript_mode: { value: 'reuse', default_value: 'ask', is_default: false },
    })
    vi.mocked(audioPresentationSettingsApi.update).mockResolvedValue({
      ...settings(),
      revision: 5,
    })
    renderEditor()

    fireEvent.click(await screen.findByRole('button', { name: 'Standard wiederherstellen' }))
    await waitFor(() =>
      expect(audioPresentationSettingsApi.update).toHaveBeenCalledWith(4, {
        existing_transcript_mode: null,
      })
    )
  })
})

describe('the section’s own two strings', () => {
  /* The id stays `audio.presentation` and no key moved: only what the reader sees changed. */
  const de = deSettings.processesPage.items.audio_presentation
  const en = enSettings.processesPage.items.audio_presentation

  it('labels the section "Präsentation" in German and "Presentation" in English', () => {
    expect(de.name).toBe('Präsentation')
    expect(en.name).toBe('Presentation')
  })

  it('names all three sources in the description, in both languages', () => {
    for (const source of ['Aufnahme', 'eingefügtem Text', 'vollständig gespeichertem Text']) {
      expect(de.purpose).toContain(source)
    }
    for (const source of ['recording', 'pasted text', 'stored in full']) {
      expect(en.purpose).toContain(source)
    }
  })
})
