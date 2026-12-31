import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { RadioGroup, RadioGroupItem } from './RadioGroup'
import styles from './RadioGroup.module.css'

describe('RadioGroup accessibility', () => {
  it('names the group and each 44px interactive target', async () => {
    render(
      <RadioGroup aria-label="Selection" defaultValue="first">
        <RadioGroupItem aria-label="First" value="first" />
        <RadioGroupItem aria-label="Second" value="second" />
      </RadioGroup>
    )

    await expectAccessibleName(screen.getByRole('radiogroup'))
    for (const radio of screen.getAllByRole('radio')) {
      await expectAccessibleName(radio)
      await expectTargetSize(radio, {
        min: 44,
        token: '--sara-control-height-lg',
        source: {
          file: 'src/design-system/primitives/RadioGroup/RadioGroup.module.css',
          selector: '.item',
          appliedClass: styles.item,
        },
      })
      await expectVisibleFocus(radio, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: 'src/design-system/primitives/RadioGroup/RadioGroup.module.css',
          selector: '.item:focus-visible',
          appliedClass: styles.item,
        },
      })
      await expectKeyboardOperable(radio)
    }
    const checkedRadio = screen.getByRole('radio', { name: 'First' })
    expect(checkedRadio.querySelector('[data-state-shape="checked:dot"]')).toBeInTheDocument()
    await expectNotColorOnly(checkedRadio, 'checked')
  })

  it('loops arrow-key focus and selection', async () => {
    const user = userEvent.setup()
    render(
      <RadioGroup aria-label="Selection" defaultValue="last">
        <RadioGroupItem aria-label="First" value="first" />
        <RadioGroupItem aria-label="Last" value="last" />
      </RadioGroup>
    )
    const last = screen.getByRole('radio', { name: 'Last' })

    await user.click(last)
    await user.keyboard('{ArrowRight}')

    expect(screen.getByRole('radio', { name: 'First' })).toHaveFocus()
  })

  it('announces invalid and loading state', async () => {
    const { rerender } = render(
      <RadioGroup aria-label="Selection" invalid>
        <RadioGroupItem aria-label="First" value="first" />
      </RadioGroup>
    )
    const group = screen.getByRole('radiogroup')

    expect(group).toHaveAttribute('aria-invalid', 'true')
    expect(group.querySelector('[data-state-shape="invalid:icon"]')).toBeInTheDocument()
    await expectNotColorOnly(group, 'invalid')

    rerender(
      <RadioGroup aria-label="Selection" loading>
        <RadioGroupItem aria-label="First" value="first" />
      </RadioGroup>
    )
    expect(group).toHaveAttribute('aria-busy', 'true')
    expect(group.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
    await expectNotColorOnly(group, 'loading')
  })

  it('passes an axe scan across representative states', async () => {
    const { container } = render(
      <>
        <RadioGroup aria-label="Available options" defaultValue="first">
          <RadioGroupItem aria-label="First option" value="first" />
          <RadioGroupItem aria-label="Second option" value="second" />
        </RadioGroup>
        <RadioGroup aria-label="Invalid options" invalid>
          <RadioGroupItem aria-label="Invalid option" value="invalid" />
        </RadioGroup>
        <RadioGroup aria-label="Disabled options" disabled>
          <RadioGroupItem aria-label="Disabled option" value="disabled" />
        </RadioGroup>
        <RadioGroup aria-label="Loading options" loading>
          <RadioGroupItem aria-label="Loading option" value="loading" />
        </RadioGroup>
      </>
    )

    await expectNoAxeViolations(container)
  })
})
