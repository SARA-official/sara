import type { BoardMoveViewKind } from '@/lib/api/board-move'

import type { KanbanCard, KanbanModel } from './boardKanbanModel'
import type { KanbanMoveCommand } from './useBoardKanbanMoves'

/** Namespaced IDs keep a card shown in more than one lane distinct, even when moving is off. */
export function kanbanCardDragId(laneKey: string | null, objectRefId: string): string {
  return JSON.stringify(['card', laneKey, objectRefId])
}

export function kanbanLaneDropId(laneKey: string | null): string {
  return JSON.stringify(['lane', laneKey])
}

export function kanbanLaneEndDropId(laneKey: string | null): string {
  return JSON.stringify(['end', laneKey])
}

export type KanbanDropTarget =
  | { readonly kind: 'lane'; readonly laneKey: string | null }
  | { readonly kind: 'card'; readonly laneKey: string | null; readonly objectRefId: string }

/**
 * Translate a drop to the existing move command. Core still owns authorization and CAS; this
 * only refuses targets that cannot form a truthful command from the loaded page.
 */
export function kanbanCommandForDrop(
  model: KanbanModel,
  viewKind: BoardMoveViewKind,
  card: KanbanCard,
  target: KanbanDropTarget | null,
  canAnchor: (objectRefId: string) => boolean,
  allowEmptyGroup = false
): KanbanMoveCommand | null {
  if (target === null || (!allowEmptyGroup && (card.laneKey === null || target.laneKey === null)))
    return null
  const source = model.lanes.find((lane) => lane.key === card.laneKey)
  const destination = model.lanes.find((lane) => lane.key === target.laneKey)
  if (!source?.cards.some((item) => item.objectRefId === card.objectRefId) || !destination) {
    return null
  }

  const manual = viewKind === 'legacy_manual'
  if (!manual && target.laneKey === card.laneKey) return null

  let beforeObjectRefId: string | null = null
  if (target.kind === 'card' && manual) {
    if (
      target.objectRefId === card.objectRefId ||
      !destination.cards.some((item) => item.objectRefId === target.objectRefId) ||
      !canAnchor(target.objectRefId)
    ) {
      return null
    }
    beforeObjectRefId = target.objectRefId
  }

  if (manual && target.laneKey === card.laneKey && beforeObjectRefId !== null) {
    const currentIndex = source.cards.findIndex((item) => item.objectRefId === card.objectRefId)
    if (source.cards[currentIndex + 1]?.objectRefId === beforeObjectRefId) return null
  }

  return {
    objectRefId: card.objectRefId,
    sourceLaneKey: card.laneKey,
    targetLaneKey: target.laneKey,
    beforeObjectRefId,
  }
}
