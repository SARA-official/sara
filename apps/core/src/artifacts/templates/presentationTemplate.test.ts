import { describe, expect, it } from 'vitest'
import { PRESENTATION_SLIDE_LAYOUTS, PRESENTATION_THEME } from '../render/presentationSpec'
import {
  ArtifactTemplateError,
  applyPresentationTemplatePatch,
  builtinPresentationTemplate,
  findBuiltinPresentationTemplate,
  formatPresentationTemplatePin,
  listBuiltinPresentationTemplates,
  parsePresentationTemplatePin,
  parsePresentationTemplateRecord,
  presentationFontStack,
  presentationThemeFromTemplate,
} from './presentationTemplate'

function failure(run: () => unknown): ArtifactTemplateError {
  try {
    run()
  } catch (error) {
    if (error instanceof ArtifactTemplateError) return error
    throw error
  }
  throw new Error('expected an ArtifactTemplateError')
}

describe('built-in presentation templates', () => {
  it('defines business, minutes and pitch, each with hints for all six layouts', () => {
    const builtins = listBuiltinPresentationTemplates()
    expect(builtins.map((template) => template.key)).toEqual(['business', 'minutes', 'pitch'])
    for (const template of builtins) {
      expect(template.version).toBe(1)
      expect(Object.keys(template.record.layout_hints)).toEqual([...PRESENTATION_SLIDE_LAYOUTS])
      expect(template.record.outline_instruction.length).toBeGreaterThan(0)
    }
  })

  /* The owner test of 2026-10-09 found four quality gaps in real decks: two topics merged on one
     slide, numbers as bullet walls, a generic "<topic> – Präsentation" title, and an appendix bullet
     left in the recording's language. These sentences in the built-in instructions are what answers
     them; a later edit must not drop them silently. */
  it('instructs every built-in template against the four quality gaps the owner test found', () => {
    for (const template of listBuiltinPresentationTemplates()) {
      const instruction = template.record.outline_instruction
      expect(instruction).toContain('Ein Gedanke je Folie')
      expect(instruction).toContain('metrics oder table statt bullets')
      expect(instruction).toContain('– Präsentation“ und nie ein Dateiname')
      expect(instruction).toContain('in derselben Sprache auf der Anhangsfolie genannt')
      expect(instruction).toContain('Kennzahlen tragen als Beschriftung einen kurzen Satz')
      expect(instruction).toContain('je 60 bis 75 Sekunden Aufnahme')
      // G5 (2026-10-09): a misheard name must never be "corrected" into the deck.
      expect(instruction).toContain(
        'Namen von Menschen und Organisationen werden genau wie im Transkript geschrieben'
      )
      expect(instruction).toContain('(laut Aufnahme)')
    }
  })

  it('business resolves to exactly the theme every existing deck renders with', () => {
    const business = builtinPresentationTemplate('business')
    expect(presentationThemeFromTemplate(business.record, business, null)).toEqual(
      PRESENTATION_THEME
    )
    expect(business.record.colours).toEqual(PRESENTATION_THEME.palette)
  })

  it('keeps the theme values of every built-in version 1 that stored pins re-render with', () => {
    // The texts of the built-ins were made German in place (2026-10-09). That is only sound
    // while the values a pinned deck is RENDERED with stay exactly these.
    const themeValues = (key: string) => {
      const { record } = builtinPresentationTemplate(key)
      return {
        colours: record.colours,
        heading_font: record.heading_font,
        body_font: record.body_font,
        slide_size: record.slide_size,
        logo_asset_id: record.logo_asset_id,
        footer_text: record.footer_text,
      }
    }
    expect(themeValues('minutes')).toEqual({
      colours: {
        background: '#FFFFFF',
        title: '#1F2933',
        body: '#3E4C59',
        accent: '#2F6F4F',
        muted: '#7B8794',
        figureFrameBorder: '#CBD2D9',
      },
      heading_font: 'Segoe UI',
      body_font: 'Segoe UI',
      slide_size: '16:9',
      logo_asset_id: null,
      footer_text: null,
    })
    expect(themeValues('pitch')).toEqual({
      colours: {
        background: '#FFFFFF',
        title: '#14213D',
        body: '#2B2D42',
        accent: '#E85D04',
        muted: '#6C757D',
        figureFrameBorder: '#DEE2E6',
      },
      heading_font: 'Segoe UI',
      body_font: 'Segoe UI',
      slide_size: '16:9',
      logo_asset_id: null,
      footer_text: null,
    })
  })

  it('names the built-ins in German, as the Prozesse page shows them', () => {
    expect(listBuiltinPresentationTemplates().map((template) => template.record.name)).toEqual([
      'Business',
      'Besprechungsprotokoll',
      'Vertriebspräsentation',
    ])
  })

  it('finds a built-in by exact version and answers null for an unknown one', () => {
    expect(findBuiltinPresentationTemplate('pitch', 1)?.key).toBe('pitch')
    expect(findBuiltinPresentationTemplate('pitch', 2)).toBeNull()
    expect(findBuiltinPresentationTemplate('unknown')).toBeNull()
  })
})

