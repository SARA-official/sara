/** A cut model response authorizes no text delivery or tool execution. Replay the same input
 * once at its documented model maximum; provider attempts keep their normal usage accounting. */
export async function recoverChatOutputLimit<T extends {
  stopReason?: string
  outputLimitReached?: unknown
}>(input: {
  dispatch: (maximum?: number) => Promise<T>
  maximumFor: (result: T) => number | null | undefined
  beforeRetry?: () => Promise<void>
}): Promise<T> {
  const first = await input.dispatch()
  const cut = (result: T) => Boolean(result.outputLimitReached) ||
    result.stopReason === 'length' || result.stopReason === 'max_tokens'
  if (!cut(first)) return first
  const maximum = input.maximumFor(first)
  if (typeof maximum !== 'number' || !Number.isFinite(maximum) || maximum < 1) {
    throw Object.assign(new Error('CHAT_OUTPUT_LIMIT_MAXIMUM_UNAVAILABLE'), {
      code: 'CHAT_OUTPUT_LIMIT_MAXIMUM_UNAVAILABLE',
    })
  }
  await input.beforeRetry?.()
  const second = await input.dispatch(Math.trunc(maximum))
  if (cut(second)) throw Object.assign(new Error('CHAT_OUTPUT_LIMIT_EXHAUSTED'), {
    code: 'CHAT_OUTPUT_LIMIT_EXHAUSTED',
  })
  return second
}
