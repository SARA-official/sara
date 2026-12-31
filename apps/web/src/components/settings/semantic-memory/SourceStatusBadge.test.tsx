import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { SemanticSourceCoverageState } from '@/lib/api/settings-semantic-memory'

import { controlStateLabel, coverageStateLabel, SourceStatusBadge } from './SourceStatusBadge'
import { createSemanticMemoryTranslator, renderSemanticMemory } from './test-utils'

describe('SourceStatusBadge', () => {
  it.each<[SemanticSourceCoverageState, string]>([
    ['current', 'Up to date'],
    ['scanning', 'Scanning'],
    ['idle', 'Idle — not started'],
    ['stale_reprocess_required', 'Stale — reprocessing required'],
    ['blocked', 'Blocked'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
  ])('carries the coverage state %s as the words "%s", never as colour alone', (state, words) => {
    renderSemanticMemory(<SourceStatusBadge coverageState={state} />)
    expect(screen.getByText(words)).toBeInTheDocument()
  })

  it('adds a non-active control state as its own text qualifier', () => {
    renderSemanticMemory(
      <SourceStatusBadge coverageState="scanning" controlState="cancel_requested" />
    )
    expect(screen.getByText('Scanning')).toBeInTheDocument()
    expect(screen.getByText('Cancellation requested')).toBeInTheDocument()
  })

  it('renders no qualifier for the active control state', () => {
    renderSemanticMemory(<SourceStatusBadge coverageState="current" controlState="active" />)
    expect(screen.getByText('Up to date')).toBeInTheDocument()
    expect(screen.queryByText('Active')).not.toBeInTheDocument()
  })

  it('renders the semantic state and qualifier in German', () => {
    renderSemanticMemory(<SourceStatusBadge coverageState="paused" controlState="paused" />, {
      locale: 'de',
    })
    expect(screen.getAllByText('Pausiert').length).toBeGreaterThan(0)
  })

  it('exposes one label per state so lists and prose cannot drift, raw for unknown codes', () => {
    const t = createSemanticMemoryTranslator()
    expect(coverageStateLabel('coverage_expanding', t)).toBe('Expanding coverage')
    expect(controlStateLabel('cancel_requested', t)).toBe('Cancellation requested')
    // A state this build predates renders raw rather than being hidden.
    expect(coverageStateLabel('archiving' as SemanticSourceCoverageState, t)).toBe('archiving')
  })
})
