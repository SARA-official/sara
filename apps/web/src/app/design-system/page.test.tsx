import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  fireEvent,
  render as testingLibraryRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { vi } from 'vitest'

import * as designSystem from '@/design-system'

import DesignSystemPage from './page'
import { getLayoutPreviewCopy, LAYOUT_PREVIEW_NAMES } from './layout-preview-copy'
import { getNavigationPreviewCopy, NAVIGATION_PREVIEW_NAMES } from './navigation-preview-copy'
import {
  PREVIEW_COPY,
  PREVIEW_LONG_COPY,
  PREVIEW_LONG_LABEL_PATHS,
  PREVIEW_LONG_PROSE_PATHS,
  PREVIEW_PRIMITIVE_FAMILIES,
} from './preview-copy'
import { PreviewErrorBoundary } from './preview-error-boundary'

const previewCss = readFileSync(
  path.resolve(process.cwd(), 'src/app/design-system/design-system-preview.module.css'),
  'utf8'
)
const enNavigation = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'messages/en/navigation.json'), 'utf8')
)

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: ResizeObserverMock,
})

Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  value: function scrollTo(this: HTMLElement, options: ScrollToOptions | number, y?: number) {
    this.scrollLeft = typeof options === 'number' ? options : (options.left ?? 0)
    if (typeof options === 'number' && y !== undefined) this.scrollTop = y
    this.dispatchEvent(new Event('scroll'))
  },
})

function render(ui: ReactElement) {
  return testingLibraryRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider
        locale="en"
        messages={{ navigation: enNavigation }}
        timeZone="Europe/Vienna"
      >
        {children}
      </NextIntlClientProvider>
    ),
  })
}

