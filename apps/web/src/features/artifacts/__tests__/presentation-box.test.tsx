import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import enMessages from '../../../../messages/en/chat.json'
import { DeckPreview, type PresentationPreviewSlide } from '../DeckPreview'
import type { ArtifactOutputSlot } from '../types'

const transport = vi.hoisted(() => ({ authFetch: vi.fn() }))
vi.mock('@/lib/auth-utils', () => ({ authFetch: transport.authFetch }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  transport.authFetch.mockReset()
})

function renderDeck(
  slides: PresentationPreviewSlide[],
  onIndexChange = vi.fn(),
  outputs: ArtifactOutputSlot[] = []
) {
  const result = render(
    <NextIntlClientProvider locale="en" messages={{ chat: enMessages }}>
      <DeckPreview
        slides={slides}
        outputs={outputs}
        revisionRef="revision-ref"
        onIndexChange={onIndexChange}
      />
    </NextIntlClientProvider>
  )
  return { ...result, onIndexChange }
}

describe('presentation box filmstrip', () => {
  it('shows corresponding sealed PNG thumbnails and shares their URL lifetime with the stage', async () => {
    const NativeURL = URL
    const createUrl = vi.fn((_blob: Blob) => `blob:rendered-slide-${createUrl.mock.calls.length}`)
    const revokeUrl = vi.fn()
    vi.stubGlobal(
      'URL',
      class extends NativeURL {
        static createObjectURL = createUrl
        static revokeObjectURL = revokeUrl
      }
    )
    const requests: { resolve: (response: Response) => void }[] = []
    transport.authFetch.mockImplementation(
      () => new Promise<Response>((resolve) => requests.push({ resolve }))
    )
    const slides = [
      'Actual rendered chart slide',
      'Distinct rendered table slide',
      'Unavailable slide',
    ].map((title) => ({ title, bullets: [] }))
    const outputs: ArtifactOutputSlot[] = ['sealed-slide-one', 'sealed-slide-two', null].map(
      (output_ref, index) => ({
        format: 'png',
        state: output_ref ? 'ready' : 'queued',
        output_ref,
        role: `slide-page-${String(index + 1).padStart(3, '0')}`,
      })
    )
    const viewer = renderDeck(slides, vi.fn(), outputs)
    const filmstrip = screen.getByRole('navigation', { name: 'Slide overview' })
    const buttons = within(filmstrip).getAllByRole('button')
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(buttons).toHaveLength(3)
    expect(buttons[0]).toHaveAccessibleName('Slide 1: Actual rendered chart slide')
    expect(buttons[1]).toHaveAttribute('title', slides[1].title)
    expect(buttons[0]).toHaveTextContent(enMessages.artifact.deck.pageImageLoading)
    expect(buttons[2]).toHaveTextContent(enMessages.artifact.deck.pageImageLoading)
    for (const [index, ref] of ['sealed-slide-one', 'sealed-slide-two'].entries()) {
      expect(transport.authFetch.mock.calls[index][0]).toContain(
        `/api/artifact-outputs/${ref}/content`
      )
      await act(async () =>
        requests[index].resolve({
          ok: true,
          headers: new Headers(),
          blob: async () =>
            new Blob(
              [
                Uint8Array.from(
                  atob(
                    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1cAAAAASUVORK5CYII='
                  ),
                  (byte) => byte.charCodeAt(0)
                ),
              ],
              { type: 'image/png' }
            ),
        } as Response)
      )
    }
    await waitFor(() =>
      expect(buttons[1].querySelector('img')).toHaveAttribute('src', 'blob:rendered-slide-2')
    )
    expect(buttons[0].querySelector('img')).toHaveAttribute('src', 'blob:rendered-slide-1')
    expect(buttons[0]).not.toHaveTextContent(slides[0].title)
    fireEvent.click(buttons[1])
    expect(buttons[1]).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 3')
    await waitFor(() =>
      expect(
        viewer.container.querySelector('img[alt="Distinct rendered table slide"]')
      ).toHaveAttribute('src', 'blob:rendered-slide-2')
    )
    expect(transport.authFetch).toHaveBeenCalledTimes(2)
    expect(createUrl).toHaveBeenCalledTimes(2)
    fireEvent.error(buttons[1].querySelector('img')!)
    expect(buttons[1].querySelector('img')).toBeNull()
    expect(buttons[1]).toHaveTextContent(enMessages.artifact.deck.pageImageUnavailable)
    viewer.unmount()
    expect(revokeUrl).toHaveBeenCalledWith('blob:rendered-slide-1')
    expect(revokeUrl).toHaveBeenCalledWith('blob:rendered-slide-2')
    expect(revokeUrl).toHaveBeenCalledTimes(2)
  })

  it('keeps every persisted slide reachable through the shared pager index', () => {
    const slides = Array.from({ length: 41 }, (_, index) => ({
      title: `Persisted slide ${index + 1}`,
      bullets: [],
    }))
    const { onIndexChange } = renderDeck(slides)
    const filmstrip = screen.getByRole('navigation', { name: 'Slide overview' })
    const slideButtons = within(filmstrip).getAllByRole('button')

    expect(slideButtons).toHaveLength(slides.length)
    expect(slideButtons[0]).toHaveAttribute('aria-current', 'true')
    expect(slideButtons[40]).toHaveAccessibleName('Slide 41: Persisted slide 41')

    fireEvent.click(slideButtons[39])

    expect(onIndexChange).toHaveBeenCalledWith(39)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 40 of 41')
    expect(slideButtons[39]).toHaveAttribute('aria-current', 'true')
    expect(slideButtons[0]).not.toHaveAttribute('aria-current')
  })

  it('does not render the slide filmstrip for the outline view', () => {
    render(
      <NextIntlClientProvider locale="en" messages={{ chat: enMessages }}>
        <DeckPreview
          slides={[{ title: 'Persisted outline slide', bullets: [] }]}
          outputs={[]}
          revisionRef="revision-ref"
          view="outline"
        />
      </NextIntlClientProvider>
    )

    expect(screen.queryByRole('navigation', { name: 'Slide overview' })).not.toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Deck outline' })).toBeVisible()
  })

  it('keeps the explicit empty-deck status without rendering a slide text preview', () => {
    renderDeck([])

    expect(screen.getByRole('status')).toHaveTextContent('No slides to preview.')
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
  })
})
