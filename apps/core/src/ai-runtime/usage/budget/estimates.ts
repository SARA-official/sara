/**
 * Output tokens held for a call that carries no usable output ceiling.
 *
 * Since 2026-10-08 SARA sends no output limit of its own, and where a provider would otherwise
 * apply a low default it sends the model's documented maximum (393,216 tokens for DeepSeek V4).
 * Neither is a number to reserve against a daily budget: holding the model maximum would cost
 * 1.56 USD per in-flight deepseek-v4-pro call (3.96 USD/M) and exhaust a 5 USD day on
 * reservations alone, while holding nothing leaves concurrent calls invisible to the cap.
 *
 * 32,000 is an empirical bound, not a ceiling: on Demo (all provider attempts up to 2026-10-08)
 * 4,882 calls without a request limit had a p99 of 22,036 output tokens; the largest single
 * output ever recorded was 64,000, the object-wiki cap itself. It costs 0.04 USD (deepseek flash)
 * to 0.13 USD (deepseek-v4-pro) per in-flight call and is replaced by the real usage at settlement.
 */
export const UNBOUNDED_OUTPUT_RESERVATION_TOKENS = 32_000

/**
 * A request limit up to this size is a real ceiling and is reserved in full, as before: it is the
 * largest designed bound in the codebase (object-wiki projection, 64,000). Anything above it is a
 * provider maximum sent to avoid a hidden default, and is reserved at the empirical bound instead.
 */
export const COMPLETE_OUTPUT_RESERVATION_CEILING_TOKENS = 64_000

// Demo measurement (4 December 2026): 1,862 Jev normalizer calls
// calibrated the estimate and 338 later calls checked it. Across all 2,200 calls,
// estimates ranged from 1.061 to 2.957 times the billed input tokens.
const JEV_NORMALIZER_FIXED_INPUT_TOKENS = 410n
const JEV_NORMALIZER_REQUEST_BYTE_TOKEN_HUNDREDTHS = 34n
const JEV_NORMALIZER_DIGIT_BYTE_TOKEN_HUNDREDTHS = 251n

export function jevNormalizerInputTokenReservation(requestBytes: bigint, digitBytes: bigint): {
  quantity: bigint; complete: boolean; inputQuantity: bigint; outputQuantity: bigint
} {
  const tokenHundredths = JEV_NORMALIZER_REQUEST_BYTE_TOKEN_HUNDREDTHS * requestBytes +
    JEV_NORMALIZER_DIGIT_BYTE_TOKEN_HUNDREDTHS * digitBytes
  const inputQuantity = JEV_NORMALIZER_FIXED_INPUT_TOKENS + (tokenHundredths + 99n) / 100n
  return { quantity: inputQuantity, complete: true, inputQuantity, outputQuantity: 0n }
}

/**
 * Pre-egress token estimate for the budget reservation. It never changes the request.
 * Input/output dimensions let the authority price native components before converting to its
 * usage_total-equivalent reservation quantity; none of these bounds is actual provider usage.
 *
 * - limit <= 64,000: request bytes + limit, `complete: true` — a true maximum (unchanged).
 * - no limit, or a limit above 64,000: request bytes + 32,000, `complete: false`. The reservation
 *   authority prices it and records it as a `partial` estimate: it counts against the cap while
 *   the call is in flight, the call is admitted under the active daily budget unless known spend
 *   already reached the cap, and the settled usage replaces it. It is never `unknown` (nothing
 *   held) and never refused for being unbounded.
 */
export function conservativeTextTokenReservation(
  serializedRequest: string,
  maxOutputTokens: number | null
): { quantity: bigint | null; complete: boolean; inputQuantity: bigint; outputQuantity: bigint } {
  // UTF-8 bytes are a conservative upper bound for text-token count.
  const inputBound = BigInt(Buffer.byteLength(serializedRequest, 'utf8'))
  if (maxOutputTokens !== null && maxOutputTokens <= COMPLETE_OUTPUT_RESERVATION_CEILING_TOKENS) {
    // Adding the request's own output ceiling makes this a complete maximum.
    const outputBound = BigInt(maxOutputTokens)
    return { quantity: inputBound + outputBound, complete: true,
      inputQuantity: inputBound, outputQuantity: outputBound }
  }
  return {
    quantity: inputBound + BigInt(UNBOUNDED_OUTPUT_RESERVATION_TOKENS),
    complete: false,
    inputQuantity: inputBound,
    outputQuantity: BigInt(UNBOUNDED_OUTPUT_RESERVATION_TOKENS),
  }
}
