import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { CodeBlock } from './CodeBlock'

describe('CodeBlock accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <CodeBlock label="Last answer">{'{"ok":true}'}</CodeBlock>
    )
    await expectNoAxeViolations(container)
  })
})
