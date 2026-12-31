import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import deWork from '@/../messages/de/work.json'
import * as assetsApi from '@/lib/api/assets'
import { assetsAPI } from '@/lib/api/assets'
import { WorkTaskAttachments } from './WorkTaskAttachments'


function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

describe('Work Task attachment duplicate precheck', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(assetsAPI, 'listAssets').mockResolvedValue({ items: [], next_cursor: null })
    vi.spyOn(assetsAPI, 'uploadDirect').mockResolvedValue({
      id: 'uploaded-copy',
      duplicate_check_status: 'checked',
      duplicate_of: null,
    } as Awaited<ReturnType<typeof assetsAPI.uploadDirect>>)
  })

  it('does not show a match choice or upload if Cancel is pressed during the check', async () => {
    const check = deferred<Awaited<ReturnType<typeof assetsApi.checkAssetDuplicates>>>()
    vi.spyOn(assetsApi, 'checkAssetDuplicates').mockReturnValue(check.promise)
    const file = new File(['audio'], 'meeting.wav', { type: 'audio/wav' })
    render(
      <NextIntlClientProvider locale="de" messages={{ work: deWork }}>
        <WorkTaskAttachments taskId="task-1" />
      </NextIntlClientProvider>
    )

    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    await screen.findByText('Mögliche Duplikate werden geprüft …')
    fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }))

    await act(async () => {
      check.resolve({
        status: 'checked',
        matches: [
          {
            asset_id: 'existing-asset',
            name: 'meeting.wav',
            uploaded_at: '2026-10-10T12:00:00.000Z',
            mime: 'audio/wav',
            size_bytes: 5,
            confidence: 'probable',
          },
        ],
        matches_count: 1,
      })
      await check.promise
    })

    await waitFor(() => expect(assetsAPI.uploadDirect).not.toHaveBeenCalled())
    expect(document.querySelector('[data-work-el="task-attachment-duplicate-choice"]')).toBeNull()
  })

  it('clears a pending duplicate choice when the attachment section moves to another Task', async () => {
    vi.spyOn(assetsApi, 'checkAssetDuplicates').mockResolvedValue({
      status: 'checked',
      matches: [
        {
          asset_id: 'existing-asset',
          name: 'meeting.wav',
          uploaded_at: '2026-10-10T12:00:00.000Z',
          mime: 'audio/wav',
          size_bytes: 5,
          confidence: 'probable',
        },
      ],
      matches_count: 1,
    })
    const file = new File(['audio'], 'meeting.wav', { type: 'audio/wav' })
    const screenView = (taskId: string) => (
      <NextIntlClientProvider locale="de" messages={{ work: deWork }}>
        <WorkTaskAttachments taskId={taskId} />
      </NextIntlClientProvider>
    )
    const { rerender } = render(screenView('task-1'))

    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    await screen.findByText('Mögliche Duplikate werden geprüft …')
    await screen.findByRole('group')
    rerender(screenView('task-2'))

    await waitFor(() =>
      expect(document.querySelector('[data-work-el="task-attachment-duplicate-choice"]')).toBeNull()
    )
    expect(assetsAPI.uploadDirect).not.toHaveBeenCalled()
  })

  it('does not ask again after “upload anyway” when the upload reports the duplicate', async () => {
    vi.spyOn(assetsApi, 'checkAssetDuplicates').mockResolvedValue({
      status: 'checked',
      matches: [
        {
          asset_id: 'existing-asset',
          name: 'meeting.wav',
          uploaded_at: '2026-10-10T12:00:00.000Z',
          mime: 'audio/wav',
          size_bytes: 5,
          confidence: 'exact',
        },
      ],
      matches_count: 1,
    })
    vi.mocked(assetsAPI.uploadDirect).mockResolvedValue({
      id: 'uploaded-copy',
      mime: 'audio/wav',
      size_bytes: 5,
      duplicate_check_status: 'checked',
      duplicate_of: { asset_id: 'existing-asset', name: 'meeting.wav', uploaded_at: '2026-10-10T12:00:00.000Z' },
    } as Awaited<ReturnType<typeof assetsAPI.uploadDirect>>)
    render(
      <NextIntlClientProvider locale="de" messages={{ work: deWork }}>
        <WorkTaskAttachments taskId="task-1" />
      </NextIntlClientProvider>
    )
    const file = new File(['audio'], 'meeting.wav', { type: 'audio/wav' })
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: deWork.taskAttachments.uploadAnyway }))

    await waitFor(() => expect(assetsAPI.listAssets).toHaveBeenCalledTimes(2))
    expect(assetsAPI.uploadDirect).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-work-el="task-attachment-duplicate-choice"]')).toBeNull()
  })
})
