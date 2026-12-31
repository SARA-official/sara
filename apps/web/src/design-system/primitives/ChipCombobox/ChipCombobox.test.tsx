import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { ChipCombobox, type ChipComboboxChip, type ChipComboboxOption } from './ChipCombobox'

const options: ChipComboboxOption[] = [
  { value: 'a@x.de', label: 'Anna Alt', description: 'a@x.de', meta: 'Alt GmbH' },
  { value: 'b@x.de', label: 'Bernd Bau', description: 'b@x.de' },
]

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { disconnect() {} observe() {} unobserve() {} })
})

function Harness({ minChars = 1, initial = [] as ChipComboboxChip[], items = options }) {
  const [chips, setChips] = React.useState(initial)
  const [text, setText] = React.useState('')
  return (
    <ChipCombobox
      label="To"
      chips={chips}
      options={items}
      inputValue={text}
      onInputValueChange={setText}
      minChars={minChars}
      emptyMessage="No match"
      removeLabel={(chip) => `Remove ${chip.label}`}
      parseText={(value) => (/^\S+@\S+\.\S+$/.test(value) ? value : null)}
      onAdd={(value, option) => setChips((c) => [...c, { value, label: option?.label ?? value }])}
      onRemove={(value) => setChips((c) => c.filter((chip) => chip.value !== value))}
    />
  )
}

describe('ChipCombobox', () => {
  it('opens from the first character and adds with arrows and Enter', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.type(screen.getByRole('combobox', { name: 'To' }), 'a')
    expect(await screen.findAllByRole('option')).toHaveLength(2)
    await user.keyboard('{ArrowDown}{Enter}')
    expect(screen.getByText('Bernd Bau')).toBeInTheDocument()
  })

  it('stays closed under minChars', async () => {
    const user = userEvent.setup()
    render(<Harness minChars={2} />)
    await user.type(screen.getByRole('combobox', { name: 'To' }), 'a')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('adds a typed valid address on comma and on blur, and removes with Backspace', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'To' })
    await user.type(input, 'x@y.de,')
    expect(screen.getByText('x@y.de')).toBeInTheDocument()
    await user.type(input, 'z@y.de')
    fireEvent.blur(input)
    expect(screen.getByText('z@y.de')).toBeInTheDocument()
    await user.click(input)
    await user.keyboard('{Backspace}')
    expect(screen.queryByText('z@y.de')).toBeNull()
  })

  it('removes a chip with its button', async () => {
    const user = userEvent.setup()
    render(<Harness initial={[{ value: 'a@x.de', label: 'Anna Alt' }]} />)
    await user.click(screen.getByRole('button', { name: 'Remove Anna Alt' }))
    expect(screen.queryByText('Anna Alt')).toBeNull()
  })

  it('brings removed chips back with Ctrl+Z, newest first, only while the input is empty', async () => {
    const user = userEvent.setup()
    render(
      <Harness
        initial={[
          { value: 'a@x.de', label: 'Anna Alt' },
          { value: 'b@x.de', label: 'Bernd Bau' },
        ]}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Remove Anna Alt' }))
    await user.click(screen.getByRole('button', { name: 'Remove Bernd Bau' }))
    expect(screen.queryByText('Anna Alt')).toBeNull()
    await user.keyboard('{Control>}z{/Control}')
    expect(screen.getByText('Bernd Bau')).toBeInTheDocument()
    expect(screen.queryByText('Anna Alt')).toBeNull()
    await user.keyboard('{Control>}z{/Control}')
    expect(screen.getByText('Anna Alt')).toBeInTheDocument()
  })

  it('closes the list on Escape without leaving the key to outer layers, and reopens on typing', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'To' })
    await user.type(input, 'a')
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    const outer = vi.fn()
    document.addEventListener('keydown', (event) => event.defaultPrevented || outer())
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(outer).not.toHaveBeenCalled()
    await user.type(input, 'n')
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
  })

  it('Enter adds the typed address when the highlighted suggestion is a different one', async () => {
    const user = userEvent.setup()
    render(<Harness items={[{ value: 'test1072@x.de', label: 'Test 1072', description: 'test1072@x.de' }]} />)
    await user.type(screen.getByRole('combobox', { name: 'To' }), 'test102@x.de')
    await user.keyboard('{Enter}')
    expect(screen.getByText('test102@x.de')).toBeInTheDocument()
    expect(screen.queryByText('Test 1072')).toBeNull()
  })

  it('Enter picks the highlighted suggestion after an arrow key, or when it equals the typed address', async () => {
    const user = userEvent.setup()
    const items = [
      { value: 'test1072@x.de', label: 'Test 1072', description: 'test1072@x.de' },
      { value: 'test102@x.de', label: 'Test 102', description: 'test102@x.de' },
    ]
    const { unmount } = render(<Harness items={items} />)
    await user.type(screen.getByRole('combobox', { name: 'To' }), 'test102@x.de')
    await user.keyboard('{Enter}')
    expect(screen.getByText('Test 1072')).toBeInTheDocument()
    unmount()
    render(<Harness items={items} />)
    await user.type(screen.getByRole('combobox', { name: 'To' }), 'TEST102@x.de')
    await user.keyboard('{ArrowDown}{Enter}')
    expect(screen.getByText('Test 102')).toBeInTheDocument()
  })
})
