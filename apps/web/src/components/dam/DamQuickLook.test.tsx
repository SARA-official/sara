import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AssetDetail } from '@/lib/api/assets'
import { DamQuickLook } from './DamQuickLook'

const { fetchAssetFile } = vi.hoisted(() => ({ fetchAssetFile: vi.fn() }))

vi.mock('@/lib/api/assets', () => ({ assetsAPI: { fetchAssetFile } }))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}))

const pdf = {
  id: 'pdf-1',
  title: 'Report',
  original_filename: 'report.pdf',
  mime: 'application/pdf',
  current_version: 1,
  current_text: null,
} as AssetDetail

const props = {
  open: true,
  asset: pdf,
  isLoading: false,
  current: 1,
  count: 1,
  canGoPrevious: false,
  canGoNext: false,
  onOpenChange: vi.fn(),
  onPrevious: vi.fn(),
  onNext: vi.fn(),
  onDownload: vi.fn(),
}

const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
const webpBytes = Uint8Array.from([82, 73, 70, 70, 4, 0, 0, 0, 87, 69, 66, 80])

describe('DAM PDF quick look', () => {
  beforeEach(() => {
    fetchAssetFile.mockReset()
    class URLWithBlob extends URL {
      static createObjectURL = vi.fn(() => 'blob:report')
      static revokeObjectURL = vi.fn()
    }
    vi.stubGlobal('URL', URLWithBlob)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows the fetched PDF when file bytes exist', async () => {
    fetchAssetFile.mockResolvedValue({
      blob: new Blob(['%PDF-1.7'], { type: 'application/pdf' }),
      filename: 'report.pdf',
      mime: 'application/pdf',
    })

    const { unmount } = render(<DamQuickLook {...props} />)

    const frame = await screen.findByTitle('Report')
    expect(frame).toHaveAttribute('src', 'blob:report')
    unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:report')
  })

  it('states that preview is unavailable when the signed object is missing', async () => {
    fetchAssetFile.mockRejectedValue(new Error('404'))

    render(<DamQuickLook {...props} />)

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('preview.fileUnavailable')
    )
    expect(screen.queryByTitle('Report')).not.toBeInTheDocument()
  })

  it('renders the original PNG bytes inline', async () => {
    fetchAssetFile.mockResolvedValue({
      blob: new Blob([pngBytes], { type: 'image/png' }),
      filename: 'photo.png',
      mime: 'image/png',
    })

    const { unmount } = render(
      <DamQuickLook
        {...props}
        asset={{ ...pdf, original_filename: 'photo.png', mime: 'image/png' }}
      />
    )

    const image = await screen.findByRole('img', { name: 'photo.png' })
    expect(image).toHaveAttribute('src', 'blob:report')
    expect(fetchAssetFile).toHaveBeenCalledWith('pdf-1')
    unmount()
  })

  it('renders a verified WebP original without a generated derivative', async () => {
    fetchAssetFile.mockResolvedValue({
      blob: new Blob([webpBytes], { type: 'application/octet-stream' }),
      filename: 'photo.webp',
      mime: 'application/octet-stream',
    })

    const { unmount } = render(
      <DamQuickLook
        {...props}
        asset={{
          ...pdf,
          original_filename: 'photo.webp',
          mime: 'image/webp',
          thumbnail_image_url: null,
        }}
      />
    )

    expect(await screen.findByRole('img', { name: 'photo.webp' })).toHaveAttribute(
      'src',
      'blob:report'
    )
    unmount()
  })

  it.each(['image/svg+xml', 'image/gif'])(
    'uses only the signed WebP for a ready %s image while download remains original',
    (mime) => {
      const onDownload = vi.fn()
      render(
        <DamQuickLook
          {...props}
          asset={{
            ...pdf,
            original_filename: mime === 'image/gif' ? 'motion.gif' : 'drawing.svg',
            mime,
            status: 'ready',
            thumbnail_image_url: 'https://signed.example/generated.webp',
          }}
          onDownload={onDownload}
        />
      )

      const image = screen.getByRole('img', {
        name: mime === 'image/gif' ? 'motion.gif' : 'drawing.svg',
      })
      expect(image).toHaveAttribute('src', 'https://signed.example/generated.webp')
      expect(fetchAssetFile).not.toHaveBeenCalled()
      fireEvent.click(screen.getAllByRole('button', { name: 'preview.download' })[0])
      expect(onDownload).toHaveBeenCalledOnce()
    }
  )

  it('does not inline an unsupported image original without a generated thumbnail', () => {
    render(
      <DamQuickLook
        {...props}
        asset={{ ...pdf, original_filename: 'drawing.svg', mime: 'image/svg+xml' }}
      />
    )

    expect(screen.queryByRole('img', { name: 'drawing.svg' })).not.toBeInTheDocument()
    expect(fetchAssetFile).not.toHaveBeenCalled()
  })

  it('follows a downward image drag, springs back below threshold, and dismisses above it', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const onOpenChange = vi.fn()
    render(
      <DamQuickLook
        {...props}
        asset={{
          ...pdf,
          original_filename: 'drawing.svg',
          mime: 'image/svg+xml',
          status: 'ready',
          thumbnail_image_url: 'https://signed.example/generated.webp',
        }}
        onOpenChange={onOpenChange}
      />
    )
    const slide = screen.getByRole('img', { name: 'drawing.svg' }).parentElement as HTMLElement
    const surface = slide.parentElement as HTMLElement
    surface.setPointerCapture = vi.fn()
    surface.hasPointerCapture = vi.fn(() => false)

    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })
      Object.defineProperties(event, {
        pointerId: { value: 1 },
        pointerType: { value: 'touch' },
        isPrimary: { value: true },
      })
      fireEvent(surface, event)
    }

    pointer('pointerdown', 100, 100)
    pointer('pointermove', 100, 150)
    expect(slide).toHaveStyle({ transform: 'translate3d(0px, 50px, 0)' })
    pointer('pointermove', 100, 100)
    expect(slide).toHaveStyle({ transform: 'translate3d(0px, 0px, 0)' })
    pointer('pointerup', 100, 100)
    expect(slide).toHaveStyle({ transform: 'translate3d(0px, 0px, 0)' })
    expect(onOpenChange).not.toHaveBeenCalled()

    pointer('pointerdown', 100, 100)
    pointer('pointermove', 100, 220)
    pointer('pointerup', 100, 220)
    act(() => vi.advanceTimersByTime(240))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps horizontal one-file paging separate from downward dismissal', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const onNext = vi.fn()
    const onOpenChange = vi.fn()
    render(
      <DamQuickLook
        {...props}
        asset={{
          ...pdf,
          original_filename: 'drawing.svg',
          mime: 'image/svg+xml',
          status: 'ready',
          thumbnail_image_url: 'https://signed.example/generated.webp',
        }}
        canGoNext
        onNext={onNext}
        onOpenChange={onOpenChange}
      />
    )
    const slide = screen.getByRole('img', { name: 'drawing.svg' }).parentElement as HTMLElement
    const surface = slide.parentElement as HTMLElement
    surface.setPointerCapture = vi.fn()
    surface.hasPointerCapture = vi.fn(() => false)
    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })
      Object.defineProperties(event, {
        pointerId: { value: 1 },
        pointerType: { value: 'touch' },
        isPrimary: { value: true },
      })
      fireEvent(surface, event)
    }

    pointer('pointerdown', 170, 100)
    pointer('pointermove', 70, 103)
    pointer('pointerup', 70, 103)
    act(() => vi.advanceTimersByTime(240))
    expect(onNext).toHaveBeenCalledOnce()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('dismisses on a quick downward flick before the distance threshold', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const onOpenChange = vi.fn()
    render(
      <DamQuickLook
        {...props}
        asset={{
          ...pdf,
          original_filename: 'drawing.svg',
          mime: 'image/svg+xml',
          status: 'ready',
          thumbnail_image_url: 'https://signed.example/generated.webp',
        }}
        onOpenChange={onOpenChange}
      />
    )
    const slide = screen.getByRole('img', { name: 'drawing.svg' }).parentElement as HTMLElement
    const surface = slide.parentElement as HTMLElement
    surface.setPointerCapture = vi.fn()
    surface.hasPointerCapture = vi.fn(() => false)
    const pointer = (type: string, y: number, timeStamp: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: 100, clientY: y })
      Object.defineProperties(event, {
        pointerId: { value: 1 },
        pointerType: { value: 'touch' },
        isPrimary: { value: true },
        timeStamp: { value: timeStamp },
      })
      fireEvent(surface, event)
    }

    pointer('pointerdown', 100, 100)
    pointer('pointermove', 112, 112)
    pointer('pointermove', 145, 128)
    expect(slide).toHaveStyle({ transform: 'translate3d(0px, 45px, 0)' })
    pointer('pointerup', 147, 140)
    expect(slide).toHaveStyle({ transform: `translate3d(0px, ${window.innerHeight}px, 0)` })
    act(() => vi.advanceTimersByTime(240))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('allows downward dismissal from the PDF edge without intercepting the iframe', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    fetchAssetFile.mockResolvedValue({
      blob: new Blob(['%PDF-1.7'], { type: 'application/pdf' }),
      filename: 'report.pdf',
      mime: 'application/pdf',
    })
    const onOpenChange = vi.fn()
    const { unmount } = render(<DamQuickLook {...props} onOpenChange={onOpenChange} />)
    const frame = await screen.findByTitle('Report')
    vi.useFakeTimers()
    const surface = frame.parentElement?.parentElement as HTMLElement
    const edge = surface.querySelector('[data-dam-pdf-edge]') as HTMLElement
    surface.setPointerCapture = vi.fn()
    surface.hasPointerCapture = vi.fn(() => false)
    const pointer = (type: string, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: 8, clientY: y })
      Object.defineProperties(event, {
        pointerId: { value: 1 },
        pointerType: { value: 'touch' },
        isPrimary: { value: true },
      })
      fireEvent(edge, event)
    }

    pointer('pointerdown', 100)
    pointer('pointermove', 220)
    pointer('pointerup', 220)
    act(() => vi.advanceTimersByTime(240))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(frame).toHaveAttribute('src', 'blob:report')
    unmount()
  })
})
