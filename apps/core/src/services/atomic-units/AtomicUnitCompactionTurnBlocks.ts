import { createHash } from 'node:crypto'
import { buildCanonicalAgentContextDeliveryManifest, type CanonicalAgentContextDeliveryManifest, type CanonicalAgentContextDeliveryManifestItem } from '../../toolbroker/harness/CanonicalAgentContextBuilder'

export interface ChatCompactionTurnDeliveryGroup {
  group_id: string
  turn_ref: string
  /** Exact original content-free receipts, not a truncated ref list. Persist with the checkpoint. */
  member_items: CanonicalAgentContextDeliveryManifestItem[]
  member_counts: { full: number; partial: number; omitted: number }
}

/** Count one receipt per proven turn/layer; preserve unknown rows and all backing member receipts. */
export function aggregateDeliveryItemsByTurn(
  items: readonly CanonicalAgentContextDeliveryManifestItem[],
  identityHashToTurn: ReadonlyMap<string, string>,
  runToTurn: ReadonlyMap<string, string> = new Map()
): { items: CanonicalAgentContextDeliveryManifestItem[]; groups: ChatCompactionTurnDeliveryGroup[]; originalItemCount: number } {
  const grouped = new Map<string, ChatCompactionTurnDeliveryGroup>()
  const output: Array<CanonicalAgentContextDeliveryManifestItem | ChatCompactionTurnDeliveryGroup> = []
  for (const item of items) {
    const turns = new Set<string>()
    for (const source of item.refs) {
      const known = identityHashToTurn.get(source) ??
        (source.startsWith('source_identity_sha256:') ? identityHashToTurn.get(source.slice(23)) : undefined) ??
        runToTurn.get(source) ?? (source.startsWith('agent_session_run:') ? runToTurn.get(source.slice(18)) : undefined)
      if (known) turns.add(known)
      else if (source.startsWith('chat_turn:')) turns.add(source)
    }
    // Conflicting proven origins are not guessed into one turn.
    if (turns.size !== 1) { output.push(item); continue }
    const turn = [...turns][0]!, key = `${item.generation}\0${item.layer}\0${turn}`
    const groupId = `turn_block:${item.generation}:${item.layer}:${createHash('sha256').update(turn).digest('hex')}`
    // Reaggregating an already canonical group must not create a self-referencing member.
    if (item.id === groupId) { output.push(item); continue }
    let group = grouped.get(key)
    if (!group) {
      group = { group_id: groupId,
        turn_ref: turn, member_items: [], member_counts: { full: 0, partial: 0, omitted: 0 } }
      grouped.set(key, group); output.push(group)
    }
    group.member_items.push(item); group.member_counts[item.delivery]++
  }
  return { originalItemCount: items.length, groups: [...grouped.values()], items: output.map(entry => {
    if (!('member_items' in entry)) return entry
    const first = entry.member_items[0]!, counts = entry.member_counts
    const delivery = counts.full === entry.member_items.length ? 'full' :
      counts.omitted === entry.member_items.length ? 'omitted' : 'partial'
    return { id: entry.group_id, generation: first.generation, layer: first.layer, delivery,
      refs: [entry.turn_ref], reason_code: delivery === 'full' ? null : 'TURN_BLOCK_REFERENCE',
      recovery: delivery === 'full' ? null : { kind: 'continuation', ref: entry.turn_ref } }
  }) }
}

/** Existing receipt row/fragment paging exposes the exact nested members, including full rows.
 * This is an inspection projection only: original_delivery preserves every source receipt state.
 */
export function withTurnBlockReceiptDetails(manifest: CanonicalAgentContextDeliveryManifest,
  groups: readonly ChatCompactionTurnDeliveryGroup[]): CanonicalAgentContextDeliveryManifest {
  const byId = new Map<string, ChatCompactionTurnDeliveryGroup>()
  for (const group of groups) {
    if (!group || typeof group.group_id !== 'string' || !Array.isArray(group.member_items))
      throw new Error('CONTEXT_DELIVERY_TURN_BLOCK_INVALID')
    if (byId.has(group.group_id) && JSON.stringify(byId.get(group.group_id)) !== JSON.stringify(group))
      throw new Error('CONTEXT_DELIVERY_TURN_BLOCK_CONFLICT')
    for (const member of group.member_items) buildCanonicalAgentContextDeliveryManifest({ generation: member.generation, items: [member] })
    byId.set(group.group_id, group)
  }
  const decorate = (item: CanonicalAgentContextDeliveryManifestItem, seen: ReadonlySet<string>): CanonicalAgentContextDeliveryManifestItem => {
    const group = byId.get(item.id)
    if (!group) return item
    if (seen.has(item.id)) throw new Error('CONTEXT_DELIVERY_TURN_BLOCK_CYCLE')
    const visited = new Set([...seen, item.id])
    return { ...item, delivery: 'partial', reason_code: 'TURN_BLOCK_MEMBER_DETAILS',
      recovery: { kind: 'continuation', ref: manifest.receipt_ref! },
      original_delivery: item.delivery,
      turn_block_details: { ...group, member_items: group.member_items.map(member => decorate(member, visited)) },
    } as CanonicalAgentContextDeliveryManifestItem
  }
  return { ...manifest, items: manifest.items.map(item => decorate(item, new Set())) }
}
