import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { applyBoardManifest, dryRunBoardManifest, readBoards } from '@/lib/api/boards'
import type {
  BoardManifestApplyResponse,
  BoardManifestDryRunInstallBinding,
  BoardManifestDryRunResponse,
} from '@sara/contracts'

import deBoardsMessages from '../../../messages/de/boards.json'
import enBoardsMessages from '../../../messages/en/boards.json'
import { BoardTemplateImportPreviewDialog } from './BoardTemplateImportPreviewDialog'
import { chooseOption } from './__tests__/choose-option'

vi.mock('@/lib/api/boards', () => ({
  applyBoardManifest: vi.fn(),
  BoardManifestApplyApiRequestError: class BoardManifestApplyApiRequestError extends Error {
    constructor(
      message: string,
      readonly kind: string,
      readonly status: number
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
  dryRunBoardManifest: vi.fn(),
  readBoards: vi.fn(),
}))

const applyBoardManifestMock = vi.mocked(applyBoardManifest)
const dryRunBoardManifestMock = vi.mocked(dryRunBoardManifest)
const readBoardsMock = vi.mocked(readBoards)
const boardId = '6a9a68c7-39eb-488c-bf8a-cc0a7f013482'
const manifest = {
  schema: 'board-manifest.v1',
  board: { key: 'planning', name: 'Planning' },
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

function summary() {
  return {
    board_key: 'planning',
    name: 'Planning',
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
  }
}

function readyPreview(
  mode: 'new' | 'existing',
  installBinding: BoardManifestDryRunInstallBinding
): BoardManifestDryRunResponse {
  return {
    contract: 'board-manifest-dry-run.v1',
    status: 'ready',
    target:
      mode === 'new'
        ? {
            mode: 'new',
            board_key: 'planning',
            name: 'Planning',
            primary_entity_type_key: 'task',
          }
        : {
            mode: 'existing',
            board_id: boardId,
            name: 'Existing Planning',
            primary_entity_type_id: null,
          },
    manifest: summary(),
    diagnostics: [],
    install_binding: installBinding,
  }
}

function appliedResult(
  mode: 'new' | 'existing',
  status: 'applied' | 'no_op'
): BoardManifestApplyResponse {
  return {
    contract: 'board-manifest-apply.v1',
    status,
    target:
      mode === 'new'
        ? { mode: 'new', board_id: '58bd3067-220d-4cf8-8b52-1c3f1f074ce0', name: 'Planning' }
        : { mode: 'existing', board_id: boardId, name: 'Existing Planning' },
    manifest: summary(),
    diagnostics: [],
  }
}

function renderDialog(locale: 'en' | 'de' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ boards: locale === 'en' ? enBoardsMessages : deBoardsMessages }}
    >
      <BoardTemplateImportPreviewDialog open onOpenChange={vi.fn()} />
    </NextIntlClientProvider>
  )
}

function manifestFile() {
  const file = new File([JSON.stringify(manifest)], 'planning.json', {
    type: 'application/json',
  })
  Object.defineProperty(file, 'text', { value: async () => JSON.stringify(manifest) })
  return file
}

beforeEach(() => {
  applyBoardManifestMock.mockReset()
  dryRunBoardManifestMock.mockReset()
  readBoardsMock.mockReset()
  readBoardsMock.mockResolvedValue([{ id: boardId, name: 'Existing Planning' }])
})

