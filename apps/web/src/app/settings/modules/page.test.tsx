import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '../../../../messages/de/settings.json'
import deNavigation from '../../../../messages/de/navigation.json'
import enNavigation from '../../../../messages/en/navigation.json'
import enSettings from '../../../../messages/en/settings.json'
import { MODULE_CATALOG, type ModuleState, type ModuleKey } from '@/lib/modules/catalog'
import ModulesSettingsPage from './page'

const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000aa'
const PLUGIN_KEY = `plugin:${INSTALLATION_ID}`
const state = vi.hoisted(() => ({
  catalog: [] as typeof MODULE_CATALOG,
  stored: {} as Record<string, ModuleState>,
  error: null as string | null,
  loading: false,
  updateModules: vi.fn(),
  toast: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: state.toast }),
}))
vi.mock('@/components/modules/ModulesProvider', () => ({
  useModules: () => ({
    catalog: state.catalog,
    modules: state.stored,
    loading: state.loading,
    error: state.error,
    updateModules: state.updateModules,
  }),
}))
vi.mock('@/lib/api/plugin-navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/plugin-navigation')>()),
  usePluginNavigationEntries: () => ({
    data: [
      {
        installationId: INSTALLATION_ID,
        pluginName: 'SARA Dev Control',
        pluginSlug: 'dev-control',
        surface: { id: 'sessions', title: 'x', entry: '/dev-control/sessions', kind: 'page' },
        surfaceGranted: true,
      },
    ],
  }),
}))
function renderPage(locale: 'en' | 'de' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{
        settings: locale === 'en' ? enSettings : deSettings,
        navigation: locale === 'en' ? enNavigation : deNavigation,
      }}
      timeZone="UTC"
    >
      <ModulesSettingsPage />
    </NextIntlClientProvider>
  )
}
function handle(name: string) {
  return screen.getByRole('button', { name: `Reorder ${name}` })
}
function row(key: string) {
  return document.querySelector(`[data-module-row="${key}"]`)!
}
function group(name: string) {
  return screen.getByRole('region', { name })
}
function expectedOrderMoving(key: string, before?: string) {
  const keys = MODULE_CATALOG.map((item) => item.key).filter((item) => item !== key)
  keys.splice(before ? keys.indexOf(before) : keys.length, 0, key)
  return keys
}

// The actual dnd-kit sensors run here; jsdom needs browser pointer events and measured row geometry.
class TestPointerEvent extends MouseEvent {
  pointerId: number
  isPrimary: boolean
  pointerType: string
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 1
    this.isPrimary = init.isPrimary ?? true
    this.pointerType = init.pointerType ?? 'mouse'
  }
}
function geometry(top: number, height = 50): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    toJSON: () => ({}),
  } as DOMRect
}
async function pointerMoveWorkToMore(empty = false, touch = false) {
  vi.stubGlobal('PointerEvent', TestPointerEvent)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const element = this as HTMLElement
    const groupName = element.dataset.moduleGroup
    if (groupName) return geometry(groupName === 'top' ? 0 : 500, 300)
    const key =
      element.dataset.moduleRow ??
      element.closest<HTMLElement>('[data-module-row]')?.dataset.moduleRow
    if (key === 'work') return geometry(100)
    if (key) return geometry(state.stored[key]?.placement === 'more' || key === 'inbox' ? 550 : 200)
    return geometry(0)
  })
  const dragHandle = handle('Work')
  if (touch) {
    fireEvent.touchStart(dragHandle, { touches: [{ identifier: 1, clientX: 20, clientY: 120 }] })
    await waitFor(() => expect(dragHandle).toHaveAttribute('aria-pressed', 'true'))
    fireEvent.touchMove(dragHandle, { touches: [{ identifier: 1, clientX: 20, clientY: 555 }] })
    fireEvent.touchEnd(dragHandle, {
      touches: [],
      changedTouches: [{ identifier: 1, clientX: 20, clientY: 555 }],
    })
  } else {
    fireEvent.pointerDown(dragHandle, {
      button: 0,
      buttons: 1,
      pointerId: 1,
      isPrimary: true,
      clientX: 20,
      clientY: 120,
    })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 20, clientY: 140 })
    await waitFor(() => expect(dragHandle).toHaveAttribute('aria-pressed', 'true'))
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 20, clientY: empty ? 750 : 555 })
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 20, clientY: empty ? 750 : 555 })
  }
  await waitFor(() => expect(state.updateModules).toHaveBeenCalledTimes(1))
}

