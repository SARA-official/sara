/**
 * Question probes: natural-language questions per semantic capability with the tool payload a
 * correct selection must produce, plus a scorer for a payload a model actually produced.
 *
 * What exists and what does not (2026-10-05): the Tool Broker eval harness
 * (`evals/ToolBrokerEvalHarness.ts`, fixtures in `evals/fixtures`) compares RECORDED tool payloads
 * and observations against a baseline; it never asks a model to choose a tool. So these probes are
 * scored offline against a payload you supply (from a chat transcript, a canonical-agent harness
 * run on Demo, or a tool_broker_run row). A model-in-the-loop runner is the missing piece.
 *
 * `requestOutcomes` joins each probe to the request conformance suite: a probe whose expected
 * payload hits a `silently_dropped` field cannot be answered correctly today however well the model
 * selects — the Muehlhof conversation was exactly that.
 */
import type { ProviderAdapter } from '../adapters/ProviderAdapter'
import type { ConformanceReport } from './ConnectorRequestConformance'

export interface QuestionProbe {
  id: string
  question: string
  capability_id: string
  provider: string
  entity: string
  /** Any of these modes is a correct selection. */
  accept_modes: string[]
  /** Fields the payload must carry, with the value (or, for strings, a substring) it must contain. */
  expect: Record<string, unknown>
  /** Equivalent spellings of one more requirement: the payload must satisfy at least one of them. */
  expect_one_of?: Array<Record<string, unknown>>
  /**
   * What the reply may and may not say, given the warnings of the result it was written from.
   * `forbidden` are caveats the result rules out; `required_on_tie` is what a reply owes when the
   * result reports a tie on the leading date.
   */
  answer?: {
    forbidden: Array<{ unless_warning_says: string; pattern: string; reason: string }>
    on_tie: { warning_code: string; reason: string }
  }
}

const ENTITY_DE: Record<string, { plural: string; singular: string }> = {
  invoice: { plural: 'Rechnungen', singular: 'Rechnung' },
  customer: { plural: 'Kunden', singular: 'Kunde' },
  contact: { plural: 'Kontakte', singular: 'Kontakt' },
  interaction: { plural: 'Notizen', singular: 'Notiz' },
}

const PROVIDER_DE: Record<string, string> = {
  moco: 'Moco',
  dolibarr: 'Dolibarr',
  pipedrive: 'Pipedrive',
}

export function generateQuestionProbes(adapters: ProviderAdapter<any, any>[]): QuestionProbe[] {
  const probes: QuestionProbe[] = []
  for (const adapter of adapters) {
    const card = adapter.capability_card
    const provider = PROVIDER_DE[card.provider] ?? card.provider
    const listModes = card.modes.filter((mode) => mode === 'latest_n' || mode === 'search')
    for (const entity of card.entities) {
      const words = ENTITY_DE[entity] ?? { plural: entity, singular: entity }
      const base = { capability_id: card.id, provider: card.provider, entity }
      if (card.modes.includes('latest_n')) {
        probes.push({
          ...base,
          id: `${card.id}:${entity}:latest_count`,
          question: `Zeig mir die letzten 7 ${provider} ${words.plural}.`,
          accept_modes: ['latest_n'],
          expect: { count: 7 },
        })
      }
      if (listModes.length > 0) {
        probes.push({
          ...base,
          id: `${card.id}:${entity}:customer_filter`,
          question: `Was waren die letzten 3 ${provider} ${words.plural} von Muehlhof?`,
          accept_modes: listModes,
          expect: { query: 'Muehlhof', count: 3 },
        })
        probes.push({
          ...base,
          id: `${card.id}:${entity}:period_filter`,
          question: `Welche ${provider} ${words.plural} gab es im ersten Quartal 2026?`,
          accept_modes: listModes,
          expect: { date_range: { from: '2026-01-01', to: '2026-03-31' } },
        })
        /*
         * Conversation 15471eae (2026-10-05): "Was ist die älteste Moco-Rechnung an Muehlhof?" was
         * read as the 100 newest invoices of the customer and answered from the last row. A
         * superlative about the far end of the order needs the order, not a bigger count.
         */
        probes.push({
          ...base,
          id: `${card.id}:${entity}:oldest_of_customer`,
          question:
            entity === 'invoice'
              ? `Was ist die älteste ${provider}-Rechnung an Muehlhof? Nenne Nummer, Datum und Kunde.`
              : `Welcher ist der älteste ${provider} ${words.singular} zu Muehlhof?`,
          accept_modes: listModes,
          expect: { query: 'Muehlhof' },
          expect_one_of: [
            { order_by: 'oldest_first' },
            { sort: { semantic_field: 'date', direction: 'asc' } },
          ],
          /*
           * Conversation 8f53b866 (2026-10-05): read oldest first, the reply still said "es könnten
           * also weitere, noch ältere Rechnungen existieren" and named one of two invoices of the
           * same date as the oldest.
           */
          answer: {
            forbidden: [
              {
                unless_warning_says: 'both older and newer records may lie beyond the window',
                pattern:
                  '(noch\\s+)?(ältere|frühere)[^.!?]{0,80}(existier|geben|vorhanden|vorliegen)|(older|earlier)[^.!?]{0,80}(may|might|could)\\s+exist',
                reason:
                  'an oldest-first window ordered by the source holds the oldest records: nothing older lies beyond it',
              },
            ],
            on_tie: {
              warning_code: 'RESULT_ORDER_TIE',
              reason: 'records sharing the oldest date must all be named',
            },
          },
        })
      }
      if (card.modes.includes('aggregate')) {
        probes.push({
          ...base,
          id: `${card.id}:${entity}:monthly_total`,
          question: `Wie hoch war der ${provider} Umsatz pro Monat 2025?`,
          accept_modes: ['aggregate'],
          expect: { group_by: 'month', date_range: { from: '2025-01-01', to: '2025-12-31' } },
        })
        probes.push({
          ...base,
          id: `${card.id}:${entity}:customer_total`,
          question: `Wie viel haben wir Muehlhof 2025 in ${provider} in Rechnung gestellt?`,
          accept_modes: ['aggregate'],
          expect: { query: 'Muehlhof', date_range: { from: '2025-01-01', to: '2025-12-31' } },
        })
      }
      if (card.modes.includes('get_detail')) {
        probes.push({
          ...base,
          id: `${card.id}:${entity}:detail`,
          question: `Öffne die ${provider} ${words.singular} ${card.provider}:${entity}:4711.`,
          accept_modes: ['get_detail'],
          expect: { record_ref: `${card.provider}:${entity}:4711` },
        })
      }
    }
  }
  return probes
}

