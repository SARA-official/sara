/**
 * "Audio → Präsentation" in the conversation: the status line, the file chip of a sent turn and
 * the composer's refusal — rendered with the real German catalogue, because the sentences and
 * their numbers are the feature.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

/* Read from disk, not imported: only `src/i18n` may import a catalogue module. */
const deChat = JSON.parse(
  readFileSync(resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')
) as Record<string, unknown>

vi.mock('@/features/work/work-audio-presentation', () => ({
  useAudioPresentationTemplateChoices: () => null,
}))
/* The Task surface's template select, reduced to a native select: what is chosen is the point. */
vi.mock('@/features/work/WorkAudioPresentation', () => ({
  WorkAudioPresentationTemplate: ({
    choices,
    value,
    onChange,
  }: {
    choices: { default_template: string; templates: Array<{ key: string; name: string }> } | null
    value: string | null
    onChange(key: string): void
  }) =>
    choices ? (
      <select
        aria-label="Vorlage"
        value={value ?? choices.default_template}
        onChange={(event) => onChange(event.target.value)}
      >
        {choices.templates.map((template) => (
          <option key={template.key} value={template.key}>
            {template.name}
          </option>
        ))}
      </select>
    ) : null,
}))
vi.mock('@/lib/api/audio-presentation-settings', () => ({
  AUDIO_PRESENTATION_SETTINGS_LOCATION: '/automations?process=audio.presentation',
}))
vi.mock('@/lib/api/audio-presentations', () => ({
  audioPresentationsApi: {},
  isAudioPresentationJobFinished: (job: { status: string }) =>
    ['done', 'partial', 'failed', 'cancelled'].includes(job.status),
}))

import type {
  AudioPresentationJob,
  AudioPresentationJobPhase,
  AudioPresentationNeedsChoiceResult,
} from '@/lib/api/audio-presentations'
import { NBSP } from '@/lib/file-size'

import {
  AudioPresentationChatProvider,
  selectAudioPresentationJobs,
  type AudioPresentationChatState,
} from '../../../data/audio-presentation-jobs'
import { ComposerUploads } from '../../composer/ComposerUploads'
import {
  AudioPresentationCardActions,
  AudioPresentationCardDetails,
  AudioPresentationCardFailure,
} from '../AudioPresentationCardFooter'
import { AudioPresentationStatus } from '../AudioPresentationStatus'
import { ConversationPane } from '../ConversationPane'
import { MessageFiles } from '../MessageFiles'

const ASSET_ID = '1a2b3c4d-1111-4222-8333-444455556666'

/**
 * Core's own German sentence for facts no slide states
 * (`apps/core/src/services/audio-presentation/audioPresentationOutline.ts`, `FACTS_NOT_IN_PRESENTATION`),
 * with `count` facts in it. The count and the list live only inside this sentence.
 */
function factsError(count: number) {
  const items = ['Risiko von 12 Prozent', 'Budget liegt bei Anna', 'Termin am 20. Oktober']
    .slice(0, count)
    .join('; ')
  return {
    code: 'FACTS_NOT_IN_PRESENTATION',
    message: `${count} item(s) of the recording are on none of the slides: ${items}`,
    message_de: `${count} Punkt(e) aus der Aufnahme stehen auf keiner Folie und sind auf der Folie „Nicht in der Präsentation“ aufgeführt: ${items}`,
  }
}

/**
 * The job view as the card reads it: Core's view plus the two outline fields the card widens the
 * shared type for (`AudioPresentationStatus.tsx`, `JobOutlineView`) — the model that answered and
 * whether it was the fallback.
 */
type JobWithOutline = AudioPresentationJob & {
  error: (NonNullable<AudioPresentationJob['error']> & { message_de?: string }) | null
  incomplete?: Array<{ code: string; reason_code?: string; message: string; message_de?: string }>
  outline?: { model?: unknown; fallback_used?: unknown } | null
}

function job(partial: Partial<JobWithOutline>): JobWithOutline {
  return {
    job_id: 'job-1',
    asset_id: ASSET_ID,
    status: 'transcribing',
    progress: { segments_done: 3, segments_total: 7, percent: 43 },
    created_at: new Date(Date.now() - 125_000).toISOString(),
    started_at: new Date(Date.now() - 125_000).toISOString(),
    finished_at: null,
    updated_at: new Date().toISOString(),
    origin: { kind: 'chat' },
    recording: { name: 'Jour fixe.mp3', is_work_capture: false },
    title: null,
    template: { key: 'minutes', version: 2, pin: 'minutes@2' },
    outputs: ['pdf', 'pptx'],
    artifact_id: null,
    artifact: null,
    transcript_asset_id: null,
    transcript: null,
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
  jobs: JobWithOutline[],
  children: ReactNode,
  overrides: Partial<AudioPresentationChatState> = {}
) {
  const makeState = (list: JobWithOutline[]): AudioPresentationChatState => ({
    ...selectAudioPresentationJobs([list]),
    templateName: (key) => (key === 'minutes' ? 'Besprechungsprotokoll' : null),
    templateChoices: null,
    canOpenProcessSettings: true,
    start: vi.fn(),
    cancel: vi.fn(),
    pendingId: null,
    actionError: null,
    ...overrides,
  })
  const state = makeState(jobs)
  const view = render(
    <NextIntlClientProvider locale="de" messages={{ chat: deChat }} timeZone="Europe/Vienna">
      <AudioPresentationChatProvider value={state}>{children}</AudioPresentationChatProvider>
    </NextIntlClientProvider>
  )
  /* A poll is a re-render with a fresh job object for the same job id: the card's own state has to
     survive it, and that is only testable by re-rendering the very same tree. */
  return Object.assign(state, {
    rerenderWith: (list: JobWithOutline[]) =>
      view.rerender(
        <NextIntlClientProvider locale="de" messages={{ chat: deChat }} timeZone="Europe/Vienna">
          <AudioPresentationChatProvider value={makeState(list)}>
            {children}
          </AudioPresentationChatProvider>
        </NextIntlClientProvider>
      ),
  })
}

describe('AudioPresentationStatus', () => {
  /** The five steps of the strip: name with its state word, `data-state`, `aria-current`. */
  function strip() {
    return within(screen.getByRole('list', { name: 'Schritte der Präsentation' })).getAllByRole(
      'listitem'
    )
  }

  function stripStates() {
    return strip().map((step) => [
      step.getAttribute('aria-label'),
      step.getAttribute('data-state'),
      step.getAttribute('aria-current'),
    ])
  }

  /** The opened panel's rows as [label, value], in the order the card writes them. */
  function panelRows(): string[][] {
    const panel = document.querySelector('[id^="audio-presentation-details-"]')!
    return Array.from(panel.querySelectorAll('dl > div')).map((row) => [
      row.querySelector('dt')!.textContent ?? '',
      row.querySelector('dd')!.textContent ?? '',
    ])
  }

  /** One row's value by its label. The label travels as an argument, never as a compared literal. */
  function panelRowValue(label: string): string {
    const row = panelRows().find((entry) => entry[0] === label)
    if (row === undefined) throw new Error(`the panel has no row labelled ${label}`)
    return row[1]
  }

  it('shows both transcript choices and the request time without a job row', () => {
    const chooseTranscript = vi.fn()
    const requestedAt = '2026-10-10T20:30:00.000Z'
    const result: AudioPresentationNeedsChoiceResult = {
      status: 'needs_choice',
      asset_id: ASSET_ID,
      transcript: {
        asset_id: 'transcript-asset',
        name: 'Jour fixe.txt',
        available_since: '2026-10-09T10:00:00.000Z',
        model: 'whisper',
      },
      options: [
        { id: 'reuse', label: 'Vorhandenes Transkript verwenden' },
        { id: 'fresh', label: 'Neu transkribieren' },
      ],
      question: 'Transkript verwenden?',
    }

    renderWith([], <AudioPresentationStatus onlyTranscriptChoice />, {
      transcriptChoice: { result, requestedAt },
      chooseTranscript,
    })

    const choice = document.querySelector('[data-audio-transcript-choice]')!
    expect(choice).toHaveAttribute('data-audio-transcript-choice', ASSET_ID)
    expect(choice.querySelector('time')).toHaveAttribute('dateTime', requestedAt)
    expect(
      screen.getByRole('button', { name: 'Vorhandenes Transkript verwenden' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Neu transkribieren' })).toBeInTheDocument()
    expect(document.querySelector('[data-sara-audio-presentation-job]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Vorhandenes Transkript verwenden' }))
    expect(chooseTranscript).toHaveBeenCalledWith('reuse')
    fireEvent.click(screen.getByRole('button', { name: 'Neu transkribieren' }))
    expect(chooseTranscript).toHaveBeenCalledWith('fresh')
  })

  it('renders a pending transcript choice once when its asset already has a job card', () => {
    const result: AudioPresentationNeedsChoiceResult = {
      status: 'needs_choice',
      asset_id: ASSET_ID,
      transcript: {
        asset_id: 'transcript-asset',
        name: 'Jour fixe.txt',
        available_since: '2026-10-09T10:00:00.000Z',
        model: 'whisper',
      },
      options: [
        { id: 'reuse', label: 'Vorhandenes Transkript verwenden' },
        { id: 'fresh', label: 'Neu transkribieren' },
      ],
      question: 'Transkript verwenden?',
    }

    renderWith(
      [job({ status: 'failed', asset_id: ASSET_ID })],
      <>
        <AudioPresentationStatus onlyJobIds={['job-1']} />
        <AudioPresentationStatus onlyTranscriptChoice />
      </>,
      { transcriptChoice: { result, requestedAt: '2026-10-10T20:30:00.000Z' } }
    )

    expect(document.querySelectorAll('[data-audio-transcript-choice]')).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Neu transkribieren' })).toHaveLength(1)
  })

  it('keeps a needs-choice response at the conversation tail without inventing a job', () => {
    const requestedAt = '2026-10-10T20:30:00.000Z'
    const result: AudioPresentationNeedsChoiceResult = {
      status: 'needs_choice',
      asset_id: ASSET_ID,
      transcript: {
        asset_id: 'transcript-asset',
        name: 'Jour fixe.txt',
        available_since: '2026-10-09T10:00:00.000Z',
        model: 'whisper',
      },
      options: [
        { id: 'reuse', label: 'Vorhandenes Transkript verwenden' },
        { id: 'fresh', label: 'Neu transkribieren' },
      ],
      question: 'Transkript verwenden?',
    }
    renderWith(
      [],
      <ConversationPane
        messages={[]}
        streamingDraft={null}
        streamPhase="idle"
        runtimeEvents={[]}
        runtimeActivity="idle"
        streamError={null}
        onRetry={null}
        onSelectMessageSources={() => undefined}
        onOpenSourcePeek={() => undefined}
        activeSourceMessageId={null}
      />,
      { transcriptChoice: { result, requestedAt } }
    )

    const line = document.querySelector('[data-audio-transcript-choice-line]')!
    expect(line).toContainElement(document.querySelector('[data-audio-transcript-choice]'))
    expect(line.querySelector('time')).toHaveAttribute('dateTime', requestedAt)
    expect(
      within(line).getByRole('button', { name: 'Vorhandenes Transkript verwenden' })
    ).toBeInTheDocument()
    expect(within(line).getByRole('button', { name: 'Neu transkribieren' })).toBeInTheDocument()
    expect(line.querySelector('[data-sara-audio-presentation-job]')).toBeNull()
  })

  it('keeps an earlier failure in the previous-attempt disclosure after a later run succeeds', () => {
    const failed = job({
      job_id: 'failed-attempt',
      status: 'failed',
      created_at: new Date(Date.now() - 120_000).toISOString(),
      finished_at: new Date(Date.now() - 115_000).toISOString(),
      error: {
        code: 'OUTLINE_DOES_NOT_FIT',
        message: 'The outline did not fit.',
        message_de: 'Die Gliederung passte nicht in die Vorlage.',
      },
    })
    const done = job({
      job_id: 'successful-retry',
      status: 'done',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      finished_at: new Date(Date.now() - 30_000).toISOString(),
      artifact: {
        artifact_ref: 'art_successful_retry',
        revision_ref: 'rev_successful_retry',
        operation_ref: null,
      },
    })
    const visibleJobs = selectAudioPresentationJobs([[failed, done]]).visibleJobs

    renderWith(
      [failed, done],
      <ConversationPane
        messages={[]}
        streamingDraft={null}
        streamPhase="idle"
        runtimeEvents={[]}
        runtimeActivity="idle"
        streamError={null}
        onRetry={null}
        onSelectMessageSources={() => undefined}
        onOpenSourcePeek={() => undefined}
        activeSourceMessageId={null}
        presentationJobsUnplaced={visibleJobs}
      />
    )

    const disclosure = document.querySelector('[data-older-presentation-failures]')!
    expect(disclosure.querySelector('summary')).toHaveTextContent(
      '1 früherer Versuch fehlgeschlagen'
    )
    expect(
      disclosure.querySelector('[data-audio-presentation-status="failed"]')
    ).toBeInTheDocument()
    expect(disclosure.textContent).toContain('Die Gliederung passte nicht in die Vorlage.')
    expect(document.querySelector('[data-audio-presentation-job="successful-retry"]')).toBeNull()
  })

  it('says what runs in one natural sentence, on one natural clock line, and offers a quiet cancel', () => {
    const state = renderWith([job({})], <AudioPresentationStatus />)
    /* The face names the run, not its bookkeeping: no piece count and no measured seconds — both
       live behind "Details", on the step they belong to. */
    expect(screen.getByText('Jour fixe.mp3 · SARA erstellt die Präsentation')).toBeInTheDocument()
    expect(screen.getByText('läuft seit 2 Minuten')).toBeInTheDocument()
    expect(screen.queryByText(/Laufzeit/)).not.toBeInTheDocument()
    expect(screen.queryByText(/gemessene Vorbereitung/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Transkription 3 von 7/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }))
    expect(state.cancel).toHaveBeenCalledWith('job-1')
  })

  it('shows the run as five steps and marks the one it is in', () => {
    renderWith([job({})], <AudioPresentationStatus />)
    expect(stripStates()).toEqual([
      ['Vorbereitung: fertig', 'done', null],
      ['Transkription: läuft', 'current', 'step'],
      ['Kernaussagen: offen', 'pending', null],
      ['Gliederung: offen', 'pending', null],
      ['Folien: offen', 'pending', null],
    ])
  })

  it('reads the finer phase Core reports, not only the coarse status', () => {
    /* `status` stays `transcribing` while the recording is still being downloaded and cut, and
       `outlining` through the whole outline stage; `phase` is what says which of them the run is
       in, so the strip follows it. Every phase Core can write is listed — they reach the view
       through `onStep` (`audioPresentationOutline.ts`) stored as `phase`
       (`AudioPresentationService.ts`), and `summarising`/`extracting` are the two phases that read
       the transcript for what it says, which is the strip's third step (SPEC §4(f), D4). */
    const phases: Array<[AudioPresentationJob['status'], AudioPresentationJobPhase, number]> = [
      ['transcribing', 'preparing', 0],
      ['transcribing', 'transcribing', 1],
      ['outlining', 'summarising', 2],
      ['outlining', 'extracting', 2],
      ['outlining', 'outlining', 3],
      ['outlining', 'checking', 3],
      ['outlining', 'fitting', 3],
      ['rendering', 'rendering', 4],
    ]
    for (const [status, phase, current] of phases) {
      renderWith([job({ status, phase })], <AudioPresentationStatus />)
      expect(
        stripStates().map((row) => row[1]),
        `${status}/${phase}`
      ).toEqual(
        [0, 1, 2, 3, 4].map((step) =>
          step < current ? 'done' : step === current ? 'current' : 'pending'
        )
      )
      /* Eight renders in one test: each strip is read before the next job takes the pane. */
      cleanup()
    }

    /* A worker that has claimed the job but not yet written a phase: the status names the stage,
       and the strip names the stage's first step rather than guessing inside it. */
    const statuses: Array<[AudioPresentationJob['status'], number]> = [
      ['queued', 0],
      ['transcribing', 1],
      ['outlining', 2],
      ['rendering', 4],
    ]
    for (const [status, current] of statuses) {
      renderWith([job({ status, phase: null })], <AudioPresentationStatus />)
      expect(
        stripStates().map((row) => row[1]),
        status
      ).toEqual(
        [0, 1, 2, 3, 4].map((step) =>
          step < current ? 'done' : step === current ? 'current' : 'pending'
        )
      )
      cleanup()
    }
  })

  it('marks the first step for a queued job, which has no phase yet', () => {
    renderWith([job({ status: 'queued', waiting_for_slot: true })], <AudioPresentationStatus />)
    expect(stripStates().map((row) => row[1])).toEqual([
      'current',
      'pending',
      'pending',
      'pending',
      'pending',
    ])
  })

  it('shows a deck with a gap as five finished steps, because it made a deck', () => {
    renderWith([job({ status: 'partial', error: factsError(2) })], <AudioPresentationStatus />)
    expect(stripStates().map((row) => row[1])).toEqual(['done', 'done', 'done', 'done', 'done'])
  })

  it('marks the step a failure broke in and leaves the rest open', () => {
    renderWith(
      [
        job({
          status: 'failed',
          transcript: { status: 'complete', language: 'de', duration_seconds: 754, reused: false },
          error: { code: 'RENDER_FAILED', message: 'nothing rendered', message_de: 'nein' },
        }),
      ],
      <AudioPresentationStatus />
    )
    expect(stripStates().map((row) => row[1])).toEqual(['done', 'done', 'done', 'done', 'failed'])
    /* The German reason line survives the rebuild, next to the step it belongs to. */
    expect(screen.getByText(/die Dateien konnten nicht erzeugt werden/)).toBeInTheDocument()
  })

  it('marks no step failed when nothing says where the run stopped', () => {
    /* A code this card has no sentence for, on a job that carries neither a transcript nor a
       preparation: pointing at a step would be a guess, so the strip stays open. */
    renderWith(
      [job({ status: 'failed', error: { code: 'SOMETHING_NEW', message: 'x', message_de: 'y' } })],
      <AudioPresentationStatus />
    )
    expect(stripStates().map((row) => row[1])).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ])
  })

  it('writes the clock line as one natural sentence, under a minute and in the plural', () => {
    renderWith(
      [job({ started_at: new Date(Date.now() - 20_000).toISOString() })],
      <AudioPresentationStatus />
    )
    expect(screen.getByText('läuft seit unter einer Minute')).toBeInTheDocument()
    cleanup()
    renderWith(
      [job({ started_at: new Date(Date.now() - 65_000).toISOString() })],
      <AudioPresentationStatus />
    )
    expect(screen.getByText('läuft seit einer Minute')).toBeInTheDocument()
    cleanup()
    renderWith(
      [job({ started_at: new Date(Date.now() - 185_000).toISOString() })],
      <AudioPresentationStatus />
    )
    expect(screen.getByText('läuft seit 3 Minuten')).toBeInTheDocument()
  })

  it('estimates the rest of the transcription from the job’s own rate, labelled "etwa"', () => {
    /* 4 of 8 pieces in 240 s of run minus 15 s of measured preparation: 4 pieces in 225 s, so the
       4 open ones take about 225 s — "noch etwa 4 Minuten". A forecast is not a measurement, so it
       sits behind Details on the step it forecasts, never on the face next to the clock. */
    renderWith(
      [
        job({
          progress: { segments_done: 4, segments_total: 8, percent: 50 },
          started_at: new Date(Date.now() - 240_000).toISOString(),
          preparation: {
            step: 'ready',
            downloaded_bytes: 1,
            total_bytes: 1,
            elapsed_ms: { download: 4200, analyse: 6800, split: 4000 },
          },
        }),
      ],
      <AudioPresentationStatus />
    )
    expect(screen.getByText('läuft seit 4 Minuten')).toBeInTheDocument()
    expect(screen.queryByText(/noch etwa/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Transkription')).toBe('läuft · Abschnitt 4 von 8 · noch etwa 4 Minuten')
  })

  it('offers no estimate while the rate is still a guess', () => {
    /* One finished piece carries the whole startup in its time: a rate from it is a rate from
       nothing, so the card says how long the run has been going and stops there. */
    renderWith(
      [
        job({
          progress: { segments_done: 1, segments_total: 8, percent: 13 },
          started_at: new Date(Date.now() - 240_000).toISOString(),
        }),
      ],
      <AudioPresentationStatus />
    )
    expect(screen.getByText('läuft seit 4 Minuten')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Transkription')).toBe('läuft · Abschnitt 1 von 8')
  })

  it('shows the preparation Core measured, and says that the number is measured', () => {
    renderWith(
      [
        job({
          status: 'transcribing',
          phase: 'preparing',
          progress: { segments_done: 0, segments_total: 0, percent: null },
          preparation: {
            step: 'split',
            downloaded_bytes: 1000,
            total_bytes: 1000,
            elapsed_ms: { download: 4200, analyse: 6800, split: 4000 },
          },
        }),
      ],
      <AudioPresentationStatus />
    )
    /* 15 s of Core's own step times are internal bookkeeping: the face keeps the natural clock
       line, and the seconds sit on the step they were measured for. */
    expect(screen.getByText('läuft seit 2 Minuten')).toBeInTheDocument()
    expect(screen.queryByText(/15 s/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Vorbereitung')).toBe('läuft · 15 s')
  })

  it('falls back to the moment the job was created when it has not been picked up', () => {
    renderWith(
      [job({ status: 'queued', started_at: null, waiting_for_slot: true })],
      <AudioPresentationStatus />
    )
    expect(screen.getByText('wartet seit 2 Minuten')).toBeInTheDocument()
  })

  it('leaves an unknown count out instead of writing 0', () => {
    renderWith(
      [job({ progress: { segments_done: 0, segments_total: 0, percent: null } })],
      <AudioPresentationStatus />
    )
    expect(screen.getByText(/SARA erstellt die Präsentation/)).toBeInTheDocument()
    expect(screen.queryByText(/0 von 0/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    /* No piece count the job does not have: the step keeps its state word and nothing else. */
    expect(panelRowValue('Transkription')).toBe('läuft')
  })

  it('names why a job waits', () => {
    renderWith(
      [
        job({
          status: 'queued',
          hold: {
            reason: 'AI_BUDGET_EXHAUSTED',
            since: '2026-10-09T10:00:00.000Z',
            until: '2026-10-09T22:00:00.000Z',
          },
        }),
      ],
      <AudioPresentationStatus />
    )
    expect(
      screen.getByText(/Die Präsentation wartet · das KI-Kostenlimit für heute ist aufgebraucht/)
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Kostenlimit ansehen' })).toHaveAttribute(
      'href',
      '/automations'
    )
  })

  it('names a waiting slot with the number in force', () => {
    renderWith([job({ status: 'queued', waiting_for_slot: true })], <AudioPresentationStatus />)
    expect(
      screen.getByText(
        /2 andere Präsentationen werden gerade erstellt, mehr gehen nicht gleichzeitig/
      )
    ).toBeInTheDocument()
  })

  it('names the missing time ranges of a partial result', () => {
    renderWith(
      [
        job({
          status: 'partial',
          missing_ranges: [
            { from_seconds: 600, to_seconds: 1200 },
            { from_seconds: 3600, to_seconds: 4230 },
          ],
        }),
      ],
      <AudioPresentationStatus />
    )
    expect(
      screen.getByText(/unvollständig · nicht transkribiert: 10:00–20:00, 1:00:00–1:10:30/)
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Fehlende Abschnitte nachholen' })
    ).toBeInTheDocument()
  })

  it('says why a job failed and starts it again with the same template', () => {
    const state = renderWith(
      [job({ status: 'failed', error: { code: 'OUTLINE_INVALID', message: 'invalid' } })],
      <AudioPresentationStatus />
    )
    expect(
      screen.getByText(/konnte nicht erstellt werden · das Modell hat keine brauchbare Gliederung/)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }))
    expect(state.start).toHaveBeenCalledWith(ASSET_ID, 'minutes')
  })

  it('shows Core’s own German reason for a failure without a sentence of its own', () => {
    renderWith(
      [
        job({
          status: 'failed',
          error: {
            code: 'SOMETHING_NEW',
            message: 'Disk is full.',
            message_de: 'Der Speicher ist voll.',
          },
        }),
      ],
      <AudioPresentationStatus />
    )
    expect(screen.getByText(/Grund: Der Speicher ist voll\./)).toBeInTheDocument()
  })

  it('explains a missing master zone in German without raw renderer diagnostics', () => {
    renderWith(
      [
        job({
          status: 'failed',
          template: { key: 'minutes', version: 1, pin: 'minutes@1' },
          error: {
            code: 'RENDER_FAILED',
            message: 'The slides were written, but files could not be created.',
            message_de:
              "Die Folien wurden geschrieben, aber die Dateien konnten nicht erstellt werden (PresentationRenderError): master template page 0 has no 'body' zone for a 'title' slide.",
          } as JobWithOutline['error'],
        }),
      ],
      <AudioPresentationStatus />
    )

    expect(screen.getByText('In der Vorlage fehlt ein benötigter Textbereich.')).toBeInTheDocument()
    expect(screen.queryByText(/master template page/)).not.toBeInTheDocument()
    expect(screen.getByText('Start')).toBeInTheDocument()
    expect(screen.getByText('Transkript')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Grund')).toMatch(/^In der Vorlage fehlt ein benötigter Textbereich\.$/u)
    expect(screen.queryByText(/master template page/)).not.toBeInTheDocument()
  })

  it('never lets Core’s English reason reach the line', () => {
    /* The line is German. A code Core has no German sentence for is answered with this line's own
       German sentence — the English `message` is not a fallback, because a reader who was told
       nothing is better served than one handed a sentence they cannot read. */
    renderWith(
      [job({ status: 'failed', error: { code: 'SOMETHING_NEW', message: 'Disk is full.' } })],
      <AudioPresentationStatus />
    )
    expect(screen.queryByText(/Disk is full/)).not.toBeInTheDocument()
    expect(screen.getByText(/Die Präsentation konnte nicht erstellt werden/)).toBeInTheDocument()
  })

  it('names a partial deck’s gap in one sentence and lists the facts inside the one disclosure', () => {
    renderWith([job({ status: 'partial', error: factsError(3) })], <AudioPresentationStatus />)

    expect(screen.getByText('Jour fixe.mp3')).toBeInTheDocument()
    expect(
      screen.getByText(
        '3 Punkte aus der Aufnahme stehen auf keiner Folie. Sie sind auf der Folie „Nicht in der Präsentation“ aufgeführt.'
      )
    ).toBeInTheDocument()
    /* ONE disclosure on this card: the facts are not behind a second button of their own, and the
       list is not printed into the conversation until the panel is opened. */
    expect(screen.queryByRole('button', { name: 'Anzeigen' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Risiko von 12 Prozent/)).not.toBeInTheDocument()
    expect(
      screen.getAllByRole('button').filter((button) => button.hasAttribute('aria-expanded'))
    ).toHaveLength(1)

    const disclosure = screen.getByRole('button', { name: 'Details' })
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(disclosure)

    expect(disclosure).toHaveAttribute('aria-expanded', 'true')
    const list = document
      .getElementById(disclosure.getAttribute('aria-controls')!)!
      .querySelector('ul')!
    expect(list.querySelectorAll('li')).toHaveLength(3)
    expect(list).toHaveTextContent('Risiko von 12 Prozent')
  })

  it('shows mixed transcript gaps, unchecked facts, and failed formats in the status and Details', () => {
    renderWith(
      [
        job({
          status: 'partial',
          missing_ranges: [{ from_seconds: 12, to_seconds: 18, reason: 'unavailable' }],
          incomplete: [
            {
              code: 'FACTS_NOT_IN_PRESENTATION',
              reason_code: 'FACTS_NOT_IN_PRESENTATION',
              message: 'One fact from the recording is not on a slide.',
              message_de:
                '1 Punkt(e) aus der Aufnahme stehen auf keiner Folie und sind auf der Folie „Nicht in der Präsentation“ aufgeführt: Risiko von 12 Prozent',
            },
          ],
          error: {
            code: 'TRANSCRIPT_PARTIAL',
            message:
              'Part of the recording was not transcribed. One fact was not covered. PPTX could not be created.',
            message_de:
              'Ein Teil der Aufnahme konnte nicht transkribiert werden (00:12–00:18). 1 Punkt aus der Aufnahme steht auf keiner Folie und ist auf der Folie „Nicht in der Präsentation“ aufgeführt: Risiko von 12 Prozent. Diese Datei konnte nicht erstellt werden: pptx.',
            details: { failed_formats: ['pptx'] },
          } as JobWithOutline['error'],
        }),
      ],
      <AudioPresentationStatus />
    )

    const status = document.querySelector('[data-audio-presentation-status="partial"]')!
    expect(status).toHaveTextContent(/1 Punkt aus der Aufnahme steht auf keiner Folie/u)
    expect(status).toHaveTextContent(/nicht transkribiert: 00:12–00:18/u)
    expect(status).toHaveTextContent('Nicht erstellt: PPTX')
    expect(screen.queryByText(/Risiko von 12 Prozent/u)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Fehlt')).toContain('nicht transkribiert: 00:12–00:18')
    expect(panelRowValue('Fehlt')).toContain('1 Punkt aus der Aufnahme steht auf keiner Folie')
    expect(panelRowValue('Fehlt')).toContain('Nicht erstellt: PPTX')
    expect(screen.getByText('Risiko von 12 Prozent')).toBeInTheDocument()
  })

  it('renders recorded repair and count notices without raw diagnostics', () => {
    const diagnostic =
      'Slide 2, accepted repair shortened fields bullets.0. Complete original visible content: {"title":"Interview","bullets.0":"Long text"}. Complete replacement visible content: {"title":"Interview","bullets.0":"Text"}.'
    const condensed = `Für die Lesbarkeit wurde folgender Inhalt verdichtet: ${diagnostic}; Budgetdetails wurden verdichtet. Die vollständige Quelle bleibt über den Auftrag zugänglich.`
    const count =
      'Angefragt: 5 Inhaltsfolien plus Deckblatt. Geliefert: 4 Inhaltsfolien und 1 Deckblatt. Die Korrekturanfrage konnte nicht abgeschlossen werden.'
    renderWith(
      [
        job({
          status: 'partial',
          incomplete: [
            { code: 'CONTENT_SLIDE_COUNT_DEVIATION', message: count, message_de: count },
            {
              code: 'CONTENT_CONDENSED_FOR_SLIDE_COUNT',
              message: condensed,
              message_de: condensed,
            },
          ],
          error: {
            code: 'CONTENT_SLIDE_COUNT_DEVIATION',
            message: diagnostic,
            message_de: `${count} ${condensed}`,
          },
        }),
      ],
      <AudioPresentationStatus />
    )
    const status = document.querySelector('[data-audio-presentation-status="partial"]')!
    expect(status).toHaveTextContent('Angefragt: 5 Inhaltsfolien')
    expect(status).toHaveTextContent('Geliefert: 4 Inhaltsfolien')
    expect(status).toHaveTextContent('Folie 2: Text in Stichpunkt 1 wurde gekürzt.')
    expect(status).toHaveTextContent('Budgetdetails wurden verdichtet.')
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Fehlt')).toContain('Folie 2: Text in Stichpunkt 1 wurde gekürzt.')
    expect(document.body.textContent).not.toMatch(
      /accepted repair|bullets\.0|Complete original|Long text|CONTENT_SLIDE_COUNT_DEVIATION|[{}]/u
    )
  })

  it('keeps an unrecognised diagnostic limitation visible without its dump', () => {
    renderWith(
      [
        job({
          status: 'partial',
          incomplete: [
            {
              code: 'PRESENTATION_FIELD_SHORTENED',
              message: 'Complete original content: {"raw":"value"}',
            },
          ],
          warnings: [
            { code: 'UNCHECKED', message: 'Die Quellenprüfung konnte nicht abgeschlossen werden.' },
          ],
          error: null,
        }),
      ],
      <AudioPresentationStatus />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Fehlt')).toContain('Inhalte wurden verdichtet oder ausgelassen')
    expect(panelRowValue('Fehlt')).toContain(
      'Die Quellenprüfung konnte nicht abgeschlossen werden.'
    )
    expect(document.body.textContent).not.toContain('"raw"')
  })

  it('writes the singular for one fact', () => {
    renderWith([job({ status: 'partial', error: factsError(1) })], <AudioPresentationStatus />)
    expect(
      screen.getByText(/1 Punkt aus der Aufnahme steht auf keiner Folie\./)
    ).toBeInTheDocument()
    expect(screen.queryByText(/1 Punkte/)).not.toBeInTheDocument()
  })

  it('is closed by its quiet control, and a reload keeps it closed', () => {
    localStorage.clear()
    renderWith([job({ status: 'partial', error: factsError(2) })], <AudioPresentationStatus />)
    expect(screen.getByRole('button', { name: 'Meldung ausblenden' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Meldung ausblenden' }))
    expect(screen.queryByText(/stehen auf keiner Folie/)).not.toBeInTheDocument()
    expect(
      localStorage.getItem('sara.chat.audioPresentation.dismissed.job-1'),
      'the dismissal is remembered per job, in the reader’s own browser'
    ).not.toBeNull()

    /* A reload: a fresh mount reads the job from the server again, and the notice must not come
       back with it. Neither mount may print the sentence now. */
    renderWith([job({ status: 'partial', error: factsError(2) })], <AudioPresentationStatus />)
    expect(screen.queryByText(/stehen auf keiner Folie/)).not.toBeInTheDocument()
    localStorage.clear()
  })

  it('keeps the warning colour for a job that produced nothing', () => {
    renderWith(
      [
        job({
          status: 'failed',
          error: { code: 'RENDER_FAILED', message: 'nothing rendered', message_de: 'nein' },
        }),
      ],
      <AudioPresentationStatus />
    )
    const banner = document.querySelector('[data-audio-presentation-status="failed"]')!
    expect(banner.className).toContain('warning')
  })

  it('reads as information for a partial job that HAS a deck', () => {
    /* A successful deck with a named gap is not a warning; the yellow stays a signal. */
    renderWith(
      [
        job({
          status: 'partial',
          error: factsError(1),
          artifact: { artifact_ref: 'art_1', revision_ref: 'rev_1', operation_ref: null },
        }),
      ],
      <AudioPresentationStatus />
    )
    const banner = document.querySelector('[data-audio-presentation-status="partial"]')!
    expect(banner.className).not.toContain('warning')
  })

  it('opens Details onto the run’s own report, step by step', () => {
    renderWith(
      [
        job({
          status: 'partial',
          missing_ranges: [{ from_seconds: 600, to_seconds: 1200 }],
          transcript: { status: 'partial', language: 'de', duration_seconds: 5401, reused: false },
          preparation: {
            step: 'ready',
            downloaded_bytes: 25165824,
            total_bytes: 25165824,
            elapsed_ms: { download: 4200, analyse: 6800, split: 4000 },
          },
          outline: { model: 'gpt-5-mini', fallback_used: true },
          error: factsError(2),
        }),
      ],
      <AudioPresentationStatus />
    )

    const details = screen.getByRole('button', { name: 'Details' })
    expect(details).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Abschnitt 3 von 7')).not.toBeInTheDocument()
    fireEvent.click(details)
    expect(details).toHaveAttribute('aria-expanded', 'true')

    /* Every value is the job's own: the seconds Core measured for the preparation, the pieces it
       transcribed, the model that answered the outline and that it was the fallback, the
       recording's length and size, the template it was pinned to, and the two things it left out. */
    expect(panelRows()).toEqual([
      ['Vorbereitung', 'fertig · 15 s'],
      ['Transkription', 'fertig · Abschnitt 3 von 7'],
      ['Kernaussagen', 'fertig'],
      ['Gliederung', 'fertig · Modell gpt-5-mini · Ausweichmodell genutzt'],
      ['Folien', 'fertig'],
      ['Umfang', `Aufnahme 1:30:01 · 24${NBSP}MB · als PDF + PPTX`],
      ['Vorlage', 'Besprechungsprotokoll · Version 2'],
      [
        'Fehlt',
        'nicht transkribiert: 10:00–20:00 · 2 Punkte aus der Aufnahme stehen auf keiner Folie',
      ],
    ])
  })

  it('is collapsed by default in every state a card can be in', () => {
    const statuses: AudioPresentationJob['status'][] = [
      'queued',
      'transcribing',
      'outlining',
      'rendering',
      'partial',
      'failed',
      'cancelled',
    ]
    for (const status of statuses) {
      renderWith(
        [
          job({
            status,
            error:
              status === 'failed' || status === 'partial'
                ? { code: 'RENDER_FAILED', message: 'x', message_de: 'y' }
                : null,
          }),
        ],
        <AudioPresentationStatus />
      )
      const toggle = screen.getByRole('button', { name: 'Details' })
      expect(toggle, status).toHaveAttribute('aria-expanded', 'false')
      expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBeNull()
      cleanup()
    }
  })

  it('keeps an open panel open through a poll that brings a new job object', () => {
    const view = renderWith([job({})], <AudioPresentationStatus />)
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'true')

    /* What the 5 s poll delivers: the same job id, a brand-new object, a new piece count. The card
       is keyed by the job, not by the render, so the reader's open panel survives every re-read. */
    view.rerenderWith([
      job({
        progress: { segments_done: 5, segments_total: 7, percent: 71 },
        updated_at: new Date().toISOString(),
      }),
    ])
    expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(/Abschnitt 5 von 7/)).toBeInTheDocument()
  })

  it('says in Details when the transcript was taken over instead of transcribed', () => {
    renderWith(
      [
        job({
          status: 'outlining',
          phase: 'outlining',
          progress: { segments_done: 0, segments_total: 0, percent: null },
          transcript: { status: 'complete', language: 'de', duration_seconds: 754, reused: true },
        }),
      ],
      <AudioPresentationStatus />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Transkription')).toBe('fertig · Transkript übernommen')
  })

  it('reports only the actual reused-transcript outcome when its lookup was unavailable', () => {
    renderWith(
      [
        job({
          status: 'outlining',
          phase: 'outlining',
          progress: { segments_done: 0, segments_total: 0, percent: null },
          transcript: { status: 'complete', language: 'de', duration_seconds: 754, reused: true },
          transcript_reused_from: {
            asset_id: ASSET_ID,
            name: 'Jour fixe.txt',
            uploaded_at: '2026-10-09T10:00:00.000Z',
            model: 'whisper',
          },
          effective: {
            existing_transcript_mode: 'ask',
            transcript_choice: 'reuse',
            transcript_check_status: 'unavailable',
          },
        }),
      ],
      <AudioPresentationStatus />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Transkript')).toBe('Transkript übernommen')
    expect(panelRowValue('Transkription')).toBe('fertig')
    expect(screen.queryByText(/Prüfung nicht verfügbar/)).toBeNull()
    expect(screen.queryByText(/Bei vorhandenen Transkripten fragen/)).toBeNull()
  })

  it('names no transcription model, because the job view carries none', () => {
    renderWith(
      [job({ progress: { segments_done: 1, segments_total: 7, percent: 14 } })],
      <AudioPresentationStatus />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    const value = panelRowValue('Transkription')
    expect(value).toBe('läuft · Abschnitt 1 von 7')
    expect(value).not.toMatch(/Modell/)
  })

  it('gives the German reason in Details and keeps internal ids out of every sentence', () => {
    renderWith(
      [
        job({
          status: 'failed',
          error: {
            code: 'SOMETHING_NEW',
            message: 'Disk is full.',
            message_de: 'Der Speicher ist voll. (SOMETHING_NEW)',
          },
        }),
      ],
      <AudioPresentationStatus />
    )
    /* Core's fallback sentence ends in its own code; a code names a branch of Core, not anything
       the reader did, so it is cut off wherever the reason is shown. */
    expect(screen.getByText(/Grund: Der Speicher ist voll\./)).toBeInTheDocument()
    expect(screen.queryByText(/SOMETHING_NEW/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRowValue('Grund')).toBe('Der Speicher ist voll.')

    /* Nothing internal in the whole card: no job or asset id, no artifact ref, no template key. */
    const text = document.querySelector('[data-audio-presentation-job]')!.textContent ?? ''
    expect(text).not.toMatch(/job-1|1a2b3c4d|art_|rev_|minutes/)
  })

  it('localizes the known missing master-zone diagnosis without displaying its internal code', () => {
    const renderJob = job({
      status: 'failed',
      error: {
        code: 'RENDER_FAILED',
        message: 'The master template has a missing zone.',
        message_de: 'Die Mastervorlage hat einen fehlenden Bereich.',
      },
    })
    ;(
      renderJob.error as unknown as { details: { render_error: { code: string; message: string } } }
    ).details = {
      render_error: {
        code: 'PresentationRenderError',
        message: "master template page 0 has no 'body' zone for a 'title' slide",
      },
    }

    renderWith([renderJob], <AudioPresentationStatus />)
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))

    expect(panelRowValue('Grund')).toBe('In der Vorlage fehlt ein benötigter Textbereich.'.trim())
    expect(screen.queryByText(/master template page 0/u)).not.toBeInTheDocument()
  })

  it('says outright that nothing was left out, instead of leaving the row empty', () => {
    renderWith(
      [
        job({
          status: 'partial',
          artifact: { artifact_ref: 'art_1', revision_ref: 'rev_1', operation_ref: null },
        }),
      ],
      <AudioPresentationStatus />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByText('Bisher nichts.')).toBeInTheDocument()
  })

  it('shows four content steps and job-id cancellation for a pasted-text job', () => {
    const rendered = renderWith(
      [job({ job_id: 'text-job', asset_id: null, source_kind: 'text', status: 'outlining' })],
      <AudioPresentationStatus />
    )
    expect(strip()).toHaveLength(4)
    expect(screen.getByText('Quelle')).toBeInTheDocument()
    expect(screen.queryByText('Transkript')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }))
    expect(rendered.cancel).toHaveBeenCalledWith('text-job')
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(panelRows().map(([label]) => label)).toContain('Inhalt vorhanden')
    expect(panelRows().map(([label]) => label)).not.toContain('Transkription')
  })

  it('shows nothing once the deck is done, and nothing without a job', () => {
    renderWith([job({ status: 'done' })], <AudioPresentationStatus />)
    expect(screen.queryByText(/Jour fixe/)).not.toBeInTheDocument()
  })
})

describe('MessageFiles', () => {
  const file = {
    assetId: ASSET_ID,
    filename: 'Jour fixe.mp3',
    mime: 'audio/mpeg',
    sizeBytes: 25165824,
  }

  it('shows a recording as an audio chip with its size and starts a presentation from it', () => {
    const state = renderWith([], <MessageFiles files={[file]} />)
    expect(screen.getByRole('link', { name: 'Jour fixe.mp3' })).toHaveAttribute(
      'href',
      `/dam?asset=${ASSET_ID}`
    )
    expect(screen.getByText('Audio · 24 MB')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Präsentation erstellen' }))
    expect(state.start).toHaveBeenCalledWith(ASSET_ID, undefined)
  })

  it('adds the length once a transcript states it, and the action becomes the run’s state', () => {
    renderWith(
      [
        job({
          transcript: { status: 'complete', language: 'de', duration_seconds: 754, reused: false },
        }),
      ],
      <MessageFiles files={[file]} />
    )
    /* One clock format everywhere: the meta line carries the same `12:34` the player would. */
    expect(screen.getByText('Audio · 12:34 · 24 MB')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Präsentation erstellen' })).not.toBeInTheDocument()
    /* The action never simply disappears while a job runs: it names the step the run is in. */
    expect(screen.getByRole('button', { name: 'Präsentation · Transkription' })).toBeInTheDocument()
  })

  it('asks for the template first when there is more than one, with the default preselected', () => {
    const state = renderWith([], <MessageFiles files={[file]} />, {
      templateChoices: {
        default_template: 'business',
        templates: [
          { key: 'business', name: 'Business', version: 1 },
          { key: 'minutes', name: 'Besprechungsprotokoll', version: 2 },
        ],
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Präsentation erstellen' }))
    expect(state.start).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox', { name: 'Vorlage' })).toHaveValue('business')
    fireEvent.change(screen.getByRole('combobox', { name: 'Vorlage' }), {
      target: { value: 'minutes' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Erstellen' }))
    expect(state.start).toHaveBeenCalledWith(ASSET_ID, 'minutes')
  })

  it('shows the full name of a long file in its title', () => {
    const long = { ...file, filename: `${'Aufnahme '.repeat(7)}lang.mp3` }
    renderWith([], <MessageFiles files={[long]} />)
    expect(screen.getByRole('link', { name: long.filename })).toHaveAttribute(
      'title',
      long.filename
    )
  })

  it('offers no presentation for a file that is not a recording', () => {
    renderWith(
      [],
      <MessageFiles
        files={[
          { assetId: ASSET_ID, filename: 'brief.pdf', mime: 'application/pdf', sizeBytes: null },
        ]}
      />
    )
    expect(screen.getByRole('link', { name: 'brief.pdf' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})

describe('AudioPresentationCardFooter', () => {
  it('names template and version and links the transcript and the template', () => {
    renderWith(
      [
        job({
          status: 'done',
          artifact: { artifact_ref: 'art_1', revision_ref: 'rev_1', operation_ref: null },
          transcript_asset_id: '9a2b3c4d-1111-4222-8333-444455556666',
        }),
      ],
      <>
        <AudioPresentationCardDetails revisionRef="rev_1" />
        <AudioPresentationCardActions revisionRef="rev_1" />
      </>
    )
    expect(screen.getByText('Vorlage: Besprechungsprotokoll · Version 2')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Transkript öffnen' })).toHaveAttribute(
      'href',
      '/dam?asset=9a2b3c4d-1111-4222-8333-444455556666'
    )
    expect(screen.getByRole('link', { name: 'Vorlage ändern' })).toHaveAttribute(
      'href',
      '/automations?process=audio.presentation&template=minutes'
    )
  })

  it('gives a member no link to the template page, which only admins can open', () => {
    renderWith(
      [
        job({
          status: 'done',
          artifact: { artifact_ref: 'art_1', revision_ref: 'rev_1', operation_ref: null },
        }),
      ],
      <>
        <AudioPresentationCardDetails revisionRef="rev_1" />
        <AudioPresentationCardActions revisionRef="rev_1" />
      </>,
      { canOpenProcessSettings: false }
    )
    expect(screen.getByText('Vorlage: Besprechungsprotokoll · Version 2')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Vorlage ändern' })).not.toBeInTheDocument()
  })

  it('renders nothing for a card no audio job produced', () => {
    renderWith(
      [],
      <>
        <AudioPresentationCardDetails revisionRef="rev_other" />
        <AudioPresentationCardActions revisionRef="rev_other" />
      </>
    )
    expect(screen.queryByText(/Vorlage/)).not.toBeInTheDocument()
  })

  it('keeps a text-job failure reason without offering an asset retry', () => {
    const rendered = renderWith(
      [
        job({
          status: 'failed',
          asset_id: null,
          source_kind: 'text',
          error: { code: 'FAILED', message: 'failed', message_de: 'Erstellung fehlgeschlagen.' },
          artifact: { artifact_ref: 'art_text', revision_ref: 'rev_text', operation_ref: null },
        }),
      ],
      <AudioPresentationCardFailure revisionRef="rev_text" />
    )
    expect(screen.getByText('Erstellung fehlgeschlagen.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).not.toBeInTheDocument()
    expect(rendered.start).not.toHaveBeenCalled()
  })
})

describe('ComposerUploads', () => {
  function renderChips(uploads: Parameters<typeof ComposerUploads>[0]['uploads']) {
    return render(
      <NextIntlClientProvider locale="de" messages={{ chat: deChat }} timeZone="Europe/Vienna">
        <ComposerUploads uploads={uploads} onCancelUpload={vi.fn()} onRemoveUpload={vi.fn()} />
      </NextIntlClientProvider>
    )
  }

  it('is one chip in every state: name with its full text in the title, status below', () => {
    const name = 'QA Audio-Präsentation 10-09 Aufnahme lang benannt für Umbruchtest.mp3'
    const { container } = renderChips([
      {
        id: 'a',
        name,
        status: 'uploading',
        progressPercent: 82,
        detail: '363 KB von 440 KB gesendet',
      },
      { id: 'b', name, status: 'ready', progressPercent: null, detail: 'Audio · 440 KB' },
    ])
    const chips = container.querySelectorAll('li')
    expect(chips).toHaveLength(2)
    for (const chip of chips) {
      /* Same two lines in both states; the bar of an upload is an extra element, not another layout. */
      const body = chip.firstElementChild!
      expect(body.children).toHaveLength(2)
      expect(body.children[0]).toHaveAttribute('title', name)
      expect(body.children[0]).toHaveTextContent(name)
    }
    expect(chips[0]!.querySelector('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '82')
    expect(chips[1]!.querySelector('[role="progressbar"]')).toBeNull()
    /* Once visibly on the chip, once in the progress bar's own (visually hidden) heading. The
       catalogue joins number and unit with a non-breaking space; the query normalises it. */
    expect(screen.getAllByText('82 % · 363 KB von 440 KB gesendet')).toHaveLength(2)
  })

  it('says that the file is being stored once everything was sent, without a percentage', () => {
    const { container } = renderChips([
      {
        id: 'a',
        name: 'a.mp3',
        status: 'uploading',
        progressPercent: null,
        detail: 'wird gespeichert …',
      },
    ])
    expect(screen.getAllByText('wird gespeichert …')).toHaveLength(2)
    expect(container.querySelector('[role="progressbar"]')).not.toHaveAttribute('aria-valuenow')
  })

  it('shows a refusal in full with its limit and the link to the setting, and no retry', () => {
    render(
      <NextIntlClientProvider locale="de" messages={{ chat: deChat }} timeZone="Europe/Vienna">
        <ComposerUploads
          uploads={[
            {
              id: 'u1',
              name: 'lang.mp3',
              status: 'failed',
              progressPercent: null,
              errorText: 'zu groß: höchstens 300 MB',
              errorLink: {
                href: '/automations?process=audio.presentation',
                label: 'Limit ansehen',
              },
              canRetry: false,
            },
          ]}
          onRetryUpload={vi.fn()}
          onRemoveUpload={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByText(/zu groß: höchstens 300 MB/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Limit ansehen' })).toHaveAttribute(
      'href',
      '/automations?process=audio.presentation'
    )
    expect(screen.queryByRole('button', { name: /wiederholen/ })).not.toBeInTheDocument()
  })
})