describe('Modules placement and visibility', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    state.catalog = [...MODULE_CATALOG]
    state.stored = Object.fromEntries(
      MODULE_CATALOG.map((item) => [item.key, { active: true, show: true }])
    )
    state.error = null
    state.loading = false
    state.toast.mockReset()
    state.updateModules
      .mockReset()
      .mockImplementation(
        async (patch: Record<string, Partial<ModuleState>>, order?: ModuleKey[]) => {
          for (const [key, value] of Object.entries(patch))
            state.stored = { ...state.stored, [key]: { ...state.stored[key], ...value } }
          if (order)
            state.catalog = order.map((key) => MODULE_CATALOG.find((item) => item.key === key)!)
          return state.stored
        }
      )
  })
  it('renders exactly two blocks and every module with independent show and active switches', () => {
    renderPage()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Hidden' })).not.toBeInTheDocument()
    for (const module of MODULE_CATALOG)
      expect(
        screen.getByText(enNavigation.modules[module.key as keyof typeof enNavigation.modules])
      ).toBeInTheDocument()
    expect(screen.getAllByRole('switch')).toHaveLength(MODULE_CATALOG.length * 2 + 1)
    expect(group('Always visible')).toContainElement(row('work') as HTMLElement)
    expect(group('Under “More”')).toContainElement(row('inbox') as HTMLElement)
  })
  it('hides a module without changing its group or order and keeps plugin visibility separate', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('switch', { name: 'Show Work in navigation' }))
    await waitFor(() => expect(state.updateModules).toHaveBeenCalledWith({ work: { show: false } }))
    expect(group('Always visible')).toContainElement(row('work') as HTMLElement)
    expect(row('work')).toHaveClass('opacity-50')
    expect(within(row('work') as HTMLElement).getByText('Hide')).toBeInTheDocument()
    expect(state.catalog.map((item) => item.key)).toEqual(MODULE_CATALOG.map((item) => item.key))
    fireEvent.click(screen.getByRole('switch', { name: 'Show SARA Dev Control in the sidebar' }))
    await waitFor(() =>
      expect(state.updateModules).toHaveBeenCalledWith({ [PLUGIN_KEY]: { show: false } })
    )
  })
  it('moves a hidden inactive module across blocks by keyboard in one atomic save without changing active/show', async () => {
    state.stored.work = { active: false, show: false, placement: 'top' }
    renderPage()
    fireEvent.keyDown(handle('Work'), { key: 'ArrowRight' })
    await waitFor(() => expect(state.updateModules).toHaveBeenCalledTimes(1))
    expect(state.updateModules).toHaveBeenCalledWith(
      { work: { placement: 'more' } },
      expectedOrderMoving('work', 'media')
    )
    expect(state.stored.work).toEqual({ active: false, show: false, placement: 'more' })
    expect(group('Under “More”')).toContainElement(row('work') as HTMLElement)
    await waitFor(() => expect(handle('Work')).toHaveFocus())
    fireEvent.keyDown(handle('Work'), { key: 'ArrowLeft' })
    await waitFor(() => expect(state.updateModules).toHaveBeenCalledTimes(2))
    expect(group('Always visible')).toContainElement(row('work') as HTMLElement)
    await waitFor(() => expect(handle('Work')).toHaveFocus())
  })
  it('reorders within a block by keyboard preserving every key and unaffected relative order', async () => {
    renderPage()
    fireEvent.keyDown(handle('Work'), { key: 'ArrowUp' })
    await waitFor(() => expect(state.updateModules).toHaveBeenCalledTimes(1))
    expect(state.updateModules).toHaveBeenCalledWith(
      { work: { placement: 'top' } },
      expectedOrderMoving('work', 'home')
    )
  })
  it('moves across populated blocks through the real pointer sensor with a complete atomic order', async () => {
    renderPage()
    await pointerMoveWorkToMore()
    expect(state.updateModules).toHaveBeenCalledWith(
      { work: { placement: 'more' } },
      expectedOrderMoving('work', 'inbox')
    )
  })
  it('moves across blocks through the real touch sensor', async () => {
    renderPage()
    await pointerMoveWorkToMore(false, true)
    expect(state.updateModules).toHaveBeenCalledWith(
      { work: { placement: 'more' } },
      expectedOrderMoving('work', 'inbox')
    )
  })
  it('accepts a pointer drop into an empty block', async () => {
    for (const key of Object.keys(state.stored)) state.stored[key].placement = 'top'
    renderPage()
    await pointerMoveWorkToMore(true)
    expect(state.updateModules).toHaveBeenCalledWith(
      { work: { placement: 'more' } },
      expectedOrderMoving('work')
    )
  })
  it('keeps the saved group/order on an atomic save error', async () => {
    state.updateModules.mockRejectedValue(new Error('Save failed'))
    renderPage()
    fireEvent.keyDown(handle('Work'), { key: 'ArrowRight' })
    await waitFor(() =>
      expect(state.toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: 'destructive', description: 'Save failed' })
      )
    )
    expect(group('Always visible')).toContainElement(row('work') as HTMLElement)
    expect(state.catalog.map((item) => item.key)).toEqual(MODULE_CATALOG.map((item) => item.key))
  })
  it('disables mutations after a failed read and exposes missing module state', () => {
    state.error = 'Read failed'
    delete state.stored.work
    renderPage()
    expect(screen.getByText('Read failed')).toBeInTheDocument()
    expect(handle('Work')).toBeDisabled()
    expect(screen.getByText('Module settings are unavailable.')).toBeInTheDocument()
    for (const control of screen.getAllByRole('switch')) expect(control).toBeDisabled()
  })
  it('localizes both blocks, hidden state, active controls and keyboard help in German', () => {
    state.stored.work.show = false
    renderPage('de')
    expect(group('Immer sichtbar')).toContainElement(row('work') as HTMLElement)
    expect(group('Unter „Mehr“')).toBeInTheDocument()
    expect(within(row('work') as HTMLElement).getByText('Verstecken')).toBeInTheDocument()
    expect(within(row('work') as HTMLElement).getByText('Aktiv')).toBeInTheDocument()
    expect(document.getElementById('module-reorder-help')).toHaveTextContent(
      deSettings.modules.keyboardHelp
    )
  })
})
