import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AssetDetail, AssetFolder, AssetListItem, ListAssetsResponse } from '@/lib/api/assets'
import { DamPage } from './DamPage'

const mocks = vi.hoisted(() => ({
  listAssets: vi.fn(),
  listFolders: vi.fn(),
  getAsset: vi.fn(),
  createFolder: vi.fn(),
  updateAsset: vi.fn(),
  deleteAsset: vi.fn(),
  deleteVersion: vi.fn(),
  createDownloadUrl: vi.fn(),
  initUpload: vi.fn(),
  finalizeUpload: vi.fn(),
  createVersion: vi.fn(),
  toast: vi.fn(),
  checkAssetDuplicates: vi.fn(),
  user: { id: 'user-1', user_metadata: { tenant_id: 'tenant-1' }, app_metadata: {} },
}))

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTimeZone: () => 'UTC',
  useFormatter: () => ({
    dateTime: (date: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en', { timeZone: 'UTC', ...options }).format(date),
    number: (value: number, options: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en', options).format(value),
  }),
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${Object.values(values).join(' ')}` : key,
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

vi.mock('@/lib/api/assets', () => ({
  checkAssetDuplicates: mocks.checkAssetDuplicates,
  assetsAPI: {
    getStorageUsage: async () => null,
    listAssets: mocks.listAssets,
    listFolders: mocks.listFolders,
    getAsset: mocks.getAsset,
    createFolder: mocks.createFolder,
    updateAsset: mocks.updateAsset,
    deleteAsset: mocks.deleteAsset,
    deleteVersion: mocks.deleteVersion,
    createDownloadUrl: mocks.createDownloadUrl,
    initUpload: mocks.initUpload,
    finalizeUpload: mocks.finalizeUpload,
    createVersion: mocks.createVersion,
  },
}))

vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: mocks.user, loading: false }),
  getTenantId: (user: typeof mocks.user) => user.user_metadata.tenant_id,
}))

vi.mock('@/lib/supabase/client', () => ({
  supabase: () => ({ storage: { from: () => ({ uploadToSignedUrl: vi.fn() }) } }),
}))

vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: mocks.toast }),
}))
vi.mock('@/components/knowledge/AtomicContextBoundary', () => ({
  AtomicContextBoundary: ({ legacyFallback }: { legacyFallback: ReactNode }) => (
    <>{legacyFallback}</>
  ),
}))
vi.mock('@/components/knowledge/EntityKnowledgePanel', () => ({
  EntityKnowledgePanel: () => <div data-testid="dam-knowledge-panel">Knowledge content</div>,
}))
vi.mock('./DamQuickLook', () => ({
  DamQuickLook: ({ open }: { open: boolean }) =>
    open ? (
      <div data-testid="dam-quicklook-open" role="dialog" aria-label="Quick Look" tabIndex={-1}>
        <button type="button">Quick Look action</button>
      </div>
    ) : null,
}))

const testFolders: AssetFolder[] = [
  { id: 'folder-user', name: 'User', parent_id: null },
  { id: 'folder-ai', name: 'AI-Employees', parent_id: null },
  { id: 'folder-user-notes', name: 'User-Notes', parent_id: 'folder-user' },
  { id: 'folder-ai-notes', name: 'AI-Employee-Notes', parent_id: 'folder-ai' },
  { id: 'folder-destination', name: 'Destination', parent_id: null },
]

function asset(id: string, title: string): AssetListItem {
  return {
    id,
    owner_id: 'user-1',
    title,
    description: null,
    original_filename: `${title}.pdf`,
    mime: 'application/pdf',
    size_bytes: 128,
    current_version: 1,
    status: 'ready',
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    type: 'document',
    tags: [],
    folders: [],
    entity_links: [],
    current_version_info: null,
  }
}

function detail(id: string): AssetDetail {
  return {
    ...asset(id, `File ${id}`),
    read_only: false,
    no_ai_usage: false,
    deleted_at: null,
    versions: [],
    derivatives: [],
    text: [],
    current_text: null,
    extraction_attempts: [],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const observerInstances: Array<{
  callback: IntersectionObserverCallback
  observe: (target: Element) => void
  unobserve: (target: Element) => void
  disconnect: () => void
}> = []

class TestIntersectionObserver {
  constructor(public callback: IntersectionObserverCallback) {
    observerInstances.push(this)
  }
  observe = (_target: Element) => {}
  unobserve = (_target: Element) => {}
  disconnect = () => {}
}

const clients: QueryClient[] = []
function createClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
  })
  clients.push(client)
  return client
}

function renderDam(client = createClient(), props: { atomicContextEnabled?: boolean } = {}) {
  return render(
    <QueryClientProvider client={client}>
      <DamPage {...props} />
    </QueryClientProvider>
  )
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches:
        query === '(min-width: 1280px)'
          ? width >= 1280
          : query === '(min-width: 1024px)'
            ? width >= 1024
            : query === '(max-width: 639px)'
              ? width <= 639
              : false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  })
}

/** Opens a canonical Select by keyboard and picks the option by its name. */
async function chooseOption(trigger: HTMLElement, name: string) {
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'Enter' })
  fireEvent.keyDown(await screen.findByRole('option', { name }), { key: 'Enter' })
}

function touchPointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  clientX: number
) {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 100 })
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    pointerType: { value: 'touch' },
    isPrimary: { value: true },
  })
  fireEvent(target, event)
}

beforeEach(() => {
  window.history.replaceState({}, '', window.location.pathname)
  observerInstances.length = 0
  mocks.user = { id: 'user-1', user_metadata: { tenant_id: 'tenant-1' }, app_metadata: {} }
  mocks.listAssets.mockReset()
  mocks.listFolders.mockReset().mockResolvedValue({ items: testFolders })
  mocks.getAsset.mockReset().mockImplementation(async (id: string) => detail(id))
  mocks.createFolder.mockReset()
  mocks.updateAsset.mockReset().mockImplementation(async (id: string) => detail(id))
  mocks.deleteAsset.mockReset()
  mocks.deleteVersion.mockReset()
  mocks.createDownloadUrl.mockReset()
  mocks.initUpload.mockReset()
  mocks.finalizeUpload.mockReset()
  mocks.createVersion.mockReset()
  mocks.toast.mockReset()

  setViewportWidth(390)
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    value: TestIntersectionObserver,
  })
})

afterEach(() => {
  for (const client of clients.splice(0)) client.clear()
})

// The canonical select and the row list scroll to what is chosen; jsdom has no scrollIntoView.
HTMLElement.prototype.scrollIntoView = () => undefined

describe('DAM React Query reads', () => {
  it('closes Quick Look with Space on its surface but leaves button Space native', async () => {
    setViewportWidth(1440)
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })

    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    fireEvent.keyDown(window, { key: ' ' })

    const quickLook = screen.getByRole('dialog', { name: 'Quick Look' })
    const action = within(quickLook).getByRole('button', { name: 'Quick Look action' })
    action.focus()
    expect(action).toHaveFocus()
    expect(fireEvent.keyDown(action, { key: ' ' })).toBe(true)
    expect(quickLook).toBeInTheDocument()

    quickLook.focus()
    expect(quickLook).toHaveFocus()
    expect(fireEvent.keyDown(quickLook, { key: ' ' })).toBe(false)
    expect(screen.queryByTestId('dam-quicklook-open')).toBeNull()
    expect(mocks.updateAsset).not.toHaveBeenCalled()
  })

  it('focuses the active search with slash at mobile, intermediate and desktop widths', async () => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })

    for (const [width, searchId] of [
      [390, 'dam-search-mobile-presentation'],
      [768, 'dam-search-desktop'],
      [1440, 'dam-search-desktop-presentation'],
    ] as const) {
      setViewportWidth(width)
      const { unmount } = renderDam()
      const search = await waitFor(() => {
        const input = document.getElementById(searchId)
        expect(input).toBeInTheDocument()
        return input as HTMLInputElement
      })

      fireEvent.keyDown(window, { key: '/' })
      expect(search).toHaveFocus()
      expect(fireEvent.keyDown(search, { key: '/' })).toBe(true)
      expect(search).toHaveFocus()
      unmount()
    }
  })

  it('lists the files between the phone and the desktop layout', async () => {
    setViewportWidth(768)
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })

    renderDam()
    expect(await screen.findByRole('button', { name: 'Alpha' })).toBeInTheDocument()
  })

  it('blurs desktop search before Escape clears checked files and then closes details', async () => {
    setViewportWidth(1440)
    mocks.listAssets.mockResolvedValue({
      items: [asset('alpha', 'Alpha'), asset('beta', 'Beta')],
      next_cursor: null,
    })

    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    const main = container.querySelector('main') as HTMLElement
    const search = document.getElementById('dam-search-desktop-presentation') as HTMLInputElement

    const selectAll = screen.getByRole('checkbox', { name: 'selection.selectAll' })
    fireEvent.click(selectAll)
    expect(container.querySelector('.damDesktopBulkActions')).toBeInTheDocument()
    selectAll.focus()
    expect(selectAll).toHaveFocus()
    fireEvent.keyDown(selectAll, { key: 'Escape' })
    expect(container.querySelector('.damDesktopBulkActions')).toBeNull()
    fireEvent.click(selectAll)
    expect(container.querySelector('.damDesktopBulkActions')).toBeInTheDocument()
    fireEvent.keyDown(main, { key: '/' })
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: 'Alpha' } })
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(search).not.toHaveFocus()
    expect(search).toHaveValue('Alpha')
    expect(container.querySelector('.damDesktopBulkActions')).toBeInTheDocument()

    fireEvent.keyDown(main, { key: 'Escape' })
    expect(container.querySelector('.damDesktopBulkActions')).toBeNull()
    expect(container.querySelector('.damDesktopInspector')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    expect(await screen.findByText('File alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'selection.selectAll' }))
    fireEvent.keyDown(main, { key: 'Escape' })
    expect(container.querySelector('.damDesktopBulkActions')).toBeNull()
    expect(container.querySelector('.damDesktopInspector')).toBeInTheDocument()
    fireEvent.keyDown(main, { key: 'Escape' })
    expect(container.querySelector('.damDesktopInspector')).toBeNull()
  })

  it('shows loading without a completed-list message until the first page resolves', async () => {
    const firstPage = deferred<ListAssetsResponse>()
    mocks.listAssets.mockReturnValue(firstPage.promise)

    renderDam()
    const mobile = screen.getByRole('region', { name: 'page.title' })
    expect(within(mobile).getByRole('status')).toHaveTextContent('page.loading')
    expect(
      within(mobile).getByRole('heading', { name: 'page.title' }).parentElement
    ).not.toHaveTextContent('page.loading')
    expect(within(mobile).queryByRole('button', { name: 'page.noMoreFiles' })).toBeNull()
    expect(within(mobile).getByRole('button', { name: 'view.allFiles' })).toBeInTheDocument()

    firstPage.resolve({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    expect(await within(mobile).findByText('Alpha')).toBeInTheDocument()
    expect(within(mobile).getByText('page.fileCount 1')).toBeInTheDocument()
    expect(within(mobile).getByRole('button', { name: 'view.allFiles 1' })).toBeInTheDocument()
    expect(within(mobile).getByRole('button', { name: 'page.noMoreFiles' })).toBeDisabled()
  })

  it('keeps the list incomplete when the first page fails', async () => {
    mocks.listAssets.mockRejectedValue(new Error('asset read failed'))

    renderDam()
    const mobile = screen.getByRole('region', { name: 'page.title' })
    expect(await within(mobile).findByRole('alert')).toHaveTextContent('asset read failed')
    expect(within(mobile).queryByRole('button', { name: 'page.noMoreFiles' })).toBeNull()
    expect(within(mobile).getByRole('button', { name: 'view.allFiles' })).toBeInTheDocument()
  })

  it('starts the asset page before folders and keeps the old list visible while a filter loads', async () => {
    const events: string[] = []
    const replacement = deferred<ListAssetsResponse>()
    mocks.listAssets.mockImplementation((filters: { search?: string }) => {
      events.push('assets')
      return filters.search
        ? replacement.promise
        : Promise.resolve({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    })
    mocks.listFolders.mockImplementation(async () => {
      events.push('folders')
      return { items: testFolders }
    })

    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    expect(mocks.listAssets.mock.calls[0]?.[0]?.limit).toBeGreaterThanOrEqual(20)
    await waitFor(() => expect(mocks.listFolders).toHaveBeenCalledTimes(1))
    expect(events.slice(0, 2)).toEqual(['assets', 'folders'])

    const mobile = screen.getByRole('region', { name: 'page.title' })
    expect(within(mobile).getByRole('button', { name: 'page.noMoreFiles' })).toBeDisabled()

    const search = container.querySelector<HTMLInputElement>('#dam-search-mobile-presentation')
    expect(search).not.toBeNull()
    fireEvent.change(search!, { target: { value: 'new' } })
    await waitFor(() => expect(mocks.listAssets).toHaveBeenCalledTimes(2), { timeout: 1500 })
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.getByText('page.updating')).toBeInTheDocument()
    expect(within(mobile).queryByRole('button', { name: 'page.noMoreFiles' })).toBeNull()

    replacement.resolve({ items: [asset('beta', 'Beta')], next_cursor: null })
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    expect(screen.queryByText('page.updating')).not.toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(within(mobile).getByRole('button', { name: 'page.noMoreFiles' })).toBeDisabled()
  })

  it('loads the next cursor page near the end and prefetches details on mouse and touch', async () => {
    mocks.listAssets
      .mockResolvedValueOnce({ items: [asset('alpha', 'Alpha')], next_cursor: 'cursor-2' })
      .mockResolvedValueOnce({ items: [asset('beta', 'Beta')], next_cursor: null })
    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    await waitFor(() => expect(observerInstances.length).toBeGreaterThan(0))
    const observer = observerInstances[observerInstances.length - 1]
    const sentinel = container.querySelector('[data-dam-row]')!
    observer.callback(
      [{ isIntersecting: true, target: sentinel } as IntersectionObserverEntry],
      observer as unknown as IntersectionObserver
    )
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    expect(mocks.listAssets.mock.calls[1][0].cursor).toBe('cursor-2')

    const rows = container.querySelectorAll<HTMLElement>('[data-dam-row]')
    fireEvent.mouseEnter(rows[0])
    fireEvent.touchStart(rows[1])
    await waitFor(() => expect(mocks.getAsset).toHaveBeenCalledTimes(2))
    expect(mocks.getAsset).toHaveBeenCalledWith('alpha', { tenantId: 'tenant-1', userId: 'user-1' })
    expect(mocks.getAsset).toHaveBeenCalledWith('beta', { tenantId: 'tenant-1', userId: 'user-1' })
  })

  it('keeps detail through pagination but closes it when the desktop folder scope changes', async () => {
    setViewportWidth(1440)
    mocks.listAssets.mockImplementation(
      async (filters: { cursor?: string; folder_id?: string }) => {
        if (filters.folder_id) return { items: [], next_cursor: null }
        return filters.cursor
          ? { items: [asset('beta', 'Beta')], next_cursor: null }
          : { items: [asset('alpha', 'Alpha')], next_cursor: 'cursor-2' }
      }
    )

    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    await waitFor(() => expect(container.querySelector('.damDesktopInspector')).toBeInTheDocument())
    expect(window.location.search).toBe('?asset=alpha')

    await waitFor(() => expect(observerInstances.length).toBeGreaterThan(0))
    const observer = observerInstances[observerInstances.length - 1]
    observer.callback(
      [
        {
          isIntersecting: true,
          target: container.querySelector('[data-dam-row]')!,
        } as IntersectionObserverEntry,
      ],
      observer as unknown as IntersectionObserver
    )
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    expect(container.querySelector('.damDesktopInspector')).toBeInTheDocument()
    expect(window.location.search).toBe('?asset=alpha')

    fireEvent.click(screen.getByRole('button', { name: 'preview.title' }))
    expect(screen.getByTestId('dam-quicklook-open')).toBeInTheDocument()
    fireEvent.click(
      within(screen.getByRole('navigation', { name: 'collections.title' })).getByRole('button', {
        name: 'AI-Employees',
      })
    )
    await waitFor(() => expect(container.querySelector('.damDesktopInspector')).toBeNull())
    expect(screen.queryByTestId('dam-quicklook-open')).toBeNull()
    expect(window.location.search).toBe('')
    await waitFor(() =>
      expect(mocks.listAssets).toHaveBeenCalledWith(
        expect.objectContaining({ folder_id: 'folder-ai' }),
        expect.anything()
      )
    )
  }, 20_000)

  it('keeps supported desktop filter groups server-backed and marks unavailable groups honestly', async () => {
    setViewportWidth(1440)
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })

    const { container, unmount } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(container.querySelector('.damDesktopFilterButton')!)

    const typeGroup = screen.getByRole('group', { name: 'filters.typeGroup' })
    fireEvent.click(within(typeGroup).getByRole('button', { name: 'types.image' }))
    await waitFor(() =>
      expect(mocks.listAssets).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'image' }),
        expect.anything()
      )
    )

    for (const group of ['source', 'linked', 'updated']) {
      const controls = within(
        screen.getByRole('group', { name: `filters.${group}Group` })
      ).getAllByRole('button')
      expect(controls.length).toBeGreaterThan(0)
      controls.forEach((control) => expect(control).toBeDisabled())
      expect(screen.getByText(`filters.${group}Unavailable`)).toBeInTheDocument()
    }

    const folderGroup = screen.getByRole('group', { name: 'collections.title' })
    fireEvent.click(within(folderGroup).getByRole('button', { name: 'AI-Employees' }))
    await waitFor(() =>
      expect(mocks.listAssets).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'image', folder_id: 'folder-ai' }),
        expect.anything()
      )
    )
    expect(
      within(container.querySelector('.damDesktopToolbarHeading')!).getByRole('heading', {
        name: 'AI-Employees',
      })
    ).toBeInTheDocument()
    expect(
      within(screen.getByRole('group', { name: 'sort.menu' })).getByRole('button', {
        name: 'sort.title',
      })
    ).toBeEnabled()

    unmount()
    setViewportWidth(390)
    const mobile = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(mobile.container.querySelector('.damMobileToolButton')!)
    const sheet = await screen.findByRole('dialog', { name: 'filters.title' })
    for (const group of ['source', 'linked']) {
      const disabledGroup = within(sheet).getByRole('group', { name: `filters.${group}Group` })
      expect(
        within(disabledGroup)
          .getAllByRole('button')
          .every((item) => item.hasAttribute('disabled'))
      ).toBe(true)
      expect(within(disabledGroup).getByText(`filters.${group}Unavailable`)).toBeInTheDocument()
    }
    fireEvent.click(
      within(within(sheet).getByRole('group', { name: 'filters.typeGroup' })).getByRole('button', {
        name: 'types.image',
      })
    )
    fireEvent.click(
      within(within(sheet).getByRole('group', { name: 'collections.title' })).getByRole('button', {
        name: 'AI-Employees',
      })
    )
    fireEvent.click(
      within(within(sheet).getByRole('group', { name: 'filters.addedGroup' })).getByRole('button', {
        name: 'filters.added.year',
      })
    )
    await waitFor(() =>
      expect(mocks.listAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'image',
          folder_id: 'folder-ai',
          date_from: new Date(new Date().getFullYear(), 0, 1).toISOString(),
        }),
        expect.anything()
      )
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'filters.done' }))
    const activeFilter = within(screen.getByRole('region', { name: 'page.title' })).getByRole(
      'button',
      { name: 'filters.addedSelected filters.added.year' }
    )
    expect(activeFilter.parentElement!.querySelector('.damMobileFilterActive')).toBeInTheDocument()
    fireEvent.click(activeFilter)
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: 'filters.title' })).getByRole('button', {
        name: 'filters.added.any',
      })
    )
    await waitFor(() => expect(mocks.listAssets.mock.lastCall?.[0]?.date_from).toBeUndefined())
  }, 20_000)

  it('isolates cached rows by tenant/user, then serves the same scope cache during revisit revalidation', async () => {
    const secondUserFetch = deferred<ListAssetsResponse>()
    const revisitFetch = deferred<ListAssetsResponse>()
    mocks.listAssets
      .mockResolvedValueOnce({ items: [asset('alpha', 'Alpha')], next_cursor: null })
      .mockImplementationOnce(() => secondUserFetch.promise)
      .mockImplementationOnce(() => revisitFetch.promise)

    const client = createClient()
    const first = renderDam(client)
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    first.unmount()

    mocks.user = { id: 'user-2', user_metadata: { tenant_id: 'tenant-2' }, app_metadata: {} }
    const second = renderDam(client)
    await waitFor(() => expect(mocks.listAssets).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    secondUserFetch.resolve({ items: [asset('beta', 'Beta')], next_cursor: null })
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    second.unmount()

    renderDam(client)
    expect(screen.getByText('Beta')).toBeInTheDocument()
    await waitFor(() => expect(mocks.listAssets).toHaveBeenCalledTimes(3))
    expect(screen.getByText('Beta')).toBeInTheDocument()
    revisitFetch.resolve({ items: [asset('gamma', 'Gamma')], next_cursor: null })
    expect(await screen.findByText('Gamma')).toBeInTheDocument()
  })

  it('routes mobile Add Files choices into the existing queue only after native selection', async () => {
    setViewportWidth(390)
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'mobile.addFilesTitle' }))
    let sheet = await screen.findByRole('dialog', { name: 'mobile.addFilesTitle' })
    expect(within(sheet).getByRole('button', { name: /mobile.takePhoto/ })).toBeDisabled()
    expect(within(sheet).getByRole('button', { name: /mobile.scanDocument/ })).toBeDisabled()
    expect(within(sheet).getByText('mobile.cameraUnavailable')).toBeInTheDocument()
    expect(within(sheet).getByText('mobile.scanUnavailable')).toBeInTheDocument()
    expect(within(sheet).getByText('mobile.addFilesTargetUnfiled')).toBeInTheDocument()
    expect(mocks.initUpload).not.toHaveBeenCalled()

    const photoPicker = sheet.querySelector<HTMLInputElement>('[data-dam-upload-picker="photos"]')!
    expect(photoPicker.accept).toBe('image/*,video/*')
    fireEvent.change(photoPicker, { target: { files: [] } })
    expect(screen.getByRole('dialog', { name: 'mobile.addFilesTitle' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'upload.title' })).toBeNull()

    const browsePicker = sheet.querySelector<HTMLInputElement>('[data-dam-upload-picker="files"]')!
    expect(browsePicker.accept).toBe('')
    fireEvent.change(browsePicker, {
      target: { files: [new File(['pdf'], 'invoice.pdf', { type: 'application/pdf' })] },
    })
    const uploadDialog = await screen.findByRole('dialog', { name: 'upload.title' })
    expect(screen.queryByRole('dialog', { name: 'mobile.addFilesTitle' })).toBeNull()
    expect(within(uploadDialog).getByText('invoice.pdf')).toBeInTheDocument()
    expect(mocks.initUpload).not.toHaveBeenCalled()
    fireEvent.click(within(uploadDialog).getAllByRole('button', { name: 'actions.cancel' }).at(-1)!)

    fireEvent.click(container.querySelector('.damMobileToolButton')!)
    const filters = await screen.findByRole('dialog', { name: 'filters.title' })
    fireEvent.click(
      within(within(filters).getByRole('group', { name: 'collections.title' })).getByRole(
        'button',
        { name: 'AI-Employees' }
      )
    )
    fireEvent.click(within(filters).getByRole('button', { name: 'filters.done' }))

    fireEvent.click(screen.getByRole('button', { name: 'mobile.addFilesTitle' }))
    sheet = await screen.findByRole('dialog', { name: 'mobile.addFilesTitle' })
    expect(within(sheet).getByText('mobile.addFilesTargetFolder AI-Employees')).toBeInTheDocument()
    fireEvent.change(sheet.querySelector('[data-dam-upload-picker="photos"]')!, {
      target: { files: [new File(['image'], 'photo.png', { type: 'image/png' })] },
    })
    const nextUploadDialog = await screen.findByRole('dialog', { name: 'upload.title' })
    expect(within(nextUploadDialog).getByText('invoice.pdf')).toBeInTheDocument()
    expect(within(nextUploadDialog).getByText('photo.png')).toBeInTheDocument()
    expect(mocks.initUpload).not.toHaveBeenCalled()
  }, 20_000)

  it('does not ask again after “upload anyway” when finalize reports the duplicate', async () => {
    setViewportWidth(390)
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    const match = { asset_id: 'existing', name: 'invoice.pdf', uploaded_at: '2026-09-01T00:00:00.000Z' }
    mocks.checkAssetDuplicates.mockResolvedValue({
      status: 'checked',
      matches: [{ ...match, mime: 'application/pdf', size_bytes: 3, confidence: 'exact' }],
      matches_count: 1,
    })
    mocks.initUpload.mockResolvedValue({
      asset_id: 'copy', asset_version_id: 'copy-v1', bucket: 'assets', signed_upload_url: '/upload',
    })
    mocks.finalizeUpload.mockResolvedValue({ duplicate_of: match })
    class StoredRequest {
      status = 200
      upload = {}
      onload: (() => void) | null = null
      open() {}
      setRequestHeader() {}
      send() { this.onload?.() }
    }
    vi.stubGlobal('XMLHttpRequest', StoredRequest)
    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'mobile.addFilesTitle' }))
    const sheet = await screen.findByRole('dialog', { name: 'mobile.addFilesTitle' })
    fireEvent.change(sheet.querySelector('[data-dam-upload-picker="files"]')!, {
      target: { files: [new File(['pdf'], 'invoice.pdf', { type: 'application/pdf' })] },
    })
    const dialog = await screen.findByRole('dialog', { name: 'upload.title' })
    fireEvent.click(within(dialog).getByRole('button', { name: /upload.uploadQueued/ }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'upload.uploadAnyway' }))

    await waitFor(() => expect(mocks.finalizeUpload).toHaveBeenCalledOnce())
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'upload.completed' }))
    )
    expect(within(dialog).queryByRole('button', { name: 'upload.keepBoth' })).toBeNull()
    vi.unstubAllGlobals()
  }, 20_000)

  it('does not cache an in-flight response under the previous workspace after a storage change', async () => {
    const oldWorkspaceFetch = deferred<ListAssetsResponse>()
    localStorage.setItem('sara.active-workspace:user-1', 'tenant-1')
    mocks.listAssets
      .mockImplementationOnce(() => oldWorkspaceFetch.promise)
      .mockResolvedValueOnce({ items: [asset('beta', 'Beta')], next_cursor: null })

    const { container } = renderDam()
    await waitFor(() => expect(mocks.listAssets).toHaveBeenCalledTimes(1))

    act(() => {
      localStorage.setItem('sara.active-workspace:user-1', 'tenant-2')
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'sara.active-workspace:user-1', newValue: 'tenant-2' })
      )
    })
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    oldWorkspaceFetch.resolve({ items: [asset('alpha', 'Alpha')], next_cursor: null })

    await waitFor(() => expect(screen.queryByText('Alpha')).not.toBeInTheDocument())
    expect(container.querySelector('[data-dam-row]')).toBeInTheDocument()
    localStorage.removeItem('sara.active-workspace:user-1')
  })

  it('drops prior-account mobile selection before the next workspace can act on it', async () => {
    localStorage.setItem('sara.active-workspace:user-1', 'tenant-1')
    mocks.listAssets
      .mockResolvedValueOnce({ items: [asset('alpha', 'Alpha')], next_cursor: null })
      .mockResolvedValueOnce({ items: [asset('beta', 'Beta')], next_cursor: null })

    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'mobile.selectFiles' }))
    fireEvent.click(screen.getByRole('button', { name: 'mobile.selectLoaded' }))
    expect(screen.getByRole('toolbar', { name: 'mobile.selectionActions' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'mobile.delete' }))
    expect(await screen.findByText('delete.bulkDescription')).toBeInTheDocument()

    act(() => {
      localStorage.setItem('sara.active-workspace:user-1', 'tenant-2')
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'sara.active-workspace:user-1', newValue: 'tenant-2' })
      )
    })
    expect(screen.queryByRole('toolbar', { name: 'mobile.selectionActions' })).toBeNull()
    expect(screen.queryByText('delete.bulkDescription')).toBeNull()
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'mobile.selectFiles' }))
    fireEvent.click(screen.getByRole('button', { name: 'mobile.selectLoaded' }))
    fireEvent.click(screen.getByRole('button', { name: 'mobile.delete' }))
    expect(await screen.findByText('delete.bulkDescription')).toBeInTheDocument()
    expect(mocks.deleteAsset).not.toHaveBeenCalled()
    localStorage.removeItem('sara.active-workspace:user-1')
  }, 20_000)

  it('creates a mobile folder in the current scope and drops its draft on a workspace switch', async () => {
    localStorage.setItem('sara.active-workspace:user-1', 'tenant-1')
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    mocks.createFolder.mockResolvedValue({ id: 'folder-new', name: 'Receipts', parent_id: null })

    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'filters.title' }))
    let collections = screen.getByRole('group', { name: 'collections.title' })
    fireEvent.click(within(collections).getByRole('button', { name: 'collections.newFolder' }))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const nameInput = within(collections).getByRole('textbox', { name: 'collections.name' })
    expect(nameInput).toHaveFocus()
    fireEvent.change(nameInput, { target: { value: 'Unsaved draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'actions.cancel' }))
    expect(screen.queryByRole('textbox', { name: 'collections.name' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'filters.title' }))
    collections = screen.getByRole('group', { name: 'collections.title' })
    expect(
      within(collections).getByRole('button', { name: 'collections.newFolder' })
    ).toBeInTheDocument()
    expect(within(collections).queryByRole('textbox', { name: 'collections.name' })).toBeNull()
    fireEvent.click(within(collections).getByRole('button', { name: 'collections.newFolder' }))
    const freshNameInput = within(collections).getByRole('textbox', { name: 'collections.name' })
    expect(freshNameInput).toHaveValue('')
    fireEvent.change(freshNameInput, { target: { value: '  Receipts  ' } })
    fireEvent.click(within(collections).getByRole('button', { name: 'collections.createAction' }))
    await waitFor(() =>
      expect(mocks.createFolder).toHaveBeenCalledWith(
        { name: 'Receipts', parent_id: null },
        { tenantId: 'tenant-1', userId: 'user-1' }
      )
    )
    expect(
      await within(collections).findByRole('button', { name: 'collections.newFolder' })
    ).toBeInTheDocument()

    fireEvent.click(within(collections).getByRole('button', { name: 'collections.newFolder' }))
    fireEvent.change(within(collections).getByRole('textbox', { name: 'collections.name' }), {
      target: { value: 'Old account draft' },
    })
    act(() => {
      localStorage.setItem('sara.active-workspace:user-1', 'tenant-2')
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'sara.active-workspace:user-1', newValue: 'tenant-2' })
      )
    })
    expect(screen.queryByRole('textbox', { name: 'collections.name' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'filters.title' }))
    const nextCollections = screen.getByRole('group', { name: 'collections.title' })
    fireEvent.click(within(nextCollections).getByRole('button', { name: 'collections.newFolder' }))
    expect(within(nextCollections).getByRole('textbox', { name: 'collections.name' })).toHaveValue(
      ''
    )
    expect(mocks.createFolder).toHaveBeenCalledTimes(1)
    localStorage.removeItem('sara.active-workspace:user-1')
  }, 20_000)

  it('creates a desktop rail folder once, selects it, and cancels stale drafts', async () => {
    setViewportWidth(1440)
    localStorage.setItem('sara.active-workspace:user-1', 'tenant-1')
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    mocks.listFolders.mockResolvedValueOnce({ items: testFolders }).mockResolvedValue({
      items: [...testFolders, { id: 'folder-new', name: 'Receipts', parent_id: null }],
    })
    mocks.createFolder.mockResolvedValue({ id: 'folder-new', name: 'Receipts', parent_id: null })

    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    let rail = screen.getByRole('complementary', { name: 'collections.title' })
    fireEvent.click(within(rail).getByRole('button', { name: 'collections.newFolder' }))
    let input = within(rail).getByRole('textbox', { name: 'collections.name' })
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'Discard me' } })
    fireEvent.pointerDown(within(rail).getByRole('button', { name: 'collections.newFolder' }))
    fireEvent.click(within(rail).getByRole('button', { name: 'collections.newFolder' }))
    expect(within(rail).getByRole('textbox', { name: 'collections.name' })).toHaveValue(
      'Discard me'
    )
    expect(mocks.createFolder).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(within(rail).queryByRole('textbox', { name: 'collections.name' })).toBeNull()
    expect(mocks.createFolder).not.toHaveBeenCalled()

    fireEvent.click(within(rail).getByRole('button', { name: 'collections.newFolder' }))
    input = within(rail).getByRole('textbox', { name: 'collections.name' })
    fireEvent.change(input, { target: { value: '  Receipts  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.blur(input)
    await waitFor(() =>
      expect(mocks.createFolder).toHaveBeenCalledWith(
        { name: 'Receipts', parent_id: null },
        { tenantId: 'tenant-1', userId: 'user-1' }
      )
    )
    expect(mocks.createFolder).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('heading', { name: 'Receipts' })).toBeInTheDocument()

    rail = screen.getByRole('complementary', { name: 'collections.title' })
    fireEvent.click(within(rail).getByRole('button', { name: 'collections.newFolder' }))
    fireEvent.change(within(rail).getByRole('textbox', { name: 'collections.name' }), {
      target: { value: 'Old workspace draft' },
    })
    act(() => {
      localStorage.setItem('sara.active-workspace:user-1', 'tenant-2')
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'sara.active-workspace:user-1', newValue: 'tenant-2' })
      )
    })
    rail = screen.getByRole('complementary', { name: 'collections.title' })
    expect(within(rail).queryByRole('textbox', { name: 'collections.name' })).toBeNull()
    fireEvent.click(within(rail).getByRole('button', { name: 'collections.newFolder' }))
    expect(within(rail).getByRole('textbox', { name: 'collections.name' })).toHaveValue('')
    expect(mocks.createFolder).toHaveBeenCalledTimes(1)
    localStorage.removeItem('sara.active-workspace:user-1')
  }, 20_000)

  it('invalidates list, folders, and detail reads after a folder move', async () => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    mocks.getAsset.mockResolvedValue({ ...detail('alpha'), folders: [testFolders[0]] })
    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'mobile.selectFiles' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /selection\.selectAsset/ }))
    await chooseOption(
      screen.getByRole('combobox', { name: 'selection.addToFolder' }),
      'Destination'
    )
    fireEvent.click(screen.getByText('actions.applyFolder'))

    await waitFor(() =>
      expect(mocks.updateAsset).toHaveBeenCalledWith(
        'alpha',
        { folder_ids: ['folder-user', 'folder-destination'] },
        { tenantId: 'tenant-1', userId: 'user-1' }
      )
    )
    await waitFor(() => expect(mocks.listAssets).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(mocks.listFolders).toHaveBeenCalledTimes(2))

    const row = container.querySelector('[data-dam-row]') as HTMLElement
    fireEvent.mouseEnter(row)
    await waitFor(() => expect(mocks.getAsset).toHaveBeenCalledTimes(2))
  })

  it('reports partial folder additions and blocks a late bulk tag after a workspace switch', async () => {
    setViewportWidth(1440)
    const client = createClient()
    mocks.listAssets.mockResolvedValue({
      items: [asset('alpha', 'Alpha'), asset('beta', 'Beta')],
      next_cursor: null,
    })
    mocks.getAsset.mockImplementation(async (id: string) => ({
      ...detail(id),
      folders: [testFolders[0]],
    }))
    mocks.updateAsset
      .mockResolvedValueOnce(detail('alpha'))
      .mockRejectedValueOnce(new Error('busy'))

    const { container } = renderDam(client)
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'selection.selectAll' }))
    const bulkActions = container.querySelector('.damDesktopBulkActions') as HTMLElement
    fireEvent.click(within(bulkActions).getByRole('button', { name: 'selection.addToFolder' }))
    const folderPopover = await screen.findByRole('dialog', { name: 'selection.addToFolder' })
    const folderSelect = within(folderPopover).getByRole('combobox', {
      name: 'selection.addToFolder',
    })
    await chooseOption(folderSelect, 'Destination')
    fireEvent.click(within(folderPopover).getByRole('button', { name: 'actions.applyFolder' }))

    await waitFor(() => expect(mocks.updateAsset).toHaveBeenCalledTimes(2))
    for (const [index, id] of ['alpha', 'beta'].entries()) {
      expect(mocks.updateAsset).toHaveBeenNthCalledWith(
        index + 1,
        id,
        { folder_ids: ['folder-user', 'folder-destination'] },
        { tenantId: 'tenant-1', userId: 'user-1' }
      )
    }
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: 'destructive', title: 'selection.folderAddPartial 1' })
      )
    )
    const failureDetails = render(mocks.toast.mock.calls[0][0].description)
    expect(failureDetails.getByText('selection.bulkResult 1 1')).toBeInTheDocument()
    expect(failureDetails.getByText('selection.failureDetail File beta busy')).toBeInTheDocument()
    failureDetails.unmount()
    expect(folderSelect).toHaveTextContent('Destination')

    vi.spyOn(client, 'invalidateQueries').mockRejectedValueOnce(new Error('refresh unavailable'))
    fireEvent.click(within(bulkActions).getByRole('button', { name: 'selection.addTag' }))
    const tagPopover = await screen.findByRole('dialog', { name: 'selection.addTag' })
    const tagInput = within(tagPopover).getByRole('textbox', { name: 'selection.addTag' })
    fireEvent.change(tagInput, {
      target: { value: 'review' },
    })
    fireEvent.click(within(tagPopover).getByRole('button', { name: 'actions.applyTag' }))
    await waitFor(() => expect(mocks.updateAsset).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(2))
    const refreshDetails = render(mocks.toast.mock.calls[1][0].description)
    expect(refreshDetails.getByText('selection.bulkResult 2 0')).toBeInTheDocument()
    expect(
      refreshDetails.getByText('selection.refreshFailed refresh unavailable')
    ).toBeInTheDocument()
    refreshDetails.unmount()

    const pendingDetail = deferred<AssetDetail>()
    mocks.getAsset.mockReturnValueOnce(pendingDetail.promise)
    fireEvent.change(tagInput, {
      target: { value: 'review' },
    })
    fireEvent.click(within(tagPopover).getByRole('button', { name: 'actions.applyTag' }))
    await waitFor(() => expect(mocks.getAsset).toHaveBeenCalledTimes(5))
    act(() => {
      localStorage.setItem('sara.active-workspace:user-1', 'tenant-2')
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'sara.active-workspace:user-1', newValue: 'tenant-2' })
      )
    })
    await act(async () => pendingDetail.resolve(detail('alpha')))
    expect(mocks.updateAsset).toHaveBeenCalledTimes(4)
    expect(mocks.toast).toHaveBeenCalledTimes(2)
    localStorage.removeItem('sara.active-workspace:user-1')
  })

  it('keeps compact desktop actions available and moves selected files only after choosing a destination', async () => {
    setViewportWidth(1440)
    mocks.listAssets.mockResolvedValue({
      items: [asset('alpha', 'Alpha'), asset('beta', 'Beta')],
      next_cursor: null,
    })
    mocks.getAsset.mockImplementation(async (id: string) => ({
      ...detail(id),
      folders: [testFolders[0]],
    }))
    const firstMove = deferred<AssetDetail>()
    mocks.updateAsset
      .mockReturnValueOnce(firstMove.promise)
      .mockRejectedValueOnce(new Error('move blocked'))

    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'selection.selectAll' }))
    const bulkActions = container.querySelector('.damDesktopBulkActions') as HTMLElement
    expect(within(bulkActions).getByText('selection.selected 2')).toBeInTheDocument()
    expect(
      within(bulkActions).getByRole('button', { name: 'selection.addTag' })
    ).toBeInTheDocument()
    expect(
      within(bulkActions).getByRole('button', { name: 'selection.addToFolder' })
    ).toBeInTheDocument()
    expect(
      within(bulkActions).getByRole('button', { name: 'actions.deleteSelected' })
    ).toBeInTheDocument()

    fireEvent.click(within(bulkActions).getByRole('button', { name: 'selection.moveToFolder' }))
    expect(mocks.updateAsset).not.toHaveBeenCalled()
    const moveChoices = await screen.findByRole('dialog', { name: 'selection.moveToFolder' })
    fireEvent.click(within(moveChoices).getByRole('button', { name: 'Destination' }))
    await waitFor(() => expect(mocks.updateAsset).toHaveBeenCalledTimes(1))
    expect(bulkActions).toHaveAttribute('aria-busy', 'true')
    expect(within(moveChoices).getByRole('button', { name: 'AI-Employees' })).toBeDisabled()
    fireEvent.click(within(moveChoices).getByRole('button', { name: 'AI-Employees' }))
    fireEvent.click(within(moveChoices).getByRole('button', { name: 'Destination' }))
    expect(mocks.updateAsset).toHaveBeenCalledTimes(1)
    expect(
      within(bulkActions).getByRole('button', { name: 'selection.clearSelection' })
    ).toBeDisabled()
    await act(async () => firstMove.resolve(detail('alpha')))
    await waitFor(() => expect(mocks.updateAsset).toHaveBeenCalledTimes(2))
    for (const [index, id] of ['alpha', 'beta'].entries()) {
      expect(mocks.updateAsset).toHaveBeenNthCalledWith(
        index + 1,
        id,
        { folder_ids: ['folder-destination'] },
        { tenantId: 'tenant-1', userId: 'user-1' }
      )
    }
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: 'destructive', title: 'selection.movePartial' })
      )
    )
    const moveResult = render(mocks.toast.mock.calls[0][0].description)
    expect(moveResult.getByText('selection.moveResult 1 1')).toBeInTheDocument()
    expect(moveResult.getByText('selection.failureDetail Beta move blocked')).toBeInTheDocument()
    moveResult.unmount()
    expect(within(bulkActions).getByText('selection.selected 1')).toBeInTheDocument()
    await waitFor(() => expect(bulkActions).toHaveAttribute('aria-busy', 'false'))
    expect(
      within(bulkActions).getByRole('button', { name: 'selection.clearSelection' })
    ).toBeEnabled()

    fireEvent.click(within(bulkActions).getByRole('button', { name: 'selection.clearSelection' }))
    expect(container.querySelector('.damDesktopBulkActions')).toBeNull()
    expect(mocks.updateAsset).toHaveBeenCalledTimes(2)
  })

  it('replaces mobile selected folders per file, retains failures, and retries Unfiled without repeating successes', async () => {
    const filed = [asset('alpha', 'Alpha'), asset('beta', 'Beta')].map((item) => ({
      ...item,
      folders: [testFolders[0]],
    }))
    mocks.listAssets.mockResolvedValue({ items: filed, next_cursor: null })
    mocks.updateAsset
      .mockResolvedValueOnce(detail('alpha'))
      .mockRejectedValueOnce(new Error('busy'))

    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    const mobile = screen.getByRole('region', { name: 'page.title' })
    await waitFor(() => expect(mocks.listFolders).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'mobile.selectFiles' }))
    fireEvent.click(screen.getByRole('button', { name: 'mobile.selectLoaded' }))
    expect(within(mobile).getByText('selection.selected 2')).toBeInTheDocument()
    fireEvent.click(
      within(screen.getByRole('toolbar', { name: 'mobile.selectionActions' })).getByRole('button', {
        name: 'mobile.move',
      })
    )
    expect(screen.getByRole('dialog')).toHaveTextContent('mobile.moveFiles 2')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Destination' }))

    await waitFor(() => expect(mocks.updateAsset).toHaveBeenCalledTimes(2))
    expect(mocks.updateAsset).toHaveBeenNthCalledWith(
      1,
      'alpha',
      { folder_ids: ['folder-destination'] },
      { tenantId: 'tenant-1', userId: 'user-1' }
    )
    expect(mocks.updateAsset).toHaveBeenNthCalledWith(
      2,
      'beta',
      { folder_ids: ['folder-destination'] },
      { tenantId: 'tenant-1', userId: 'user-1' }
    )
    await waitFor(() =>
      expect(within(mobile).getByText('selection.selected 1')).toBeInTheDocument()
    )
    expect(screen.getByRole('dialog')).toHaveTextContent('mobile.moveFiles 1')
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'desktop.unfiled' })
    )
    await waitFor(() => expect(mocks.updateAsset).toHaveBeenCalledTimes(3))
    expect(mocks.updateAsset).toHaveBeenLastCalledWith(
      'beta',
      { folder_ids: [] },
      { tenantId: 'tenant-1', userId: 'user-1' }
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('replaces desktop row folders, supports Unfiled, and preserves scope on failed or deferred moves', async () => {
    setViewportWidth(1440)
    const filedAsset = { ...asset('alpha', 'Alpha'), folders: [testFolders[0], testFolders[4]] }
    mocks.listAssets.mockResolvedValue({ items: [filedAsset], next_cursor: null })
    mocks.getAsset.mockResolvedValue({ ...detail('alpha'), folders: filedAsset.folders })

    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    await waitFor(() => expect(mocks.listFolders).toHaveBeenCalledTimes(1))

    const chooseMove = async (destination: string) => {
      // The row's own menu: the file panel has a menu button of the same name.
      const menuButton = within(container.querySelector('[data-dam-row]') as HTMLElement).getByRole('button', {
        name: 'actions.more',
      })
      menuButton.focus()
      fireEvent.keyDown(menuButton, { key: 'ArrowDown' })
      const moveTrigger = await screen.findByRole('menuitem', { name: 'selection.moveToFolder' })
      fireEvent.keyDown(moveTrigger, { key: 'ArrowRight' })
      fireEvent.click(await screen.findByRole('menuitem', { name: destination }))
    }

    await chooseMove('Destination')
    await waitFor(() =>
      expect(mocks.updateAsset).toHaveBeenCalledWith(
        'alpha',
        {
          folder_ids: ['folder-destination'],
        },
        { tenantId: 'tenant-1', userId: 'user-1' }
      )
    )
    expect(mocks.updateAsset).toHaveBeenCalledTimes(1)

    mocks.getAsset.mockResolvedValue({ ...detail('alpha'), folders: [testFolders[4]] })
    await chooseMove('desktop.unfiled')
    await waitFor(() =>
      expect(mocks.updateAsset).toHaveBeenLastCalledWith(
        'alpha',
        { folder_ids: [] },
        { tenantId: 'tenant-1', userId: 'user-1' }
      )
    )

    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    await waitFor(() => expect(container.querySelector('.damDesktopInspector')).toBeInTheDocument())
    mocks.getAsset.mockResolvedValue({ ...detail('alpha'), folders: [] })
    mocks.updateAsset.mockRejectedValueOnce(new Error('move rejected'))
    await chooseMove('Destination')
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'destructive',
          title: 'actions.moveFailed',
        })
      )
    )
    expect(container.querySelector('.damDesktopInspector')).toBeInTheDocument()
    expect(window.location.search).toBe('?asset=alpha')

    const pendingPatch = deferred<AssetDetail>()
    mocks.getAsset.mockImplementation(async (id: string) =>
      id === 'beta' ? detail('beta') : { ...detail('alpha'), folders: [] }
    )
    mocks.updateAsset.mockReturnValueOnce(pendingPatch.promise)
    await chooseMove('Destination')
    await waitFor(() => expect(mocks.updateAsset).toHaveBeenCalledTimes(4))
    act(() => {
      window.history.pushState({}, '', '?asset=beta')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await waitFor(() => expect(screen.getByText('File beta')).toBeInTheDocument())
    await act(async () => pendingPatch.resolve(detail('alpha')))
    expect(window.location.search).toBe('?asset=beta')
    expect(container.querySelector('.damDesktopInspector')).toBeInTheDocument()

    const pendingDetail = deferred<AssetDetail>()
    mocks.getAsset.mockReturnValueOnce(pendingDetail.promise)
    await chooseMove('Destination')
    act(() => {
      localStorage.setItem('sara.active-workspace:user-1', 'tenant-2')
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'sara.active-workspace:user-1', newValue: 'tenant-2' })
      )
    })
    await act(async () => pendingDetail.resolve({ ...detail('alpha'), folders: [] }))
    expect(mocks.updateAsset).toHaveBeenCalledTimes(4)
    localStorage.removeItem('sara.active-workspace:user-1')
  }, 20_000)

  it('opens desktop row shortcuts for the clicked asset without saving or uploading', async () => {
    setViewportWidth(1440)
    const pendingAlpha = deferred<AssetDetail>()
    mocks.listAssets.mockResolvedValue({
      items: [asset('alpha', 'Alpha'), asset('beta', 'Beta')],
      next_cursor: null,
    })
    mocks.getAsset.mockImplementation((id: string) =>
      id === 'alpha' ? pendingAlpha.promise : Promise.resolve(detail(id))
    )

    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    const menuFor = (name: string) => {
      const row = Array.from(container.querySelectorAll('[data-dam-row]')).find((candidate) =>
        candidate.textContent?.includes(name)
      ) as HTMLElement
      const trigger = within(row).getByRole('button', { name: 'actions.more' })
      trigger.focus()
      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    }

    menuFor('Alpha')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'mobile.editDisplayTitle' }))
    expect(mocks.updateAsset).not.toHaveBeenCalled()
    expect(mocks.createVersion).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Beta' }))
    // Beta's panel starts with Details closed: the title field is there once the reader opens it.
    await expandDetailsSection()
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'details.title' })).toHaveValue('File beta')
    )
    expect(screen.getByRole('textbox', { name: 'details.title' })).not.toHaveFocus()
    await act(async () => pendingAlpha.resolve(detail('alpha')))
    expect(screen.getByRole('textbox', { name: 'details.title' })).not.toHaveFocus()

    menuFor('Beta')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'mobile.editDisplayTitle' }))
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'details.title' })).toHaveFocus()
    )
    expect(screen.getByRole('textbox', { name: 'details.title' })).toHaveValue('File beta')

    menuFor('Alpha')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'mobile.editDisplayTitle' }))
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'details.title' })).toHaveValue('File alpha')
    )
    expect(screen.getByRole('textbox', { name: 'details.title' })).toHaveFocus()

    // The version field lives in its own closed section until it is opened.
    fireEvent.click(screen.getByRole('button', { name: 'details.versions' }))
    const versionInput = screen.getByLabelText('details.uploadNewVersion') as HTMLInputElement
    fireEvent.change(versionInput, {
      target: { files: [new File(['old'], 'old.pdf', { type: 'application/pdf' })] },
    })
    menuFor('Beta')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'details.uploadNewVersion' }))
    await waitFor(() => expect(screen.getByLabelText('details.uploadNewVersion')).toHaveFocus())
    expect(screen.getByLabelText('details.uploadNewVersion')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'actions.addVersion' })).toBeDisabled()
    expect(mocks.updateAsset).not.toHaveBeenCalled()
    expect(mocks.createVersion).not.toHaveBeenCalled()
    expect(mocks.initUpload).not.toHaveBeenCalled()
  }, 20_000)

  it('focuses the first desktop title shortcut after menu dismissal and deferred detail', async () => {
    setViewportWidth(1440)
    const pendingDetail = deferred<AssetDetail>()
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    mocks.getAsset.mockReturnValue(pendingDetail.promise)

    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    const row = container.querySelector('[data-dam-row]') as HTMLElement
    const menuButton = within(row).getByRole('button', { name: 'actions.more' })
    menuButton.focus()
    fireEvent.keyDown(menuButton, { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'mobile.editDisplayTitle' }))
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(mocks.updateAsset).not.toHaveBeenCalled()

    await act(async () => pendingDetail.resolve(detail('alpha')))
    const titleInput = await screen.findByRole('textbox', { name: 'details.title' })
    await waitFor(() => expect(titleInput).toHaveFocus())
    expect(titleInput).toHaveValue('File alpha')
    expect(screen.getByRole('button', { name: 'details.sectionDetails' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(mocks.createVersion).not.toHaveBeenCalled()
  }, 20_000)
  // The inspector's Details section is one item of its accordion; closed sections are not mounted.
  const expandDetailsSection = async () =>
    fireEvent.click(await screen.findByRole('button', { name: 'details.sectionDetails' }))

  it('keeps file knowledge collapsed on narrow screens until expanded', async () => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    const { container } = renderDam(createClient(), { atomicContextEnabled: true })
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    await expandDetailsSection()
    const disclosure = await waitFor(() => {
      const blocks = document.querySelectorAll<HTMLElement>('[data-dam-knowledge]')
      expect(blocks).toHaveLength(1)
      return blocks[0]
    })
    expect(disclosure).toHaveAttribute('data-open', 'false')
    expect(screen.queryByTestId('dam-knowledge-panel')).not.toBeInTheDocument()

    fireEvent.click(within(disclosure).getByRole('button', { name: 'details.aiKnowledgeTitle' }))
    await waitFor(() => expect(disclosure).toHaveAttribute('data-open', 'true'))
    expect(screen.getAllByTestId('dam-knowledge-panel')[0]).toBeInTheDocument()
  })

  it('keeps file knowledge open by default on desktop', async () => {
    setViewportWidth(1440)
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    const { container } = renderDam(createClient(), { atomicContextEnabled: true })
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    expect(await screen.findByRole('button', { name: 'details.sectionDetails' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    // The Details section is closed, so nothing has asked Core for this file's knowledge yet.
    expect(screen.queryByTestId('dam-knowledge-panel')).not.toBeInTheDocument()

    await expandDetailsSection()
    expect(await screen.findByTestId('dam-knowledge-panel')).toBeInTheDocument()
    expect(document.querySelector('[data-dam-knowledge]')).toHaveAttribute('data-open', 'true')
  })

  it('requires confirmation before deleting a file from the detail sheet', async () => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    const { container } = renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    const detailDialog = await screen.findByRole('dialog')
    await within(detailDialog).findByRole('button', { name: 'preview.title' })
    fireEvent.keyDown(within(detailDialog).getByLabelText('actions.more'), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'actions.deleteFile' }))

    expect(await screen.findByText('delete.fileTitle File alpha')).toBeInTheDocument()
    expect(mocks.deleteAsset).not.toHaveBeenCalled()
  })

  it.each([9, -9])('opens Quick Look on pointer-up after a %ipx tap wobble', async (dx) => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    const preview = await within(await screen.findByRole('dialog')).findByRole('button', {
      name: /^preview\.title: /,
    })
    preview.setPointerCapture = vi.fn()
    preview.hasPointerCapture = vi.fn(() => false)

    touchPointer(preview, 'pointerdown', 100)
    touchPointer(preview, 'pointermove', 100 + dx)
    touchPointer(preview, 'pointerup', 100 + dx)

    expect(preview.setPointerCapture).toHaveBeenCalledWith(1)
    expect(screen.getByTestId('dam-quicklook-open')).toBeInTheDocument()
  })

  it('suppresses a compatibility click following a direct touch open', async () => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    const preview = await within(await screen.findByRole('dialog')).findByRole('button', {
      name: /^preview\.title: /,
    })
    preview.setPointerCapture = vi.fn()
    preview.hasPointerCapture = vi.fn(() => false)

    touchPointer(preview, 'pointerdown', 100)
    touchPointer(preview, 'pointermove', 109)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
    act(() => {
      touchPointer(preview, 'pointerup', 109)
      preview.dispatchEvent(click)
    })

    expect(click.defaultPrevented).toBe(true)
    expect(screen.getByTestId('dam-quicklook-open')).toBeInTheDocument()
  })

  it('suppresses Quick Look after a real horizontal swipe that returns to the same file', async () => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    const preview = await within(await screen.findByRole('dialog')).findByRole('button', {
      name: /^preview\.title: /,
    })
    preview.setPointerCapture = vi.fn()
    preview.hasPointerCapture = vi.fn(() => false)

    touchPointer(preview, 'pointerdown', 100)
    touchPointer(preview, 'pointermove', 70)
    touchPointer(preview, 'pointerup', 70)
    fireEvent.click(preview, { detail: 1 })

    expect(screen.queryByTestId('dam-quicklook-open')).not.toBeInTheDocument()
    expect(preview).toHaveStyle({ transform: 'translate3d(0px, 0, 0)' })
  })

  it('suppresses Quick Look and moves one file after a committed swipe', async () => {
    mocks.listAssets.mockResolvedValue({
      items: [asset('alpha', 'Alpha'), asset('beta', 'Beta')],
      next_cursor: null,
    })
    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    const preview = await within(await screen.findByRole('dialog')).findByRole('button', {
      name: /^preview\.title: /,
    })
    preview.setPointerCapture = vi.fn()
    preview.hasPointerCapture = vi.fn(() => false)

    touchPointer(preview, 'pointerdown', 120)
    touchPointer(preview, 'pointermove', 40)
    touchPointer(preview, 'pointerup', 40)
    fireEvent.click(preview, { detail: 1 })

    expect(screen.queryByTestId('dam-quicklook-open')).not.toBeInTheDocument()
    await within(await screen.findByRole('dialog')).findByText('File beta')
  })

  it.each(['Enter', ' '])('keeps keyboard %s opening Quick Look', async (key) => {
    mocks.listAssets.mockResolvedValue({ items: [asset('alpha', 'Alpha')], next_cursor: null })
    renderDam()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    const preview = await within(await screen.findByRole('dialog')).findByRole('button', {
      name: /^preview\.title: /,
    })
    fireEvent.keyDown(preview, { key })
    expect(screen.getByTestId('dam-quicklook-open')).toBeInTheDocument()
  })
})
