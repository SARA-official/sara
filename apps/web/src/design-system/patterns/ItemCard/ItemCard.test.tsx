import { createRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ItemCard } from './ItemCard'

describe('ItemCard typography', () => {
  it('retains the existing default and supports compact reading without losing actions or refs', () => {
    const ref = createRef<HTMLElement>()
    const action = vi.fn()
    render(
      <>
        <ItemCard kicker="Source" title="Existing card" />
        <ItemCard ref={ref} typography="compact" kicker="Source" title="Compact card" actions={<button onClick={action}>Done</button>}>
          <p>Stored content remains readable.</p>
        </ItemCard>
      </>
    )
    expect(screen.getByRole('heading', { name: 'Existing card' }).closest('article')).toHaveAttribute('data-typography', 'default')
    expect(ref.current).toBe(screen.getByRole('heading', { name: 'Compact card' }).closest('article'))
    expect(ref.current).toHaveAttribute('data-typography', 'compact')
    expect(screen.getByText('Stored content remains readable.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(action).toHaveBeenCalledOnce()
  })

  it('groups the decision answers under their question and keeps the fixed actions outside that group', () => {
    render(
      <ItemCard layout="brief" title="Decision" decisionQuestion="Keep the series?" decisionActions={<button>Keep</button>} actions={<button>Done</button>} />
    )
    const answers = screen.getByRole('group', { name: 'Keep the series?' })
    expect(answers).toContainElement(screen.getByRole('button', { name: 'Keep' }))
    expect(answers).not.toContainElement(screen.getByRole('button', { name: 'Done' }))
  })
})