describe('BoardTemplateImportPreviewDialog Apply confirmation', () => {
  it('confirms both target modes with the previewed install CAS and displays the canonical result', async () => {
    const currentHash = 'c'.repeat(64)
    dryRunBoardManifestMock
      .mockResolvedValueOnce(readyPreview('new', { state: 'unbound' }))
      .mockResolvedValueOnce(readyPreview('existing', { state: 'unbound' }))
      .mockResolvedValueOnce(
        readyPreview('existing', { state: 'bound', board_id: boardId, current_hash: currentHash })
      )
      .mockResolvedValueOnce(
        readyPreview('new', { state: 'bound', board_id: boardId, current_hash: currentHash })
      )
    applyBoardManifestMock
      .mockResolvedValueOnce(appliedResult('new', 'applied'))
      .mockResolvedValueOnce(appliedResult('existing', 'applied'))
      .mockResolvedValueOnce(appliedResult('existing', 'no_op'))
      .mockResolvedValueOnce(appliedResult('new', 'no_op'))

    const user = userEvent.setup()
    renderDialog()
    const fileInput = screen.getByLabelText(enBoardsMessages.templateImportPreview.fileLabel)
    await user.upload(fileInput, manifestFile())
    await screen.findByText('Selected file: planning.json')

    const previewButton = screen.getByRole('button', {
      name: enBoardsMessages.templateImportPreview.previewButton,
    })
    await user.click(previewButton)
    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.status.ready)
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: enBoardsMessages.templateImportPreview.reviewApply })
    )
    expect(screen.getByText(/Apply this manifest to Planning/)).toBeInTheDocument()
    await user.click(
      screen.getByRole('button', {
        name: enBoardsMessages.templateImportPreview.confirmApplyButton,
      })
    )

    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.applyStatus.applied)
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: enBoardsMessages.templateImportPreview.openBoard })
    ).toHaveAttribute('href', '/boards/58bd3067-220d-4cf8-8b52-1c3f1f074ce0')
    expect(applyBoardManifestMock).toHaveBeenNthCalledWith(
      1,
      { target: { mode: 'new' }, manifest, expected_current_hash: null },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    chooseOption(screen.getByRole('combobox', { name: enBoardsMessages.templateImportPreview.targetLabel }), enBoardsMessages.templateImportPreview.targetExisting)
    chooseOption(await screen.findByRole('combobox', {
        name: enBoardsMessages.templateImportPreview.existingBoardLabel,
      }), 'Existing Planning')
    await user.click(previewButton)
    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.status.ready)
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: enBoardsMessages.templateImportPreview.reviewApply })
    )
    await user.click(
      screen.getByRole('button', {
        name: enBoardsMessages.templateImportPreview.confirmApplyButton,
      })
    )
    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.applyStatus.applied)
    ).toBeInTheDocument()
    expect(applyBoardManifestMock).toHaveBeenNthCalledWith(
      2,
      { target: { mode: 'existing', board_id: boardId }, manifest, expected_current_hash: null },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    await user.click(previewButton)
    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.status.ready)
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: enBoardsMessages.templateImportPreview.reviewApply })
    )
    await user.click(
      screen.getByRole('button', {
        name: enBoardsMessages.templateImportPreview.confirmApplyButton,
      })
    )
    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.applyStatus.no_op)
    ).toBeInTheDocument()
    expect(applyBoardManifestMock).toHaveBeenNthCalledWith(
      3,
      {
        target: { mode: 'existing', board_id: boardId },
        manifest,
        expected_current_hash: currentHash,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    chooseOption(screen.getByRole('combobox', { name: enBoardsMessages.templateImportPreview.targetLabel }), enBoardsMessages.templateImportPreview.targetNew)
    await user.click(previewButton)
    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.status.ready)
    ).toBeInTheDocument()
    expect(
      screen.getByText(enBoardsMessages.templateImportPreview.existingBindingTargetSummary)
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: enBoardsMessages.templateImportPreview.reviewApply })
    )
    await user.click(
      screen.getByRole('button', {
        name: enBoardsMessages.templateImportPreview.confirmApplyButton,
      })
    )
    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.applyStatus.no_op)
    ).toBeInTheDocument()
    expect(applyBoardManifestMock).toHaveBeenNthCalledWith(
      4,
      { target: { mode: 'new' }, manifest, expected_current_hash: currentHash },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })

  it('fails closed when a ready preview omits install-binding authority', async () => {
    const legacyResponse = {
      ...readyPreview('new', { state: 'unbound' }),
      install_binding: undefined,
    }
    dryRunBoardManifestMock.mockResolvedValueOnce(legacyResponse)

    const user = userEvent.setup()
    renderDialog()
    await user.upload(
      screen.getByLabelText(enBoardsMessages.templateImportPreview.fileLabel),
      manifestFile()
    )
    await screen.findByText('Selected file: planning.json')
    await user.click(
      screen.getByRole('button', { name: enBoardsMessages.templateImportPreview.previewButton })
    )

    expect(
      await screen.findByText(enBoardsMessages.templateImportPreview.applyBindingUnavailable)
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: enBoardsMessages.templateImportPreview.reviewApply })
    ).not.toBeInTheDocument()
    expect(applyBoardManifestMock).not.toHaveBeenCalled()
  })
})
