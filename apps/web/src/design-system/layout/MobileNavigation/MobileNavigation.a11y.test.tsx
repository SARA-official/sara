import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { MobileBar, MobileNavigation } from './MobileNavigation'

describe('MobileNavigation accessibility', () => {
  it('supports ordered tab traversal and has no axe violations', async () => {
    const user = userEvent.setup()
    render(
      <>
        <MobileBar
          copy={{ barLabel: 'Current area' }}
          title="Today"
          actions={[<button key="alerts">Alerts</button>]}
        />
        <MobileNavigation
          activeModule="home"
          copy={{
            tabListLabel: 'Primary navigation',
            areas: { today: 'Today', work: 'Work', relations: 'Relations', ask: 'Ask' },
          }}
          menu={{ label: 'Menu', expanded: false, onSelect: () => undefined }}
        />
      </>
    )
    // The menu is the last stop in the bar, after the four areas — a keyboard reader reaches it by
    // continuing through the row, not by learning a separate control in the top bar.
    const buttons = new Set(['Alerts', 'Menu'])
    for (const name of ['Alerts', 'Today', 'Work', 'Relations', 'Ask', 'Menu']) {
      await user.tab()
      expect(screen.getByRole(buttons.has(name) ? 'button' : 'link', { name })).toHaveFocus()
    }
    await expectNoAxeViolations(document.body)
  }, 20_000)
})
