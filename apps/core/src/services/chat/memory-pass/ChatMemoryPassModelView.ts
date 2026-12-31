import type { MemoryCommitSource } from '../../atomic-units/MemoryCommitService'
import type { projectChatMemoryPassDelta } from './ChatMemoryPassRequestBuilder'

type Delta = ReturnType<typeof projectChatMemoryPassDelta>['body']

// The native reference is a locator, not content that can support a quote.
export function memorySourcePreview(source: MemoryCommitSource) {
  if (source.type === 'email_message' && source.text === `email_message:${source.id}`) return 'Mail'
  if (source.type === 'document' && source.text === `asset:${source.id}`) return 'Document'
  return source.text.slice(0, 80)
}

// Only replace server-confirmed withheld carriers. A user's JSON quotation
// is still ordinary message text, even when it resembles a system notice.
function visibleContent(content: string, identity: string | undefined, checkpoint: string, withheld: Set<string>) {
  if (!withheld.size || !content.startsWith('{"type":"memory_pass_source_unavailable"')) return content
  try {
    const row = JSON.parse(content)
    if (row.type === 'memory_pass_source_unavailable' && row.instruction_authority === false &&
        row.original_ref === checkpoint && withheld.has(row.source_ref) && typeof row.reason === 'string' &&
        (identity ? row.source_ref === identity : row.source_ref.startsWith(checkpoint + ':carrier:')))
      return 'Source unavailable · ' + row.reason
  } catch { /* Incomplete, quoted input remains verbatim. */ }
  return content
}

// Keep the full receipt for the pre-dispatch revalidation. Only this model
// copy uses the same server-issued aliases as the writer's source index.
export function memoryDeltaView(delta: Delta, sources: readonly MemoryCommitSource[] = []) {
  const messages = new Map(sources.filter(s => s.type === 'chat_message').map(s => ['chat_message:' + s.id, s]))
  const programs = new Map(sources.filter(s => s.program).map(s => [s.id, s.ref]))
  const withheld = new Set(delta.source_revalidation?.withheld_source_refs)
  const images = new Map<string, number>()
  let offset = 0
  return {
    type: delta.type, instruction_authority: false, scope: delta.scope, source_scope: delta.source_scope,
    undelivered_runs: delta.undelivered_runs, complete_conversation_history: false,
    previous_pass: Boolean(delta.previous_pass_ref), originals_location: delta.originals_location,
    withheld_carrier_count: delta.source_revalidation?.withheld_carrier_count ?? 0,
    messages: delta.scopes.flatMap((scope, index) => {
      // Each segment contains its selected carriers and the delivered reply.
      const rows = delta.messages.slice(offset, offset + scope.selected_carriers + 1)
      offset += rows.length
      return rows.map(({ source, message }, within) => {
        const offered = messages.get(source.source_identity)
        const image = message.image_ref
        const key = image && JSON.stringify([image.asset_id, image.asset_version_id])
        if (key && !images.has(key)) images.set(key, images.size + 1)
        const refs = within === rows.length - 1
          ? scope.available_program_steps?.flatMap(id => programs.get(id) ?? []) : undefined
        return { source: {
          exchange: index + 1, provenance: source.provenance, source_origin: source.source_origin,
          ...(offered && { ref: offered.ref, role: offered.role, class: offered.senderClass }),
          ...(refs?.length && { program_sources: refs }),
        }, message: { role: message.role, ...(key && { image: images.get(key) }),
          content: visibleContent(message.content, source.source_identity, scope.logical_checkpoint_ref, withheld) } }
      })
    }),
  }
}
