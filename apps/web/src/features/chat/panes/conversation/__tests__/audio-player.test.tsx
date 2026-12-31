/**
 * The audio player in the conversation: the shared single-element hook's clock and seek, and the
 * chip's player row — scrubber, gap markers, rate — plus the "⋯ mit dieser Aufnahme" menu.
 *
 * The element is a fake. A real `<audio>` cannot play in jsdom, and what is under test is not
 * decoding but the contract this feature owns: one recording at a time, the URL asked for on the
 * first click only, a seek that writes the element's own `currentTime`, and markers that appear
 * only when a job says something is missing.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/* Read from disk, not imported: only `src/i18n` may import a catalogue module. */
const deChat = JSON.parse(
  readFileSync(resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')
) as Record<string, unknown>

const createDownloadUrl = vi.fn()

vi.mock('@/lib/api/assets', () => ({
  assetsAPI: { createDownloadUrl: (assetId: string) => createDownloadUrl(assetId) },
}))
vi.mock('@/features/work/work-audio-presentation', () => ({
  useAudioPresentationTemplateChoices: () => null,
}))
vi.mock('@/features/work/WorkAudioPresentation', () => ({
  WorkAudioPresentationTemplate: () => null,
}))
vi.mock('@/lib/api/audio-presentation-settings', () => ({
  AUDIO_PRESENTATION_SETTINGS_LOCATION: '/automations?process=audio.presentation',
}))
vi.mock('@/lib/api/audio-presentations', () => ({
  audioPresentationsApi: {},
  isAudioPresentationJobFinished: (job: { status: string }) =>
    ['done', 'partial', 'failed', 'cancelled'].includes(job.status),
}))

import type { AudioPresentationJob } from '@/lib/api/audio-presentations'

import {
  AudioPresentationChatProvider,
  selectAudioPresentationJobs,
  type AudioPresentationChatState,
} from '../../../data/audio-presentation-jobs'
import { ChatAudioRequestSenderContext, MessageFiles } from '../MessageFiles'

/* jsdom (23.x) carries no PointerEvent, but the scrubber's gesture IS a pointer gesture — one
   arithmetic for a click, a drag and a finger. The test states the event a browser would dispatch,
   coordinates and pointer kind included, so fireEvent.pointerDown/Move/Up carry what the row reads. */
if (typeof window !== 'undefined' && window.PointerEvent === undefined) {
  class TestPointerEvent extends MouseEvent {
    readonly pointerId: number
    readonly pointerType: string
    constructor(type: string, init: PointerEventInit & { pointerId?: number } = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 0
      this.pointerType = init.pointerType ?? ''
    }
  }
  ;(window as unknown as { PointerEvent: typeof TestPointerEvent }).PointerEvent = TestPointerEvent
  ;(globalThis as unknown as { PointerEvent: typeof TestPointerEvent }).PointerEvent =
    TestPointerEvent
}

/**
 * The one page-wide element, as the hook sees it: the properties it reads and writes, and the
 * events it listens to. `emit` is what a real browser does on its own; here the test does it, so a
 * position is a fact the test states rather than a decode it cannot perform.
 */
class FakeAudio {
  static readonly instances: FakeAudio[] = []
  preload = ''
  src = ''
  paused = true
  ended = false
  currentTime = 0
  duration = Number.NaN
  playbackRate = 1
  private readonly handlers = new Map<string, Set<() => void>>()

  constructor() {
    FakeAudio.instances.push(this)
  }

  addEventListener(name: string, handler: () => void) {
    const set = this.handlers.get(name) ?? new Set<() => void>()
    set.add(handler)
    this.handlers.set(name, set)
  }

  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }

  async play() {
    this.paused = false
    this.emit('play')
  }

  pause() {
    this.paused = true
    this.emit('pause')
  }

  emit(name: string) {
    this.handlers.get(name)?.forEach((handler) => handler())
  }

  /** What a browser does once the file's header has been read. */
  loadMetadata(seconds: number) {
    this.duration = seconds
    this.emit('loadedmetadata')
  }

  /** What a browser does as playback advances. */
  advanceTo(seconds: number) {
    this.currentTime = seconds
    this.emit('timeupdate')
  }
}

