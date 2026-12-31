/**
 * Variant B parallel turn start.
 *
 * Main and prewarm are independent callbacks. Both are invoked immediately and main never waits
 * for prewarm. A prewarm failure never fails main; it is normalised into an explicit outage state
 * that the on-demand read contract can expose.
 */
export interface VariantBParallelTurnInput<TMain, TPrewarm> {
  turnId?: string | null
  main: () => Promise<TMain> | TMain
  prewarm: () => Promise<TPrewarm> | TPrewarm
}

export interface VariantBPrewarmOutage {
  state: 'outage'
  error: { code: string; message: string; visible: true }
}

export interface VariantBParallelTurn<TMain, TPrewarm> {
  turnId?: string | null
  main: Promise<TMain>
  prewarm: Promise<TPrewarm | VariantBPrewarmOutage>
}

function invoke<T>(callback: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(callback())
  } catch (error) {
    return Promise.reject(error)
  }
}

function prewarmOutage(error: unknown): VariantBPrewarmOutage {
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    && /^[A-Z0-9_]{1,80}$/.test((error as { code: string }).code)
    ? (error as { code: string }).code
    : 'VARIANT_B_PREWARM_OUTAGE'
  const message = error instanceof Error && error.message
    ? error.message
    : 'prewarm failed'
  return { state: 'outage', error: { code, message, visible: true } }
}

export function startVariantBParallelTurn<TMain, TPrewarm>(
  input: VariantBParallelTurnInput<TMain, TPrewarm>,
): VariantBParallelTurn<TMain, TPrewarm> {
  // Both callbacks start in this synchronous turn; neither is wrapped in the other's promise.
  const main = invoke(input.main)
  const prewarm = invoke(input.prewarm).catch(error => prewarmOutage(error))
  return { turnId: input.turnId ?? null, main, prewarm }
}
