import { render, screen, waitFor, within } from '@testing-library/react'

import { expectNoAxeViolations } from '../../../test/a11y/axe'
import { expectAccessibleName } from '../../../test/a11y/helpers'
import { A11yIntlProvider } from '../../../test/a11y/intl'
import { getLayoutPreviewCopy, LAYOUT_PREVIEW_NAMES } from './layout-preview-copy'
import { getNavigationPreviewCopy, NAVIGATION_PREVIEW_NAMES } from './navigation-preview-copy'
import DesignSystemPage from './page'

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: ResizeObserverMock,
})

describe('/design-system accessibility', () => {
  it('has named mode controls and no automated WCAG 2.2 AA violations in its deterministic initial state', async () => {
    const { container } = render(<DesignSystemPage />, { wrapper: A11yIntlProvider })

    await waitFor(() => {
      expect(screen.queryAllByText('Loading synthetic contacts')).toHaveLength(0)
    })

    const controls = screen.getByRole('complementary', { name: 'Preview modes' })
    const groups = within(controls).getAllByRole('group')
    expect(groups).toHaveLength(10)

    for (const group of groups) {
      expectAccessibleName(group)
      for (const option of within(group).getAllByRole('radio')) {
        expectAccessibleName(option)
      }
    }

    const layoutSections = Array.from(
      container.querySelectorAll<HTMLElement>('[data-layout-section]')
    )
    expect(layoutSections).toHaveLength(5)
    expect(layoutSections.map((section) => section.dataset.layoutSection)).toEqual(
      LAYOUT_PREVIEW_NAMES
    )
    for (const section of layoutSections) {
      expect(within(section).getByRole('heading', { level: 3 })).toBeVisible()
      const labelledRegions = within(section).queryAllByRole('region')
      for (const region of labelledRegions) expectAccessibleName(region)
    }
    const appFrameSection = layoutSections[0]
    expectAccessibleName(within(appFrameSection).getByRole('complementary'))
    expectAccessibleName(within(appFrameSection).getByRole('main'))
    const splitTrigger = screen.getByRole('button', {
      name: getLayoutPreviewCopy('en', false).split.openSecondaryLabel,
    })
    expectAccessibleName(splitTrigger)
    expect(splitTrigger).toHaveAttribute('data-layout-action', 'open-split-secondary')
    expect(screen.queryByRole('dialog')).toBeNull()

    const navigationCopy = getNavigationPreviewCopy('en', false)
    const navigationSections = Array.from(
      container.querySelectorAll<HTMLElement>('[data-navigation-section]')
    )
    expect(navigationSections).toHaveLength(4)
    expect(navigationSections.map((section) => section.dataset.navigationSection)).toEqual(
      NAVIGATION_PREVIEW_NAMES
    )
    for (const section of navigationSections) {
      expect(within(section).getByRole('heading', { level: 3 })).toBeVisible()
    }
    const globalNavigationSection = navigationSections[0]
    const primaryNavigation = within(globalNavigationSection).getByRole('navigation', {
      name: navigationCopy.globalNavigation.copy.navigationLabel,
    })
    const areaLinks = within(primaryNavigation).getAllByRole('link').slice(0, 5)
    expect(areaLinks.map((link) => link.getAttribute('data-area'))).toEqual([
      'ask',
      'today',
      'work',
      'relations',
      'knowledge',
    ])
    for (const link of areaLinks) expectAccessibleName(link)
    expect(within(primaryNavigation).getByRole('link', { name: 'Work' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(
      within(primaryNavigation).getByRole('link', { name: 'Work' }).querySelector('[aria-hidden]')
    ).not.toBeNull()
    expect(
      within(navigationSections[1]).getByRole('img', {
        name: navigationCopy.topHeader.portraitLabel,
      })
    ).toBeVisible()
    const drawerExampleTrigger = within(navigationSections[3]).getByRole('button', {
      name: navigationCopy.drawerExample.openLabel,
    })
    expectAccessibleName(drawerExampleTrigger)
    expect(drawerExampleTrigger).toHaveAttribute('data-navigation-action', 'open-mobile-drawer')
    expect(screen.queryByRole('dialog', { name: navigationCopy.drawerExample.title })).toBeNull()

    const results = await expectNoAxeViolations(container)
    expect(results.violations).toHaveLength(0)
  }, 420_000)
})
