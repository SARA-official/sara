// Provider replay only. Reference masking rewrites recorded call arguments; without
// a note the model reads an alias it never wrote as its own mistake and reads again.
import type { ChatMessage, NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'

type Row = Record<string, unknown>
const ALIAS = /broker_[a-z_]+_[1-9][0-9]*/g
const row = (value: unknown): Row | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : null
function envelope(content: string): Row | null {
  try { return row(JSON.parse(content)) } catch { return null }
}
function leaves(value: Row | null, type: 'tool_call' | 'tool_result'): Row[] {
  const list = value?.type === type ? [value] : value?.type === `${type}s` ? value[`${type}s`] : null
  return Array.isArray(list) ? list.flatMap(item => row(item) ?? []) : []
}

// One reference store serves one run. The key holds the resolved arguments as well, so a
// stored call that was changed, withdrawn or neutralized later never gets its old wording back.
const written = new WeakMap<object, Map<string, Row>>()
// A new run owns a new broker. Bind the model's arguments only to the
// checked original object, never to an ID another turn might also use.
const historical = new WeakMap<ChatMessage, { content: string; arguments: Row[] }>()
export function rememberHistoricalCall(message: ChatMessage, shown: string) {
  const prior = leaves(envelope(shown), 'tool_call')
  const original = leaves(envelope(message.content), 'tool_call')
  if (prior.length && prior.length === original.length && prior.every((call, i) => call.tool === original[i]?.tool && row(call.payload)))
    historical.set(message, { content: message.content, arguments: prior.map(call => call.payload as Row) })
}

/** The same for a conversation that is taken over as it was sent. */
export const historicalArguments = (message: ChatMessage) => historical.get(message)?.arguments
export const restoreHistoricalArguments = (message: ChatMessage, shown: Row[]) => { historical.set(message, { content: message.content, arguments: shown }) }

const callKey = (id: unknown, payload: unknown) => JSON.stringify([id, payload])

/** `resolved` is what the run stores and executes, `call` is what the model wrote. */
export function rememberWrittenCall(store: object, call: NativeToolCall, resolved: NativeToolCall) {
  const calls = written.get(store) ?? new Map<string, Row>()
  written.set(store, calls)
  calls.set(callKey(call.id, resolved.arguments), call.arguments)
}

/** The model reads its own earlier calls exactly as it wrote them. Only the provider copy
 * changes. The stored call keeps its resolved references for rights, binding and audit. */
export function showWrittenCalls(store: object, sources: readonly string[], masked: readonly ChatMessage[], original?: readonly ChatMessage[]): ChatMessage[] {
  const calls = written.get(store)
  return masked.map((message, index) => {
    if (message.role !== 'assistant') return message
    const previous = original?.[index] && historical.get(original[index]!)
    const wrote = previous?.content === sources[index] && previous ? previous.arguments :
      leaves(envelope(sources[index]!), 'tool_call').map(call => calls?.get(callKey(call.tool_use_id, call.payload)))
    const parsed = wrote.some(Boolean) ? envelope(message.content) : null
    leaves(parsed, 'tool_call').forEach((call, position) => {
      if (wrote[position]) call.payload = wrote[position]
    })
    return parsed ? { ...message, content: JSON.stringify(parsed, null, 2) } : message
  })
}

/** `sources` are the contents before masking, index-aligned with `masked`. Only an
 * alias the replay itself put there is noted: one the model could already read, and
 * therefore may have written itself, leaves that history untouched. */
export function noteReplayMasking(
  systemPrompt: string, sources: readonly string[], masked: readonly ChatMessage[]
): ChatMessage[] {
  const visible = [systemPrompt]
  const seen = new Set(systemPrompt.match(ALIAS))
  const introduced = new Set<string>()
  const pending = new Map<unknown, string>()
  return masked.map((message, index) => {
    const parsed = envelope(message.content)
    let output = message
    if (message.role === 'assistant') {
      const originals = leaves(envelope(sources[index]!), 'tool_call')
      leaves(parsed, 'tool_call').forEach((call, position) => {
        const fields = new Set<string>()
        const cards = new Set<string>()
        const compare = (before: unknown, after: unknown, field: string): void => {
          if (typeof before === 'string' && typeof after === 'string') {
            for (const alias of after.match(ALIAS) ?? []) {
              if (before.includes(alias) || seen.has(alias) && !introduced.has(alias) &&
                  !visible.some(text => text.includes(before))) continue
              introduced.add(alias)
              fields.add(field)
            }
          } else if (before && after && typeof before === 'object' && typeof after === 'object') {
            // Preserve only public, numeric card designations in the receipt. An
            // alias in replay says nothing about the path used for the real read.
            const original = row(before)
            const masked = row(after)
            if (original?.domain === 'knowledge' && original.category === 'dev' && original.read_mode === 'object' &&
                typeof original.record_ref === 'string' && typeof masked?.record_ref === 'string' &&
                /^broker_[a-z_]+_[1-9][0-9]*$/.test(masked.record_ref)) {
              const card = /^dev_card:([1-9][0-9]*(?:[.][0-9]+)+)$/.exec(original.record_ref)
              if (card) cards.add(card[1]!)
            }
            const values = Object.values(before)
            Object.entries(after).forEach(([key, value], at) =>
              compare(values[at], value, Array.isArray(after) ? field : key))
          }
        }
        compare(originals[position]?.payload, call.payload, 'arguments')
        if (fields.size) pending.set(call.tool_use_id,
          (cards.size ? 'Submitted development card numbers: ' + [...cards].join(', ') +
            '. The reader received those numbers unchanged. Do not retry to replace a replay alias. ' : '') +
          `App note: the app masked references in this replayed call (${[...fields].join(', ')}) with broker_ aliases. ` +
          'The alias form is not a syntax error of yours and is no reason to repeat this call or read. ' +
          'Judge the outcome only by the result below.')
      })
    } else if (pending.size) {
      let noted = false
      for (const result of leaves(parsed, 'tool_result')) {
        const note = pending.get(result.tool_use_id)
        if (!note) continue
        result.diagnostic = [note, result.diagnostic].filter(Boolean).join('\n\n')
        pending.delete(result.tool_use_id)
        noted = true
      }
      if (noted) output = { ...message, content: JSON.stringify(parsed, null, 2) }
    }
    for (const alias of message.content.match(ALIAS) ?? []) seen.add(alias)
    visible.push(message.content)
    return output
  })
}
