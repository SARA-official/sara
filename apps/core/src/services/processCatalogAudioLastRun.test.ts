import { describe, expect, it } from 'vitest'
import { audioPresentationLastRun } from './processCatalogAudioLastRun'

const at = (iso: string) => new Date(iso)

describe('audioPresentationLastRun', () => {
  it('answers no run for no job row', () => {
    expect(audioPresentationLastRun(null)).toEqual({ last_run_at: null, last_run_result: null })
  })

  it('maps the job states onto what the page says, with the time the job ended', () => {
    const row = (status: string) => ({
      status,
      finished_at: at('2026-10-09T10:30:00Z'),
      updated_at: at('2026-10-09T10:31:00Z'),
      created_at: at('2026-10-09T10:00:00Z'),
    })
    expect(audioPresentationLastRun(row('done'))).toEqual({
      last_run_at: '2026-10-09T10:30:00.000Z',
      last_run_result: 'completed',
    })
    expect(audioPresentationLastRun(row('partial')).last_run_result).toBe('partial')
    expect(audioPresentationLastRun(row('failed')).last_run_result).toBe('failed')
    expect(audioPresentationLastRun(row('cancelled')).last_run_result).toBe('cancelled')
  })

  it('reports a job that still works as running, with the time it last moved', () => {
    for (const status of ['transcribing', 'outlining', 'rendering']) {
      expect(
        audioPresentationLastRun({
          status,
          finished_at: null,
          updated_at: at('2026-10-09T10:05:00Z'),
          created_at: at('2026-10-09T10:00:00Z'),
        })
      ).toEqual({ last_run_at: '2026-10-09T10:05:00.000Z', last_run_result: 'running' })
    }
  })

  it('keeps the time and leaves the result open for a state it does not know', () => {
    expect(
      audioPresentationLastRun({
        status: 'something_new',
        finished_at: null,
        updated_at: null,
        created_at: at('2026-10-09T10:00:00Z'),
      })
    ).toEqual({ last_run_at: '2026-10-09T10:00:00.000Z', last_run_result: null })
  })
})
