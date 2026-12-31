import type { TodayEditorialRunView } from '@/lib/api/today-editorial'

/** Typed fixture of one finished run, shaped like Core's `TodayEditorialRun` (token mean from the v3 offline runs). */
export const todayEditorialRunFixture: TodayEditorialRunView = {
  id: '0b2f6c1e-0000-4000-8000-000000000001',
  started_at: '2026-11-10T15:02:11.000Z',
  finished_at: '2026-11-10T15:05:09.000Z',
  state: 'ok',
  trigger: 'dirty',
  model: 'deepseek-v4.1-flash-1017',
  thinking: 'medium',
  duration_ms: 178_000,
  input_counts: { Mail: 41, Termin: 12, Aufgabe: 9, Bericht: 2 },
  output_counts: { decision: 3, important: 5, good_to_know: 7, calendar: 12, history: 22 },
  tokens: { input: 32_523, output: 26_561, cache: 32_512, fresh: 26_572, total: 59_084 },
  cost_usd: 0.021,
  discarded_refs: 2,
  discarded_matters: 1,
  guards: [
    { gate: 'G3', reason: 'unknown_handle' },
    { gate: 'G7', reason: 'title_mismatch', matter_key: 'm-4' },
  ],
  limitations: [],
  backoff_until: null,
}
