/**
 * What keeps an uploaded master template from being used before it is complete.
 *
 * Two rules, one owner (`templateUseGuard` / `masterTemplateProblem` in the api module, a port of
 * Core's `masterTemplateProblem`): a page whose zones nobody confirmed, and a master with no page
 * serving the bullets layout. The first must disable the default-template entry AND say why in a
 * plain sentence — never a silent fallback to a data template, which would render a deck that looks
 * like a template the owner never approved. The second must block the save itself.
 */

import { render as testingRender, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { NextIntlClientProvider, useTranslations } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import deSettings from '@/../messages/de/settings.json'

import { draftOf, templateProblems } from '../PresentationTemplates'
import { MasterProblemNotice } from '../PresentationMasterEditor'
import {
  templateUseGuard,
  type PresentationMaster,
  type PresentationTemplate,
} from '@/lib/api/presentation-templates'

// The DAM client is never reached by these paths, but importing the editor pulls it in.
vi.mock('@/lib/api/assets', () => ({
  assetsAPI: { fetchAssetFile: vi.fn(), uploadDirect: vi.fn() },
}))

function render(ui: ReactNode) {
  return testingRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

const ZONE = { id: 'zone-1', role: 'body' as const, fit_role: 'body' as const, x_in: 1, y_in: 1, w_in: 4, h_in: 1 }

function master(overrides: Partial<PresentationMaster['pages'][number]> = {}): PresentationMaster {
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
        roles: ['bullets'],
        confirmed: true,
        zones: [ZONE],
        ...overrides,
      },
    ],
  }
}

function template(overrides: Partial<PresentationTemplate> = {}): PresentationTemplate {
  return {
    key: 'uploaded',
    version: 1,
    pin: 'uploaded@1',
    origin: 'tenant',
    is_builtin_key: false,
    is_active: true,
    created_at: null,
    created_by_user_id: null,
    deleted_at: null,
    deleted_by: null,
    purge_at: null,
    kind: 'master',
    name: 'Aus Datei',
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
    master: master(),
    ...overrides,
  }
}

/** The select the settings page renders, built from the guard so both read one rule. */
function DefaultSelect({ templates }: { templates: PresentationTemplate[] }) {
  const t = useTranslations('settings.processesPage')
  return (
    <>
      <select aria-label="Standardvorlage">
        {templates.map((entry) => {
          const guard = templateUseGuard(entry)
          return (
            <option
              key={entry.key}
              value={entry.key}
              disabled={guard.disabled}
              title={guard.reasonKey ? t(guard.reasonKey) : undefined}
            >
              {entry.name}
            </option>
          )
        })}
      </select>
      {templates.map((entry) => (
        <MasterProblemNotice key={`${entry.key}-notice`} kind={entry.kind} master={entry.master} t={t} />
      ))}
    </>
  )
}

describe('a master with an unconfirmed page', () => {
  it('disables the default-template entry and names the reason in its title', () => {
    const unconfirmed = template({ key: 'unconfirmed', master: master({ confirmed: false }) })
    render(<DefaultSelect templates={[template({ key: 'usable' }), unconfirmed]} />)

    const options = screen.getAllByRole('option')
    expect(options[0]).not.toBeDisabled()
    expect(options[1]).toBeDisabled()
    expect(options[1]).toHaveAttribute(
      'title',
      'Mindestens eine Seite hat unbestätigte Zonen. Diese Vorlage kann nicht die Standardvorlage sein und keine Präsentation starten.'
    )
  })

  it('shows the plain sentence, and shows nothing once the page is confirmed', () => {
    const sentence =
      'Mindestens eine Seite hat unbestätigte Zonen. Diese Vorlage kann nicht die Standardvorlage sein und keine Präsentation starten.'
    const { unmount } = render(
      <DefaultSelect templates={[template({ master: master({ confirmed: false }) })]} />
    )
    expect(screen.getByRole('alert')).toHaveTextContent(sentence)
    expect(templateUseGuard(template({ master: master({ confirmed: false }) })).disabled).toBe(true)
    unmount()

    render(<DefaultSelect templates={[template()]} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('option')).not.toBeDisabled()
    expect(templateUseGuard(template()).disabled).toBe(false)
  })
})

describe('the bullets-page refusal', () => {
  it('blocks the save: no page serves the bullets layout', () => {
    const noBullets = template({ master: master({ roles: ['title', 'table'] }) })
    expect(templateUseGuard(noBullets).problem).toBe('MASTER_NO_BULLETS_PAGE')
    // `problems.length > 0` is what disables the editor's save button.
    expect(templateProblems(draftOf(noBullets), 'master')).toContain('master')
  })

  it('lets a master with a bullets page through', () => {
    const usable = template()
    expect(templateUseGuard(usable).problem).toBeNull()
    expect(templateProblems(draftOf(usable), 'master')).not.toContain('master')
  })

  it('never applies the master rule to a data template', () => {
    const data = template({ kind: 'data', master: undefined })
    expect(templateUseGuard(data).disabled).toBe(false)
    expect(templateProblems(draftOf(data))).not.toContain('master')
  })
})

describe('a title page that cannot fit its subtitle', () => {
  it('blocks both the default and editor save until the page has a body zone', () => {
    const unusable = template({
      master: {
        ...master(),
        pages: [
          { ...master().pages[0]!, roles: ['title'], zones: [{ ...ZONE, role: 'title' }] },
          {
            ...master().pages[0]!,
            page_index: 1,
            roles: ['bullets'],
          },
        ],
      },
    })
    expect(templateUseGuard(unusable).problem).toBe('MASTER_TITLE_NO_BODY_ZONE')
    expect(templateProblems(draftOf(unusable), 'master')).toContain('master')

    const usable = template({
      master: {
        ...master(),
        pages: [
          { ...master().pages[0]!, roles: ['title'], zones: [ZONE] },
          {
            ...master().pages[0]!,
            page_index: 1,
            roles: ['bullets'],
          },
        ],
      },
    })
    expect(templateUseGuard(usable).problem).toBeNull()
    expect(templateProblems(draftOf(usable), 'master')).not.toContain('master')
  })
})
