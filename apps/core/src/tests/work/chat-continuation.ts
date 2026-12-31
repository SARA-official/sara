// CHAT-019. Compare physical request bodies from the provider client. Only the newly
// appended messages are outside the comparison. Never print the bytes at a mismatch.
import { createHash } from 'node:crypto'

type Message = { role: string; tool_calls?: unknown[]; reasoning_content?: string }
type Change = 'compact' | 'withdrawn_right'

function tape(body: string) {
  const request = JSON.parse(body) as { model: string; messages: Message[]; tools?: unknown }
  const start = body.indexOf('"messages":[')
  if (start < 0) throw new Error('Missing native message array')
  const offsets = [start + '"messages":['.length]
  // Scan rather than re-encode. Escaping, key order and whitespace are part of the proof.
  let depth = 0, quoted = false
  for (let i = offsets[0]!; i < body.length; i++) {
    const c = body[i]
    if (quoted && c === '\\') i++
    else if (c === '"') quoted = !quoted
    else if (!quoted) {
      if (c === ']' && !depth) {
        if (offsets.length !== request.messages.length) throw new Error('Wrong native message count')
        return { body, request, offsets, end: i }
      }
      if (c === ',' && !depth) offsets.push(i + 1)
      if (c === '[' || c === '{') depth++
      if (c === ']' || c === '}') depth--
    }
  }
  throw new Error('Incomplete native message array')
}

export function compareContinuation(previous: string, current: string, changed?: Change) {
  const a = tape(previous), b = tape(current)
  const append = b.offsets[a.offsets.length]
  const before = Buffer.from(previous)
  const after = Buffer.from(append === undefined ? current : current.slice(0, append - 1) + current.slice(b.end))
  let byte = 0
  while (byte < before.length && before[byte] === after[byte]) byte++
  const counts = { previousBytes: before.length, unchangedBytes: byte }
  if (byte === before.length && byte === after.length) return { ...counts, difference: null }
  const at = Buffer.byteLength(previous.slice(0, a.end)) < byte ? -1 :
    a.offsets.findLastIndex(offset => Buffer.byteLength(previous.slice(0, offset)) <= byte)
  const message = a.request.messages[at]
  const role = message?.role
  const next = b.request.messages[at]
  const fields = message && next ? Object.keys({ ...message, ...next }).filter(key =>
    JSON.stringify(Reflect.get(message, key)) !== JSON.stringify(Reflect.get(next, key))) : undefined
  const firstCall = (value?: Message) => value?.tool_calls?.[0] as { id?: string; function?: { name: string; arguments: string } } | undefined
  const left = firstCall(message), right = firstCall(next)
  const shape = (item?: Message) => {
    if (!item) return null
    const args = firstCall(item)?.function?.arguments
    return { keys: Object.keys(item), bytes: Buffer.byteLength(JSON.stringify(item)),
      reasoningBytes: Buffer.byteLength(item.reasoning_content ?? ''),
      argumentsBytes: args && Buffer.byteLength(args),
      argumentsDigest: args && createHash('sha256').update(args).digest('hex') }
  }
  const call = left ? { id: left.id === right?.id, name: left.function?.name === right?.function?.name,
    arguments: left.function?.arguments === right?.function?.arguments,
    reasoning: message?.reasoning_content === next?.reasoning_content, old: shape(message), next: shape(next) } : undefined
  const block = message?.tool_calls ? 'tool_calls' : role === 'tool' ? 'tool_result' : message ? 'content' : 'request'
  const reason = a.request.model !== b.request.model ? 'model'
    : role === 'system' ? 'system'
    : at < 0 && JSON.stringify(a.request.tools) !== JSON.stringify(b.request.tools) ? 'tools'
    : at >= 0 && changed ? changed : 'unexplained'
  return { ...counts, difference: { byte, message: at < 0 ? null : at, role, block, reason, fields, call } }
}
