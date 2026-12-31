import { act, render, screen, waitFor } from '@testing-library/react'
import { DamAssetImage } from './DamAssetImage'

const { fetchAssetFile } = vi.hoisted(() => ({ fetchAssetFile: vi.fn() }))
vi.mock('@/lib/api/assets', () => ({ assetsAPI: { fetchAssetFile } }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

const image = {
  id: 'image-1',
  mime: 'image/png',
  status: 'ready',
  size_bytes: 20_000,
  current_version: 1,
  original_filename: 'photo.png',
}

const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])

describe('DAM image thumbnails', () => {
  beforeEach(() => {
    fetchAssetFile.mockReset()
    class URLWithBlob extends URL {
      static createObjectURL = vi.fn(() => 'blob:photo')
      static revokeObjectURL = vi.fn()
    }
    vi.stubGlobal('URL', URLWithBlob)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('prefers the signed generated thumbnail even when its original exceeds the list cap', async () => {
    const { container } = render(
      <DamAssetImage
        asset={{
          ...image,
          size_bytes: 900_000,
          original_image_url: 'https://signed.example/original.png',
          thumbnail_image_url: 'https://signed.example/thumb.webp',
        }}
        thumbnail
      >
        <span>icon</span>
      </DamAssetImage>
    )
    await waitFor(() =>
      expect(container.querySelector('img')).toHaveAttribute(
        'src',
        'https://signed.example/thumb.webp'
      )
    )
    expect(fetchAssetFile).not.toHaveBeenCalled()
    expect(container.firstElementChild).not.toHaveAttribute('title')
  })

  it('uses Core-authorized original URL without a per-row download request', async () => {
    const { container } = render(
      <DamAssetImage
        asset={{
          ...image,
          size_bytes: null,
          original_image_url: 'https://signed.example/photo.png',
        }}
        thumbnail
      >
        <span>icon</span>
      </DamAssetImage>
    )
    await waitFor(() =>
      expect(container.querySelector('img')).toHaveAttribute(
        'src',
        'https://signed.example/photo.png'
      )
    )
    expect(fetchAssetFile).not.toHaveBeenCalled()
  })

  it('shows a ready PNG only after fetching its signed original bytes', async () => {
    fetchAssetFile.mockResolvedValue({
      blob: new Blob([pngBytes], { type: 'image/png' }),
      filename: 'photo.png',
      mime: 'image/png',
    })
    const { container, unmount } = render(
      <DamAssetImage asset={image} thumbnail>
        <span>icon</span>
      </DamAssetImage>
    )
    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'blob:photo'))
    expect(fetchAssetFile).toHaveBeenCalledWith('image-1')
    unmount()
  })

  it('keeps the type icon for images above the explicit thumbnail cap', () => {
    render(
      <DamAssetImage asset={{ ...image, size_bytes: 300_000 }} thumbnail>
        <span>icon</span>
      </DamAssetImage>
    )
    expect(screen.getByText('icon')).toBeInTheDocument()
    expect(fetchAssetFile).not.toHaveBeenCalled()
  })

  it('uses original bytes outside thumbnail mode even when a derivative is available', async () => {
    fetchAssetFile.mockResolvedValue({
      blob: new Blob([pngBytes], { type: 'image/png' }),
      filename: 'photo.png',
      mime: 'image/png',
    })
    const { container, unmount } = render(
      <DamAssetImage asset={{ ...image, thumbnail_image_url: 'https://signed.example/thumb.webp' }}>
        <span>icon</span>
      </DamAssetImage>
    )
    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'blob:photo'))
    expect(fetchAssetFile).toHaveBeenCalledWith('image-1')
    unmount()
  })

  it('keeps a loading message until an original resolves and shows unavailable only after failure', async () => {
    let resolveFirst!: (file: { blob: Blob; filename: string; mime: string }) => void
    let rejectSecond!: (error: Error) => void
    fetchAssetFile
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecond = reject
          })
      )

    const preview = (asset: typeof image) => (
      <DamAssetImage
        key={`${asset.id}:${asset.current_version}`}
        asset={asset}
        loadingFallback={<span>preview loading</span>}
      >
        <span>preview unavailable</span>
      </DamAssetImage>
    )
    const { container, rerender, unmount } = render(preview(image))
    expect(screen.getByText('preview loading')).toBeInTheDocument()
    expect(screen.queryByText('preview unavailable')).not.toBeInTheDocument()

    await act(async () => {
      resolveFirst({
        blob: new Blob([pngBytes], { type: 'image/png' }),
        filename: 'photo.png',
        mime: 'image/png',
      })
    })
    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'blob:photo'))

    rerender(preview({ ...image, id: 'image-2' }))
    expect(screen.getByText('preview loading')).toBeInTheDocument()
    expect(container.querySelector('img')).toBeNull()
    await act(async () => rejectSecond(new Error('source unavailable')))
    expect(screen.getByText('preview unavailable')).toBeInTheDocument()
    expect(screen.queryByText('preview loading')).not.toBeInTheDocument()
    unmount()
  })
})
