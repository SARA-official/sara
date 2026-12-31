// A provider sometimes delivers two parallel tool calls as one: the reads are complete, then status_message has two
// colons, and behind them stand arguments of a call whose beginning and name are gone. All seven of these seen so far
// break at exactly this place. The reads run as they were written. Nothing behind them is read or guessed.

/** For the model, beside the results of the reads that ran. */
export const LOST_CALL_NOTE = 'You sent another tool call together with these reads. It did not arrive and was not executed. ' +
  'These reads are complete. If you still need the other call, send it again.'

/** The complete reads before the break, or null when the text is broken in any other way. */
export function readsBeforeLostCall(text: string): { reads: Record<string, unknown>[] } | null {
  const begin = /^\s*\{\s*"reads"\s*:\s*(?=\[)/.exec(text)?.[0].length
  if (begin === undefined) return null
  let depth = 0, inString = false, at = begin
  for (; at < text.length; at++) {
    const char = text[at]
    if (inString) {
      if (char === '\\') at++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '[' || char === '{') depth++
    else if ((char === ']' || char === '}') && --depth === 0) break
  }
  if (!/^\]\s*,\s*"status_message"\s*:\s*:/.test(text.slice(at))) return null
  try {
    const reads: unknown = JSON.parse(text.slice(begin, at + 1))
    return Array.isArray(reads) && reads.length > 0 && reads.every(read => read && typeof read === 'object' && !Array.isArray(read))
      ? { reads } : null
  } catch { return null }
}
