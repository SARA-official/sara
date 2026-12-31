import { createRef } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { AssetListItem } from '@/lib/api/assets'
import { DamDesktopLibrary, type DamDesktopLibraryProps } from './DamDesktopLibrary'

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) =>
    key === 'lifecycle.ingesting' ? 'Ingestion pending' : key,
}))

const pendingAsset: AssetListItem = {
  id: 'asset-1',
  owner_id: 'owner-1',
  title: 'Example',
  description: 'Complete description remains in details',
  original_filename: 'example.pdf',
  mime: 'application/pdf',
  size_bytes: 53_000,
  current_version: 1,
  status: 'ingesting',
  created_at: '2026-10-02T12:00:00.000Z',
  updated_at: '2026-10-02T12:00:00.000Z',
  type: 'document',
  tags: [],
  folders: [],
  entity_links: [],
  current_version_info: null,
}

describe('DAM desktop grid card', () => {
  it('keeps a pending file, its facts, and its distinct open and selection controls accessible', () => {
    const onOpenAsset = vi.fn()
    const onQuickLook = vi.fn()
    const onToggleAssetSelection = vi.fn()
    const onToggleVisibleSelection = vi.fn()
    const onAction = vi.fn()
    const props: DamDesktopLibraryProps = {
      items: [
        pendingAsset,
        {
          ...pendingAsset,
          id: 'asset-2',
          title: 'Already.pdf',
          original_filename: 'already.pdf',
        },
      ],
      viewMode: 'grid',
      selectedAssetIds: new Set(),
      detailAssetId: null,
      sortField: null,
      sortDirection: null,
      hasActiveFilters: false,
      isLoading: false,
      listError: null,
      isLoadingMore: false,
      hasNextPage: false,
      allVisibleSelected: false,
      someVisibleSelected: false,
      listScrollRef: createRef<HTMLDivElement>(),
      loadMoreRef: createRef<HTMLDivElement>(),
      getDateGroup: () => ({ key: 'today', label: 'Today' }),
      dateGroupCounts: new Map(),
      assetTitle: (asset) => asset.title || asset.original_filename,
      formatBytes: () => '53 KB',
      formatShortDate: () => 'Oct 2',
      onListScroll: vi.fn(),
      onClearFilters: vi.fn(),
      onUpload: vi.fn(),
      onRetry: vi.fn(),
      onLoadMore: vi.fn(),
      onToggleSort: vi.fn(),
      onToggleVisibleSelection,
      onToggleAssetSelection,
      onPrefetchAsset: vi.fn(),
      onOpenAsset,
      onQuickLook,
      renderActionMenu: () => (
        <button type="button" onClick={onAction}>
          Actions
        </button>
      ),
    }

    const { rerender } = render(<DamDesktopLibrary {...props} />)

    const card = screen
      .getByRole('button', { name: 'Example' })
      .closest('[data-dam-row]') as HTMLElement
    expect(card.textContent).toContain('Example.pdf')
    const alreadyCard = screen
      .getByRole('button', { name: 'Already.pdf' })
      .closest('[data-dam-row]') as HTMLElement
    expect(alreadyCard.textContent).toContain('Already.pdf')
    expect(alreadyCard.textContent).not.toContain('Already.pdf.pdf')
    expect(within(card).getByText('53 KB · Oct 2')).toBeInTheDocument()
    expect(within(card).getByText('Ingestion pending')).toBeInTheDocument()
    expect(props.listScrollRef.current).toHaveAttribute('data-radix-scroll-area-viewport')
    expect(props.listScrollRef.current).toHaveStyle({ overflowY: 'auto' })
    fireEvent.scroll(props.listScrollRef.current!)
    expect(props.onListScroll).toHaveBeenCalledOnce()

    const open = within(card).getByRole('button', { name: 'Example' })
    fireEvent.click(open)
    expect(onOpenAsset).toHaveBeenCalledOnce()
    expect(onOpenAsset).toHaveBeenCalledWith('asset-1')
    fireEvent.keyDown(open, { key: ' ' })
    expect(onQuickLook).toHaveBeenCalledOnce()
    expect(onQuickLook).toHaveBeenCalledWith('asset-1')

    fireEvent.click(within(card).getByRole('checkbox'))
    expect(onToggleAssetSelection).toHaveBeenCalledOnce()
    expect(onToggleAssetSelection).toHaveBeenCalledWith('asset-1', true)
    fireEvent.click(within(card).getByRole('button', { name: 'Actions' }))
    expect(onAction).toHaveBeenCalledOnce()
    expect(onOpenAsset).toHaveBeenCalledTimes(1)

    rerender(<DamDesktopLibrary {...props} viewMode="list" />)
    const listRow = screen.getByRole('button', { name: 'Example' }).closest('[data-dam-row]')!
    const iconSlot = listRow.querySelector('.damDesktopIconSlot')!
    expect(within(iconSlot as HTMLElement).getByRole('checkbox')).toBeInTheDocument()
    fireEvent.click(within(iconSlot as HTMLElement).getByRole('checkbox'))
    expect(onToggleAssetSelection).toHaveBeenCalledWith('asset-1', true)
    expect(onOpenAsset).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('checkbox', { name: 'selection.selectAll' }))
    expect(onToggleVisibleSelection).toHaveBeenCalledWith(true)
    expect(onOpenAsset).toHaveBeenCalledTimes(1)
  })
})
