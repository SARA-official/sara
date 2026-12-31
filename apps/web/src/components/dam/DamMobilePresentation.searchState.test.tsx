import { createRef, useState, type ComponentProps } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AssetFolder, AssetListItem } from '@/lib/api/assets'
import { DamMobilePresentation } from './DamMobilePresentation'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
  useTimeZone: () => 'UTC',
}))

const asset: AssetListItem = {
  id: 'asset-1',
  owner_id: 'owner-1',
  title: 'Example',
  description: null,
  original_filename: 'example.pdf',
  mime: 'application/pdf',
  size_bytes: 100,
  current_version: 1,
  status: 'ready',
  created_at: '2026-10-02T12:00:00.000Z',
  updated_at: '2026-10-02T12:00:00.000Z',
  type: 'document',
  tags: [],
  folders: [],
  entity_links: [],
  current_version_info: null,
}

function SearchStateHarness({
  scope = 'tenant-a:user-a',
  availableAssets = [asset],
  availableFolders = [{ id: 'folder-1', name: 'Archive' }],
  onQuickLook = vi.fn(),
  onDownloadAsset = vi.fn(),
  onDeleteAsset = vi.fn(),
  onMoveAsset = vi.fn(),
  onOpenAsset = vi.fn(),
  onToggleSelection = vi.fn(),
}: {
  scope?: string
  availableAssets?: AssetListItem[]
  availableFolders?: AssetFolder[]
  onQuickLook?: (id: string) => void
  onDownloadAsset?: (id: string) => void
  onDeleteAsset?: (id: string, label: string) => void
  onMoveAsset?: (id: string, folderId: string) => void
  onOpenAsset?: (id: string) => void
  onToggleSelection?: (id: string, selected: boolean) => void
}) {
  const [search, setSearch] = useState('')
  const props: ComponentProps<typeof DamMobilePresentation> = {
    title: 'Files',
    summary: '1 file',
    searchLabel: 'Search files',
    searchPlaceholder: 'Search names',
    viewLabel: 'View',
    listLabel: 'List',
    gridLabel: 'Grid',
    selectLabel: 'Select files',
    sortLabel: 'Sort files',
    uploadLabel: 'Upload',
    cancelSelectionLabel: 'Cancel',
    selectedCountLabel: (count) => `${count} selected`,
    locale: 'en',
    search,
    onSearchChange: setSearch,
    viewMode: 'list',
    onViewModeChange: vi.fn(),
    filterControls: <button type="button">Filter files</button>,
    onSelectLoaded: vi.fn(),
    onClearSelection: vi.fn(),
    onSortUpdated: vi.fn(),
    onUpload: vi.fn(),
    assets: availableAssets,
    folders: availableFolders,
    selectedAssetId: null,
    selectedAssetIds: new Set(),
    assetTitle: (item) => item.title ?? item.original_filename,
    selectAssetLabel: () => 'Select example',
    typeLabelForAsset: () => 'Document',
    formatBytes: () => '100 B',
    formatDate: () => 'Oct 2',
    getDateGroup: () => ({ key: 'today', label: 'Today' }),
    groupDateField: 'created_at',
    loadMoreRef: createRef<HTMLDivElement>(),
    onPrefetchAsset: vi.fn(),
    onOpenAsset,
    onQuickLook,
    onDownloadAsset,
    onMoveAsset,
    onMoveSelected: vi.fn(),
    onCreateAndMove: vi.fn(),
    onDeleteAsset,
    onDeleteSelected: vi.fn(),
    onToggleSelection,
    isLoading: false,
    isListSettled: true,
    listError: null,
    loadingLabel: 'Loading',
    emptyLabel: 'No files',
    emptyDescription: 'Try again',
    retryLabel: 'Retry',
    onRetry: vi.fn(),
    hasMore: false,
    isLoadingMore: false,
    loadMoreLabel: 'More',
    noMoreFilesLabel: 'End',
    onLoadMore: vi.fn(),
  }
  return <DamMobilePresentation key={scope} {...props} />
}

