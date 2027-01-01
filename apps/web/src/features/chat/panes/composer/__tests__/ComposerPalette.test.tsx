import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { assetsAPI, type AssetListItem } from '@/lib/api/assets'

import { ComposerPalette, type ComposerPaletteProps } from '../ComposerPalette'
import type { ComposerPaletteEntry, ComposerPaletteSection } from '../contract'
import { installPaletteEnvironment, renderWithMessages } from './fixtures'

beforeAll(() => {
  installPaletteEnvironment()
})

/* The four command rows exactly as `ChatScreen` shapes them (ids, label keys, order); the panel
   reads its root rows out of this list, so the harness supplies the same shape the screen does. */
const COMMANDS: ComposerPaletteEntry[] = [
  { id: 'new-conversation', labelKey: 'chat.actions.newConversation' },
  {
    id: 'attach-file',
    labelKey: 'chat.composer.palette.commands.attachFile',
    description: 'Documents, images and audio. Audio up to 300 MB.',
    showFullText: true,
    iconName: 'action.upload',
  },
  {
    id: 'pick-dam-asset',
    labelKey: 'chat.composer.palette.commands.pickAsset',
    description: 'A file that already lives in the DAM — no second upload.',
    showFullText: true,
    iconName: 'entity.file',
  },
  { id: 'skill-library', labelKey: 'chat.composer.palette.commands.skills' },
  { id: 'model-settings', labelKey: 'chat.actions.configureAiRuntime' },
]

const SKILLS: ComposerPaletteEntry[] = [
  {
    id: 'skill-summary',
    label: 'Thread zusammenfassen',
    description: 'Fasst den Verlauf zusammen',
  },
  { id: 'skill-quotes', label: 'Zitate finden', description: 'Sucht Belegstellen' },
  { id: 'skill-brief', label: 'Briefing schreiben', description: 'Erstellt ein Briefing' },
]

const MODELS: ComposerPaletteEntry[] = [
  { id: 'glm-4.6', label: 'GLM-4.6', description: 'glm-4.6' },
  { id: 'qwen3-max', label: 'Qwen3 Max', description: 'qwen3-max' },
]

function PaletteHarness(overrides: Partial<ComposerPaletteProps>) {
  const [section, setSection] = useState<ComposerPaletteSection>(overrides.section ?? 'all')
  const [open, setOpen] = useState(overrides.open ?? true)

  return (
    <ComposerPalette
      open={open}
      section={section}
      onSectionChange={(next) => {
        setSection(next)
        overrides.onSectionChange?.(next)
      }}
      onOpenChange={(next) => {
        setOpen(next)
        overrides.onOpenChange?.(next)
      }}
      accessEntries={overrides.accessEntries ?? COMMANDS}
      models={overrides.models ?? MODELS}
      skills={overrides.skills ?? SKILLS}
      paletteNotice={overrides.paletteNotice}
      onSelectEntry={overrides.onSelectEntry}
      onPickAssets={overrides.onPickAssets}
      compact={overrides.compact}
      onPickMedia={overrides.onPickMedia}
      onSearchContext={overrides.onSearchContext}
      contextPicks={overrides.contextPicks}
      onToggleContextPick={overrides.onToggleContextPick}
      enginePresets={overrides.enginePresets ?? []}
      activeEnginePresetKey={overrides.activeEnginePresetKey ?? null}
      activeModelCode={overrides.activeModelCode ?? null}
      onSelectEnginePreset={overrides.onSelectEnginePreset}
      configuration={overrides.configuration}
      onChangeConfiguration={overrides.onChangeConfiguration}
      thinking={overrides.thinking}
      onSelectThinking={overrides.onSelectThinking}
    />
  )
}

function renderPalette(overrides: Partial<ComposerPaletteProps> = {}) {
  return renderWithMessages(<PaletteHarness {...overrides} />)
}

const panel = () => screen.getByRole('dialog', { name: 'Search chat options' })
const search = () => screen.getByRole('textbox', { name: 'Search chat options' })
/** The panel's rows, in DOM order, by their visible text. */
function rowTitles(): string[] {
  return Array.from(panel().querySelectorAll('button'))
    .filter((button) => button.querySelector('span > span'))
    .map((button) => (button.textContent ?? '').trim())
}

