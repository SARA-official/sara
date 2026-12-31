import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import { expectNoAxeViolations } from '../../../test/a11y/axe'

import { BoardTable } from '@/features/boards/BoardTable'
import type { BoardPresentationColumn, BoardPresentationRow } from '@/features/boards/boardPresentation'

const FIELD = '11111111-1111-4111-8111-111111111111'
const COLUMNS: BoardPresentationColumn[] = [
  {
    key: FIELD,
    header: 'Summary',
    field: { scope: 'object', field_id: FIELD },
    fieldType: 'text',
    writable: true,
  },
]
const ROWS: BoardPresentationRow[] = [
  {
    object_ref_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    cells: { [FIELD]: 'Their title' },
    membershipId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    cellTokens: { [FIELD]: null },
  },
]

function renderTable(conflict: boolean) {
  return render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      <BoardTable
        caption="Tasks"
        columns={COLUMNS}
        rows={ROWS}
        emptyState={{ title: 'Empty', description: 'Nothing here' }}
        editing={{
          statusOf: () => (conflict ? 'conflict' : null),
          conflictDraftOf: () => (conflict ? { input: { text: 'Mine' }, display: 'Mine' } : null),
          onCommit: vi.fn(),
          onResolveConflict: vi.fn(),
          announcement: conflict
            ? { id: 1, message: 'Summary was changed by someone else.' }
            : null,
        }}
      />
    </NextIntlClientProvider>
  )
}

describe('BoardTable inline editing accessibility', { timeout: 30_000 }, () => {
  it('has no detectable violations for an editable cell with a conflict notice', async () => {
    const { container } = renderTable(true)
    await expectNoAxeViolations(container)
  })

  it('has no detectable violations with the option editors open', async () => {
    const STAGE = '88888888-8888-4888-8888-888888888888'
    const TAGS = '99999999-9999-4999-8999-999999999999'
    const options = [
      { key: 'lead', label: 'Lead', archived: false },
      { key: 'old', label: 'Old', archived: true },
    ]
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
        <BoardTable
          caption="Tasks"
          columns={[
            {
              key: STAGE,
              header: 'Stage',
              field: { scope: 'object', field_id: STAGE },
              fieldType: 'status',
              writable: true,
              options,
            },
            {
              key: TAGS,
              header: 'Tags',
              field: { scope: 'object', field_id: TAGS },
              fieldType: 'multi_select',
              writable: true,
              options,
            },
          ]}
          rows={[
            {
              object_ref_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              cells: { [STAGE]: 'old', [TAGS]: ['old', 'lead'] },
              membershipId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              cellTokens: { [STAGE]: null, [TAGS]: null },
            },
          ]}
          emptyState={{ title: 'Empty', description: 'Nothing here' }}
          editing={{
            statusOf: () => null,
            conflictDraftOf: () => null,
            onCommit: vi.fn(),
            onResolveConflict: vi.fn(),
            announcement: null,
          }}
        />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: /Edit Stage:/ }))
    await screen.findByRole('radiogroup', { name: 'Stage' })
    await expectNoAxeViolations(container)
    fireEvent.keyDown(screen.getByRole('radiogroup', { name: 'Stage' }), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: /Edit Tags:/ }))
    await screen.findByRole('group', { name: 'Tags' })
    await expectNoAxeViolations(container)
  })

  it('has no detectable violations with the editor open', async () => {
    const { container } = renderTable(false)
    fireEvent.click(screen.getByRole('button', { name: /Edit Summary:/ }))
    await screen.findByRole('textbox', { name: 'Summary' })
    await expectNoAxeViolations(container)
  })
})
