/**
 * Live result probe — the pure half. The CLI (`src/scripts/connector-conformance-live-probe.ts`)
 * performs the Broker reads; everything that decides pass/fail lives here so a dry run exercises it
 * on recorded provider shapes without a database or a provider.
 *
 * Per capability: read a seed page, pick a real filter value from it (the most frequent customer
 * name, else a title token), read again filtered by that value, and assert that every hit carries
 * the value and a name. A filtered read whose hits do not match is the Muehlhof bug seen from the
 * outside, whatever the adapter believes it sent.
 */
import type { ToolBrokerIntent, ToolBrokerReadResult } from '../types'

export interface ProbePreview {
  ref?: string
  title?: string | null
  subtitle?: string | null
  customer_name?: string | null
  fields?: Record<string, unknown>
}

export interface ProbePlanStep {
  capability_id: string
  provider: string
  entity: string
  seed_intent: ToolBrokerIntent
  /** Filter reads to issue once the value is known; `query` is filled in by `withFilterValue`. */
  filtered_modes: string[]
}

export interface ProbeVerdict {
  capability_id: string
  entity: string
  mode: string
  filter_value: string | null
  hits: number
  mismatched_refs: string[]
  nameless_refs: string[]
  query_note: string | null
  status: 'pass' | 'fail' | 'inconclusive'
  reason: string
}

function previewText(preview: ProbePreview): string {
  const fields = preview.fields ?? {}
  return [
    preview.title,
    preview.subtitle,
    preview.customer_name,
    ...Object.entries(fields)
      .filter(([key]) => /(_name|_title|content_excerpt)$/u.test(key))
      .map(([, value]) => value),
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' | ')
    .toLowerCase()
}

/** The most frequent non-empty customer name on the seed page, else the longest title word. */
export function pickFilterValue(records: ProbePreview[]): string | null {
  const counts = new Map<string, number>()
  for (const record of records) {
    const name = record.customer_name?.trim()
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const byCount = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  if (byCount[0]) return byCount[0][0]
  const words = records
    .flatMap((record) => (record.title ?? '').split(/[^\p{L}\p{N}]+/u))
    .filter((word) => word.length >= 4 && !/^\d+$/u.test(word))
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
  return words[0] ?? null
}

export function planForCapability(card: {
  id: string
  provider: string
  entities: string[]
  modes: string[]
}): ProbePlanStep[] {
  const listModes = card.modes.filter((mode) => mode === 'latest_n' || mode === 'search')
  if (listModes.length === 0) return []
  return card.entities.map((entity) => ({
    capability_id: card.id,
    provider: card.provider,
    entity,
    seed_intent: {
      operation: 'read',
      provider: card.provider,
      entity,
      mode: listModes.includes('latest_n') ? 'latest_n' : 'search',
      count: 20,
      coverage_goal: 'bounded',
      result_level: 'preview',
    },
    // latest_n + query is exactly what the model sent in the Muehlhof conversation.
    filtered_modes: listModes,
  }))
}

export function withFilterValue(
  step: ProbePlanStep,
  mode: string,
  value: string
): ToolBrokerIntent {
  return { ...step.seed_intent, mode, query: value }
}

export function evaluateFilteredRead(
  step: ProbePlanStep,
  mode: string,
  value: string | null,
  result: ToolBrokerReadResult<unknown> | null
): ProbeVerdict {
  const base = {
    capability_id: step.capability_id,
    entity: step.entity,
    mode,
    filter_value: value,
  }
  if (!value || !result) {
    return {
      ...base,
      hits: 0,
      mismatched_refs: [],
      nameless_refs: [],
      query_note: null,
      status: 'inconclusive',
      reason: value ? 'filtered read failed' : 'seed page carried no usable filter value',
    }
  }
  const records = result.records as ProbePreview[]
  const needle = value.toLowerCase()
  const mismatched = records.filter((record) => !previewText(record).includes(needle))
  const nameless = records.filter(
    (record) => !(record.customer_name?.trim() || record.title?.trim())
  )
  const note =
    result.warnings.find((warning) => warning.field === 'query') ??
    result.warnings.find((warning) => warning.code === 'SEARCH_FILTERED_CLIENT_SIDE')
  const reported = Boolean(note)
  const ok = (mismatched.length === 0 || reported) && nameless.length === 0
  return {
    ...base,
    hits: records.length,
    mismatched_refs: mismatched.map((record) => record.ref ?? '?'),
    nameless_refs: nameless.map((record) => record.ref ?? '?'),
    query_note: note ? `${note.code}: ${note.message}` : null,
    status: records.length === 0 ? 'inconclusive' : ok ? 'pass' : 'fail',
    reason:
      records.length === 0
        ? 'filtered read returned no records'
        : mismatched.length > 0 && !reported
          ? `${mismatched.length}/${records.length} hits do not carry '${value}' and the result does not say the filter was not applied`
          : nameless.length > 0
            ? `${nameless.length} hits carry neither a customer name nor a title`
            : mismatched.length > 0
              ? `hits do not all match, but the result says so (${note!.code})`
              : 'every hit carries the filter value and a name',
  }
}