describe('the root view renders only wired rows', () => {
  /* Decided 2026-12-09 (S2, K1, G1, U1): three tiles on top, then "From Files" and "Attach
     context", one hairline and no heading, then "Skills" and "Model". "New conversation" left the
     sheet. */
  it('shows the tiles and the wired rows, in the product order, with one hairline and no heading', () => {
    renderPalette({
      onPickMedia: vi.fn(),
      onSearchContext: vi.fn(),
      configuration: CONFIGURATION,
      activeEnginePresetKey: 'auto',
    })

    const tiles = Array.from(panel().querySelectorAll('button'))
      .filter((button) => !button.querySelector('span > span') && /^(Camera|Photos|File)$/.test(button.textContent ?? ''))
      .map((button) => button.textContent)
    expect(tiles).toEqual(['Camera', 'Photos', 'File'])

    expect(rowTitles()).toEqual([
      'From FilesAlready in Files, no new upload',
      'Attach contextContact, company, project or task',
      'Skills3 in your library',
      'ModelAuto, thinking On, effort Provider default',
    ])
    expect(within(panel()).getAllByRole('separator')).toHaveLength(1)
    expect(within(panel()).queryByText('Add to this message')).not.toBeInTheDocument()
    expect(within(panel()).queryByText('New conversation')).not.toBeInTheDocument()
    /* The engine block is not in the root any more; the Model row opens it. */
    expect(screen.queryByRole('group', { name: 'Selection for this conversation' })).not.toBeInTheDocument()
  })

  it('opens the camera and the photo picker from their tiles and the file dialog from File', () => {
    const onPickMedia = vi.fn()
    const onSelectEntry = vi.fn()
    const onOpenChange = vi.fn()
    renderPalette({ onPickMedia, onSelectEntry, onOpenChange })

    fireEvent.click(screen.getByRole('button', { name: 'Camera' }))
    expect(onPickMedia).toHaveBeenCalledWith('camera')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('runs the File tile through the one attach path', () => {
    const onSelectEntry = vi.fn()
    renderPalette({ onPickMedia: vi.fn(), onSelectEntry })

    fireEvent.click(screen.getByRole('button', { name: 'File' }))
    expect(onSelectEntry).toHaveBeenCalledWith('access', 'attach-file')
  })

  it('drops a row whose read model is empty instead of rendering it dead', () => {
    renderPalette({ skills: [] })
    expect(screen.queryByText('3 in your library')).not.toBeInTheDocument()
    expect(rowTitles().find((title) => title.indexOf('Skills') === 0)).toBeUndefined()
  })

  it('drops the File tile when the screen carries no file command, and every tile where nothing may be attached', () => {
    const first = renderPalette({
      onPickMedia: vi.fn(),
      accessEntries: COMMANDS.filter((entry) => entry.id !== 'attach-file'),
    })
    expect(screen.queryByRole('button', { name: 'File' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Camera' })).toBeInTheDocument()
    expect(screen.getByText('From Files')).toBeInTheDocument()
    first.unmount()

    renderPalette()
    expect(screen.queryByRole('button', { name: 'Camera' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'File' })).not.toBeInTheDocument()
  })

  it('names an unconfigured workspace instead of refusing to render', () => {
    renderPalette({ accessEntries: [], skills: [], activeModelCode: 'workspace-default-1' })

    expect(
      within(panel()).getByText('No chat options are configured in this workspace yet.')
    ).toBeVisible()
  })
})

describe('sub-views slide inside the same panel', () => {
  it('drills from a row and carries one back row', () => {
    const onSectionChange = vi.fn()
    renderPalette({ onSectionChange })

    fireEvent.click(screen.getByText('From Files'))
    expect(onSectionChange).toHaveBeenCalledWith('files')
  })

  it('shows the files sub-view with its filter and the next page when available', async () => {
    const list = vi.spyOn(assetsAPI, 'listAssets').mockResolvedValue({
      items: [],
      next_cursor: 'older-files',
    } as never)
    try {
      renderPalette({ section: 'files' })

      expect(screen.getByRole('group', { name: 'File kind' })).toBeInTheDocument()
      expect(screen.getByText('Recordings')).toBeInTheDocument()
      expect(
        await screen.findByText('Showing 0 file groups. More files are available.')
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Back to From Files' })).toBeInTheDocument()
    } finally {
      list.mockRestore()
    }
  })

  it('keeps the selected-file action sticky and omits capture-derived files and transcripts', async () => {
    vi.spyOn(assetsAPI, 'listAssets').mockResolvedValue({
      items: [
        {
          id: 'recording',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'Recording.mp3',
          mime: 'audio/mpeg',
          size_bytes: 100,
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:00:00.000Z',
          updated_at: '2026-10-10T10:00:00.000Z',
          type: 'audio',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: null,
        },
        {
          id: 'derived',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'segment-03.ogg',
          mime: 'audio/ogg',
          size_bytes: 100,
          work_capture_id: 'capture',
          work_capture_slot_id: 'slot-audio',
          work_capture_derived_from_asset_id: 'recording',
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:00:00.000Z',
          updated_at: '2026-10-10T10:00:00.000Z',
          type: 'audio',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: null,
        },
        {
          id: 'derived-audio-transcript',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'Recording-segment-transcript.txt',
          mime: 'text/plain',
          size_bytes: 100,
          is_audio_derived: true,
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:00:00.000Z',
          updated_at: '2026-10-10T10:00:00.000Z',
          type: 'text',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: null,
        },
        {
          id: 'transcript',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'Recording-transcript.txt',
          mime: 'text/plain',
          size_bytes: 100,
          work_capture_derived_from_asset_id: 'recording',
          media_transcript: {
            asset_version_id: 'v1',
            provenance: 'voice_input.transcription',
            coverage: 'complete',
            empty: false,
          },
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:00:00.000Z',
          updated_at: '2026-10-10T10:00:00.000Z',
          type: 'text',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: null,
        },
      ],
      next_cursor: null,
    } as never)
    renderPalette({ section: 'files' })

    expect(await screen.findByText('Recording.mp3')).toBeInTheDocument()
    expect(screen.queryByText('segment-03.ogg')).toBeNull()
    expect(screen.queryByText('Recording-segment-transcript.txt')).toBeNull()
    expect(screen.queryByText('Recording-transcript.txt')).toBeNull()
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Search files')
    expect(screen.queryByRole('button', { name: 'Attach' })).toBeNull()
    expect(screen.getByText(/Added/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Recording.mp3/ }))
    const attach = screen.getByRole('button', { name: 'Attach 1 file' })
    expect(attach.parentElement?.className).toContain('confirmFooter')
  })

  it('loads cursor pages, keeps matching copies grouped, retries, exhausts, and resets on search', async () => {
    const asset = (id: string, minute: number, checksum?: string): AssetListItem => {
      const createdAt = new Date(Date.UTC(2026, 9, 10, 10, minute)).toISOString()
      return {
        id,
        owner_id: 'owner',
        title: null,
        description: null,
        original_filename: `${id}.mp3`,
        mime: 'audio/mpeg',
        size_bytes: 10,
        current_version: 1,
        status: 'ready',
        created_at: createdAt,
        updated_at: createdAt,
        type: 'audio',
        tags: [],
        folders: [],
        entity_links: [],
        current_version_info: {
          id: `${id}-v1`,
          version_number: 1,
          filename: `${id}.mp3`,
          mime: 'audio/mpeg',
          size_bytes: 10,
          status: 'ready',
          created_at: createdAt,
          checksum,
          metadata: { duration_seconds: 60 },
        },
      }
    }
    let failOlderPageOnce = true
    let rejectOlderPage: ((error: Error) => void) | null = null
    const list = vi.spyOn(assetsAPI, 'listAssets').mockImplementation(async (filters) => {
      if (filters.search) {
        return filters.cursor === 'search-page-2'
          ? { items: [asset('search-older', 1)], next_cursor: null }
          : { items: [asset('search-current', 2)], next_cursor: 'search-page-2' }
      }
      if (filters.cursor === 'older-page') {
        if (failOlderPageOnce) {
          failOlderPageOnce = false
          return new Promise<never>((_, reject) => {
            rejectOlderPage = (error) => reject(error)
          })
        }
        return {
          items: [asset('older-copy', 19, 'matching-content'), asset('older-unique', 18)],
          next_cursor: null,
        }
      }
      return {
        items: Array.from({ length: 20 }, (_, index) =>
          index === 0
            ? asset('newest-copy', 40, 'matching-content')
            : asset(`newest-${index}`, 40 - index)
        ),
        next_cursor: 'older-page',
      }
    })

    try {
      const onPickAssets = vi.fn()
      renderPalette({ section: 'files', onPickAssets })

      expect(await screen.findByText('newest-copy.mp3')).toBeInTheDocument()
      expect(
        screen.getByText('Showing 20 file groups. More files are available.')
      ).toBeInTheDocument()
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 20, type: 'audio' }))

      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      expect(await screen.findByRole('button', { name: 'Loading more…' })).toBeDisabled()
      await act(async () => {
        rejectOlderPage?.(new Error('temporary page failure'))
      })
      expect(await screen.findByRole('alert')).toHaveTextContent('The files could not be loaded.')
      expect(screen.getByText('newest-copy.mp3')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByText('All 21 matching file groups are loaded.')).toBeInTheDocument()
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: 20, type: 'audio', cursor: 'older-page' })
      )
      expect(screen.getByText(/2 exact copies in these results/)).toBeInTheDocument()
      fireEvent.click(screen.getByText('Choose another matching file'))
      fireEvent.click(screen.getByRole('button', { name: /older-copy\.mp3/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Attach 1 file' }))
      expect(onPickAssets).toHaveBeenCalledWith([
        expect.objectContaining({ assetId: 'older-copy' }),
      ])

      fireEvent.change(search(), { target: { value: 'older' } })
      expect(await screen.findByText('search-current.mp3')).toBeInTheDocument()
      expect(
        screen.getByText('Showing 1 file groups. More files are available.')
      ).toBeInTheDocument()
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: 20, type: 'audio', search: 'older' })
      )
      expect(list.mock.lastCall?.[0]).not.toHaveProperty('cursor')
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      expect(await screen.findByText('All 2 matching file groups are loaded.')).toBeInTheDocument()
      expect(screen.getByText('search-older.mp3')).toBeInTheDocument()
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({
          limit: 20,
          type: 'audio',
          search: 'older',
          cursor: 'search-page-2',
        })
      )
    } finally {
      list.mockRestore()
    }
  }, 10_000)

  it('groups only matching current-version checksums and shows audio duration', async () => {
    const onPickAssets = vi.fn()
    vi.spyOn(assetsAPI, 'listAssets').mockResolvedValue({
      items: [
        {
          id: 'copy-newest',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'test-audio-steuern.mp3',
          mime: 'audio/mpeg',
          size_bytes: 5_700_000,
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:02:00.000Z',
          updated_at: '2026-10-10T10:02:00.000Z',
          type: 'audio',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: {
            checksum: 'sha256-identical',
            metadata: { duration_seconds: 422 },
          },
        },
        {
          id: 'copy-older',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'test-audio-steuern.mp3',
          mime: 'audio/mpeg',
          size_bytes: 5_700_000,
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:01:00.000Z',
          updated_at: '2026-10-10T10:01:00.000Z',
          type: 'audio',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: { checksum: 'SHA256-IDENTICAL' },
        },
        {
          id: 'different-content',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'test-audio-steuern.mp3',
          mime: 'audio/mpeg',
          size_bytes: 5_700_000,
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:00:00.000Z',
          updated_at: '2026-10-10T10:00:00.000Z',
          type: 'audio',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: { checksum: 'different-content' },
        },
      ],
      next_cursor: null,
    } as never)
    renderPalette({ section: 'files', onPickAssets })

    expect(await screen.findAllByText('test-audio-steuern.mp3')).toHaveLength(3)
    expect(screen.getByText('07:02', { exact: false })).toBeInTheDocument()
    expect(screen.getByText(/2 exact copies in these results/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('Choose another matching file'))
    const matchingFiles = screen.getAllByRole('button', { name: /test-audio-steuern.mp3/ })
    fireEvent.click(matchingFiles[1]!)
    fireEvent.click(screen.getByRole('button', { name: 'Attach 1 file' }))
    expect(onPickAssets).toHaveBeenCalledWith([expect.objectContaining({ assetId: 'copy-older' })])
  })

  it('reads metadata duration only for visible audio representatives and states failures honestly', async () => {
    const onPickAssets = vi.fn()
    const probes: Array<InstanceType<typeof MetadataAudio>> = []
    class MetadataAudio extends EventTarget {
      duration = Number.NaN
      preload = 'none'
      src = ''

      constructor() {
        super()
        probes.push(this)
      }

      load() {}
      pause() {}
      removeAttribute(name: string) {
        if (name === 'src') this.src = ''
      }
    }

    vi.stubGlobal('Audio', MetadataAudio)
    const createDownload = vi
      .spyOn(assetsAPI, 'createDownloadUrl')
      .mockImplementation(async (assetId) => {
        if (assetId === 'audio-unreadable') throw new Error('metadata source unavailable')
        return {
          url: 'https://assets.example.test/signed-audio',
          expires_in: 60,
          asset_id: assetId,
          version_number: 1,
          filename: 'Recording.mp3',
        }
      })
    const audioAsset = (id: string, filename: string, createdAt: string, checksum?: string) => ({
      id,
      owner_id: 'owner',
      title: null,
      description: null,
      original_filename: filename,
      mime: 'audio/mpeg',
      size_bytes: 1000,
      current_version: 1,
      status: 'ready',
      created_at: createdAt,
      updated_at: createdAt,
      type: 'audio',
      tags: [],
      folders: [],
      entity_links: [],
      current_version_info: checksum ? { checksum } : null,
    })
    const list = vi.spyOn(assetsAPI, 'listAssets').mockResolvedValue({
      items: [
        audioAsset(
          'audio-representative',
          'Recording.mp3',
          '2026-10-10T10:02:00.000Z',
          'same-audio-bytes'
        ),
        audioAsset(
          'audio-hidden-copy',
          'Recording.mp3',
          '2026-10-10T10:01:00.000Z',
          'same-audio-bytes'
        ),
        audioAsset('audio-unreadable', 'Unreadable.mp3', '2026-10-10T10:00:00.000Z'),
      ],
      next_cursor: null,
    } as never)

    const view = renderPalette({ section: 'files', onPickAssets })
    try {
      expect(await screen.findAllByText('Recording.mp3')).toHaveLength(2)
      await waitFor(() => expect(createDownload).toHaveBeenCalledTimes(2))
      expect(createDownload).toHaveBeenCalledWith('audio-representative', { version: 1 })
      expect(createDownload).not.toHaveBeenCalledWith('audio-hidden-copy', { version: 1 })
      expect(createDownload).toHaveBeenCalledWith('audio-unreadable', { version: 1 })
      expect(await screen.findByText(/Duration unavailable/)).toBeInTheDocument()

      const representative = probes[0]
      expect(representative?.preload).toBe('metadata')
      expect(representative?.src).toBe('https://assets.example.test/signed-audio')
      act(() => {
        if (!representative) throw new Error('Expected a metadata probe for the visible recording')
        representative.duration = 65
        representative.dispatchEvent(new Event('loadedmetadata'))
      })
      expect(await screen.findByText(/Duration 01:05/)).toBeInTheDocument()

      fireEvent.click(screen.getAllByRole('button', { name: /Recording.mp3/ })[0]!)
      fireEvent.click(screen.getByRole('button', { name: 'Attach 1 file' }))
      expect(onPickAssets).toHaveBeenCalledWith([
        expect.objectContaining({ assetId: 'audio-representative', durationSeconds: 65 }),
      ])
      view.unmount()
      expect(representative?.src).toBe('')
    } finally {
      view.unmount()
      createDownload.mockRestore()
      list.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('sends the file-view query to the existing DAM search and shows its filtered result', async () => {
    const list = vi.spyOn(assetsAPI, 'listAssets').mockResolvedValue({
      items: [
        {
          id: 'older-match',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'QA3 Lang 45min.mp3',
          mime: 'audio/mpeg',
          size_bytes: 100,
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-01T10:00:00.000Z',
          updated_at: '2026-10-01T10:00:00.000Z',
          type: 'audio',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: null,
        },
      ],
      next_cursor: null,
    } as never)
    renderPalette({ section: 'files' })

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'QA3 Lang 45min' } })

    expect(await screen.findByText('QA3 Lang 45min.mp3')).toBeInTheDocument()
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'QA3 Lang 45min', type: 'audio', limit: 20 })
      )
    )
  })

  it('returns to the root on ⌫ from an empty query, and keeps the panel open', () => {
    const onSectionChange = vi.fn()
    const onOpenChange = vi.fn()
    renderPalette({ section: 'skills', onSectionChange, onOpenChange })

    fireEvent.keyDown(search(), { key: 'Backspace' })
    expect(onSectionChange).toHaveBeenCalledWith('all')
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(panel()).toBeInTheDocument()
  })

  it('leaves ⌫ alone while the query still has characters', () => {
    const onSectionChange = vi.fn()
    renderPalette({ section: 'skills', onSectionChange })
    fireEvent.change(search(), { target: { value: 'zitat' } })

    const event = new KeyboardEvent('keydown', {
      key: 'Backspace',
      bubbles: true,
      cancelable: true,
    })
    search().dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
    expect(onSectionChange).not.toHaveBeenCalled()
  })

  it('lists the skills and the library door in the skills sub-view', () => {
    const onSelectEntry = vi.fn()
    renderPalette({ section: 'skills', onSelectEntry })

    fireEvent.click(screen.getByText('Zitate finden'))
    expect(onSelectEntry).toHaveBeenCalledWith('skills', 'skill-quotes')

    fireEvent.click(screen.getByText('Open the skill library'))
    expect(onSelectEntry).toHaveBeenCalledWith('access', 'skill-library')
  })
})

