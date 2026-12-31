import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fetchAssetFile = vi.hoisted(() => vi.fn())
const retryChatMessageAttachment = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api/assets', () => ({ assetsAPI: { fetchAssetFile } }))
vi.mock('@/lib/chat-queries', async (original) => ({
  ...(await original<typeof import('@/lib/chat-queries')>()),
  retryChatMessageAttachment,
}))
vi.mock('@/features/work/WorkAudioPresentation', () => ({ WorkAudioPresentationTemplate: () => null }))

import type { ChatMessageFileView } from '../../../model/read-model'
import { MessageFiles } from '../MessageFiles'

/* Read from disk, not imported: only `src/i18n` may import a catalogue module. */
const chat = JSON.parse(readFileSync(resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))

const show = (files: ChatMessageFileView[]) =>
  render(
    <NextIntlClientProvider locale="de" messages={{ chat }}>
      <MessageFiles files={files} />
    </NextIntlClientProvider>
  )
const image = (n: number, extra: Partial<ChatMessageFileView> = {}): ChatMessageFileView => ({
  assetId: `image-${n}`, filename: `foto-${n}.png`, mime: 'image/png', sizeBytes: 2048, readiness: 'ready', ...extra,
})
/** What was asked of Core, in order. */
const asked = () =>
  fetchAssetFile.mock.calls.map(([id, options]) => `${id} ${options?.preview ? 'preview' : 'original'}`)
const pdf: ChatMessageFileView = { assetId: 'doc-1', filename: 'a.pdf', mime: 'application/pdf', sizeBytes: 3072 }

beforeEach(() => {
  let n = 0
  fetchAssetFile.mockReset().mockResolvedValue({ blob: new Blob(['png']), filename: 'foto.png', mime: 'image/png' })
  URL.createObjectURL = vi.fn(() => `blob:${(n += 1)}`)
  URL.revokeObjectURL = vi.fn()
})

describe('the pictures of a sent message', () => {
  it('shows a picture without name or size, read with the reader’s rights, and every other file as a row', async () => {
    const { container, unmount } = show([image(1), pdf])
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:1'))
    expect(fetchAssetFile).toHaveBeenCalledTimes(1)
    expect(fetchAssetFile.mock.calls[0]![0]).toBe('image-1')
    expect(screen.queryByText('foto-1.png')).not.toBeInTheDocument()
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]!).getByText(/^PDF · 3,0\sKB$/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'a.pdf' })).toHaveAttribute('href', '/dam?asset=doc-1')
    unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  })

  it('knows the shape before a byte arrives when Core names the thumbnail, and asks for the preview alone', () => {
    fetchAssetFile.mockReturnValue(new Promise(() => {}))
    show([image(20, { thumbnail: { width: 128, height: 256 } })])
    expect(screen.getByRole('button').style.getPropertyValue('--image-ratio')).toBe('0.5')
    expect(asked()).toEqual(['image-20 preview'])
  })

  it('loads the six places, opens all nine from "+4" and loads the neighbours there', async () => {
    show(Array.from({ length: 9 }, (_, i) => image(i + 30)))
    const previews = [30, 31, 32, 33, 34, 35].map((n) => `image-${n} preview`)
    expect(asked()).toEqual(previews)
    fireEvent.click(screen.getByRole('button', { name: '4 weitere Bilder ansehen' }))
    expect(screen.getByText('6 von 9')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'foto-35.png' })).toHaveAttribute('href', '/dam?asset=image-35')
    await waitFor(() =>
      expect(asked()).toEqual([...previews, 'image-34 original', 'image-35 original', 'image-36 original'])
    )
  })

  it('keeps the preview on screen in the viewer until the original is there, and when it never comes', async () => {
    let refuse = (_: Error) => {}
    fetchAssetFile.mockImplementation((_: string, options: { preview?: boolean }) =>
      options.preview
        ? Promise.resolve({ blob: new Blob(['webp']), filename: 'preview.webp', mime: 'image/webp' })
        : new Promise((_resolve, reject) => { refuse = reject })
    )
    const { container } = show([image(40)])
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Bild 1 von 1, foto-40.png' }))
    const picture = () => within(screen.getByRole('dialog')).getByRole('img', { name: 'foto-40.png' })
    expect(picture()).toHaveAttribute('src', 'blob:1')
    await act(async () => refuse(new Error('gone')))
    expect(picture()).toHaveAttribute('src', 'blob:1')
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
  })

  it('turns a picture that cannot be read into a row with its name', async () => {
    fetchAssetFile.mockImplementation(async (id: string) => {
      if (id === 'image-50') throw new Error('gone')
      return { blob: new Blob(['png']), filename: 'foto.png', mime: 'image/png' }
    })
    show([image(50), image(51), image(52, { readiness: 'deleted' })])
    await screen.findByRole('link', { name: 'foto-50.png' })
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Bild 1 von 1, foto-51.png' })).toBeInTheDocument()
  })

  it('keeps the retry of an unread file: in its row, and for a picture in the viewer', async () => {
    retryChatMessageAttachment.mockResolvedValue({ ok: true })
    const failed = { messageId: 'm', attachmentId: 'att', readiness: 'failed' }
    show([image(60, failed), { ...pdf, ...failed }])
    fireEvent.click(screen.getByRole('button', { name: 'Erneut lesbar machen' }))
    await screen.findByRole('button', { name: 'Erneut gestartet' })
    fireEvent.click(screen.getByRole('button', { name: 'Bild 1 von 1, foto-60.png' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Erneut lesbar machen' }))
    await waitFor(() => expect(retryChatMessageAttachment).toHaveBeenCalledTimes(2))
  })
})

describe('a page of messages with pictures', () => {
  let observers: { options?: IntersectionObserverInit; tiles: Set<Element>; tell: IntersectionObserverCallback }[] = []
  beforeEach(() => {
    observers = []
    vi.stubGlobal('IntersectionObserver', class {
      own: (typeof observers)[number]
      constructor(tell: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observers.push((this.own = { tell, options, tiles: new Set() }))
      }
      observe = (tile: Element) => this.own.tiles.add(tile)
      unobserve = (tile: Element) => this.own.tiles.delete(tile)
      disconnect = () => this.own.tiles.clear()
    })
  })
  afterEach(() => vi.unstubAllGlobals())
  const place = (id: string) => document.querySelector(`[data-image-id="${id}"]`)!
  const comesNear = (id: string) =>
    act(async () => {
      const tile = place(id)
      for (const { tiles, tell } of observers) {
        if (tiles.has(tile)) tell([{ target: tile, isIntersecting: true } as never], {} as never)
      }
    })

  it('asks for nothing out of sight, for one preview per picture in sight, and for originals only when opened', async () => {
    render(
      <NextIntlClientProvider locale="de" messages={{ chat }}>
        {[100, 200, 300, 400].map((first) => (
          <MessageFiles key={first} files={Array.from({ length: 6 }, (_, i) => image(first + i))} />
        ))}
      </NextIntlClientProvider>
    )
    expect(asked()).toEqual([])

    for (let i = 0; i < 6; i += 1) await comesNear(`image-${400 + i}`)
    const previews = [400, 401, 402, 403, 404, 405].map((n) => `image-${n} preview`)
    expect(asked()).toEqual(previews)

    fireEvent.click(place('image-400'))
    await waitFor(() => expect(asked()).toEqual([...previews, 'image-400 original', 'image-401 original']))
    fireEvent.click(screen.getByRole('button', { name: 'Nächstes Bild' }))
    await waitFor(() => expect(asked().slice(8)).toEqual(['image-402 original']))
  })
})
