import { render, screen } from '@testing-library/react'
import { beforeAll, describe, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from './Command'
import styles from './Command.module.css'

const source = 'src/design-system/primitives/Command/Command.module.css'

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('Command accessibility', () => {
  it('names the combobox, exposes list options, and passes axe', async () => {
    const { container } = render(
      <Command
        label="Search commands"
        keyboardHelp="Arrow keys move, Enter selects, and Escape closes"
        resultCount={1}
        resultCountLabel={(count) => `${count} result`}
      >
        <CommandInput aria-label="Search commands" />
        <CommandList>
          <CommandEmpty>No matches</CommandEmpty>
          <CommandGroup heading="Commands">
            <CommandItem value="create">Create record</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    )

    const input = screen.getByRole('combobox', { name: 'Search commands' })
    expectAccessibleName(input)
    expectTargetSize(input, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.input', appliedClass: styles.input },
    })
    expectVisibleFocus(input, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.input:focus-visible', appliedClass: styles.input },
    })
    await expectNoAxeViolations(container)
  })
})
