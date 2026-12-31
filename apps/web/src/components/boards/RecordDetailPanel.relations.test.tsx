import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import relationMessages from '../../../messages/en/board-relations.json'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import {
  BoardRecordApiRequestError,
  readBoardRecord,
  searchBoardRelationTargets,
  setBoardRelationTargets,
} from '@/lib/api/board-records'

import { RecordDetailPanel, type RecordDetailSubject } from '@/features/boards/RecordDetailPanel'
import {
  entityField,
  entityType,
  FIXTURE_BOARD_ID,
  loadedSchema,
  NOTE_TYPE_ID,
} from './__tests__/entity-schema-fixture'
import { MEMBERSHIP, OBJECT_REF, TASK_ID, valuesRead } from './__tests__/record-detail-fixture'

vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => ({
    hidden: new Set<string>(),
    ready: false,
    saving: false,
    error: false,
    setVisible: vi.fn(),
  }),
}))
vi.mock('@/lib/api/board-entity-values', () => ({
  readBoardObjectValues: vi.fn(),
  readBoardMembershipValues: vi.fn(),
}))
vi.mock('@/lib/api/board-records', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-records')>()
  return {
    ...actual,
    readBoardRecord: vi.fn(),
    searchBoardRelationTargets: vi.fn(),
    setBoardRelationTargets: vi.fn(),
  }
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

const FIELD = '12121212-1212-4212-8212-121212121212'
const OLD_REF = '13131313-1313-4313-8313-131313131313'
const NEW_REF = '14141414-1414-4414-8414-141414141414'
const COMPANY = '15151515-1515-4515-8515-151515151515'
const SUBJECT: RecordDetailSubject = {
  objectRefId: OBJECT_REF,
  membershipId: MEMBERSHIP,
  recordId: TASK_ID,
  title: 'Opportunity',
}
const schema = loadedSchema([
  {
    type: entityType({
      id: NOTE_TYPE_ID,
      key: 'opportunity',
      entity_kind: 'custom',
      backing_type: 'generic_record',
      backing_object_type: null,
      backing_table: null,
    }),
    fields: [
      entityField(FIELD, 'Account', 'relation', {
        entity_type_id: NOTE_TYPE_ID,
        writable: true,
        config_json: { cardinality: 'single', target_entity_type_keys: ['company'] },
      }),
    ],
  },
])

function detail(targetRefIds: readonly string[]) {
  return {
    record: {
      id: TASK_ID,
      entity_type_id: NOTE_TYPE_ID,
      title: 'Opportunity',
      canonical_key: null,
      created_by_type: 'user' as const,
      created_by_id: null,
      record_version: '1',
      archived_at: null,
    },
    board_id: FIXTURE_BOARD_ID,
    board_membership_id: MEMBERSHIP,
    object_ref_present: true as const,
    object_ref_id: OBJECT_REF,
    storage_present: true as const,
    mode: 'schema' as const,
    relation_targets: [
      {
        field_id: FIELD,
        targets: targetRefIds.map((object_ref_id) => ({
          object_ref_id,
          object_type: 'company' as const,
          object_id: COMPANY,
          label: object_ref_id === OLD_REF ? 'Old Account' : 'Acme GmbH',
        })),
      },
    ],
  }
}

function Harness({ initial = [] }: { readonly initial?: readonly string[] }) {
  const [relationTargets, setRelationTargets] = useState(detail(initial).relation_targets)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <RecordDetailPanel
        boardId={FIXTURE_BOARD_ID}
        subject={open ? SUBJECT : null}
        onClose={() => setOpen(false)}
        schema={{ status: 'read', read: schema }}
        entityTypeKey="opportunity"
        relationTargets={relationTargets}
      />
      <button type="button" onClick={() => setRelationTargets(detail([OLD_REF]).relation_targets)}>
        External refresh
      </button>
    </>
  )
}

function renderPanel(initial: readonly string[] = []) {
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{ boards: boardsMessages, boardRelations: relationMessages }}
    >
      <Harness initial={initial} />
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole('button', { name: 'Open' }))
}

beforeEach(() => {
  vi.mocked(readBoardObjectValues).mockReset().mockResolvedValue(valuesRead('object', []))
  vi.mocked(readBoardMembershipValues)
    .mockReset()
    .mockResolvedValue(valuesRead('board_membership', []))
  vi.mocked(readBoardRecord).mockReset()
  vi.mocked(searchBoardRelationTargets)
    .mockReset()
    .mockResolvedValue([
      {
        object_ref_id: NEW_REF,
        entity_type_key: 'company',
        object_type: 'company',
        object_id: COMPANY,
        label: 'Acme GmbH',
      },
    ])
  vi.mocked(setBoardRelationTargets)
    .mockReset()
    .mockResolvedValue(detail([NEW_REF]))
})

describe('RecordDetailPanel relation editor', () => {
  it('searches the field target type and replaces a single relation with an atomic CAS write', async () => {
    renderPanel([OLD_REF])
    fireEvent.change(await screen.findByLabelText('Search targets for Account'), {
      target: { value: 'Acme' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Acme GmbH' }))
    await waitFor(() =>
      expect(setBoardRelationTargets).toHaveBeenCalledWith(
        FIXTURE_BOARD_ID,
        TASK_ID,
        FIELD,
        {
          target_object_ref_ids: [NEW_REF],
          expected_target_object_ref_ids: [OLD_REF],
        },
        expect.objectContaining({ idempotencyKey: expect.any(String) })
      )
    )
  })

  it('shows a stale-write refusal and rereads the latest canonical relation detail', async () => {
    vi.mocked(setBoardRelationTargets).mockRejectedValueOnce(
      new BoardRecordApiRequestError('Stale relation', 'conflict', 409, 'BOARD_RELATION_CONFLICT')
    )
    vi.mocked(readBoardRecord).mockResolvedValueOnce(detail([OLD_REF]))
    renderPanel([])
    fireEvent.change(await screen.findByLabelText('Search targets for Account'), {
      target: { value: 'Acme' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Acme GmbH' }))
    expect(
      await screen.findByText('This relation changed elsewhere. The latest links were reloaded.')
    ).toBeInTheDocument()
    expect(readBoardRecord).toHaveBeenCalledWith(FIXTURE_BOARD_ID, TASK_ID)
  })

  it('shows an explicit refusal when a selected target is missing or inaccessible', async () => {
    vi.mocked(setBoardRelationTargets).mockRejectedValueOnce(
      new BoardRecordApiRequestError(
        'Relation target is not addressable in this tenant',
        'not_found',
        404,
        'BOARD_VALUE_RULE_VIOLATION'
      )
    )
    renderPanel([])
    fireEvent.change(await screen.findByLabelText('Search targets for Account'), {
      target: { value: 'Acme' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Acme GmbH' }))
    expect(
      await screen.findByText('That record is missing or you no longer have access to it.')
    ).toBeInTheDocument()
  })
})