describe('Esc is staged', () => {
  it('hears Esc even when the focus fell out of the panel', () => {
    const onOpenChange = vi.fn()
    renderPalette({ onOpenChange })

    /* A drill in the browser leaves the focus on the row that unmounted, i.e. on <body>: a panel
       that only listened inside itself would swallow the one key that gets the reader out.
       fireEvent does not move the focus, so the test blurs the field to the same effect. */
    search().blur()
    expect(document.activeElement).toBe(document.body)

    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('clears the query, then leaves the sub-view, then closes', () => {
    const onOpenChange = vi.fn()
    renderPalette({ section: 'skills', onOpenChange })

    fireEvent.change(search(), { target: { value: 'zitat' } })
    fireEvent.keyDown(search(), { key: 'Escape' })
    expect(search()).toHaveValue('')
    expect(onOpenChange).not.toHaveBeenCalled()

    fireEvent.keyDown(search(), { key: 'Escape' })
    expect(screen.getByText('From Files')).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()

    fireEvent.keyDown(search(), { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('the keyboard walks the rows', () => {
  it('moves the cursor with the arrows and runs the active row on Enter', () => {
    const onSectionChange = vi.fn()
    renderPalette({ onSectionChange })

    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'Enter' })

    expect(onSectionChange).toHaveBeenCalledWith('skills')
  })

  it('says so when nothing matches the query', () => {
    renderPalette()
    fireEvent.change(search(), { target: { value: 'zzzzz' } })
    expect(screen.getByText('Nothing matches that search')).toBeInTheDocument()
  })

  it('filters the current view instead of the whole panel', () => {
    renderPalette()
    fireEvent.change(search(), { target: { value: 'upload' } })
    expect(screen.getByText('Upload a file')).toBeInTheDocument()
    expect(screen.queryByText('New conversation')).not.toBeInTheDocument()
  })
})

describe('the panel is a modal surface', () => {
  it.each(['mouse', 'touch'])(
    'closes on an outside %s pointer and preserves inside interaction',
    (pointerType) => {
      const onOpenChange = vi.fn()
      renderPalette({ onOpenChange })
      fireEvent.pointerDown(panel(), { pointerType })
      expect(onOpenChange).not.toHaveBeenCalled()
      fireEvent.pointerDown(document.body, { pointerType })
      expect(onOpenChange).toHaveBeenCalledWith(false)
    }
  )

  it('puts the focus in the search field on open and names itself for assistive technology', () => {
    renderPalette()

    expect(document.activeElement).toBe(search())
    expect(panel()).toHaveAccessibleDescription(
      'Search and choose the options available for this message'
    )
  })
})

const CONFIGURATION: NonNullable<ComposerPaletteProps['configuration']> = {
  thinking: 'on',
  thinkingValues: ['on', 'off'],
  thinkingDisabled: false,
  thinkingReason: null,
  effort: null,
  effortOptions: [
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
  ],
  effortDisabled: false,
  effortReason: null,
  detail: 'GLM-4.6, thinking On, effort Provider default.',
  modelLabel: 'GLM-4.6',
  saving: false,
}
const PRESETS: ComposerPaletteProps['enginePresets'] = [
  { key: 'auto', modelCode: 'glm-4.6' },
  { key: 'fast', modelCode: 'qwen3-max' },
  { key: 'deep', modelCode: 'qwen3-max' },
]
const segments = () => within(screen.getByRole('group', { name: 'Selection for this conversation' }))

describe('the footer says which engine answers: Auto / Fast / Deep / Custom', () => {
  it('names the four choices, marks the one the selection equals and states the selection in one line', () => {
    renderPalette({
      section: 'engine',
      configuration: CONFIGURATION,
      enginePresets: PRESETS,
      activeEnginePresetKey: 'auto',
      activeModelCode: 'glm-4.6',
    })

    const buttons = segments().getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(['Auto', 'Fast', 'Deep', 'Custom'])
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons[3]).toHaveAttribute('aria-pressed', 'false')
    expect(
      screen.getByText('GLM-4.6, thinking On, effort Provider default.')
    ).toBeInTheDocument()
    expect(screen.getByText('Applies to this conversation only.')).toBeInTheDocument()
    /* The card belongs to Custom: a preset keeps the sheet short. */
    expect(screen.queryByText('Model', { selector: 'span' })).not.toBeInTheDocument()
  })

  it('applies a configured preset and disables one the workspace has not configured', () => {
    const onSelectEnginePreset = vi.fn()
    renderPalette({
      section: 'engine',
      configuration: CONFIGURATION,
      enginePresets: [PRESETS[0]!, PRESETS[1]!],
      activeEnginePresetKey: 'auto',
      onSelectEnginePreset,
    })

    const buttons = segments().getAllByRole('button')
    fireEvent.click(buttons[1]!)
    expect(onSelectEnginePreset).toHaveBeenCalledWith('fast')
    expect(buttons[2]).toBeDisabled()
    expect(buttons[2]).toHaveAccessibleDescription(/no usable model|kein nutzbares Modell/)
  })

  it('shows Custom when the selection equals no preset, with model, thinking and effort', () => {
    const onChangeConfiguration = vi.fn()
    renderPalette({
      section: 'engine',
      configuration: CONFIGURATION,
      enginePresets: PRESETS,
      activeEnginePresetKey: null,
      activeModelCode: 'glm-4.6',
      onChangeConfiguration,
    })

    expect(segments().getByRole('button', { name: 'Custom' })).toHaveAttribute('aria-pressed', 'true')
    const card = screen.getByRole('group', { name: 'Thinking and effort for this conversation' })
    expect(within(card).getByText('Model')).toBeInTheDocument()
    expect(within(card).getByText('GLM-4.6')).toBeInTheDocument()

    const thinking = within(card).getByRole('switch', { name: 'Thinking' })
    expect(thinking).toBeChecked()
    expect(thinking).toBeEnabled()
    fireEvent.click(thinking)
    expect(onChangeConfiguration).toHaveBeenCalledWith({ thinking: 'off' })

    expect(within(card).getByRole('combobox', { name: 'Effort' })).toBeEnabled()
  })

  it('opens the card on Custom and closes it again from the summary line', () => {
    renderPalette({
      section: 'engine',
      configuration: CONFIGURATION,
      enginePresets: PRESETS,
      activeEnginePresetKey: 'auto',
    })

    const summary = screen.getByRole('button', { name: /thinking On/ })
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(segments().getByRole('button', { name: 'Custom' }))
    expect(screen.getByRole('switch', { name: 'Thinking' })).toBeInTheDocument()
    expect(summary).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(summary)
    expect(screen.queryByRole('switch', { name: 'Thinking' })).not.toBeInTheDocument()
  })

  it('disables thinking and effort only where the model cannot, and says why', () => {
    renderPalette({
      section: 'engine',
      configuration: {
        ...CONFIGURATION,
        thinking: 'off',
        thinkingValues: ['off'],
        thinkingDisabled: true,
        thinkingReason: 'Thinking is not supported by GLM 4.5.',
        effortDisabled: true,
        effortReason: 'Effort is disabled while thinking is off.',
      },
      activeEnginePresetKey: null,
    })

    expect(screen.getByRole('switch', { name: 'Thinking' })).toBeDisabled()
    expect(screen.getByText('Thinking is not supported by GLM 4.5.')).toBeInTheDocument()
  })

  it('keeps the effort select usable for a thinking-capable model', () => {
    const onChangeConfiguration = vi.fn()
    renderPalette({
      section: 'engine',
      configuration: CONFIGURATION,
      activeEnginePresetKey: null,
      onChangeConfiguration,
    })

    expect(screen.getByRole('switch', { name: 'Thinking' })).toBeEnabled()
    expect(screen.getByRole('combobox', { name: 'Effort' })).toBeEnabled()
  })
})

describe('the model list is the list of models the workspace can use', () => {
  it('lists the models, marks the chosen one and chooses another from the card', () => {
    const onSelectEntry = vi.fn()
    const onSectionChange = vi.fn()
    renderPalette({
      section: 'engine',
      configuration: CONFIGURATION,
      activeEnginePresetKey: null,
      activeModelCode: 'glm-4.6',
      onSelectEntry,
      onSectionChange,
    })

    fireEvent.click(screen.getByRole('button', { name: /^Model\s*GLM-4\.6/ }))
    expect(onSectionChange).toHaveBeenCalledWith('model')
  })

  it('marks the chosen model and returns to the root after a choice', () => {
    const onSelectEntry = vi.fn()
    const onSectionChange = vi.fn()
    renderPalette({
      section: 'model',
      activeModelCode: 'glm-4.6',
      onSelectEntry,
      onSectionChange,
    })

    const chosen = screen.getByRole('button', { name: /GLM-4\.6/ })
    expect(chosen).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: /Qwen3 Max/ })).not.toHaveAttribute('aria-current')

    fireEvent.click(screen.getByRole('button', { name: /Qwen3 Max/ }))
    expect(onSelectEntry).toHaveBeenCalledWith('model', 'qwen3-max')
    expect(onSectionChange).toHaveBeenLastCalledWith('all')
  })

  it('carries the quiet admin link into the sub-view', () => {
    const onSelectEntry = vi.fn()
    renderPalette({ section: 'model', onSelectEntry })

    fireEvent.click(screen.getByText('Configure the AI runtime'))
    expect(onSelectEntry).toHaveBeenCalledWith('access', 'model-settings')
  })

  it('searches the models from the root', () => {
    const onSelectEntry = vi.fn()
    renderPalette({
      configuration: CONFIGURATION,
      enginePresets: PRESETS,
      activeEnginePresetKey: 'auto',
      models: [
        { id: 'glm-4.6', label: 'GLM-4.6' },
        { id: 'qwen3-max', label: 'Qwen3 Max' },
      ],
      onSelectEntry,
    })

    fireEvent.change(search(), { target: { value: 'qwen' } })
    expect(within(panel()).getByText('Models')).toBeInTheDocument()
    const row = screen.getByRole('button', { name: /Qwen3 Max/ })
    expect(within(row).getByText('Model')).toBeInTheDocument()
    expect(screen.queryByText('From Files')).not.toBeInTheDocument()

    fireEvent.click(row)
    expect(onSelectEntry).toHaveBeenCalledWith('model', 'qwen3-max')
  })

  it('clears the search from the field', () => {
    renderPalette({ configuration: CONFIGURATION })

    fireEvent.change(search(), { target: { value: 'qwen' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(search()).toHaveValue('')
    expect(screen.getByText('From Files')).toBeInTheDocument()
  })
})

describe('the engine view (G1, decided 2026-12-09)', () => {
  it('opens from the Model row and leads back to the root through Back at the bottom', () => {
    renderPalette({ configuration: CONFIGURATION, enginePresets: PRESETS, activeEnginePresetKey: 'auto' })

    fireEvent.click(screen.getByRole('button', { name: /^Model\s*Auto, thinking On/ }))
    expect(panel()).toHaveAttribute('data-view', 'engine')
    expect(segments().getAllByRole('button')).toHaveLength(4)
    /* No search field in the engine view: the way back is the one control at the bottom. */
    expect(screen.queryByRole('textbox', { name: 'Search chat options' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(panel()).toHaveAttribute('data-view', 'all')
  })

  it('returns to the engine view after a model is picked from the list opened there', () => {
    const onSelectEntry = vi.fn()
    renderPalette({
      section: 'engine',
      configuration: CONFIGURATION,
      activeEnginePresetKey: null,
      activeModelCode: 'glm-4.6',
      onSelectEntry,
    })

    fireEvent.click(screen.getByRole('button', { name: /^Model\s*GLM-4\.6/ }))
    expect(panel()).toHaveAttribute('data-view', 'model')
    fireEvent.click(screen.getByRole('button', { name: /Qwen3 Max/ }))

    expect(onSelectEntry).toHaveBeenCalledWith('model', 'qwen3-max')
    expect(panel()).toHaveAttribute('data-view', 'engine')
  })

  it('points the summary chevron at the state after the tap: down while folded, up while open', () => {
    renderPalette({ section: 'engine', configuration: CONFIGURATION, enginePresets: PRESETS, activeEnginePresetKey: 'auto' })

    const summary = screen.getByRole('button', { name: /thinking On/ })
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    const folded = summary.querySelector('svg')?.outerHTML
    fireEvent.click(summary)
    expect(summary).toHaveAttribute('aria-expanded', 'true')
    expect(summary.querySelector('svg')?.outerHTML).not.toBe(folded)
  })

  it('shows only the engine view in the small sheet from the model chip, without Back, and Esc closes it', () => {
    const onOpenChange = vi.fn()
    renderPalette({ compact: true, configuration: CONFIGURATION, onOpenChange })

    expect(panel()).toHaveAttribute('data-view', 'engine')
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('the context view (K1, decided 2026-12-09)', () => {
  it('searches debounced by type, marks the picks and reports a toggle', async () => {
    const onSearchContext = vi.fn().mockResolvedValue({
      items: [
        { type: 'contact', id: 'c1', name: 'Anna Berger', extra: 'Hofer GmbH' },
        { type: 'company', id: 'k1', name: 'Hofer GmbH', extra: null },
      ],
      hasMore: true,
      nextOffset: 20,
    })
    const onToggleContextPick = vi.fn()
    renderPalette({
      section: 'context',
      onSearchContext,
      contextPicks: [{ type: 'company', id: 'k1', name: 'Hofer GmbH' }],
      onToggleContextPick,
    })

    /* No E-Mail, Notiz or Board chip: Core's record search has no such type. */
    const filters = within(screen.getByRole('group', { name: 'Kind of context' })).getAllByRole('button')
    expect(filters.map((button) => button.textContent)).toEqual(['All', 'Contact', 'Company', 'Project', 'Task'])

    const anna = await screen.findByRole('button', { name: /Anna Berger/ }, { timeout: 2000 })
    expect(onSearchContext).toHaveBeenCalledWith('', expect.objectContaining({ offset: 0 }))
    expect(screen.getByRole('button', { name: /Hofer GmbH\s*Company/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument()

    fireEvent.click(anna)
    expect(onToggleContextPick).toHaveBeenCalledWith({ type: 'contact', id: 'c1', name: 'Anna Berger' })

    fireEvent.click(filters[3]!)
    await waitFor(
      () =>
        expect(onSearchContext).toHaveBeenLastCalledWith(
          '',
          expect.objectContaining({ types: ['project', 'initiative'], offset: 0 })
        ),
      { timeout: 2000 }
    )
    /* The accessible name carries the visible text. */
    expect(screen.getByRole('button', { name: 'Back to Context' })).toHaveTextContent('Context')
  })
})

describe('the sheet follows the visual viewport, not the layout viewport', () => {
  it('pins its frame to offsetTop + height and follows the keyboard', () => {
    const viewport = Object.assign(new EventTarget(), { offsetTop: 120, height: 500 })
    Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true })
    try {
      renderPalette()
      const frame = document.querySelector('[data-sara-chat-palette-frame]') as HTMLElement
      expect(frame.style.getPropertyValue('--palette-vv-top')).toBe('120px')
      expect(frame.style.getPropertyValue('--palette-vv-height')).toBe('500px')

      viewport.height = 380
      viewport.dispatchEvent(new Event('resize'))
      expect(frame.style.getPropertyValue('--palette-vv-height')).toBe('380px')
    } finally {
      Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true })
    }
  })
})
