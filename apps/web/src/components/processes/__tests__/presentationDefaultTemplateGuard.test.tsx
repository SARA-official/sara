/**
 * The default-template select of the real "Präsentation" editor guards an uploaded master.
 *
 * `presentationMasterGuard.test.tsx` pins the RULE (`templateUseGuard` / `MasterProblemNotice`)
 * against a select it builds itself. That mirror stayed green while the editor's own select had no
 * guard at all — which is why this suite renders `AudioPresentationEditor`, the component the owner
 * actually sees, and reads the disabled state and the sentence out of its real DOM.
 *
 * The rule it must show: an uploaded master whose zones nobody confirmed cannot become the process
 * default, and if it somehow already is one, the page says so in a plain sentence instead of
 * letting a deck render in a template the owner never approved.
 */

import { fireEvent, render as testingRender, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '@/../messages/de/settings.json'

import { AudioPresentationEditor } from '../AudioPresentationSettings'
import { getAiRuntimeProfiles } from '@/lib/api/ai-runtime'
import {
  audioPresentationSettingsApi,
  type AudioPresentationSettings,
} from '@/lib/api/audio-presentation-settings'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import {
  presentationTemplatesApi,
  type PresentationMaster,
  type PresentationTemplate,
} from '@/lib/api/presentation-templates'

vi.mock('@/lib/api/audio-presentation-settings', () => ({
  AudioPresentationSettingsApiError: class AudioPresentationSettingsApiError extends Error {
    status = 0
  },
  audioPresentationSettingsApi: { get: vi.fn(), update: vi.fn() },
  isAudioPresentationRevisionConflict: () => false,
}))
vi.mock('@/lib/api/presentation-templates', async (importActual) => ({
  // The real module, with only the api faked: the editor reads `templateUseGuard` from it and
  // `MasterProblemNotice` reads `masterTemplateProblem`, so a one-export mock would leave the rule
  // this suite is about undefined.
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
// The templates list below the select is another subject; this one renders the select itself.
vi.mock('../PresentationTemplates', () => ({ PresentationTemplatesSection: () => null }))

/** The German sentences of the two problems, read from the real catalogue, never retyped. */
const UNCONFIRMED =
  deSettings.processesPage.audioPresentation.templates.master.problem.MASTER_UNCONFIRMED_PAGES
const NO_BULLETS =
  deSettings.processesPage.audioPresentation.templates.master.problem.MASTER_NO_BULLETS_PAGE

const ZONE = {
  id: 'p1-z1',
  role: 'body' as const,
  fit_role: 'body' as const,
  x_in: 0.8,
  y_in: 1.6,
  w_in: 11.7,
  h_in: 4.4,
}

function master(
  confirmed: boolean,
  roles: ['bullets'] | ['title'] = ['bullets']
): PresentationMaster {
  return {
    pdf_asset_id: '11111111-1111-4111-8111-111111111111',
    pptx_asset_id: null,
    slide_size: { w_in: 13.333, h_in: 7.5 },
    raster_dpi: 150,
    theme: null,
    pages: [
      {
        page_index: 0,
        page_asset_id: '22222222-2222-4222-8222-222222222222',
        roles,
        confirmed,
        zones: [ZONE],
      },
    ],
  }
}

function template(overrides: Partial<PresentationTemplate> = {}): PresentationTemplate {
  return {
    key: 'acme-master',
    version: 1,
    pin: 'acme-master@1',
    origin: 'tenant',
    is_builtin_key: false,
    is_active: true,
    created_at: null,
    created_by_user_id: null,
    deleted_at: null,
    deleted_by: null,
    purge_at: null,
    kind: 'master',
    name: 'ACME aus Datei',
    description: '',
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
      title: { use: 'allow', hint: '' },
      bullets: { use: 'prefer', hint: '' },
      figure: { use: 'allow', hint: '' },
      split: { use: 'allow', hint: '' },
      table: { use: 'allow', hint: '' },
      metrics: { use: 'avoid', hint: '' },
    },
    outline_instruction: 'Gliedere den Vortrag.',
    master: master(false),
    ...overrides,
  }
}

/** A data template: no master block, so the guard has nothing to refuse. */
function dataTemplate(key: string, name: string): PresentationTemplate {
  const { master: _master, ...record } = template({ key, name, kind: 'data' })
  return record as PresentationTemplate
}

function settings(defaultKey: string): AudioPresentationSettings {
  return {
    revision: 4,
    existing_transcript_mode: { value: 'ask', default_value: 'ask', is_default: true },
    max_audio_upload_mb: { value: 300, default_value: 300, is_default: true, technical_max: 5120 },
    default_template: { value: defaultKey, default_value: 'minutes', is_default: false },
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

const UNUSABLE = template({ key: 'unusable', name: 'Unbestätigt', master: master(false) })
const NO_BULLETS_PAGE = template({
  key: 'no-bullets',
  name: 'Ohne Aufzählung',
  master: master(true, ['title']),
})
const USABLE = template({ key: 'usable', name: 'Bestätigt', master: master(true) })
const DATA = dataTemplate('minutes', 'Besprechungsprotokoll')

async function renderEditor(
  defaultKey: string,
  templates: PresentationTemplate[] = [UNUSABLE, NO_BULLETS_PAGE, USABLE, DATA]
) {
  vi.mocked(audioPresentationSettingsApi.get).mockResolvedValue(settings(defaultKey))
  vi.mocked(presentationTemplatesApi.list).mockResolvedValue({ templates })
  testingRender(<AudioPresentationEditor />, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
  // The select renders only once the settings and the template list have both arrived.
  return screen.findByLabelText('Standardvorlage')
}

// jsdom has no layout: the select scrolls its chosen entry into view when it opens.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
})

/** Opens the editor's real select; its entries exist only while it is open. */
async function openEditor(defaultKey: string) {
  const select = await renderEditor(defaultKey)
  await waitFor(() => expect(select).toBeEnabled())
  fireEvent.keyDown(select, { key: 'ArrowDown' })
  await screen.findByRole('listbox')
}

/** One entry of the open select, by the template name it starts with. */
function option(name: string): HTMLElement {
  return screen.getByRole('option', { name: (label) => label.startsWith(name) })
}

describe('the default-template select of the presentation editor', () => {
  beforeEach(() => {
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [] })
    vi.mocked(getCurrentTenant).mockResolvedValue(null)
  })

  it('disables an unconfirmed master and says why in the entry', async () => {
    await openEditor('minutes')

    const entry = option('Unbestätigt')
    expect(entry).toHaveAttribute('aria-disabled', 'true')
    expect(entry).toHaveTextContent(UNCONFIRMED)
  })

  it('disables a master with no bullets page, for its own reason', async () => {
    await openEditor('minutes')

    const entry = option('Ohne Aufzählung')
    expect(entry).toHaveAttribute('aria-disabled', 'true')
    expect(entry).toHaveTextContent(NO_BULLETS)
  })

  it('leaves a confirmed master and a data template selectable, with no reason', async () => {
    await openEditor('minutes')

    for (const name of ['Bestätigt', 'Besprechungsprotokoll']) {
      const entry = option(name)
      expect(entry).not.toHaveAttribute('aria-disabled', 'true')
      expect(entry.textContent).toBe(name)
    }
  })

  it('names the reason when the stored default is itself an unusable master', async () => {
    await renderEditor('unusable')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(UNCONFIRMED)
    expect(alert).toHaveAttribute('data-master-problem', 'MASTER_UNCONFIRMED_PAGES')
    // The sentence belongs to the default-template row, not to some other block of the card.
    expect(alert.closest('[data-audio-presentation="template"]')).not.toBeNull()
  })

  it('says nothing when the stored default is a usable template', async () => {
    await renderEditor('usable')

    expect(await screen.findByLabelText('Standardvorlage')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