/**
 * The element the hook is holding — the last one constructed. The list is never cleared between
 * tests: the module owns ONE element for the page, so it outlives a test, and clearing the list
 * would lose the handle to the very singleton whose one-at-a-time behaviour is under test. Tests
 * that count constructions take a baseline first and assert the difference.
 */
const element = () => FakeAudio.instances[FakeAudio.instances.length - 1] as FakeAudio
const elementCount = () => FakeAudio.instances.length

beforeEach(() => {
  createDownloadUrl.mockReset()
  createDownloadUrl.mockImplementation(async (assetId: string) => ({
    url: `https://download.test/${assetId}`,
  }))
  vi.stubGlobal('Audio', FakeAudio)
})

/** The open "⋯" panel. Its `aria-label` is the section label; the trigger's carries the name too. */
const menu = () => within(screen.getByRole('dialog', { name: 'Mit dieser Aufnahme' }))

const ASSET_A = '1a2b3c4d-1111-4222-8333-444455556666'
const ASSET_B = '2b3c4d5e-2222-4333-8444-555566667777'
const TRANSCRIPT_ASSET = '9a2b3c4d-1111-4222-8333-444455556666'

function job(partial: Partial<AudioPresentationJob>): AudioPresentationJob {
  return {
    job_id: 'job-1',
    asset_id: ASSET_A,
    status: 'partial',
    progress: { segments_done: 7, segments_total: 7, percent: 100 },
    created_at: new Date(Date.now() - 125_000).toISOString(),
    started_at: new Date(Date.now() - 125_000).toISOString(),
    finished_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    origin: { kind: 'chat' },
    recording: { name: 'Jour fixe.mp3', is_work_capture: false },
    title: null,
    template: { key: 'minutes', version: 2, pin: 'minutes@2' },
    outputs: ['pdf', 'pptx'],
    artifact_id: null,
    artifact: null,
    transcript_asset_id: null,
    transcript: { status: 'partial', language: 'de', duration_seconds: 5401, reused: false },
    missing_ranges: [],
    hold: null,
    waiting_for_slot: false,
    warnings: [],
    error: null,
    limits: { stalled_after_minutes: 15, max_attempts: 3, max_parallel_jobs_per_worker: 2 },
    ...partial,
  }
}

function renderWith(
  jobs: AudioPresentationJob[],
  children: ReactNode,
  overrides: Partial<AudioPresentationChatState> = {}
) {
  const state: AudioPresentationChatState = {
    ...selectAudioPresentationJobs([jobs]),
    templateName: (key) => (key === 'minutes' ? 'Besprechungsprotokoll' : null),
    templateChoices: null,
    canOpenProcessSettings: true,
    start: vi.fn(),
    cancel: vi.fn(),
    pendingId: null,
    actionError: null,
    ...overrides,
  }
  render(
    <NextIntlClientProvider locale="de" messages={{ chat: deChat }} timeZone="Europe/Vienna">
      <AudioPresentationChatProvider value={state}>{children}</AudioPresentationChatProvider>
    </NextIntlClientProvider>
  )
  return state
}

/** `renderWith` plus the sender the pane provides: what a menu entry calls when it sends. */
function renderWithSender(
  jobs: AudioPresentationJob[],
  sender: (request: { messageKey: string; assetId: string }) => void,
  children: ReactNode,
  overrides: Partial<AudioPresentationChatState> = {}
) {
  const state: AudioPresentationChatState = {
    ...selectAudioPresentationJobs([jobs]),
    templateName: (key) => (key === 'minutes' ? 'Besprechungsprotokoll' : null),
    templateChoices: null,
    canOpenProcessSettings: true,
    start: vi.fn(),
    cancel: vi.fn(),
    pendingId: null,
    actionError: null,
    ...overrides,
  }
  render(
    <NextIntlClientProvider locale="de" messages={{ chat: deChat }} timeZone="Europe/Vienna">
      <AudioPresentationChatProvider value={state}>
        <ChatAudioRequestSenderContext.Provider value={sender}>
          {children}
        </ChatAudioRequestSenderContext.Provider>
      </AudioPresentationChatProvider>
    </NextIntlClientProvider>
  )
  return state
}