describe('presentation template record', () => {
  const business = () => builtinPresentationTemplate('business').record

  /* The 2026-10-09 stage-2 lift: a kind 'master' record became storable, but only through the
     intake flow, because what MAKES it a master is the `master` block `masterIntake` produces from
     the uploaded files. The refusal for a record without one stays — with the code the editor
     switches on and the German sentence the page shows verbatim (`PresentationTemplates.tsx`
     renders `error.message`, it does not translate the code). */
  const masterBlock = () => ({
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
        // Intake always answers unconfirmed pages; confirming them is the editor's job.
        confirmed: false,
        zones: [
          {
            id: 'p1-z1',
            role: 'body',
            fit_role: 'body',
            x_in: 0.8,
            y_in: 1.6,
            w_in: 11.7,
            h_in: 4.4,
          },
        ],
      },
    ],
  })

  it("rejects kind 'master' without its block and names the one thing that is missing", () => {
    const error = failure(() => parsePresentationTemplateRecord({ ...business(), kind: 'master' }))
    expect(error.code).toBe('TEMPLATE_KIND_NOT_SUPPORTED')
    expect(error.message).toContain('Master-Block')
    expect(error.message).toContain('nicht verfügbar')
    expect((error.details?.issues as Array<{ path: string }>).map((issue) => issue.path)).toEqual([
      'master',
    ])
  })

  it("stores kind 'master' with a well-formed block, unconfirmed pages included", () => {
    const parsed = parsePresentationTemplateRecord({
      ...business(),
      kind: 'master',
      master: masterBlock(),
    })
    expect(parsed.kind).toBe('master')
    expect(parsed.master?.pages).toHaveLength(1)
    expect(parsed.master?.pages[0].confirmed).toBe(false)
  })

  it('names the failing field of a malformed block instead of the block-level refusal', () => {
    const error = failure(() =>
      parsePresentationTemplateRecord({
        ...business(),
        kind: 'master',
        master: { ...masterBlock(), raster_dpi: 12 },
      })
    )
    expect(error.code).toBe('TEMPLATE_INVALID')
    expect((error.details?.issues as Array<{ path: string }>).map((issue) => issue.path)).toEqual([
      'master.raster_dpi',
    ])
  })

  it('keeps refusing a master with no bullets page and a data record that carries a block', () => {
    const noBullets = failure(() =>
      parsePresentationTemplateRecord({
        ...business(),
        kind: 'master',
        master: {
          ...masterBlock(),
          pages: [{ ...masterBlock().pages[0], roles: ['title'] }],
        },
      })
    )
    expect(noBullets.code).toBe('TEMPLATE_INVALID')
    expect(
      failure(() => parsePresentationTemplateRecord({ ...business(), master: masterBlock() })).code
    ).toBe('TEMPLATE_INVALID')
  })

  it('names the failing field for a bad colour, font, footer and unknown key', () => {
    const error = failure(() =>
      parsePresentationTemplateRecord({
        ...business(),
        colours: { ...business().colours, accent: 'red' },
        heading_font: 'Arial; } body { display: none',
        footer_text: 'x'.repeat(101),
        extra: true,
      })
    )
    expect(error.code).toBe('TEMPLATE_INVALID')
    const paths = (error.details?.issues as Array<{ path: string }>).map((issue) => issue.path)
    expect(paths).toEqual(expect.arrayContaining(['colours.accent', 'heading_font', 'footer_text']))
    expect(paths).toHaveLength(4)
  })

  it('normalises colours to upper case and keeps the record otherwise as given', () => {
    const parsed = parsePresentationTemplateRecord({
      ...business(),
      colours: { ...business().colours, accent: '#ab12cd' },
    })
    expect(parsed.colours.accent).toBe('#AB12CD')
  })

  it('merges a patch per colour and per layout hint and validates the whole record', () => {
    const patched = applyPresentationTemplatePatch(business(), {
      name: 'ACME',
      colours: { accent: '#FF0000' },
      layout_hints: { table: { use: 'avoid' } },
      footer_text: 'ACME GmbH · vertraulich',
    })
    expect(patched.name).toBe('ACME')
    expect(patched.colours).toEqual({ ...business().colours, accent: '#FF0000' })
    expect(patched.layout_hints.table).toEqual({
      use: 'avoid',
      hint: business().layout_hints.table.hint,
    })
    expect(patched.layout_hints.bullets).toEqual(business().layout_hints.bullets)
    expect(patched.footer_text).toBe('ACME GmbH · vertraulich')
    expect(
      failure(() => applyPresentationTemplatePatch(business(), { slide_size: '21:9' })).code
    ).toBe('TEMPLATE_INVALID')
    expect(
      failure(() =>
        applyPresentationTemplatePatch(business(), { layout_hints: { poster: { use: 'allow' } } })
      ).code
    ).toBe('TEMPLATE_INVALID')
  })
})

