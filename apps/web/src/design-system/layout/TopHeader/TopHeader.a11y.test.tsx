import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { TopHeader } from './TopHeader'

describe('TopHeader accessibility', () => {
  it('keeps focus traversal aligned with visual order and has no axe violations', async () => {
    const user = userEvent.setup()
    render(
      <TopHeader
        copy={{
          toggleSidebar: 'Toggle sidebar',
          newConversation: 'New conversation',
          search: 'Search',
          clock: 'Current time',
          toggleQuiet: 'Quiet mode',
          notifications: 'Notifications',
        }}
        areaLabel="Work"
        areaHref="/tasks"
        documentTitle="Launch"
        clockText="09:42"
        meeting={{ label: 'Next meeting', onSelect: () => undefined }}
        onToggleSidebar={() => undefined}
        onNewConversation={() => undefined}
        onSearch={() => undefined}
        onToggleQuiet={() => undefined}
        notificationPanel={null}
        notificationsOpen={false}
        onNotificationsOpenChange={() => undefined}
      />
    )
    for (const name of [
      'Toggle sidebar',
      'New conversation',
      'Search, ⌘J',
      'Work',
      'Next meeting',
      'Quiet mode',
      'Notifications',
    ]) {
      await user.tab()
      expect(screen.getByRole(name === 'Work' ? 'link' : 'button', { name })).toHaveFocus()
    }
    await expectNoAxeViolations(document.body)
  }, 20_000)
})