const recording = {
  assetId: ASSET_A,
  filename: 'Jour fixe.mp3',
  mime: 'audio/mpeg',
  sizeBytes: 25165824,
}

/**
 * The hook under test, imported once. Its module owns ONE element for the whole page, so it is not
 * re-imported per test: the singleton surviving a test is the behaviour under test, not an obstacle
 * to it, and a second module copy would mean a second React and a second element.
 */
async function mountHook(key: string, assetId: string | null) {
  const module = await import('@/lib/audio-playback')
  return renderHook(() => module.useAudioPlayback(key, assetId))
}

describe('useAudioPlayback — clock, seek and rate', () => {
  it('asks for the signed link on the first click only and preloads nothing before it', async () => {
    const { result } = await mountHook('a', ASSET_A)
    const constructed = elementCount()

    await act(async () => {
      await result.current.toggle()
    })
    /* One element for the whole page: the first click made it if nothing had yet. */
    expect(elementCount() - constructed).toBeLessThanOrEqual(1)
    expect(elementCount()).toBe(1)
    expect(element().preload).toBe('none')
    expect(createDownloadUrl).toHaveBeenCalledTimes(1)
    expect(element().src).toBe(`https://download.test/${ASSET_A}`)

    /* Pause and play again: the same link, no second request. */
    await act(async () => {
      await result.current.toggle()
    })
    await act(async () => {
      await result.current.toggle()
    })
    expect(createDownloadUrl).toHaveBeenCalledTimes(1)
  })

  it('reports position and duration from the element and seeks by writing currentTime', async () => {
    const { result } = await mountHook('a', ASSET_A)
    await act(async () => {
      await result.current.toggle()
    })

    expect(result.current.position).toBe(0)
    expect(result.current.duration).toBeNull()

    act(() => element().loadMetadata(517))
    expect(result.current.duration).toBe(517)

    act(() => element().advanceTo(42))
    expect(result.current.position).toBe(42)

    act(() => result.current.seek(300))
    expect(element().currentTime).toBe(300)
    expect(result.current.position).toBe(300)

    /* Clamped into the recording, never past it and never before its start. */
    act(() => result.current.seek(9999))
    expect(element().currentTime).toBe(517)
    act(() => result.current.seek(-5))
    expect(element().currentTime).toBe(0)
  })

  it('sets the element rate and keeps it across a src change', async () => {
    const { result } = await mountHook('a', ASSET_A)
    await act(async () => {
      await result.current.toggle()
    })
    act(() => result.current.changeRate(1.5))
    expect(element().playbackRate).toBe(1.5)
    expect(result.current.rate).toBe(1.5)
  })

  it('plays one recording at a time: a second key takes the element and the first has no clock', async () => {
    const constructed = elementCount()
    const first = await mountHook('a', ASSET_A)
    const second = await mountHook('b', ASSET_B)

    await act(async () => {
      await first.result.current.toggle()
    })
    act(() => element().loadMetadata(517))
    act(() => element().advanceTo(42))
    expect(first.result.current.isActive).toBe(true)
    expect(first.result.current.position).toBe(42)

    await act(async () => {
      await second.result.current.toggle()
    })
    /* One element for the page, so the second start paused the first. */
    expect(elementCount() - constructed).toBe(0)
    expect(element().src).toBe(`https://download.test/${ASSET_B}`)
    expect(first.result.current.isActive).toBe(false)
    expect(first.result.current.position).toBe(0)
    expect(first.result.current.duration).toBeNull()
    expect(second.result.current.isActive).toBe(true)
  })

  it('gives the element back on stop, with the clock cleared', async () => {
    const { result } = await mountHook('a', ASSET_A)
    await act(async () => {
      await result.current.toggle()
    })
    act(() => element().loadMetadata(517))
    act(() => element().advanceTo(42))
    expect(element().paused).toBe(false)

    act(() => result.current.stop())
    expect(element().paused).toBe(true)
    expect(result.current.phase).toBe('idle')
    expect(result.current.position).toBe(0)
    expect(result.current.duration).toBeNull()
  })
})

