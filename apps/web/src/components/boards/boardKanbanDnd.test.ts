import { describe, expect, it } from 'vitest'

import { buildKanbanModel } from '@/features/boards/boardKanbanModel'
import { kanbanCommandForDrop } from '@/features/boards/boardKanbanDnd'
import { CARD_A, CARD_B, CARD_C, STATUS, kanbanResult } from './__tests__/kanban-fixture'

const model = buildKanbanModel(kanbanResult(), STATUS.field)
const card = model.lanes[0]!.cards[1]!

describe('kanbanCommandForDrop', () => {
  it('uses a loaded card as the before anchor in a legacy manual lane', () => {
    expect(
      kanbanCommandForDrop(
        model,
        'legacy_manual',
        card,
        { kind: 'card', laneKey: 'todo', objectRefId: CARD_A },
        () => true
      )
    ).toEqual({
      objectRefId: CARD_B,
      sourceLaneKey: 'todo',
      targetLaneKey: 'todo',
      beforeObjectRefId: CARD_A,
    })
  })

  it('appends a legacy cross-lane drop and refuses an anchor without loaded membership', () => {
    expect(
      kanbanCommandForDrop(
        model,
        'legacy_manual',
        card,
        { kind: 'lane', laneKey: 'doing' },
        () => true
      )
    ).toMatchObject({ targetLaneKey: 'doing', beforeObjectRefId: null })
    expect(
      kanbanCommandForDrop(
        model,
        'legacy_manual',
        card,
        { kind: 'card', laneKey: 'doing', objectRefId: CARD_C },
        () => false
      )
    ).toBeNull()
  })

  it('keeps query-sorted views cross-lane only and never supplies a manual anchor', () => {
    expect(
      kanbanCommandForDrop(
        model,
        'saved_sorted',
        card,
        { kind: 'card', laneKey: 'todo', objectRefId: CARD_A },
        () => true
      )
    ).toBeNull()
    expect(
      kanbanCommandForDrop(
        model,
        'saved_sorted',
        card,
        { kind: 'card', laneKey: 'doing', objectRefId: CARD_C },
        () => true
      )
    ).toMatchObject({ targetLaneKey: 'doing', beforeObjectRefId: null })
  })

  it('rejects self, successor, unlisted lane and empty-source drops', () => {
    const first = model.lanes[0]!.cards[0]!
    expect(
      kanbanCommandForDrop(
        model,
        'legacy_manual',
        first,
        { kind: 'card', laneKey: 'todo', objectRefId: CARD_B },
        () => true
      )
    ).toBeNull()
    expect(
      kanbanCommandForDrop(
        model,
        'legacy_manual',
        card,
        { kind: 'card', laneKey: 'todo', objectRefId: CARD_B },
        () => true
      )
    ).toBeNull()
    expect(
      kanbanCommandForDrop(
        model,
        'legacy_manual',
        card,
        { kind: 'lane', laneKey: 'hidden' },
        () => true
      )
    ).toBeNull()
    expect(
      kanbanCommandForDrop(
        model,
        'legacy_manual',
        { ...card, laneKey: null },
        { kind: 'lane', laneKey: 'doing' },
        () => true
      )
    ).toBeNull()
  })

  it('permits empty-lane drops only for the bound custom-select move capability', () => {
    const emptyCard = { ...card, laneKey: null }
    const emptyModel = {
      ...model,
      lanes: [{ ...model.lanes[0]!, key: null, cards: [emptyCard] }, ...model.lanes.slice(1)],
    }
    expect(
      kanbanCommandForDrop(
        emptyModel,
        'saved_sorted',
        emptyCard,
        { kind: 'lane', laneKey: 'doing' },
        () => true
      )
    ).toBeNull()
    expect(
      kanbanCommandForDrop(
        emptyModel,
        'saved_sorted',
        emptyCard,
        { kind: 'lane', laneKey: 'doing' },
        () => true,
        true
      )
    ).toMatchObject({
      sourceLaneKey: null,
      targetLaneKey: 'doing',
      beforeObjectRefId: null,
    })
    const readyCard = { ...card, laneKey: 'doing' }
    const restoreModel = {
      ...emptyModel,
      lanes: [
        { ...emptyModel.lanes[0]!, cards: [] },
        { ...emptyModel.lanes[1]!, cards: [readyCard] },
        ...emptyModel.lanes.slice(2),
      ],
    }
    expect(
      kanbanCommandForDrop(
        restoreModel,
        'saved_sorted',
        readyCard,
        { kind: 'lane', laneKey: null },
        () => true,
        true
      )
    ).toMatchObject({
      sourceLaneKey: 'doing',
      targetLaneKey: null,
      beforeObjectRefId: null,
    })
  })
})
