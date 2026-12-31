import { fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { TaskMobileDescription } from '../TaskMobileDescription'
import { renderWithTaskMessages } from './render'

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})
afterAll(() => vi.unstubAllGlobals())

describe('mobile description', () => {
  it('opens the editor from the body and exposes a labelled icon action', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    renderWithTaskMessages(
      <TaskMobileDescription value="A useful description" busy={false} onSave={onSave} />
    )

    expect(screen.getByRole('button', { name: 'Edit the description' })).toBeInTheDocument()
    await user.click(screen.getByText('A useful description'))
    expect(screen.getByRole('textbox', { name: 'Edit the description' })).toHaveValue(
      'A useful description'
    )
    await user.clear(screen.getByRole('textbox', { name: 'Edit the description' }))
    await user.type(screen.getByRole('textbox', { name: 'Edit the description' }), 'Changed')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith('Changed')
  })

  it('keeps Markdown links usable by pointer and keyboard without opening the editor', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    renderWithTaskMessages(
      <TaskMobileDescription
        value="Read the [source](https://example.test) first."
        busy={false}
        onSave={onSave}
      />
    )

    const link = screen.getByRole('link', { name: 'source' })
    await user.click(link)
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    link.focus()
    fireEvent.keyDown(link, { key: 'Enter' })
    fireEvent.click(link)
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()
  })
})
