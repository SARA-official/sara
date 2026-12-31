import { render, screen, fireEvent } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useState } from 'react'
import { describe, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import { expectNoAxeViolations } from '../../../test/a11y/axe'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'

import { boardFieldOptionCatalog } from '@/features/boards/boardFieldOptions'
import { RecordDetailPanel, type RecordDetailSubject } from '@/features/boards/RecordDetailPanel'
import { FIXTURE_BOARD_ID } from './__tests__/entity-schema-fixture'
import {
  MEMBERSHIP,
  OBJECT_REF,
  TASK_ID,
  allObjectValues,
  notLoadedValues,
  recordSchema,
} from './__tests__/record-detail-fixture'

vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => ({
    hidden: new Set<string>(),
    ready: false,
    saving: false,
    error: false,
    setVisible: vi.fn(),
  }),
}))
vi.mock('@/lib/api/board-entity-values', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-entity-values')>()
  return { ...actual, readBoardObjectValues: vi.fn(), readBoardMembershipValues: vi.fn() }
})
vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => ({
    hidden: new Set<string>(),
    ready: true,
    saving: false,
    error: false,
    setVisible: vi.fn(),
  }),
}))

function Harness() {
  const schema = recordSchema()
  const [open, setOpen] = useState<RecordDetailSubject | null>(null)
  return (
    <>
      <button
        type="button"
        onClick={() =>
          setOpen({
            objectRefId: OBJECT_REF,
            membershipId: MEMBERSHIP,
            recordId: TASK_ID,
            title: 'Ship it',
          })
        }
      >
        Open Ship it
      </button>
      <RecordDetailPanel
        boardId={FIXTURE_BOARD_ID}
        subject={open}
        onClose={() => setOpen(null)}
        schema={{ status: 'read', read: schema }}
        entityTypeKey="task"
        {...(schema.read_state === 'loaded'
          ? { optionCatalog: boardFieldOptionCatalog(schema.data) }
          : {})}
      />
    </>
  )
}

describe('RecordDetailPanel accessibility', { timeout: 30_000 }, () => {
  it('has no detectable violations with loaded and not-loaded groups', async () => {
    vi.mocked(readBoardObjectValues).mockResolvedValue(allObjectValues())
    vi.mocked(readBoardMembershipValues).mockResolvedValue(notLoadedValues('board_membership'))
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
        <Harness />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Ship it' }))
    await screen.findByText('Yes')
    await screen.findByText(notLoadedValues('board_membership').disclosure_lines[0]!)
    await expectNoAxeViolations(document.body)
  })
})