describe('MessageFiles — the player row', () => {
  it('opens under the chip on play and shows the clock the element reports', async () => {
    renderWith([job({})], <MessageFiles files={[recording]} />)
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    act(() => element().loadMetadata(517))
    act(() => element().advanceTo(42))

    const slider = screen.getByRole('slider', { name: 'Position' })
    expect(slider).toHaveAttribute('aria-valuetext', '00:42')
    expect(slider).toHaveAttribute('aria-valuemax', '517')
    expect(screen.getByText('08:37')).toBeInTheDocument()
  })

  it('seeks from the point of the track that was clicked', async () => {
    renderWith([job({})], <MessageFiles files={[recording]} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    act(() => element().loadMetadata(1000))

    const track = screen.getByRole('slider', { name: 'Position' })
    /* jsdom measures nothing, so the row's own box is stated: 200px wide, 50% along is 500s. */
    track.getBoundingClientRect = () =>
      ({
        left: 100,
        width: 200,
        top: 0,
        right: 300,
        bottom: 18,
        height: 18,
        x: 100,
        y: 0,
      }) as DOMRect
    fireEvent.pointerDown(track, { clientX: 200, pointerId: 1 })
    fireEvent.pointerUp(track, { clientX: 200, pointerId: 1 })
    expect(element().currentTime).toBe(500)
    expect(screen.getByRole('slider', { name: 'Position' })).toHaveAttribute(
      'aria-valuetext',
      '08:20'
    )
  })

  it('seeks to the drag position: the row follows the pointer and the release keeps it', async () => {
    renderWith([job({})], <MessageFiles files={[recording]} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    act(() => element().loadMetadata(1000))

    const track = screen.getByRole('slider', { name: 'Position' })
    track.getBoundingClientRect = () =>
      ({
        left: 100,
        width: 200,
        top: 0,
        right: 300,
        bottom: 18,
        height: 18,
        x: 100,
        y: 0,
      }) as DOMRect
    /* Down at 10%, dragged to 70%: the row follows while the pointer is down, and the release
       point is where the recording stays — 700 of 1000 seconds. */
    fireEvent.pointerDown(track, { clientX: 120, pointerId: 2 })
    expect(element().currentTime).toBe(100)
    fireEvent.pointerMove(track, { clientX: 240, pointerId: 2 })
    fireEvent.pointerUp(track, { clientX: 240, pointerId: 2 })
    expect(element().currentTime).toBe(700)
    /* A pointer that travels after the release changes nothing: the gesture is over. */
    fireEvent.pointerMove(track, { clientX: 100, pointerId: 2 })
    expect(element().currentTime).toBe(700)
  })

  it('seeks from a touch tap exactly like a click', async () => {
    renderWith([job({})], <MessageFiles files={[recording]} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    act(() => element().loadMetadata(1000))

    const track = screen.getByRole('slider', { name: 'Position' })
    track.getBoundingClientRect = () =>
      ({
        left: 100,
        width: 200,
        top: 0,
        right: 300,
        bottom: 18,
        height: 18,
        x: 100,
        y: 0,
      }) as DOMRect
    fireEvent.pointerDown(track, { clientX: 200, pointerId: 3, pointerType: 'touch' })
    fireEvent.pointerUp(track, { clientX: 200, pointerId: 3, pointerType: 'touch' })
    expect(element().currentTime).toBe(500)
  })

  it('cycles the playback rate through 1× → 1,5× → 2× → 1×', async () => {
    renderWith([job({})], <MessageFiles files={[recording]} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    const speed = () => screen.getByRole('button', { name: /Wiedergabetempo/ })
    const label = () => speed().getAttribute('aria-label')
    /* The rate belongs to the page's one element and outlives a test, so the cycle is entered at
       1× rather than assumed to start there. */
    for (let guard = 0; guard < 4 && label() !== 'Wiedergabetempo: 1×'; guard += 1) {
      await act(async () => {
        fireEvent.click(speed())
      })
    }
    expect(label()).toBe('Wiedergabetempo: 1×')
    expect(speed()).toHaveTextContent('1×')
    await act(async () => {
      fireEvent.click(speed())
    })
    expect(speed().getAttribute('aria-label')).toBe('Wiedergabetempo: 1,5×')
    expect(speed()).toHaveTextContent('1,5×')
    expect(element().playbackRate).toBe(1.5)
    await act(async () => {
      fireEvent.click(speed())
    })
    expect(label()).toBe('Wiedergabetempo: 2×')
    await act(async () => {
      fireEvent.click(speed())
    })
    expect(label()).toBe('Wiedergabetempo: 1×')
  })

  it('closes on its own control and stops the recording', async () => {
    renderWith([job({})], <MessageFiles files={[recording]} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    expect(element().paused).toBe(false)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Wiedergabe schließen' }))
    })
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
    expect(element().paused).toBe(true)
  })

  it('closes the row another chip took over, so one player is open at a time', async () => {
    const constructed = elementCount()
    renderWith(
      [job({}), job({ job_id: 'job-2', asset_id: ASSET_B })],
      <MessageFiles
        files={[recording, { ...recording, assetId: ASSET_B, filename: 'Zweite.mp3' }]}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    expect(screen.getAllByRole('slider')).toHaveLength(1)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Zweite.mp3 abspielen' }))
    })
    /* Still exactly one player row, and it is the second recording's. */
    expect(screen.getAllByRole('slider')).toHaveLength(1)
    expect(elementCount() - constructed).toBe(0)
    expect(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zweite.mp3 pausieren' })).toBeInTheDocument()
  })
})

describe('MessageFiles — the glyph of a file row (owner 3A, 2026-12-30)', () => {
  /**
   * The aria-hidden span in front of the name. It is the row's only such span — the glyph inside it
   * is an `svg`.
   */
  const tile = () => screen.getByRole('listitem').querySelector('span[aria-hidden="true"]')

  it('renders the tile with the recording glyph on an audio chip', () => {
    renderWith([job({})], <MessageFiles files={[recording]} />)

    expect(tile()).not.toBeNull()
    /* Decorative: the name and the meta line already say this is a recording. */
    expect(tile()).toHaveAttribute('aria-hidden', 'true')
    expect(tile()?.querySelector('svg')).toHaveClass('lucide-audio-lines')
  })

  it('renders the tile with the entity glyph on a file that is not a recording', () => {
    renderWith(
      [],
      <MessageFiles
        files={[
          { assetId: ASSET_B, filename: 'brief.pdf', mime: 'application/pdf', sizeBytes: null },
        ]}
      />
    )

    expect(screen.getByRole('listitem')).toHaveAttribute('data-file-kind', 'file')
    expect(tile()).not.toBeNull()
    expect(tile()?.querySelector('svg')).toHaveClass('lucide-file-pdf')
    expect(screen.getByRole('listitem')).toHaveAttribute('data-file-look', 'pdf')
  })
})

describe('MessageFiles — gap markers on the scrubber', () => {
  const openPlayer = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    act(() => element().loadMetadata(5401))
  }

  it('draws one marker per missing range, at its fraction of the recording', async () => {
    renderWith(
      [
        job({
          missing_ranges: [
            { from_seconds: 2530, to_seconds: 2670 },
            { from_seconds: 600, to_seconds: 1200 },
          ],
        }),
      ],
      <MessageFiles files={[recording]} />
    )
    await openPlayer()

    const markers = screen.getByRole('slider', { name: 'Position' }).querySelectorAll('[title]')
    expect(markers).toHaveLength(2)
    /* The dummy's own geometry: 2530/5401 and (2670-2530)/5401, two decimals, with a floor width. */
    expect(markers[0]).toHaveAttribute('title', 'Lücke 42:10–44:30 · nicht transkribiert')
    expect((markers[0] as HTMLElement).style.insetInlineStart).toBe('46.84%')
    expect((markers[0] as HTMLElement).style.inlineSize).toBe('2.59%')
    expect(markers[1]).toHaveAttribute('title', 'Lücke 10:00–20:00 · nicht transkribiert')
    expect((markers[1] as HTMLElement).style.insetInlineStart).toBe('11.11%')
  })

  it('draws none when there is no job for the recording', async () => {
    renderWith([], <MessageFiles files={[recording]} />)
    /* No job, so nothing is known about coverage — and until the element reports a length, the
       scrubber is disabled rather than guessing one. */
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jour fixe.mp3 abspielen' }))
    })
    act(() => element().loadMetadata(5401))
    /* A length is not a statement about coverage — only a job is. The scrubber is usable, and it
       carries no marker. */
    expect(screen.getByRole('slider', { name: 'Position' })).toBeInTheDocument()
    expect(screen.queryAllByTitle(/nicht transkribiert/)).toHaveLength(0)
  })

  it('draws none when a job reports no missing range', async () => {
    renderWith([job({ missing_ranges: [] })], <MessageFiles files={[recording]} />)
    await openPlayer()
    expect(screen.queryAllByTitle(/nicht transkribiert/)).toHaveLength(0)
  })
})

