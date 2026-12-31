import { readChatAnsweredBy, shortModelLabel, type ChatThreadOverview, type ChatThreadUsage } from '@sara/contracts'
import { providerInputExcludesCache } from '../../ai-runtime/usage/providerAttempt'
import type { OverviewRow, ThreadAttempt } from '../../db/repositories/chatThreadUsage'
import { modelLabel, runContextOccupancy } from './run-details'

type Line = ChatThreadUsage['breakdown'][number]
type Counts = ChatThreadUsage['total']['failed']
const iso = (value: string | Date | null) => value === null ? null : new Date(value).toISOString()
function fresh(row: ThreadAttempt) {
  const { input_tokens: input, cached_input_tokens: cached } = row
  if (providerInputExcludesCache(row.resolved_provider, row.protocol)) return input
  return input !== null && cached !== null && cached <= input ? input - cached : null
}

function summarize(rows: ThreadAttempt[]): Counts {
  const missing = { input_tokens: 0, cached_input_tokens: 0, new_input_tokens: 0, cache_write_input_tokens: 0,
    output_tokens: 0, reasoning_tokens: 0, audio_input_tokens: 0, audio_output_tokens: 0, total_tokens: 0 }
  const result: Counts = {
    requests: rows.length, missing_usage: 0, missing,
    input_tokens: null, cached_input_tokens: null, new_input_tokens: null, cache_write_input_tokens: null,
    output_tokens: null, reasoning_tokens: null, audio_input_tokens: null, audio_output_tokens: null,
    total_tokens: null, counted_requests: 0, counted_tokens: null,
    started_at: null, ended_at: null, duration_ms: null, missing_duration: 0,
  }
  const keys = Object.keys(missing) as (keyof typeof missing)[]
  if (!rows.length) {
    for (const key of keys) result[key] = 0
    result.counted_tokens = result.duration_ms = 0
  }
  for (const row of rows) {
    const { input_tokens: input, output_tokens: output } = row
    for (const key of keys) {
      const amount = key === 'new_input_tokens' ? fresh(row) : row[key]
      if (amount === null) missing[key]++
      else result[key] = (result[key] ?? 0) + amount
    }
    // Same two projections as ai_usage_rows_v1: reported amounts and the model token counter.
    if (input !== null && output !== null) {
      result.counted_requests++
      result.counted_tokens = (result.counted_tokens ?? 0) + (row.total_tokens ?? input + output)
    }
    if (!row.usage_quality || row.usage_quality === 'unknown') result.missing_usage++
    if (row.latency_ms === null) result.missing_duration++
    else result.duration_ms = (result.duration_ms ?? 0) + row.latency_ms
    result.started_at ??= iso(row.started_at)
    if (row.ended_at && (!result.ended_at || Date.parse(row.ended_at) > Date.parse(result.ended_at)))
      result.ended_at = iso(row.ended_at)
  }
  return result
}

function usage(rows: ThreadAttempt[]): ChatThreadUsage['total'] {
  return {
    ...summarize(rows),
    failed: summarize(rows.filter(row => row.terminal_status === 'failed' || row.terminal_status === 'timed_out')),
    repeated: summarize(rows.filter(row => row.retry_number > 0)),
    cancelled: summarize(rows.filter(row => row.terminal_status === 'cancelled')),
    unknown_status: rows.filter(row => !row.terminal_status || row.terminal_status === 'unknown').length,
  }
}

function purpose(row: ThreadAttempt): Line['purpose'] {
  switch (row.workload) {
    case 'canonical_agent.chat': return 'answers'
    case 'chat.memory_pass': return 'memory'
    case 'chat.memory_write_judgment':
    case 'chat.tool_intent_normalizer': return 'judgments'
    case 'document.page_read': return 'document_reading'
    case 'chat.title': return 'title'
    default: return row.protocol === 'openai_embeddings' || row.workload.endsWith('_embedding') ? 'embeddings' : 'other'
  }
}

function breakdown(rows: ThreadAttempt[]): Line[] {
  const groups = new Map<string, ThreadAttempt[]>()
  for (const row of rows) {
    const tiers = row.prices?.map(({ quantity: _, amount_micros: _amount, ...tier }) => tier)
    const key = JSON.stringify([row.workload, row.resolved_provider, row.protocol, row.resolved_model, row.reported_model, row.usage_quality, tiers])
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return Array.from(groups.values(), group => {
    const first = group[0]!
    const price_tiers = (first.prices ?? []).map((tier, i) => {
      const sum = (field: 'quantity' | 'amount_micros') => {
        let amount = 0n
        for (const row of group) {
          const value = row.prices![i]![field]
          if (value === null) return null
          amount += BigInt(value)
        }
        return amount.toString()
      }
      return { ...tier, quantity: sum('quantity'), amount_micros: sum('amount_micros') }
    })
    return { ...usage(group), purpose: purpose(first), workload: first.workload, provider: first.resolved_provider,
      protocol: first.protocol, resolved_model: first.resolved_model, reported_model: first.reported_model,
      usage_quality: first.usage_quality, price_tiers }
  })
}

export function projectThreadOverview(threadId: string, row: OverviewRow): ChatThreadOverview {
  const attempts = row.attempts ?? []
  const { latest, current_run: current } = row
  const isMain = (a: ThreadAttempt) => a.runtime_key === 'canonical_agent.chat' && a.workload !== 'chat.memory_pass'
  const answer = latest ? attempts.filter(a => a.run_id === latest.id) : []
  const main = answer.filter(isMain)
  const last = main.at(-1)
  const receipt = readChatAnsweredBy(latest?.answered_by)
  const occupancy = (run: NonNullable<typeof current>, call?: ThreadAttempt) =>
    runContextOccupancy(call, { context_budget: run.context_budget }, run.model_id)
  const request = current?.id === latest?.id ? last : attempts.filter(a => a.run_id === current?.id && isMain(a)).at(-1)
  const events = (row.compacts ?? []).map(event => ({ ...event, occurred_at: new Date(event.occurred_at).toISOString() }))
  return {
    thread_id: threadId, first_run_at: iso(row.first_run_at), last_run_at: iso(row.last_run_at),
    notebook_count: row.notebook_count,
    latest_run: latest ? {
      run_id: latest.id,
      model_label: shortModelLabel(receipt?.model_label ?? modelLabel(last?.reported_model ?? last?.resolved_model ?? null)),
      // Thinking on with no chosen level is a fact of its own, not an unrecorded one.
      reasoning_effort: receipt?.thinking_enabled === false ? 'none' : receipt?.thinking_effort ?? (receipt?.thinking_enabled ? 'on' : null),
      ...occupancy(latest, last),
    } : null,
    usage: {
      scope: 'this_thread_only',
      copied_history: row.copied_history,
      coverage: {
        notice: row.links_from_start ? null : row.recording_started_after_creation ? 'before_recording_and_links' : 'before_links',
        recording_started_at: iso(row.recording_started_after_creation),
      },
      context: current && request ? { ...occupancy(current, request), new_input_tokens: fresh(request) } : null,
      last_answer: latest ? {
        ...usage(answer), main: usage(main), helpers: usage(answer.filter(a => !isMain(a))),
        started_at: iso(latest.started_at), ended_at: iso(latest.finished_at),
        duration_ms: latest.finished_at ? Date.parse(latest.finished_at) - Date.parse(latest.started_at) : null,
      } : null,
      total: usage(attempts), breakdown: breakdown(attempts),
      turns: { ...row.turns, first_start: iso(row.turns.first_start), last_end: iso(row.turns.last_end) },
      compacts: { count: events.length, events }, tools: row.tools, files: row.files,
    },
  }
}
