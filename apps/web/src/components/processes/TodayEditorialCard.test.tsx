import { render, screen, cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import de from '../../../messages/de/settings.json'
import { todayEditorialRunFixture } from './__fixtures__/today-editorial-run'
import { todayEditorialRunViewSchema } from '@/lib/api/today-editorial'

const messages = (de as any).processesPage
function lookup(key: string) {
  return key.split('.').reduce<any>((node, part) => node?.[part], messages)
}
vi.mock('next-intl', () => ({
  useLocale: () => 'de',
  useTranslations: () => {
    const t: any = (key: string, values?: Record<string, unknown>) => {
      const text = lookup(key)
      if (typeof text !== 'string') return key
      return text.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name]))
    }
    t.has = (key: string) => typeof lookup(key) === 'string'
    return t
  },
}))
vi.mock('./TodayEditorialSettings', () => ({ TodayEditorialSettings: () => null }))
vi.mock('./ProcessCard', () => ({
  Field: ({ label, value }: any) => (
    <div data-field={label}>
      <span>{label}</span>
      <span data-value>{value}</span>
    </div>
  ),
}))
vi.mock('@/lib/api/today-editorial', async (original) => ({
  ...(await original<typeof import('@/lib/api/today-editorial')>()),
  getTodayEditorialRun: vi.fn(async () => ({ kind: 'unknown' })),
}))

import { TodayEditorialCard, ResultDeliveryFields, countsText, durationText } from './TodayEditorialCard'

afterEach(cleanup)
const value = (label: string) =>
  screen.getByText(label).parentElement!.querySelector('[data-value]')!.textContent

describe('TodayEditorialCard', () => {
  it('fixture matches the run schema', () => {
    expect(todayEditorialRunViewSchema.safeParse(todayEditorialRunFixture).success).toBe(true)
  })

  it('shows last run, duration, input per source, output per section, model and tokens', () => {
    render(<TodayEditorialCard initial={{ kind: 'run', run: todayEditorialRunFixture }} />)
    expect(screen.getByText('Heute-Redaktion')).toBeTruthy()
    expect(value('Dauer')).toBe('2 min 58 s')
    expect(value('Eingang je Quelle')).toBe('Aufgaben 9 · Berichte 2 · Mail 41 · Termine 12'.split(' · ').sort().join(' · '))
    expect(value('Ausgang je Abschnitt')).toBe(
      'Entscheidungen 3 · Wichtig 5 · Gut zu wissen 7 · Kalender 12 · Erledigt 22'
    )
    expect(value('Modell')).toBe('deepseek-v4.1-flash-1017 · Mittel')
    expect(value('Token')).toBe('59.084 / 32.512 / 26.572')
    expect(value('Verworfen')).toContain('2 Verweise, 1 Einträge')
    expect(document.querySelector('[data-run-state]')!.textContent).toBe('ok')
  })

  it('unknown read is a bare question mark, no sentence, no loading text', () => {
    render(<TodayEditorialCard />)
    expect(value('Letzter Lauf')).toBe('?')
    expect(document.body.textContent).not.toMatch(/geladen|…|Fehler/)
  })

  it('no run yet says so', () => {
    render(<TodayEditorialCard initial={{ kind: 'none' }} />)
    expect(value('Letzter Lauf')).toBe('Noch nie gelaufen')
  })

  it('missing numbers stay question marks, never zero', () => {
    const run = { ...todayEditorialRunFixture, tokens: { input: null, output: null, cache: null, fresh: null, total: null }, cost_usd: null, duration_ms: undefined }
    render(<TodayEditorialCard initial={{ kind: 'run', run }} />)
    expect(value('Token')).toBe('? / ? / ?')
    expect(value('Kosten')).toBe('?')
    expect(value('Dauer')).toBe('?')
  })

  it('helpers', () => {
    expect(countsText({}, (k) => k)).toBe('–')
    expect(durationText(45_000, 'de')).toBe('45 s')
  })
})


describe('ResultDeliveryFields', () => {
  it('includes results without planned delivery in the producer totals', () => {
    const producer = {
      producer_kind: 'b', produced: 191, placed: 158, pushed: 3, handed_over: 0,
      retained_no_delivery_planned: 26, pending: 4, overdue: 0, oldest_pending_at: null,
      targets: { today: 158, notification: 3, a_context: 0 },
    }
    const t = ((key: string, values?: Record<string, unknown>) => {
      const text = lookup(key)
      return typeof text === 'string'
        ? text.replace(/\{(\w+)\}/g, (_: string, name: string) => String(values?.[name]))
        : key
    }) as any
    render(<ResultDeliveryFields delivery={{ enabled: true, generated_at: '', scope: '', producers: [producer] }} t={t} />)
    const counts = screen.getByText(/26 ohne Zustellung geplant/).textContent!
    expect(counts).toBe('191 erzeugt · 158 auf Heute · 3 Mitteilung · 0 an A übergeben · 26 ohne Zustellung geplant · 4 offen')
    const numbers = counts.split(' · ').map((part) => Number(part.split(' ')[0]))
    expect(numbers.slice(1).reduce((sum, count) => sum + count, 0)).toBe(numbers[0])
  })
})
