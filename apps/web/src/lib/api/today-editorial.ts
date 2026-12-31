import { z } from 'zod'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders, getAuthenticatedSession } from '../auth-utils'

/** Workload of the Today editorial run ("System C"). Profile and binding follow the other AI processes. */
export const TODAY_SYSTEM_C_WORKLOAD = 'today.system_c'

const count = z.number().int().nonnegative()
const countOrNull = count.nullable()

/**
 * Run metadata of the last Today editorial run, as Core stores it (`today_system_c_run.run`,
 * contract `TodayEditorialRun`). Parsed leniently and locally: the card must keep working while
 * Core adds fields, and a field Core does not send yet is shown as "?", never invented.
 */
export const todayEditorialRunViewSchema = z.object({
  id: z.string(),
  started_at: z.string(),
  finished_at: z.string().nullable().optional(),
  state: z.enum(['running', 'ok', 'unchanged', 'skipped_empty', 'deferred', 'deferred_load', 'failed']),
  trigger: z.enum(['dirty', 'open', 'schedule', 'on_demand']).optional(),
  model: z.string().nullable().optional(),
  thinking: z.string().nullable().optional(),
  duration_ms: z.number().nonnegative().optional(),
  input_counts: z.record(z.string(), count).default({}),
  output_counts: z.record(z.string(), count).default({}),
  tokens: z
    .object({
      input: countOrNull.optional(),
      output: countOrNull.optional(),
      cache: countOrNull.optional(),
      fresh: countOrNull.optional(),
      total: countOrNull.optional(),
    })
    .optional(),
  cost_usd: z.number().nonnegative().nullable().optional(),
  load_1m: z.number().nonnegative().optional(),
  load_deferred_since: z.string().optional(),
  discarded_refs: count.optional(),
  discarded_matters: count.optional(),
  guards: z
    .array(z.object({ gate: z.string(), reason: z.string(), matter_key: z.string().optional() }))
    .default([]),
  limitations: z.array(z.string()).default([]),
  backoff_until: z.string().nullable().optional(),
  next_due_at: z.string().nullable().optional(),
})
export type TodayEditorialRunView = z.infer<typeof todayEditorialRunViewSchema>

export const todayEditorialBudgetSchema = z.object({
  day: z.string(),
  timezone: z.literal('Europe/Vienna'),
  scope: z.literal('tenant'),
  warning_threshold_tokens: count.optional(),
  warning_reached: z.boolean().optional(),
  warning_notified: z.boolean().optional(),
  last_provider_attempt: z.object({ http_status: z.number().int().nullable(), started_at: z.string() }).nullable().optional(),
  used_tokens: count,
  limit_tokens: count,
  pending_attempts: count,
  unknown_attempts: count,
  excluded_test_tokens: count,
  excluded_test_attempts: count,
  automatic_blocked: z.boolean(),
  owner_requests_allowed: z.literal(true),
})
export type TodayEditorialBudget = z.infer<typeof todayEditorialBudgetSchema>

export type TodayEditorialRunRead = (
  | { kind: 'run'; run: TodayEditorialRunView }
  /** The read worked and no run exists yet. */
  | { kind: 'none' }
  /** Not readable (offline, forbidden, Core without the field yet): shown as "?". */
  | { kind: 'unknown' }
) & { budget?: TodayEditorialBudget | null }

/**
 * Reads the last run from the stored Today answer (`editorial_run`). The dedicated Core route for
 * the card is not built yet; until then this is the one existing, cache-first read that carries it
 * and it never waits for a model.
 */
export async function getTodayEditorialRun(signal?: AbortSignal): Promise<TodayEditorialRunRead> {
  try {
    const session = await getAuthenticatedSession()
    if (!session?.access_token) return { kind: 'unknown' }
    const headers = new Headers(await getAuthHeaders({ session: async () => session }))
    const response = await fetch(`${getApiBaseUrl()}/api/today?view=full`, { headers, signal, cache: 'no-store' })
    if (!response.ok) return { kind: 'unknown' }
    const body: unknown = await response.json()
    const raw = (body as { editorial_run?: unknown } | null)?.editorial_run
    const parsedBudget = todayEditorialBudgetSchema.safeParse((body as { editorial_budget?: unknown } | null)?.editorial_budget)
    const budget = parsedBudget.success ? parsedBudget.data : null
    if (raw === undefined || raw === null) return { kind: 'none', budget }
    const parsed = todayEditorialRunViewSchema.safeParse(raw)
    return parsed.success ? { kind: 'run', run: parsed.data, budget } : { kind: 'unknown', budget }
  } catch {
    return { kind: 'unknown' }
  }
}

const editorialPromptFieldsSchema = z.object({
  system_prompt: z.string(),
  include_sara_persona: z.boolean(),
  preparation_from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  preparation_to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
})
const editorialSettingsFieldsSchema = editorialPromptFieldsSchema.extend({
  owner_importance_text: z.string(),
})
const editorialSettingsEnvelopeSchema = z.object({
  budget: todayEditorialBudgetSchema.nullable().optional(),
  default_system_prompt: z.string(),
  settings: editorialSettingsFieldsSchema.extend({
    prompt_mode: z.enum(['append', 'legacy']),
    config_revision: z.number().int().nonnegative(),
  }),
  defaults: editorialPromptFieldsSchema,
  limits: z.object({
    system_prompt_bytes: z.number().int().positive(),
    owner_importance_text_chars: z.number().int().positive(),
  }),
})

export type TodayEditorialSettingsEnvelope = z.infer<typeof editorialSettingsEnvelopeSchema>
export type TodayEditorialSettingsFields = z.infer<typeof editorialSettingsFieldsSchema>

export class TodayEditorialSettingsError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code)
    this.name = 'TodayEditorialSettingsError'
  }
}

async function requestEditorialSettings(
  method: 'GET' | 'PATCH',
  body?: { expected_revision: number; patch: Partial<TodayEditorialSettingsFields> },
  signal?: AbortSignal
): Promise<TodayEditorialSettingsEnvelope> {
  const headers = await getAuthHeaders()
  signal?.throwIfAborted()
  const response = await fetch(`${getApiBaseUrl()}/api/today/editorial/settings`, {
    method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    cache: 'no-store',
    signal,
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new TodayEditorialSettingsError(
      response.status,
      typeof error?.code === 'string' ? error.code : 'SYSTEM_C_SETTINGS_UNAVAILABLE'
    )
  }
  return editorialSettingsEnvelopeSchema.parse(await response.json())
}

export function getTodayEditorialSettings(signal?: AbortSignal) {
  return requestEditorialSettings('GET', undefined, signal)
}

export function updateTodayEditorialSettings(
  expectedRevision: number,
  patch: Partial<TodayEditorialSettingsFields>,
  signal?: AbortSignal
) {
  return requestEditorialSettings('PATCH', { expected_revision: expectedRevision, patch }, signal)
}
