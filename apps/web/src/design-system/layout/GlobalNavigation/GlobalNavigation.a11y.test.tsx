import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { GlobalNavigation } from './GlobalNavigation'

describe('GlobalNavigation accessibility', () => {
  it('supports ordered keyboard traversal and has no axe violations', async () => {
    const user = userEvent.setup()
    render(
      <GlobalNavigation
        copy={{
          navigationLabel: 'Primary navigation',
          areas: {
            ask: 'Ask',
            today: 'Today',
            work: 'Work',
            relations: 'Relations',
            knowledge: 'Knowledge',
          },
          sections: { recents: 'Recents', boards: 'Boards' },
          switchWorkspace: 'Switch workspace',
          noWorkspace: 'No workspace selected',
          moreContext: 'More context',
          collapseContext: 'Collapse context',
          expandContext: 'Expand context',
          more: 'More',
          less: 'Less',
          collapseMore: 'Collapse more navigation',
          expandMore: 'Expand more navigation',
          context: {
            searchLabel: 'Search conversations',
            searchPlaceholder: 'Search conversations',
            noMatch: 'No conversation matches this search.',
            empty: {
              recents: 'No conversations yet.',
              archived: 'No archived conversations.',
              deleted: 'A deleted conversation is removed for good once its undo window closes.',
            },
            scopeLabel: 'Change scope',
            scopes: { recents: 'Recents', archived: 'Archived', deleted: 'Deleted' },
            rowActions: 'Conversation actions',
            rename: 'Rename',
            renameLabel: 'Conversation title',
            renameSubmit: 'Save title',
            renameCancel: 'Cancel rename',
            archive: 'Archive',
            restore: 'Move out of archive',
            delete: 'Delete',
            undo: 'Undo',
            archivedNotice: 'Archived',
            deletedNotice: 'Deleted',
          },
        }}
        activeModule="home"
        workspace={{ name: 'Northwind', onSwitch: () => undefined }}
        contextScope="recents"
        contextItems={[{ id: 'alpha', href: '#alpha', title: 'Alpha' }]}
        contextPending={[{ id: 'beta', title: 'Beta', action: 'deleted' }]}
        contextSearch={{ value: '', onValueChange: () => undefined }}
        contextRowActions={{
          onRename: () => undefined,
          onArchive: () => undefined,
          onRestore: () => undefined,
          onDelete: () => undefined,
        }}
        onContextScopeChange={() => undefined}
        onContextUndo={() => undefined}
      />
    )
    await user.tab()
    expect(screen.getByRole('button', { name: 'Switch workspace: Northwind' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('link', { name: 'Ask' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('link', { name: 'Today' })).toHaveFocus()
    await expectNoAxeViolations(document.body)
  }, 20_000)
})
