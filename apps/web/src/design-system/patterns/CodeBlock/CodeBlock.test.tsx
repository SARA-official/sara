import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { CodeBlock } from './CodeBlock'

describe('CodeBlock', () => {
  it('is a named scroll region that the keyboard reaches', () => {
    render(
      <CodeBlock label="Last answer" maxHeight="sm" wrap>
        {'{"ok":true}'}
      </CodeBlock>
    )
    const region = screen.getByRole('region', { name: 'Last answer' })
    expect(region).toHaveTextContent('{"ok":true}')
    expect(region).toHaveAttribute('tabindex', '0')
    expect(region).toHaveAttribute('data-max-height', 'sm')
    expect(region).toHaveAttribute('data-wrap', 'true')
  })
})
