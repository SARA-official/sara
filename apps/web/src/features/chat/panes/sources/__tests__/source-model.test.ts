import { describe, expect, it } from 'vitest'

import {
  SOURCE_PAGE_SIZE,
  countSourceKinds,
  coverageGapSources,
  filterSourcesByKind,
  nextRevealCount,
  sourceKind,
  sourceKindIcon,
} from '../source-model'
import { makeSource } from './render'

describe('source-model', () => {
  it('classifies from the backend kind and falls back to the entity type', () => {
    expect(sourceKind(makeSource({ kind: 'mail' }))).toBe('email')
    expect(sourceKind(makeSource({ kind: 'Document' }))).toBe('file')
    expect(sourceKind(makeSource({ kind: null, entityType: 'entity.note' }))).toBe('note')
  })

  it('leaves an unknown classification unclassified instead of guessing one', () => {
    const unknown = makeSource({ kind: 'ledger_entry', entityType: 'entity.company' })

    expect(sourceKind(unknown)).toBeNull()
    expect(sourceKindIcon(unknown)).toBe('status.info')
  })

  it('never reads the title or the excerpt to decide a kind', () => {
    const misleading = makeSource({
      kind: null,
      entityType: null,
      title: 'Email from the Porto workshop',
      excerpt: 'note: the file is attached',
    })

    expect(sourceKind(misleading)).toBeNull()
  })

  it('counts every source in All, including one it could not classify', () => {
    const counts = countSourceKinds([
      makeSource({ kind: 'email' }),
      makeSource({ kind: 'email' }),
      makeSource({ kind: 'file' }),
      makeSource({ kind: 'note' }),
      makeSource({ kind: 'ledger_entry' }),
    ])

    expect(counts).toEqual({ all: 5, email: 2, file: 1, note: 1 })
  })

  it('filters by segment and returns everything for All', () => {
    const sources = [
      makeSource({ id: 'a', kind: 'email' }),
      makeSource({ id: 'b', kind: 'file' }),
      makeSource({ id: 'c', kind: 'note' }),
    ]

    expect(filterSourcesByKind(sources, 'all')).toHaveLength(3)
    expect(filterSourcesByKind(sources, 'file').map((source) => source.id)).toEqual(['b'])
  })

  it('reports exclusions and limitations as the recorded coverage gaps', () => {
    const gaps = coverageGapSources([
      makeSource({ id: 'kept', purpose: 'source' }),
      makeSource({ id: 'result', purpose: 'result' }),
      makeSource({ id: 'excluded', purpose: 'exclusion' }),
      makeSource({ id: 'unreachable', purpose: 'limitation' }),
    ])

    expect(gaps.map((gap) => gap.id)).toEqual(['excluded', 'unreachable'])
  })

  it('reveals at most one page and never a negative count', () => {
    expect(nextRevealCount(24, 10)).toBe(SOURCE_PAGE_SIZE)
    expect(nextRevealCount(14, 10)).toBe(4)
    expect(nextRevealCount(10, 10)).toBe(0)
    expect(nextRevealCount(4, 10)).toBe(0)
  })
})
