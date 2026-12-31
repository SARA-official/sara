import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'

import { DayTimeline } from './DayTimeline'

it('separates overlapping events and restores the full lane at the next boundary', () => {
  render(
    <DayTimeline
      from={480} to={1080} now={510} nowLabel="Now" formatTime={String}
      events={[
        { id: 'later', start: 690, end: 720, label: 'Review' },
        { id: 'first', start: 660, end: 720, label: 'Samples' },
        { id: 'next', start: 720, end: 780, label: 'Delivery' },
      ]}
    />
  )
  const bar = (label: string) => screen.getByText(label).parentElement!.style
  expect(bar('Samples').insetInlineEnd).toContain('50%')
  expect(bar('Review').insetInlineStart).toContain('50%')
  expect(bar('Delivery').insetInlineStart).toBe('')
  expect(bar('Delivery').insetInlineEnd).toBe('')
})
