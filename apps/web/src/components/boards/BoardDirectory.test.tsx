import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BoardListApiRequestError,
  BoardCreateApiRequestError,
  createBoard,
  dryRunBoardManifest,
  readBoardTypeChoices,
  readBoards,
} from '@/lib/api/boards'
import enBoardsMessages from '../../../messages/en/boards.json'
import deBoardsMessages from '../../../messages/de/boards.json'
import enTasksMessages from '../../../messages/en/tasks.json'
import deTasksMessages from '../../../messages/de/tasks.json'
import type { BoardManifestDryRunResponse } from '@sara/contracts'

import { BoardDirectory } from './BoardDirectory'
import { chooseOption } from './__tests__/choose-option'

const push = vi.fn()
const taskBoardPreferencesMock = vi.hoisted(() => ({
  updateLayout: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('@/features/tasks/data/use-task-board-preferences', () => ({
  useTaskBoardPreferences: () => ({
    layout: { testBoardsOpen: false },
    updateLayout: taskBoardPreferencesMock.updateLayout,
    readError: false,
  }),
}))
vi.mock('@/lib/api/boards', () => ({
  BoardListApiRequestError: class BoardListApiRequestError extends Error {},
  BoardCreateApiRequestError: class BoardCreateApiRequestError extends Error {
    constructor(
      message: string,
      readonly kind: string
    ) {
      super(message)
    }
  },
  BoardManifestDryRunApiRequestError: class BoardManifestDryRunApiRequestError extends Error {
    constructor(
      message: string,
      readonly kind: string,
      readonly status: number
    ) {
      super(message)
    }
  },
  readBoards: vi.fn(),
  readBoardTypeChoices: vi.fn(),
  createBoard: vi.fn(),
  dryRunBoardManifest: vi.fn(),
}))

vi.mock('next/link', () => ({
  useLinkStatus: () => ({ pending: false }),
  default: ({ href, children, ...props }: React.ComponentPropsWithoutRef<'a'>) => (
    <a {...props} href={href}>
      {children}
    </a>
  ),
}))

const readBoardsMock = vi.mocked(readBoards)
const readTypesMock = vi.mocked(readBoardTypeChoices)
const createBoardMock = vi.mocked(createBoard)
const dryRunBoardManifestMock = vi.mocked(dryRunBoardManifest)

function renderDirectory(locale: 'en' | 'de' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{
        boards: locale === 'en' ? enBoardsMessages : deBoardsMessages,
        tasks: locale === 'en' ? enTasksMessages : deTasksMessages,
      }}
    >
      <BoardDirectory />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  push.mockReset()
  readBoardsMock.mockReset()
  readTypesMock.mockReset()
  createBoardMock.mockReset()
  dryRunBoardManifestMock.mockReset()
  taskBoardPreferencesMock.updateLayout.mockReset()
  readBoardsMock.mockResolvedValue([])
  readTypesMock.mockResolvedValue([])
})

describe('BoardDirectory', () => {
  it('shows active Board links and only counts returned by Core', async () => {
    readBoardsMock.mockResolvedValueOnce([
      { id: 'ops/weekly', name: 'Operations', itemCount: 4 },
      { id: 'research', name: 'Research' },
      { id: 'empty', name: 'Empty', itemCount: 0 },
    ])

    renderDirectory()

    expect(await screen.findByRole('link', { name: 'Operations 4 items' })).toHaveAttribute(
      'href',
      '/boards/ops%2Fweekly'
    )
    expect(screen.getByRole('link', { name: 'Research Count unavailable' })).toHaveAttribute(
      'href',
      '/boards/research'
    )
    expect(screen.getByRole('link', { name: 'Empty 0 items' })).toHaveAttribute(
      'href',
      '/boards/empty'
    )
  })

  it('opens only canonical native Task boards in tasks and preserves generic record boards', async () => {
    readBoardsMock.mockResolvedValue([
      { id: 'native-task', name: 'Task project', isTaskBoard: true, itemCount: 2 },
      { id: 'custom-record', name: 'Custom records', isTaskBoard: false },
    ])
    renderDirectory()
    expect(await screen.findByRole('link', { name: 'Task project 2 items' })).toHaveAttribute(
      'href',
      '/tasks?board=native-task'
    )
    expect(screen.getByRole('link', { name: 'Custom records Count unavailable' })).toHaveAttribute(
      'href',
      '/boards/custom-record'
    )
  })

  it('groups canonical test Boards under a collapsed Test data section without changing native routing', async () => {
    readBoardsMock.mockResolvedValueOnce([
      { id: 'ordinary', name: 'Ordinary', isTaskBoard: false, isTest: false },
      { id: 'native-qa', name: 'QA project', isTaskBoard: true, isTest: true, itemCount: 1 },
      { id: 'generic-test', name: 'Q11 sample', isTaskBoard: false, isTest: true },
    ])
    const user = userEvent.setup()

    renderDirectory()

    expect(await screen.findByRole('link', { name: 'Ordinary Count unavailable' })).toHaveAttribute(
      'href',
      '/boards/ordinary'
    )
    expect(screen.queryByRole('link', { name: 'QA project 1 item' })).not.toBeInTheDocument()
    const testData = screen.getByRole('button', { name: 'Test data (2)' })
    expect(testData).toHaveAttribute('aria-expanded', 'false')
    await user.click(testData)
    expect(taskBoardPreferencesMock.updateLayout).toHaveBeenCalledWith({ testBoardsOpen: true })
  })

  it('offers a retry after a failed read', async () => {
    readBoardsMock.mockRejectedValueOnce(new BoardListApiRequestError('offline', 'network', 0))
    readBoardsMock.mockResolvedValueOnce([])

    renderDirectory()
    expect(await screen.findByRole('alert')).toHaveTextContent(enBoardsMessages.directory.error)

    fireEvent.click(screen.getByRole('button', { name: enBoardsMessages.directory.retry }))

    expect(await screen.findByText(enBoardsMessages.directory.empty)).toBeInTheDocument()
    expect(readBoardsMock).toHaveBeenCalledTimes(2)
  })

  it('keeps list links reachable by keyboard', async () => {
    readBoardsMock.mockResolvedValueOnce([{ id: 'planning', name: 'Planning' }])
    const user = userEvent.setup()
    renderDirectory()

    const boardLink = await screen.findByRole('link', { name: 'Planning Count unavailable' })
    await user.tab()
    expect(
      screen.getByRole('button', { name: enBoardsMessages.directory.createBoard })
    ).toHaveFocus()
    await user.tab()
    expect(
      screen.getByRole('button', { name: enBoardsMessages.directory.createCustomType })
    ).toHaveFocus()
    await user.tab()
    expect(
      screen.getByRole('button', { name: enBoardsMessages.directory.previewTemplateImport })
    ).toHaveFocus()
    await user.tab()
    expect(boardLink).toHaveFocus()
  })

  it('uses Core for new and existing targets and ignores a stale preview after target changes', async () => {
    const boardId = '6a9a68c7-39eb-488c-bf8a-cc0a7f013482'
    const manifest = {
      schema: 'board-manifest.v1',
      board: { key: 'development-pm', name: 'Development PM' },
      primary_entity_key: 'task',
      scopes: [],
      entity_types: [{ key: 'task', name: 'Task' }],
      fields: [],
      relations: [],
      views: [],
      formulas: [],
      templates: [],
      sync: { source: 'manual' },
    }
    const file = new File([JSON.stringify(manifest)], 'board.json', {
      type: 'application/json',
    })
    Object.defineProperty(file, 'text', { value: async () => JSON.stringify(manifest) })

    let resolveNewTarget!: (value: BoardManifestDryRunResponse) => void
    const newTargetResponse = new Promise<BoardManifestDryRunResponse>((resolve) => {
      resolveNewTarget = resolve
    })
    const existingTargetResponse: BoardManifestDryRunResponse = {
      contract: 'board-manifest-dry-run.v1',
      status: 'blocked',
      target: {
        mode: 'existing',
        board_id: boardId,
        name: 'Existing Planning Board',
        primary_entity_type_id: null,
      },
      manifest: {
        board_key: 'development-pm',
        name: 'Development PM',
        primary_entity_type_key: 'task',
        manifest_hash: 'a'.repeat(64),
        source: 'manual',
        revision: null,
        counts: {
          entity_types: 1,
          fields: 0,
          views: 0,
          relations: 0,
          formulas: 0,
          templates: 0,
          seed_records: 0,
        },
      },
      diagnostics: [
        {
          kind: 'change',
          code: 'existing_board_name_preserved',
          path: ['board', 'name'],
          message: 'The existing Board name will be preserved.',
        },
        {
          kind: 'conflict',
          code: 'field_conflict',
          path: ['fields', 0],
          message: 'A field conflicts with the selected Board.',
        },
      ],
    }
    dryRunBoardManifestMock
      .mockReturnValueOnce(newTargetResponse)
      .mockResolvedValueOnce(existingTargetResponse)
    readBoardsMock.mockResolvedValue([{ id: boardId, name: 'Existing Planning Board' }])

    const user = userEvent.setup()
    renderDirectory()
    await screen.findByRole('link', { name: /Existing Planning Board/ })
    await user.click(
      screen.getByRole('button', { name: enBoardsMessages.directory.previewTemplateImport })
    )

    fireEvent.change(screen.getByLabelText(enBoardsMessages.templateImportPreview.fileLabel), {
      target: { files: [file] },
    })
    const previewButton = screen.getByRole('button', {
      name: enBoardsMessages.templateImportPreview.previewButton,
    })
    await user.click(previewButton)
    expect(dryRunBoardManifestMock).toHaveBeenNthCalledWith(
      1,
      { target: { mode: 'new' }, manifest },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    const targetMode = screen.getByRole('combobox', {
      name: enBoardsMessages.templateImportPreview.targetLabel,
    })
    chooseOption(targetMode, enBoardsMessages.templateImportPreview.targetExisting)
    const existingBoardSelect = await screen.findByRole('combobox', {
      name: enBoardsMessages.templateImportPreview.existingBoardLabel,
    })
    await waitFor(() => expect(existingBoardSelect).toBeEnabled())
    chooseOption(existingBoardSelect, 'Existing Planning Board')
    await user.click(previewButton)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      enBoardsMessages.templateImportPreview.status.blocked
    )
    expect(screen.getByText('The existing Board name will be preserved.')).toBeInTheDocument()
    expect(screen.getByText('A field conflicts with the selected Board.')).toBeInTheDocument()
    expect(dryRunBoardManifestMock).toHaveBeenNthCalledWith(
      2,
      { target: { mode: 'existing', board_id: boardId }, manifest },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    await act(async () => {
      resolveNewTarget({
        contract: 'board-manifest-dry-run.v1',
        status: 'ready',
        target: {
          mode: 'new',
          board_key: 'development-pm',
          name: 'Development PM',
          primary_entity_type_key: 'task',
        },
        manifest: null,
        diagnostics: [],
      })
      await newTargetResponse
    })
    expect(
      screen.getByText(enBoardsMessages.templateImportPreview.status.blocked)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(enBoardsMessages.templateImportPreview.status.ready)
    ).not.toBeInTheDocument()
    expect(createBoardMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /apply/i })).not.toBeInTheDocument()
  })

  it('opens the canonical Board returned by create without another Directory read', async () => {
    readBoardsMock.mockResolvedValueOnce([])
    createBoardMock.mockResolvedValueOnce({ id: 'new-board', name: 'Planning' })
    const user = userEvent.setup()
    renderDirectory()
    await screen.findByText(enBoardsMessages.directory.empty)

    await user.click(screen.getByRole('button', { name: enBoardsMessages.directory.createBoard }))
    await user.type(screen.getByRole('textbox', { name: 'Board name' }), 'Planning')
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Create Board' })
    )

    expect(createBoardMock).toHaveBeenCalledWith({ name: 'Planning', description: '' })
    expect(push).toHaveBeenCalledWith('/boards/new-board')
    expect(readBoardsMock).toHaveBeenCalledTimes(1)
  })

  it('opens a created Board even when the Directory list failed', async () => {
    readBoardsMock
      .mockRejectedValueOnce(new BoardListApiRequestError('offline', 'network', 0))
      .mockRejectedValueOnce(new BoardListApiRequestError('still offline', 'network', 0))
      .mockResolvedValueOnce([{ id: 'older-board', name: 'Older Board' }])
    createBoardMock.mockResolvedValueOnce({ id: 'new-board', name: 'Planning' })
    const user = userEvent.setup()
    renderDirectory()
    await screen.findByText(enBoardsMessages.directory.error)

    await user.click(screen.getByRole('button', { name: enBoardsMessages.directory.createBoard }))
    await user.type(screen.getByRole('textbox', { name: 'Board name' }), 'Planning')
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Create Board' })
    )

    expect(push).toHaveBeenCalledWith('/boards/new-board')
    expect(readBoardsMock).toHaveBeenCalledTimes(1)
  })

  it('binds a selected custom type and keeps validation errors in the dialog', async () => {
    readBoardsMock.mockResolvedValueOnce([])
    readTypesMock.mockResolvedValueOnce([
      { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', name: 'Invoices' },
    ])
    createBoardMock
      .mockRejectedValueOnce(new BoardCreateApiRequestError('bad', 'invalid', 400))
      .mockResolvedValueOnce({ id: 'invoice-board', name: 'Invoices' })
    const user = userEvent.setup()
    renderDirectory()
    await screen.findByText(enBoardsMessages.directory.empty)

    await user.click(screen.getByRole('button', { name: enBoardsMessages.directory.createBoard }))
    await user.type(screen.getByRole('textbox', { name: 'Board name' }), 'Invoices')
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Primary record type' }),
      'ffffffff-ffff-4fff-8fff-ffffffffffff'
    )
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Create Board' })
    )
    expect(await screen.findByText(enBoardsMessages.create.errors.invalid)).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Create Board' })
    )

    expect(createBoardMock).toHaveBeenCalledWith({
      name: 'Invoices',
      description: '',
      primaryEntityTypeId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    })
    expect(push).toHaveBeenCalledWith('/boards/invoice-board')
  })

  it('renders the directory copy in German', async () => {
    readBoardsMock.mockResolvedValueOnce([{ id: 'planung', name: 'Planung', itemCount: 1 }])

    renderDirectory('de')

    expect(await screen.findByRole('link', { name: 'Planung 1 Eintrag' })).toHaveAttribute(
      'href',
      '/boards/planung'
    )
    expect(
      screen.getByRole('list', { name: deBoardsMessages.directory.activeBoards })
    ).toBeInTheDocument()
  })
})