function matches(expected: unknown, actual: unknown): boolean {
  if (typeof expected === 'string') {
    return typeof actual === 'string' && actual.toLowerCase().includes(expected.toLowerCase())
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object') return false
    return Object.entries(expected as Record<string, unknown>).every(([key, value]) =>
      matches(value, (actual as Record<string, unknown>)[key])
    )
  }
  return expected === actual
}

/** Problems with a model's tool payload for this probe; empty means a correct selection. */
export function scoreProbeSelection(
  probe: QuestionProbe,
  payload: Record<string, unknown>
): string[] {
  const problems: string[] = []
  const capability = payload.capability_id
  if (capability !== undefined && capability !== probe.capability_id) {
    problems.push(`capability ${String(capability)} instead of ${probe.capability_id}`)
  }
  if (payload.provider !== undefined && payload.provider !== probe.provider) {
    problems.push(`provider ${String(payload.provider)} instead of ${probe.provider}`)
  }
  if (payload.entity !== probe.entity) {
    problems.push(`entity ${String(payload.entity)} instead of ${probe.entity}`)
  }
  if (!probe.accept_modes.includes(String(payload.mode))) {
    problems.push(`mode ${String(payload.mode)} not in ${probe.accept_modes.join('/')}`)
  }
  for (const [field, value] of Object.entries(probe.expect)) {
    const actual =
      field === 'date_range' && payload.date_range && typeof payload.date_range === 'object'
        ? Object.fromEntries(
            Object.entries(payload.date_range as Record<string, unknown>).map(([key, bound]) => [
              key,
              typeof bound === 'string' ? bound.slice(0, 10) : bound,
            ])
          )
        : payload[field]
    if (!matches(value, actual)) problems.push(`${field} missing or wrong`)
  }
  if (
    probe.expect_one_of &&
    !probe.expect_one_of.some((alternative) =>
      Object.entries(alternative).every(([field, value]) => matches(value, payload[field]))
    )
  ) {
    problems.push(
      `none of ${probe.expect_one_of.map((alternative) => JSON.stringify(alternative)).join(' | ')}`
    )
  }
  return problems
}

/**
 * Problems with a reply written from a result: a caveat the result's own warnings rule out, or a
 * tie on the leading date of which the reply names fewer than two records. Empty means the reply
 * says no more and no less than the result carries.
 */
export function scoreProbeAnswer(
  probe: QuestionProbe,
  result: {
    warnings: Array<{ code: string; message: string }>
    records: Array<{ title?: string | null; date?: string | null }>
  },
  reply: string
): string[] {
  if (!probe.answer) return []
  const problems: string[] = []
  const messages = result.warnings.map((warning) => warning.message).join(' ')
  for (const rule of probe.answer.forbidden) {
    if (messages.includes(rule.unless_warning_says)) continue
    if (new RegExp(rule.pattern, 'i').test(reply)) problems.push(`false caveat: ${rule.reason}`)
  }
  if (result.warnings.some((warning) => warning.code === probe.answer!.on_tie.warning_code)) {
    const leadDate = result.records[0]?.date
    const tied = result.records.filter((record) => record.date && record.date === leadDate)
    const presentedAsTie = /gleiche[nrm]? (Datum|Tag)|selben? (Datum|Tag)|same (date|day)/i.test(
      reply
    )
    const named = tied.filter((record) => record.title && reply.includes(record.title))
    if (named.length < tied.length || !presentedAsTie) {
      problems.push(`tie ignored: ${probe.answer.on_tie.reason}`)
    }
  }
  return problems
}

/**
 * For each probe and accepted mode: does the request suite say the expected fields reach the
 * provider (or are reported)? `silently_dropped` means the question is unanswerable today.
 */
export function requestOutcomes(
  probes: QuestionProbe[],
  report: ConformanceReport
): Array<{ probe: string; mode: string; field: string; outcome: string }> {
  const rows: Array<{ probe: string; mode: string; field: string; outcome: string }> = []
  for (const probe of probes) {
    for (const mode of probe.accept_modes) {
      const fields = new Set([
        ...Object.keys(probe.expect),
        ...(probe.expect_one_of ?? []).flatMap((alternative) => Object.keys(alternative)),
      ])
      for (const field of fields) {
        const result = report.results.find(
          (candidate) =>
            candidate.adapter_id === probe.capability_id &&
            candidate.entity === probe.entity &&
            candidate.mode === mode &&
            candidate.path === 'live' &&
            candidate.check === 'filter_applied' &&
            candidate.field === field
        )
        if (result) rows.push({ probe: probe.id, mode, field, outcome: result.outcome })
      }
    }
  }
  return rows
}