describe('DAM mobile header modes', () => {
  it('keeps the leading list selection control independent of opening its file', () => {
    const onOpenAsset = vi.fn()
    const onToggleSelection = vi.fn()
    render(<SearchStateHarness onOpenAsset={onOpenAsset} onToggleSelection={onToggleSelection} />)

    fireEvent.click(screen.getByRole('button', { name: 'Select files' }))
    const checkbox = screen.getByRole('checkbox', { name: 'Select example' })
    const row = checkbox.closest('[data-dam-row]')
    expect(row).not.toBeNull()
    expect(row?.firstElementChild).toBe(checkbox)

    fireEvent.click(checkbox)
    expect(onToggleSelection).toHaveBeenCalledWith('asset-1', true)
    expect(onOpenAsset).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Example' }))
    expect(onOpenAsset).toHaveBeenCalledWith('asset-1')
  })

  it('opens a truthful file action sheet and uses existing preview, move, download and delete intents', async () => {
    const onQuickLook = vi.fn()
    const onDownloadAsset = vi.fn()
    const onDeleteAsset = vi.fn()
    const onMoveAsset = vi.fn()
    const onOpenAsset = vi.fn()
    render(
      <SearchStateHarness
        onQuickLook={onQuickLook}
        onDownloadAsset={onDownloadAsset}
        onDeleteAsset={onDeleteAsset}
        onMoveAsset={onMoveAsset}
        onOpenAsset={onOpenAsset}
      />
    )

    const openActions = () =>
      fireEvent.click(screen.getByRole('button', { name: 'actions.more: Example' }))
    openActions()
    expect(screen.getByRole('dialog')).toHaveTextContent('Example')
    expect(screen.getByRole('dialog')).toHaveTextContent('Document · 100 B')
    expect(screen.getByRole('button', { name: /mobile.share/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /desktop.askSARA/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /mobile.star/ })).toBeDisabled()
    expect(onQuickLook).not.toHaveBeenCalled()
    expect(onMoveAsset).not.toHaveBeenCalled()
    expect(onDeleteAsset).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'preview.title' }))
    expect(onQuickLook).toHaveBeenCalledWith('asset-1')

    openActions()
    fireEvent.click(screen.getByRole('button', { name: /mobile.editDisplayTitle/ }))
    expect(onOpenAsset).toHaveBeenCalledWith('asset-1')

    openActions()
    fireEvent.click(screen.getByRole('button', { name: 'mobile.move' }))
    expect(onMoveAsset).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onMoveAsset).toHaveBeenCalledWith('asset-1', 'folder-1')

    openActions()
    fireEvent.click(screen.getByRole('button', { name: 'mobile.download' }))
    expect(onDownloadAsset).toHaveBeenCalledWith('asset-1')
    openActions()
    fireEvent.click(screen.getByRole('button', { name: 'mobile.delete' }))
    expect(onDeleteAsset).toHaveBeenCalledWith('asset-1', 'Example')
  })

  it('does not reopen a prior file action sheet when a filtered asset returns', () => {
    const { rerender } = render(<SearchStateHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'actions.more: Example' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    rerender(<SearchStateHarness availableAssets={[]} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    rerender(<SearchStateHarness availableAssets={[asset]} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps a new file move sheet when a dismissed older move resolves', async () => {
    let finishFirstMove!: (moved: boolean) => void
    const firstMove = new Promise<boolean>((resolve) => {
      finishFirstMove = resolve
    })
    const onMoveAsset = vi.fn().mockReturnValueOnce(firstMove)
    render(
      <SearchStateHarness
        availableAssets={[asset, { ...asset, id: 'asset-2', title: 'Second' }]}
        onMoveAsset={onMoveAsset}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'actions.more: Example' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'mobile.move' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'actions.cancel' })
    )

    fireEvent.click(screen.getByRole('button', { name: 'actions.more: Second' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'mobile.move' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('Second')
    await act(async () => finishFirstMove(true))
    expect(screen.getByRole('dialog')).toHaveTextContent('Second')
    expect(onMoveAsset).toHaveBeenCalledTimes(1)
  })

  it('shows every loaded Move destination below its parent despite child-first API order', async () => {
    const onMoveAsset = vi.fn()
    const availableFolders: AssetFolder[] = [
      { id: 'child-a', name: 'A child', parent_id: 'root-a' },
      { id: 'child-b', name: 'B child', parent_id: 'root-b' },
      { id: 'deep-a', name: 'A grandchild', parent_id: 'child-a' },
      { id: 'root-a', name: 'A root', parent_id: null },
      { id: 'root-b', name: 'B root', parent_id: null },
      { id: 'orphan', name: 'Orphan', parent_id: 'missing-parent' },
    ]
    render(<SearchStateHarness availableFolders={availableFolders} onMoveAsset={onMoveAsset} />)

    fireEvent.click(screen.getByRole('button', { name: 'actions.more: Example' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'mobile.move' }))
    const destinations = within(screen.getByRole('dialog')).getByRole('group', {
      name: 'mobile.chooseFolder',
    })
    expect(
      within(destinations)
        .getAllByRole('button')
        .map((button) => button.querySelector('span span')?.textContent)
    ).toEqual([
      'desktop.unfiled',
      'A root',
      'A child',
      'A grandchild',
      'B root',
      'B child',
      'Orphan',
      'collections.newFolder',
    ])
    const deepDestination = within(destinations).getByRole('button', { name: 'A grandchild' })
    expect(deepDestination.style.getPropertyValue('--sara-action-row-depth')).toBe('2')
    expect(within(destinations).getByRole('button', { name: 'Orphan' })).not.toBeDisabled()
    fireEvent.click(deepDestination)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onMoveAsset).toHaveBeenCalledWith('asset-1', 'deep-a')
  })

  it('restores idle tools on empty blur, preserves typed search through blur, and hides only the selection rail', () => {
    render(<SearchStateHarness />)
    const input = screen.getByRole('searchbox', { name: 'Search files' })
    expect(screen.getByRole('navigation', { name: 'desktop.scopes' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sort files' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Example' })).toBeInTheDocument()

    fireEvent.focus(input)
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sort files' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Filter files' })).not.toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'desktop.scopes' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Example' })).not.toBeInTheDocument()
    expect(screen.getByText('search.hint')).toBeInTheDocument()

    fireEvent.blur(input)
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sort files' })).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'desktop.scopes' })).toBeInTheDocument()

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'Exam' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('Exam')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'search.clear' }))
    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('navigation', { name: 'desktop.scopes' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sort files' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Select files' }))
    expect(screen.queryByRole('navigation', { name: 'desktop.scopes' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sort files' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Example' })).toBeInTheDocument()
  })

  it('keeps actual submitted searches in the focused empty surface and clears them on a scoped remount', () => {
    const { rerender } = render(<SearchStateHarness />)
    const input = screen.getByRole('searchbox', { name: 'Search files' })

    fireEvent.focus(input)
    expect(screen.queryByText('search.recent')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'End' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upload' })).not.toBeInTheDocument()

    fireEvent.change(input, { target: { value: '  Example  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue('  Example  ')
    expect(screen.getByRole('button', { name: 'Example' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'search.clear' }))
    expect(input).toHaveValue('')
    expect(screen.getByText('search.recent')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Example' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'End' })).not.toBeInTheDocument()

    const history = screen.getByRole('button', { name: 'Example' })
    fireEvent.blur(input, { relatedTarget: history })
    fireEvent.focus(history)
    expect(history).toBeInTheDocument()
    fireEvent.pointerDown(history)
    fireEvent.click(history)
    expect(input).toHaveValue('Example')
    expect(screen.queryByText('search.recent')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(input).toHaveValue('')

    fireEvent.focus(input)
    expect(screen.getByRole('button', { name: 'Example' })).toBeInTheDocument()
    for (let index = 0; index < 6; index += 1) {
      fireEvent.change(input, { target: { value: `Search ${index}` } })
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.click(screen.getByRole('button', { name: 'search.clear' }))
    }
    expect(screen.getByRole('button', { name: 'Example' })).toBeInTheDocument()
    rerender(<SearchStateHarness scope="tenant-b:user-b" />)
    const otherInput = screen.getByRole('searchbox', { name: 'Search files' })
    fireEvent.focus(otherInput)
    expect(screen.queryByText('search.recent')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Example' })).not.toBeInTheDocument()
  })
})
