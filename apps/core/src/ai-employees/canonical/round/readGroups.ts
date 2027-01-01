// The model sometimes sends the reads of one call as text: reads: "[{...}]". The group is opened before it is split into
// its reads, so it does not cost another round. Only a complete original array counts, with every field as it was
// written. Schema, admission, rights and grouping follow as for any other call. Taken over from d207e69727.
import type { NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'
import { normalizeToolArguments } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { repairToolArgumentsJson } from '../../../ai-runtime/tools/ToolArgumentJsonRepair'
import { workspaceReadBatchEntries } from '../runtime/loopToolSupport'
import { workspaceReadBatchSchema } from '../tools/schemas'

export function openedReadGroup(call: NativeToolCall): NativeToolCall {
  const written = call.arguments?.reads
  if (call.name !== 'workspace_read' || call.validationError) return call
  // Open the listed units as ordinary independent reads. Every reference gets
  // its own binding, source check, page and result, including denied entries.
  const entries = Array.isArray(written) ? written : [call.arguments]
  let expanded = false
  const details = entries.flatMap(entry => {
    if (entry?.domain !== 'knowledge' || entry.read_mode !== 'detail' || 'record_ref' in entry ||
        !Array.isArray(entry.record_refs) || !entry.record_refs.length || 'reads' in entry) return [entry]
    const { record_refs, ...read } = entry
    expanded = true
    return record_refs.map((record_ref: unknown) => ({ ...read, record_ref }))
  })
  if (expanded) {
    const payload = Array.isArray(written) ? { ...call.arguments, reads: details } : { reads: details }
    if (workspaceReadBatchEntries({ name: call.name, payload })) {
      return { ...call, arguments: payload, argumentSyntaxRepairs: [...call.argumentSyntaxRepairs ?? [],
        { kind: 'knowledge_details', detail: 'Opened each knowledge reference as a separate detail read.' }] }
    }
  }
  if (Array.isArray(written) && call.arguments.page === 'next' && written.length === 1) {
    const repairs: NonNullable<NativeToolCall['argumentSyntaxRepairs']> = []
    const payload = normalizeToolArguments(call.name, call.arguments, workspaceReadBatchSchema, repairs, [], { readOnly: true })
    if (repairs.some(item => item.kind === 'batch_page'))
      return { ...call, arguments: payload as Record<string, unknown>, argumentSyntaxRepairs: [...call.argumentSyntaxRepairs ?? [], ...repairs] }
  }
  if (typeof written !== 'string') return call
  const repairs: NonNullable<NativeToolCall['argumentSyntaxRepairs']> = []
  const payload = normalizeToolArguments(call.name, { reads: written }, workspaceReadBatchSchema, repairs) as Record<string, unknown>
  if (repairs.length !== 1 || repairs[0]?.kind !== 'schema_json_form' || !Array.isArray(payload.reads)) return call
  // The generic normalizer can also repair broken JSON. Here nothing may differ from what was written, except that a
  // German quote closed by a straight one („X") gets the backslash it lacks.
  let authored: unknown
  try { authored = JSON.parse(written) } catch {
    const opened = repairToolArgumentsJson('{"reads":' + written + '}', value => workspaceReadBatchSchema.safeParse(value).success)
    if (!opened?.kinds.every(kind => kind === 'unescaped_quote_closing_low_quote')) return call
    authored = opened.value.reads
  }
  if (JSON.stringify(authored) !== JSON.stringify(payload.reads)) return call
  const args = { ...call.arguments, reads: payload.reads }
  return workspaceReadBatchEntries({ name: call.name, payload: args }) ? openedReadGroup({ ...call, arguments: args }) : call
}