describe('/design-system preview route', () => {
  it('keeps focus, theme detail, and navigation structural containment contracts', () => {
    const focusFallback = previewCss.match(
      /:where\(\.preview\)\s+:where\(button, input, textarea, select, \[role='button'\], \[role='tab'\], \[tabindex\]\):focus-visible\s*\{([^}]*)\}/u
    )
    expect(focusFallback?.[1]).toContain(
      'outline: var(--sara-border-width-focus) solid hsl(var(--sara-color-border-focus));'
    )
    expect(focusFallback?.[1]).not.toContain('!important')
    expect(previewCss).toMatch(
      /\.choice small \{[^}]*color: hsl\(var\(--sara-color-text-secondary\)\);/u
    )
    expect(previewCss).toMatch(
      /\.choice:has\(input:disabled\) small \{\s*color: hsl\(var\(--sara-color-text-muted\)\);\s*\}/u
    )
    expect(previewCss).toMatch(
      /\.layoutSection\[data-navigation-section\]\s*{[^}]*inset-inline-start:\s*min\(0px, calc\(\(100% - min\(390px, 100vw\)\) \/ 2\)\);[^}]*inline-size:\s*max\(100%, min\(390px, 100vw\)\);[^}]*padding:\s*calc\(var\(--sara-space-4\) \+ var\(--sara-border-width-default\)\);[^}]*border:\s*0;[^}]*box-shadow:\s*inset 0 0 0 var\(--sara-border-width-default\)/s
    )
    expect(previewCss).toMatch(
      /\.layoutSection\[data-navigation-section\] \.layoutCanvas\s*{[^}]*inset-inline-start:\s*min\(0px, calc\(\(100% - min\(390px, 100vw\)\) \/ 2\)\);[^}]*inline-size:\s*max\(100%, min\(390px, 100vw\)\);[^}]*overflow:\s*visible;/s
    )
    expect(previewCss).toMatch(
      /\.layoutSection\s*{[^}]*padding:\s*var\(--sara-space-4\);[^}]*border:\s*var\(--sara-border-width-default\) solid/s
    )
    expect(previewCss).not.toMatch(/@media[^}]*data-navigation-section/s)
  })

  it('renders the complete synthetic token and primitive inventory', async () => {
    const { container } = render(<DesignSystemPage />)

    expect(screen.getByRole('heading', { level: 1, name: 'SARA design system' })).toBeVisible()
    expect(screen.getByText(/No customer data or network request/u)).toBeVisible()
    const familyNames = Array.from(container.querySelectorAll('[data-preview-section]')).map(
      (section) => section.getAttribute('data-preview-section')
    )
    expect(familyNames).toEqual([
      'SaraIcon',
      'Button',
      'Input',
      'Textarea',
      'Label',
      'Field',
      'Checkbox',
      'RadioGroup',
      'Switch',
      'Dialog',
      'AlertDialog',
      'Sheet',
      'Popover',
      'Tooltip',
      'DropdownMenu',
      'Toast',
      'Badge',
      'Card',
      'Table',
      'EmptyState',
      'Skeleton',
      'Progress',
      'SaraLogo',
      'Avatar',
      'Separator',
      'Tabs',
      'Select',
      'Combobox',
      'Command',
      'Accordion',
      'ScrollArea',
    ])
    expect(screen.getByRole('heading', { name: 'Semantic colors' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Typography' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Spacing' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Radii' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Elevation' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Motion' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Z-index' })).toBeVisible()
    expect(
      Array.from(container.querySelectorAll('[data-layout-section]')).map((section) =>
        section.getAttribute('data-layout-section')
      )
    ).toEqual(LAYOUT_PREVIEW_NAMES)
    expect(
      Array.from(container.querySelectorAll('[data-navigation-section]')).map((section) =>
        section.getAttribute('data-navigation-section')
      )
    ).toEqual(NAVIGATION_PREVIEW_NAMES)
    expect(container.querySelectorAll('[data-preview-section]')).toHaveLength(30)
    expect(container.querySelectorAll('[aria-labelledby^="tokens-"]')).toHaveLength(7)
    expect(container.querySelectorAll('[data-navigation-section]')).toHaveLength(4)
    expect(
      Array.from(container.querySelectorAll<HTMLElement>('[data-navigation-preview-viewport]')).map(
        (viewport) => viewport.dataset.navigationPreviewViewport
      )
    ).toEqual(NAVIGATION_PREVIEW_NAMES)
    expect(previewCss).toMatch(
      /\.navigationPreviewViewport\s*{[^}]*inset-inline-start:\s*min\(0px, calc\(\(100% - min\(390px, 100vw\)\) \/ 2\)\);[^}]*inline-size:\s*max\(100%, min\(390px, 100vw\)\);[^}]*min-inline-size:\s*0;/s
    )
    expect(previewCss).not.toMatch(/transform:\s*scale\(/)
    expect(container.querySelectorAll('[data-layout-section]')).toHaveLength(5)
    expect(
      container.querySelector('[data-layout-section="CanvasLayout"]')?.nextElementSibling
    ).toBeNull()
    const navigationCatalogues = container.querySelectorAll(
      '[aria-labelledby="navigation-catalogue-title"]'
    )
    const labelledLayoutCatalogues = container.querySelectorAll(
      '[aria-labelledby="layout-catalogue-title"]'
    )
    expect(navigationCatalogues).toHaveLength(1)
    expect(navigationCatalogues[0]?.tagName).toBe('SECTION')
    expect(labelledLayoutCatalogues).toHaveLength(1)
    expect(labelledLayoutCatalogues[0]?.tagName).toBe('SECTION')
    expect(navigationCatalogues[0]?.nextElementSibling).toBe(labelledLayoutCatalogues[0])
    for (const gallery of container.querySelectorAll('[aria-labelledby^="tokens-"]')) {
      const headingId = gallery.getAttribute('aria-labelledby')
      expect(headingId).toMatch(/^tokens-[a-z-]+$/u)
      expect(headingId).not.toMatch(/\s/u)
      expect(container.querySelector(`#${headingId}`)).toBeVisible()
    }
    expect(screen.getAllByText(/UI-002: Select is only for deterministic sets/u)).not.toHaveLength(
      0
    )
    expect(
      Array.from(container.querySelectorAll('[data-preview-select-size]')).map((element) =>
        element.getAttribute('data-preview-select-size')
      )
    ).toEqual(['xs', 'sm', 'md', 'lg'])
    expect(
      Array.from(container.querySelectorAll('[data-preview-select-state]')).map((element) =>
        element.getAttribute('data-preview-select-state')
      )
    ).toEqual(['default', 'invalid', 'disabled', 'loading'])
    expect(
      Array.from(container.querySelectorAll('[data-preview-combobox-state]')).map((element) =>
        element.getAttribute('data-preview-combobox-state')
      )
    ).toEqual([
      'success-single',
      'success-multiple',
      'external-loading',
      'empty',
      'error',
      'disabled',
      'invalid',
    ])
    expect(screen.getByText(PREVIEW_COPY.en.comboboxStateLabels.loading)).toBeVisible()
    expect(screen.getByText(PREVIEW_COPY.en.comboboxStateLabels.empty)).toBeVisible()
    expect(screen.getByText(PREVIEW_COPY.en.comboboxStateLabels.error)).toBeVisible()
    expect(
      container.querySelector('[data-preview-section="Toast"] .sara-toast-root[data-variant="success"]')
    ).toBeVisible()
    expect(screen.getByTestId('preview-combobox-loading')).toHaveAttribute(
      'data-load-state',
      'loading'
    )
    await waitFor(() => {
      expect(screen.getByTestId('preview-combobox-empty')).toHaveAttribute(
        'data-load-state',
        'empty'
      )
      expect(screen.getByTestId('preview-combobox-error')).toHaveAttribute(
        'data-load-state',
        'error'
      )
    })
    await waitFor(() => {
      expect(screen.queryByText('Loading synthetic contacts')).not.toBeInTheDocument()
    })

    const navigationCopy = getNavigationPreviewCopy('en', false).globalNavigation
    const fullVariant = container.querySelector<HTMLElement>(
      '[data-navigation-preview-variant="full"]'
    )
    expect(fullVariant).toBeVisible()
    expect(container.querySelectorAll('[data-navigation-preview-variant]')).toHaveLength(1)
    expect(
      within(fullVariant as HTMLElement)
        .getAllByRole('link')
        .slice(0, 5)
    ).toHaveLength(5)
    const subsetAction = container.querySelector<HTMLButtonElement>(
      '[data-navigation-action="show-subset-navigation-variant"]'
    )
    expect(subsetAction).toBeVisible()
    expect(subsetAction).toHaveAccessibleName(navigationCopy.subsetVariantLabel)
    expect(subsetAction).toHaveAttribute('aria-pressed', 'false')
    expect(subsetAction).toHaveAttribute('data-state', 'idle')
    fireEvent.click(subsetAction as HTMLButtonElement)
    const subsetVariant = container.querySelector<HTMLElement>(
      '[data-navigation-preview-variant="subset"]'
    )
    expect(subsetVariant).toBeVisible()
    expect(container.querySelectorAll('[data-navigation-preview-variant]')).toHaveLength(1)
    expect(subsetAction).toHaveAttribute('data-navigation-action', 'show-full-navigation-variant')
    expect(subsetAction).toHaveAttribute('aria-pressed', 'true')
    expect(subsetAction).toHaveAttribute('data-state', 'idle')
    expect(subsetAction).toHaveAccessibleName(navigationCopy.subsetVariantLabel)
    const subsetNavigation = within(subsetVariant as HTMLElement).getByRole('navigation', {
      name: navigationCopy.subsetNavigationLabel,
    })
    expect(
      within(subsetNavigation)
        .getAllByRole('link')
        .slice(0, 3)
        .map((link) => link.getAttribute('data-area'))
    ).toEqual(['today', 'work', 'knowledge'])
  })

  it('renders translated authored layout copy without changing the primitive or token inventories', async () => {
    const { container } = render(<DesignSystemPage />)
    const normalGerman = getLayoutPreviewCopy('de', false)
    const longGerman = getLayoutPreviewCopy('de', true)
    const normalGermanNavigation = getNavigationPreviewCopy('de', false)
    const longGermanNavigation = getNavigationPreviewCopy('de', true)

    const localeGroup = screen.getByRole('group', { name: PREVIEW_COPY.en.locale })
    fireEvent.click(
      within(localeGroup).getByRole('radio', { name: PREVIEW_COPY.en.languageGerman })
    )
    expect(screen.getByRole('heading', { name: normalGerman.catalogueTitle })).toBeVisible()
    expect(
      screen.getByRole('heading', { name: normalGermanNavigation.catalogueTitle })
    ).toBeVisible()
    expect(
      screen.getByRole('region', { name: normalGerman.document.scrollRegionLabel })
    ).toBeVisible()

    const longTextGroup = screen.getByRole('group', { name: PREVIEW_COPY.de.longText })
    fireEvent.click(within(longTextGroup).getByRole('radio', { name: PREVIEW_COPY.de.on }))
    expect(screen.getByRole('heading', { name: longGerman.catalogueTitle })).toBeVisible()
    expect(screen.getByRole('heading', { name: longGermanNavigation.catalogueTitle })).toBeVisible()
    expect(screen.getByText(longGerman.appFrame.contentCopy)).toBeVisible()
    expect(screen.getByRole('button', { name: longGerman.split.openSecondaryLabel })).toBeVisible()

    expect(container.querySelectorAll('[data-layout-section]')).toHaveLength(5)
    expect(container.querySelectorAll('[data-navigation-section]')).toHaveLength(4)
    expect(container.querySelectorAll('[data-preview-section]')).toHaveLength(30)
    expect(container.querySelectorAll('[aria-labelledby^="tokens-"]')).toHaveLength(7)
  })

  it('keeps navigation copy symmetric and expands only synthetic fixture content', () => {
    const shape = (value: unknown, prefix = ''): string[] => {
      if (value === null || typeof value !== 'object') return [prefix]
      if (Array.isArray(value)) {
        return value.flatMap((child, index) => shape(child, `${prefix}[${index}]`))
      }
      return Object.entries(value).flatMap(([key, child]) =>
        shape(child, prefix ? `${prefix}.${key}` : key)
      )
    }
    const strings = (value: unknown, prefix = ''): Map<string, string> => {
      const entries = new Map<string, string>()
      if (typeof value === 'string') {
        entries.set(prefix, value)
        return entries
      }
      if (!value || typeof value !== 'object') return entries
      for (const [key, child] of Object.entries(value)) {
        const childPrefix = prefix ? `${prefix}.${key}` : key
        for (const [path, text] of strings(child, childPrefix)) entries.set(path, text)
      }
      return entries
    }
    const enNormal = getNavigationPreviewCopy('en', false)
    const enLong = getNavigationPreviewCopy('en', true)
    const deNormal = getNavigationPreviewCopy('de', false)
    const deLong = getNavigationPreviewCopy('de', true)

    expect(shape(enNormal)).toEqual(shape(deNormal))
    expect(shape(enLong)).toEqual(shape(deLong))
    expect(shape(enNormal)).toEqual(shape(enLong))

    expect(enLong.globalNavigation.copy).toEqual(enNormal.globalNavigation.copy)
    expect(deLong.globalNavigation.copy).toEqual(deNormal.globalNavigation.copy)
    expect(enLong.topHeader.copy).toEqual(enNormal.topHeader.copy)
    expect(deLong.topHeader.copy).toEqual(deNormal.topHeader.copy)
    expect(enLong.mobileNavigation.barCopy).toEqual(enNormal.mobileNavigation.barCopy)
    expect(enLong.mobileNavigation.navigationCopy).toEqual(enNormal.mobileNavigation.navigationCopy)
    expect(deLong.mobileNavigation.barCopy).toEqual(deNormal.mobileNavigation.barCopy)
    expect(deLong.mobileNavigation.navigationCopy).toEqual(deNormal.mobileNavigation.navigationCopy)
    expect(enLong.mobileNavigation.title).toBe(enNormal.mobileNavigation.title)
    expect(deLong.mobileNavigation.title).toBe(deNormal.mobileNavigation.title)
    expect(enLong.drawerExample.title).toBe(enNormal.drawerExample.title)
    expect(deLong.drawerExample.title).toBe(deNormal.drawerExample.title)

    expect(enLong.globalNavigation.workspaceName).not.toBe(enNormal.globalNavigation.workspaceName)
    expect(deLong.globalNavigation.workspaceName).not.toBe(deNormal.globalNavigation.workspaceName)
    expect(enLong.topHeader.documentTitle).not.toBe(enNormal.topHeader.documentTitle)
    expect(deLong.topHeader.documentTitle).not.toBe(deNormal.topHeader.documentTitle)
    expect(enNormal.globalNavigation.copy.areas).toEqual({
      ask: 'Chat',
      knowledge: 'Knowledge',
      relations: 'Relations',
      today: 'Today',
      work: 'Work',
    })
    expect(deNormal.globalNavigation.copy.areas).toEqual({
      ask: 'Chat',
      knowledge: 'Wissen',
      relations: 'Kontakte',
      today: 'Heute',
      work: 'Arbeit',
    })

    const englishAcceptance = strings(enNormal)
    const englishLong = strings(enLong)
    const germanLong = strings(deLong)
    const expansionPaths = [...englishLong].filter(
      ([path, text]) => text !== englishAcceptance.get(path)
    )
    const expansionViolations = expansionPaths.flatMap(([path]) => {
      const englishText = englishAcceptance.get(path)!
      const germanText = germanLong.get(path)!
      const ratio = germanText.length / englishText.length
      return ratio < 1.35 ? [`${path}=${ratio.toFixed(2)}`] : []
    })

    expect(expansionPaths.length).toBeGreaterThan(0)
    expect(expansionViolations, 'German navigation long-copy ratios against English').toEqual([])
  })

  it('keeps MobileDrawer closed by default and exposes deterministic coordination actions', async () => {
    const { container } = render(<DesignSystemPage />)
    const copy = getNavigationPreviewCopy('en', false).drawerExample
    const openTrigger = container.querySelector<HTMLButtonElement>(
      '[data-navigation-action="open-mobile-drawer"]'
    )
    const routeFocusTarget = container.querySelector<HTMLButtonElement>(
      '[data-navigation-action="route-focus-target"]'
    )

    expect(openTrigger).toBeVisible()
    expect(routeFocusTarget).toBeVisible()
    expect(openTrigger).toHaveAttribute('data-state', 'idle')
    expect(routeFocusTarget).toHaveAttribute('data-state', 'idle')
    expect(screen.queryByRole('dialog', { name: copy.title })).toBeNull()
    expect(container.querySelector('[data-navigation-action="route-change"]')).toBeNull()
    expect(container.querySelector('[data-navigation-action="open-second-drawer"]')).toBeNull()
    expect(container.querySelector('[data-navigation-action="drawer-input"]')).toBeNull()

    openTrigger?.focus()
    fireEvent.click(openTrigger as HTMLButtonElement)
    const primarySheet = await screen.findByRole('dialog', { name: copy.title })
    expect(within(primarySheet).getByRole('textbox', { name: copy.inputLabel })).toHaveAttribute(
      'data-navigation-action',
      'drawer-input'
    )
    const routeChange = within(primarySheet).getByRole('button', {
      name: copy.routeChangeLabel,
    })
    expect(routeChange).toHaveAttribute('data-navigation-action', 'route-change')
    expect(routeChange).toHaveAttribute('data-state', 'idle')
    fireEvent.click(routeChange)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: copy.title })).toBeNull())
    await waitFor(() => expect(routeFocusTarget).toHaveFocus())

    fireEvent.click(openTrigger as HTMLButtonElement)
    const reopenedPrimary = await screen.findByRole('dialog', { name: copy.title })
    const secondTrigger = within(reopenedPrimary).getByRole('button', {
      name: copy.openSecondLabel,
    })
    expect(secondTrigger).toHaveAttribute('data-navigation-action', 'open-second-drawer')
    expect(secondTrigger).toHaveAttribute('data-state', 'idle')
    fireEvent.click(secondTrigger)
    const secondarySheet = await screen.findByRole('dialog', { name: copy.secondTitle })
    expect(secondarySheet).toBeVisible()
    expect(
      within(secondarySheet).getByRole('button', { name: copy.secondItemLabel })
    ).toHaveAttribute('data-state', 'idle')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: copy.title })).toBeNull())
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  it('keeps the mobile catalogue unblocked and exposes a deterministic Split sheet trigger', async () => {
    const originalMatchMedia = window.matchMedia
    const listeners = new Set<(event: MediaQueryListEvent) => void>()
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(width < 768px)',
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
          listeners.add(listener),
        removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
          listeners.delete(listener),
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })),
    })

    try {
      const { container } = render(<DesignSystemPage />)
      const copy = getLayoutPreviewCopy('en', false)
      const trigger = screen.getByRole('button', { name: copy.split.openSecondaryLabel })

      expect(trigger).toHaveAttribute('data-layout-action', 'open-split-secondary')
      expect(screen.queryByRole('dialog', { name: copy.split.secondaryLabel })).toBeNull()
      expect(container.querySelectorAll('[data-layout-section]')).toHaveLength(5)

      trigger.focus()
      fireEvent.click(trigger)
      const sheet = await screen.findByRole('dialog', { name: copy.split.secondaryLabel })
      expect(sheet).toBeVisible()
      fireEvent.click(within(sheet).getByRole('button', { name: copy.split.closeSecondaryLabel }))

      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: copy.split.secondaryLabel })).toBeNull()
      })
      await waitFor(() => expect(trigger).toHaveFocus())
      expect(container.querySelectorAll('[data-preview-section]')).toHaveLength(30)
      expect(container.querySelectorAll('[aria-labelledby^="tokens-"]')).toHaveLength(7)
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      })
    }
  })

  it('publishes only the production 5A and 5B layout APIs from the design-system barrel', () => {
    expect(designSystem.AppFrame).toBeTypeOf('object')
    expect(designSystem.DocumentLayout).toBeTypeOf('object')
    expect(designSystem.WorkspaceLayout).toBeTypeOf('object')
    expect(designSystem.SplitLayout).toBeTypeOf('function')
    expect(designSystem.CanvasLayout).toBeTypeOf('function')
    expect(designSystem.DOCUMENT_LAYOUT_TYPE).toBe('document')
    expect(designSystem.WORKSPACE_LAYOUT_TYPE).toBe('workspace')
    expect(designSystem.SPLIT_LAYOUT_TYPE).toBe('split')
    expect(designSystem.CANVAS_LAYOUT_TYPE).toBe('canvas')
    expect(designSystem.GlobalNavigation).toBeTypeOf('function')
    expect(designSystem.TopHeader).toBeTypeOf('function')
    expect(designSystem.MobileBar).toBeTypeOf('function')
    expect(designSystem.MobileNavigation).toBeTypeOf('function')
    expect(designSystem.MobileDrawer).toBeTypeOf('function')
    expect(designSystem.MobileDrawerCoordinator).toBeTypeOf('function')
    expect(designSystem.NAVIGATION_AREAS.map((item) => item.area)).toEqual([
      'ask',
      'today',
      'work',
      'relations',
      'knowledge',
    ])
    expect(designSystem.MOBILE_AREA_ORDER).toEqual(['today', 'work', 'relations', 'ask'])
    expect(designSystem.resolveNavigationArea('tasks')).toBe('work')
    expect(designSystem.sectionForArea('work')).toBe('boards')
    expect(designSystem.MODULE_AREA_MAP.notes).toBe('knowledge')
    expect(designSystem.PALETTE_ONLY_MODULES).toEqual(['forum'])
    expect(designSystem.SIDEBAR_EXCLUDED_MODULES).toEqual([
      'forum',
      'behaviors',
      'runtime',
      'emails-v2',
    ])

    for (const privateExport of [
      'AppFramePreview',
      'DocumentLayoutPreview',
      'WorkspaceLayoutPreview',
      'SplitLayoutPreview',
      'CanvasLayoutPreview',
      'GlobalNavigationPreview',
      'TopHeaderPreview',
      'MobileNavigationPreview',
      'MobileDrawerPreview',
      'NavigationSections',
      'getNavigationPreviewCopy',
      'AppearanceSynchronizer',
    ]) {
      expect(designSystem).not.toHaveProperty(privateExport)
    }
  })

  it('prints the documented default Command shortcut in both typed locale dictionaries', () => {
    expect(PREVIEW_COPY.en.commandKeyboardHelp).toContain('Alt + Shift + K')
    expect(PREVIEW_COPY.en.commandKeyboardHelp).not.toContain('Control + Shift + K')
    expect(PREVIEW_COPY.de.commandKeyboardHelp).toContain('Alt + Umschalt + K')
    expect(PREVIEW_COPY.de.commandKeyboardHelp).not.toContain('Strg + Umschalt + K')
  })

  it.each(['en', 'de'] as const)(
    'provides a complete authored long-copy manifest for %s',
    (locale) => {
      const flattenCopy = (value: unknown, prefix = ''): Map<string, string> => {
        const entries = new Map<string, string>()
        if (typeof value === 'string') {
          entries.set(prefix, value)
          return entries
        }
        if (typeof value === 'function') {
          entries.set(prefix, (value as (count: number) => string)(3))
          return entries
        }
        if (!value || typeof value !== 'object') return entries
        for (const [key, child] of Object.entries(value)) {
          const childPrefix = prefix ? `${prefix}.${key}` : key
          for (const [path, text] of flattenCopy(child, childPrefix)) entries.set(path, text)
        }
        return entries
      }
      const normal = flattenCopy(PREVIEW_COPY[locale])
      const expanded = flattenCopy(PREVIEW_LONG_COPY[locale])
      const ratioViolations: string[] = []
      const indivisibleShortLabels = new Set([
        'themeLight',
        'themeDark',
        'contrastHigh',
        'textNormal',
        'textLarge',
        'motionAlways',
        'off',
        'on',
        'spacing',
        'radii',
        'motion',
        'close',
        'delete',
        'cancel',
        'undo',
        'badge',
        'statusRunning',
        'tableTitle',
        'tableStatus',
        'tableRowStatus',
        'retry',
        'continue',
        'primitiveFamilies.Input',
        'primitiveFamilies.Label',
        'primitiveFamilies.Field',
        'primitiveFamilies.Sheet',
        'primitiveFamilies.Card',
        'primitiveFamilies.Table',
        'primitiveFamilies.Tabs',
        'primitiveFamilies.Toast',
        'primitiveFamilies.Badge',
      ])
      const longLabelPaths = Object.values(PREVIEW_LONG_LABEL_PATHS).flat()
      const classifiedPaths = [...longLabelPaths, ...PREVIEW_LONG_PROSE_PATHS]

      expect([...expanded.keys()]).toEqual([...normal.keys()])
      expect(new Set(classifiedPaths).size, 'copy paths must have one canonical category').toBe(
        classifiedPaths.length
      )
      expect(
        [...classifiedPaths].sort(),
        'every rendered copy path must be classified as a label or prose'
      ).toEqual([...normal.keys()].sort())
      for (const [path, normalText] of normal) {
        const expandedText = expanded.get(path)!
        expect(expandedText, `${locale}.${path} must be explicitly authored`).not.toBe(normalText)
      }
      for (const path of longLabelPaths) {
        const normalText = normal.get(path)!
        const expandedText = expanded.get(path)!
        const ratio = expandedText.length / normalText.length
        if (indivisibleShortLabels.has(path)) {
          // These one-word labels cannot always accept a fractional word; the bounded exception
          // still forbids unchanged copy and oversized stress text.
          if (ratio < 1.1 || ratio > 1.75) {
            ratioViolations.push(`${path}=${ratio.toFixed(2)} (indivisible label)`)
          }
          continue
        }
        if (ratio < 1.25 || ratio > 1.5) {
          ratioViolations.push(`${path}=${ratio.toFixed(2)}`)
        }
      }
      expect(ratioViolations, `${locale} long-copy ratios`).toEqual([])
    }
  )

  it('uses authored long copy and activates real 3D error states', async () => {
    const { container } = render(<DesignSystemPage />)
    const longTextGroup = screen.getByRole('group', { name: PREVIEW_COPY.en.longText })
    fireEvent.click(within(longTextGroup).getByRole('radio', { name: PREVIEW_COPY.en.on }))

    expect(
      screen.getByRole('heading', { level: 1, name: PREVIEW_LONG_COPY.en.pageTitle })
    ).toBeVisible()
    expect(screen.getByText(PREVIEW_LONG_COPY.en.pageDescription)).toBeVisible()
    for (const family of PREVIEW_PRIMITIVE_FAMILIES) {
      const section = container.querySelector(`[data-preview-section="${family}"]`)
      expect(section).toBeVisible()
      expect(
        within(section as HTMLElement).getByRole('heading', {
          level: 3,
          name: PREVIEW_LONG_COPY.en.primitiveFamilies[family],
        })
      ).toBeVisible()
    }
    for (const heading of [
      PREVIEW_LONG_COPY.en.colors,
      PREVIEW_LONG_COPY.en.typography,
      PREVIEW_LONG_COPY.en.spacing,
      PREVIEW_LONG_COPY.en.radii,
      PREVIEW_LONG_COPY.en.elevation,
      PREVIEW_LONG_COPY.en.motion,
      PREVIEW_LONG_COPY.en.zIndex,
    ]) {
      expect(screen.getByRole('heading', { level: 3, name: heading })).toBeVisible()
    }
    for (const legend of [
      PREVIEW_LONG_COPY.en.locale,
      PREVIEW_LONG_COPY.en.theme,
      PREVIEW_LONG_COPY.en.density,
      PREVIEW_LONG_COPY.en.contrast,
      PREVIEW_LONG_COPY.en.textScale,
      PREVIEW_LONG_COPY.en.readingSpacing,
      PREVIEW_LONG_COPY.en.reducedMotion,
      PREVIEW_LONG_COPY.en.longText,
      PREVIEW_LONG_COPY.en.focusMode,
      PREVIEW_LONG_COPY.en.errorMode,
    ]) {
      expect(screen.getByRole('group', { name: legend })).toBeVisible()
    }
    expect(screen.getAllByText(PREVIEW_LONG_COPY.en.selectGuidance)).not.toHaveLength(0)
    expect(
      screen.getAllByRole('combobox', {
        name: new RegExp(PREVIEW_LONG_COPY.en.comboboxLabel, 'u'),
      })
    ).not.toHaveLength(0)

    const errorModeGroup = screen.getByRole('group', { name: PREVIEW_LONG_COPY.en.errorMode })
    fireEvent.click(within(errorModeGroup).getByRole('radio', { name: PREVIEW_LONG_COPY.en.on }))

    const errorFamilies = [
      'Input',
      'Textarea',
      'Field',
      'Checkbox',
      'RadioGroup',
      'Switch',
      'Select',
      'Combobox',
      'EmptyState',
      'Table',
      'Badge',
      'Toast',
    ] as const
    for (const family of errorFamilies) {
      expect(container.querySelector(`[data-preview-error-family="${family}"]`)).toBeVisible()
    }
    for (const family of ['Input', 'Textarea', 'Field', 'Checkbox', 'RadioGroup', 'Switch']) {
      const section = container.querySelector(`[data-preview-error-family="${family}"]`)!
      const evidence = section.querySelector('[data-preview-error-evidence="true"]')!
      expect(evidence.querySelector('[aria-invalid="true"]')).toBeVisible()
      expect(within(evidence as HTMLElement).getByRole('alert')).toBeVisible()
    }
    expect(container.querySelector('[data-preview-select-mode-state]')).toHaveAttribute(
      'data-preview-select-mode-state',
      'invalid'
    )
    expect(container.querySelector('[data-preview-select-error="active"]')).toBeVisible()
    expect(container.querySelector('[data-preview-combobox-error-active="true"]')).toBeVisible()
    expect(
      within(
        container.querySelector(
          '[data-preview-error-family="EmptyState"] [data-preview-error-evidence="true"]'
        ) as HTMLElement
      ).getByRole('alert')
    ).toHaveAttribute('data-state', 'failure')
    expect(
      within(
        container.querySelector(
          '[data-preview-error-family="Table"] [data-preview-error-evidence="true"]'
        ) as HTMLElement
      ).getByRole('alert')
    ).toHaveAttribute('data-state', 'failure')
    expect(
      container.querySelector('[data-preview-error-family="Badge"] [data-tone="danger"]')
    ).toHaveAttribute('role', 'status')
    const toastError = container.querySelector(
      '[data-preview-error-family="Toast"] [data-preview-toast-error="true"]'
    )
    expect(toastError).toHaveAttribute('role', 'alert')
    expect(toastError).toHaveClass('sara-toast--danger')
    expect(toastError?.querySelector('[data-state-shape="danger:icon"]')).toBeVisible()
    expect(screen.getByTestId('preview-combobox-error')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(PREVIEW_LONG_COPY.en.comboboxStateLabels.error)).toHaveAttribute(
      'role',
      'alert'
    )
  }, 90_000)
})

describe('preview section boundary', () => {
  it('identifies a failed section and allows a retry', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const BrokenSection = () => {
      throw new Error('synthetic-section-failure')
    }

    render(
      <PreviewErrorBoundary
        sectionName="Synthetic section"
        failureLabel="This preview section failed to render."
        retryLabel="Retry section"
        resetKey="initial"
      >
        <BrokenSection />
      </PreviewErrorBoundary>
    )

    expect(screen.getByRole('alert')).toHaveTextContent('Synthetic section')
    expect(screen.getByRole('button', { name: 'Retry section' })).toBeVisible()
    errorSpy.mockRestore()
  })
})