describe('template → theme', () => {
  it('carries colours, both fonts, slide size, logo and footer into the one theme', () => {
    const record = applyPresentationTemplatePatch(builtinPresentationTemplate('business').record, {
      colours: { title: '#112233', accent: '#445566' },
      heading_font: 'Georgia',
      body_font: 'Open Sans',
      slide_size: '4:3',
      footer_text: 'Footer',
    })
    const logo = { mime: 'image/png', base64: 'AAAA', widthPx: 200, heightPx: 50 }
    const theme = presentationThemeFromTemplate(record, { key: 'acme', version: 4 }, logo)
    expect(theme.template).toBe('acme')
    expect(theme.templateVersion).toBe(4)
    expect(theme.aspectRatio).toBe('4:3')
    expect(theme.geometry).toEqual({ ...PRESENTATION_THEME.geometry, widthPt: 720 })
    expect(theme.palette.title).toBe('#112233')
    expect(theme.palette.accent).toBe('#445566')
    expect(theme.typography.pptxHeadingFontFace).toBe('Georgia')
    expect(theme.typography.pptxFontFace).toBe('Open Sans')
    expect(theme.typography.headingFontStack).toBe(
      'Georgia, "Segoe UI", "Liberation Sans", Inter, Roboto, "Helvetica Neue", Arial, sans-serif'
    )
    expect(theme.typography.fontStack).toBe(
      '"Open Sans", "Segoe UI", "Liberation Sans", Inter, Roboto, "Helvetica Neue", Arial, sans-serif'
    )
    expect(theme.logo).toEqual(logo)
    expect(theme.footerText).toBe('Footer')
  })

  it('keeps the historic font stack for Segoe UI', () => {
    expect(presentationFontStack('Segoe UI')).toBe(PRESENTATION_THEME.typography.fontStack)
  })
})

describe('template pin', () => {
  it('formats and parses <key>@<version> and rejects anything else', () => {
    expect(formatPresentationTemplatePin({ key: 'minutes', version: 3 })).toBe('minutes@3')
    expect(parsePresentationTemplatePin('minutes@3')).toEqual({ key: 'minutes', version: 3 })
    for (const value of [null, undefined, '', 'minutes', 'minutes@0', 'Minutes@1', 'a@1@2']) {
      expect(parsePresentationTemplatePin(value)).toBeNull()
    }
  })
})