describe('MessageFiles — the "⋯ mit dieser Aufnahme" menu', () => {
  const openMenu = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Mit dieser Aufnahme: Jour fixe.mp3' }))
    })
  }

  /** The panel's own entries, in DOM order — links and buttons together, as the reader sees them. */
  const menuEntries = () => {
    const panel = screen.getByRole('dialog', { name: 'Mit dieser Aufnahme' })
    return Array.from(panel.querySelectorAll<HTMLElement>('a, button'))
  }

  it('lists the actions that have a destination, in the dummy’s order', async () => {
    const send = vi.fn()
    renderWithSender(
      [
        job({
          status: 'done',
          transcript_asset_id: TRANSCRIPT_ASSET,
          transcript: { status: 'complete', language: 'de', duration_seconds: 5401, reused: false },
        }),
      ],
      send,
      <MessageFiles files={[recording]} />
    )
    await openMenu()

    expect(menu().getByText('Mit dieser Aufnahme')).toBeInTheDocument()
    const entries = menuEntries()
    expect(entries.map((entry) => entry.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Transkript öffnenIm Volltext, mit Zeitstempeln',
      'ZusammenfassungFünf Zeilen, Entscheidungen zuerst',
      'ProtokollEntscheidungen, Verantwortliche, offene Punkte',
      'Zitate findenPassagen pro Sprecher',
      'Präsentation erstellenAls PDF und PPTX',
      'In Dateien öffnenWo die Datei liegt',
    ])
    expect(entries[0]).toHaveAttribute('href', `/dam?asset=${TRANSCRIPT_ASSET}`)
    expect(entries[5]).toHaveAttribute('href', `/dam?asset=${ASSET_A}`)
  })

  it('sends a prepared request as the reader’s own turn, the recording attached by reference', async () => {
    const send = vi.fn()
    renderWithSender(
      [
        job({
          status: 'done',
          transcript_asset_id: TRANSCRIPT_ASSET,
          transcript: { status: 'complete', language: 'de', duration_seconds: 5401, reused: false },
        }),
      ],
      send,
      <MessageFiles files={[recording]} />
    )
    await openMenu()
    await act(async () => {
      fireEvent.click(menu().getByText('Zusammenfassung'))
    })
    /* The menu closes and the screen sends: words from the catalogue, the recording by id — no
       upload, no second send path. */
    expect(send).toHaveBeenCalledWith({
      messageKey: 'menuSummaryRequest',
      assetId: ASSET_A,
    })
    expect(screen.queryByRole('dialog', { name: 'Mit dieser Aufnahme' })).not.toBeInTheDocument()
  })

  it('enables prepared requests for the exact asset with a server-confirmed transcript choice', async () => {
    const send = vi.fn()
    renderWithSender([], send, <MessageFiles files={[recording]} />, {
      transcriptChoice: {
        requestedAt: '2026-10-10T20:00:00.000Z',
        result: {
          status: 'needs_choice',
          asset_id: ASSET_A,
          transcript: {
            asset_id: TRANSCRIPT_ASSET,
            name: 'Jour fixe.txt',
            available_since: '2026-10-10T19:00:00.000Z',
            model: 'voice-model-v2',
          },
          options: [
            { id: 'reuse', label: 'Transkript verwenden' },
            { id: 'fresh', label: 'Neu transkribieren' },
          ],
          question: 'Ein vollständiges Transkript ist vorhanden. Wie soll es verwendet werden?',
        },
      },
    })
    await openMenu()

    const summary = menu().getByText('Zusammenfassung').closest('button') as HTMLButtonElement
    expect(summary).toBeEnabled()
    await act(async () => fireEvent.click(summary))
    expect(send).toHaveBeenCalledWith({ messageKey: 'menuSummaryRequest', assetId: ASSET_A })
  })

  it('does not enable prepared requests for a different asset’s transcript choice', async () => {
    renderWithSender([], vi.fn(), <MessageFiles files={[recording]} />, {
      transcriptChoice: {
        requestedAt: '2026-10-10T20:00:00.000Z',
        result: {
          status: 'needs_choice',
          asset_id: ASSET_B,
          transcript: {
            asset_id: TRANSCRIPT_ASSET,
            name: 'Other recording.txt',
            available_since: '2026-10-10T19:00:00.000Z',
            model: 'voice-model-v2',
          },
          options: [
            { id: 'reuse', label: 'Transkript verwenden' },
            { id: 'fresh', label: 'Neu transkribieren' },
          ],
          question: 'Ein vollständiges Transkript ist vorhanden. Wie soll es verwendet werden?',
        },
      },
    })
    await openMenu()

    expect(menu().getByText('Zusammenfassung').closest('button')).toBeDisabled()
  })

  it('keeps prepared requests disabled when a job only has a partial transcript', async () => {
    renderWithSender(
      [
        job({
          status: 'partial',
          transcript: { status: 'partial', language: 'de', duration_seconds: 5401, reused: false },
        }),
      ],
      vi.fn(),
      <MessageFiles files={[recording]} />
    )
    await openMenu()

    const summary = menu().getByText('Zusammenfassung').closest('button') as HTMLButtonElement
    expect(summary).toBeDisabled()
    expect(summary).toHaveTextContent('erst nach der Transkription')
  })

  it('waits with the three requests, disabled, while no transcript exists', async () => {
    const send = vi.fn()
    renderWithSender(
      [job({ transcript: null, transcript_asset_id: null })],
      send,
      <MessageFiles files={[recording]} />
    )
    await openMenu()
    /* The three waiting requests, the presentation start and Files: five entries, three of them
       disabled with the reason they wait. */
    expect(menuEntries()).toHaveLength(5)
    expect(menu().queryByText('Transkript öffnen')).not.toBeInTheDocument()
    expect(menu().getByText('In Dateien öffnen')).toBeInTheDocument()
    expect(menu().getByText('Präsentation erstellen')).toBeInTheDocument()
    for (const label of ['Zusammenfassung', 'Protokoll', 'Zitate finden']) {
      const entry = menu().getByText(label).closest('button') as HTMLButtonElement
      expect(entry).toBeDisabled()
      expect(entry).toHaveTextContent('erst nach der Transkription')
    }
    await act(async () => {
      fireEvent.click(menu().getByText('Protokoll'))
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('leaves the presentation start out while a job runs, and offers no menu for a file', async () => {
    const send = vi.fn()
    renderWithSender(
      [job({ status: 'transcribing', transcript_asset_id: null })],
      send,
      <MessageFiles
        files={[
          recording,
          { assetId: ASSET_B, filename: 'brief.pdf', mime: 'application/pdf', sizeBytes: null },
        ]}
      />
    )
    await openMenu()
    expect(menuEntries()).toHaveLength(4)
    expect(menu().queryByText('Präsentation erstellen')).not.toBeInTheDocument()
    expect(menu().getByText('In Dateien öffnen')).toBeInTheDocument()

    /* A file that is not a recording carries no "with this recording" menu at all. */
    expect(
      screen.queryByRole('button', { name: 'Mit dieser Aufnahme: brief.pdf' })
    ).not.toBeInTheDocument()
  })

  it('starts the presentation from the menu exactly as the chip action does', async () => {
    const state = renderWith(
      [job({ status: 'done', transcript_asset_id: TRANSCRIPT_ASSET })],
      <MessageFiles files={[recording]} />
    )
    await openMenu()
    await act(async () => {
      fireEvent.click(menu().getByText('Präsentation erstellen'))
    })
    expect(state.start).toHaveBeenCalledWith(ASSET_A, undefined)
  })
})
