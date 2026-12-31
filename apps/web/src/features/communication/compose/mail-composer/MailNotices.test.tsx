import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import { MailNotices, type MailNotice } from './MailNotices'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

it('prioritizes reload, keeps every explanation and restores the draft action after a conflict', async () => {
  const user = userEvent.setup()
  const reload = vi.fn()
  const undo = vi.fn()
  const draft: MailNotice = {
    key: 'saraVersion', tone: 'info', icon: 'status.prepared', text: 'Draft by SARA, version 2',
    summary: 'SARA v2', action: { label: 'Undo', disabled: false, run: undo },
  }
  const notices: MailNotice[] = [
    { ...draft, action: { label: 'Undo', disabled: true, run: undo } },
    { key: 'sample', tone: 'warning', icon: 'entity.contact', text: 'No prior correspondence found', summary: 'Sample' },
    { key: 'conflict', tone: 'danger', icon: 'status.danger', text: 'Changed elsewhere', summary: 'Conflict',
      action: { label: 'Reload', disabled: false, run: reload } },
    { key: 'sendReason', tone: 'info', icon: 'entity.attachment', text: 'Attachment processing', summary: 'Attachment' },
  ]
  const { rerender } = render(<MailNotices notices={notices} />)
  const trigger = screen.getByRole('button', { name: /mail.status.show/ })
  expect(trigger).toHaveTextContent('Conflict')
  expect(within(trigger).getAllByRole('img')).toHaveLength(4)
  await user.click(trigger)
  const panel = within(await screen.findByRole('dialog'))
  for (const notice of notices) expect(panel.getByText(notice.text)).toBeVisible()
  expect(panel.getByRole('button', { name: 'Undo' })).toBeDisabled()
  await user.click(panel.getByRole('button', { name: 'Reload' }))
  expect(reload).toHaveBeenCalledOnce()
  rerender(<MailNotices notices={[draft]} />)
  await user.click(screen.getByRole('button', { name: 'Undo' }))
  expect(undo).toHaveBeenCalledOnce()
})
