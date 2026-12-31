import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './Tabs'
import styles from './Tabs.module.css'

const source = 'src/design-system/primitives/Tabs/Tabs.module.css'
const tablistVariants = (['line', 'enclosed'] as const).flatMap((variant) =>
  (['xs', 'sm', 'md', 'lg'] as const).map((size) => ({ size, variant }))
)

describe('Tabs accessibility', () => {
  it.each(tablistVariants)(
    'keeps the $variant $size scrollable tablist keyboard reachable',
    ({ size, variant }) => {
      render(
        <Tabs defaultValue="first" size={size} variant={variant}>
          <TabsList aria-label={`${variant} ${size} sections`}>
            <TabsTrigger value="first">First</TabsTrigger>
            <TabsTrigger value="second">Second</TabsTrigger>
          </TabsList>
          <TabsContent value="first">First panel</TabsContent>
          <TabsContent value="second">Second panel</TabsContent>
        </Tabs>
      )

      expect(screen.getByRole('tab', { name: 'First' })).toHaveAttribute('tabindex', '0')
    }
  )

  it('does not add a separate keyboard stop before the active tab', async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">Before tabs</button>
        <Tabs defaultValue="first">
          <TabsList aria-label="Record sections">
            <TabsTrigger value="first">First</TabsTrigger>
            <TabsTrigger value="second">Second</TabsTrigger>
          </TabsList>
          <TabsContent value="first">First panel</TabsContent>
          <TabsContent value="second">Second panel</TabsContent>
        </Tabs>
        <button type="button">After tabs</button>
      </>
    )

    await user.tab()
    expect(screen.getByRole('button', { name: 'Before tabs' })).toHaveFocus()
    await user.tab()
    const tablist = screen.getByRole('tablist')
    const firstTab = screen.getByRole('tab', { name: 'First' })
    expect(firstTab).toHaveFocus()
    expect(tablist).not.toHaveFocus()

    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Second' })).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(firstTab).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Before tabs' })).toHaveFocus()
    expect(tablist).not.toHaveFocus()

    await user.tab()
    expect(firstTab).toHaveFocus()
    await user.tab()
    expect(tablist).not.toHaveFocus()
    expect(firstTab).not.toHaveFocus()
  })

  it('leaves manual activation roving focus under Radix control', async () => {
    const user = userEvent.setup()
    render(
      <Tabs activationMode="manual" defaultValue="first">
        <TabsList aria-label="Record sections">
          <TabsTrigger value="first">First</TabsTrigger>
          <TabsTrigger value="second">Second</TabsTrigger>
        </TabsList>
        <TabsContent value="first">First panel</TabsContent>
        <TabsContent value="second">Second panel</TabsContent>
      </Tabs>
    )

    await user.tab()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'First' })).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('tab', { name: 'Second' })).toHaveFocus()
    expect(screen.getByRole('tab', { name: 'Second' })).toHaveAttribute('aria-selected', 'false')
  })

  it('provides named 44px tabs with visible focus and keyboard selection', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <Tabs defaultValue="first">
        <TabsList aria-label="Record sections">
          <TabsTrigger value="first">Overview</TabsTrigger>
          <TabsTrigger value="second">Communication history and responsibilities</TabsTrigger>
        </TabsList>
        <TabsContent value="first">Overview panel</TabsContent>
        <TabsContent value="second">Communication panel</TabsContent>
      </Tabs>
    )
    const first = screen.getByRole('tab', { name: 'Overview' })
    expectAccessibleName(first)
    expectTargetSize(first, {
      min: 44,
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
    })
    expectVisibleFocus(first, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.trigger:focus-visible', appliedClass: styles.trigger },
    })
    await user.keyboard('{ArrowRight}')
    expect(
      screen.getByRole('tab', { name: 'Communication history and responsibilities' })
    ).toHaveFocus()
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Communication panel')
    await expectNoAxeViolations(container)
  })

  it('keeps disabled tabs semantically disabled', async () => {
    const { container } = render(
      <Tabs defaultValue="first">
        <TabsList aria-label="Record sections">
          <TabsTrigger value="first">Available</TabsTrigger>
          <TabsTrigger value="disabled" disabled>
            Unavailable
          </TabsTrigger>
        </TabsList>
        <TabsContent value="first">Available panel</TabsContent>
      </Tabs>
    )
    expect(screen.getByRole('tab', { name: 'Unavailable' })).toBeDisabled()
    await expectNoAxeViolations(container)
  })
})
