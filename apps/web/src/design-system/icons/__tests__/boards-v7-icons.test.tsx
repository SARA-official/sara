import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { SaraIcon } from '../SaraIcon'
import type { IconName } from '../icon-types'

// Boards v7 (2026-12-03): the layout switch, the project tabs and the start date field.
describe('Boards v7 icon semantics', () => {
  it.each([
    ['navigation.gantt', 'lucide-timeline-axis'],
    ['navigation.overview', 'lucide-layout-grid'],
    ['navigation.decisions', 'lucide-gavel'],
    ['navigation.knowledgeBase', 'lucide-book-open'],
    ['field.startDate', 'lucide-calendar-clock'],
  ] as const satisfies ReadonlyArray<readonly [IconName, string]>)('%s draws %s', (name, className) => {
    const { container } = render(<SaraIcon name={name} decorative />)
    expect(container.querySelector('svg')).toHaveClass(className)
  })
})
