import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTask } from '@/lib/api/tasks'
import { CompanyWorkCreateDialog } from './CompanyWorkCreateDialog'
import messages from '../../../../messages/en/crm.json'

vi.mock('@/lib/api/tasks', () => ({ createTask: vi.fn() }))

// The canonical select scrolls to the chosen option when it opens; jsdom has no scrollIntoView.
Element.prototype.scrollIntoView = () => undefined

describe('CompanyWorkCreateDialog', () => {
  beforeEach(() => vi.mocked(createTask).mockReset())

  it('creates work through the canonical task owner with the company and selected project', async () => {
    vi.mocked(createTask).mockResolvedValue({ id: 'task-1' } as never)
    const onClose = vi.fn()
    const onCreated = vi.fn()

    render(
      <NextIntlClientProvider locale="en" messages={{ crm: messages }}>
        <CompanyWorkCreateDialog
          companyId="company-1"
          companyName="nord-werft"
          projects={[{ id: 'project-1', name: 'Website relaunch' }]}
          onClose={onClose}
          onCreated={onCreated}
        />
      </NextIntlClientProvider>
    )

    fireEvent.change(screen.getByLabelText('Task'), { target: { value: '  Approve copy  ' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Project' }), { key: 'ArrowDown' })
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Website relaunch' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))

    await waitFor(() =>
      expect(createTask).toHaveBeenCalledWith({
        title: 'Approve copy',
        company_id: 'company-1',
        project_id: 'project-1',
      })
    )
    expect(onCreated).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })
})
