import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { Field } from '../Field'
import { Combobox, type ComboboxOption } from './Combobox'

const options: ComboboxOption[] = [
  { value: 'alpha', label: 'Alpha GmbH', description: 'Berlin' },
  { value: 'beta', label: 'Beta AG', description: 'Hamburg' },
]

const staticCopy = {
  emptyMessage: 'No matching companies',
  label: 'Company',
  placeholder: 'Choose a company',
  searchLabel: 'Search companies',
  searchPlaceholder: 'Search companies',
} as const

const asyncCopy = {
  ...staticCopy,
  errorMessage: 'Companies could not be loaded',
  loadingMessage: 'Loading companies',
  retryLabel: 'Retry loading',
} as const

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

describe('Combobox', () => {
  it('renders one heading for grouped choices while keeping flat choices and qualified values intact', async () => {
    const onValueChange = vi.fn()
    const user = userEvent.setup()
    render(
      <Combobox
        {...staticCopy}
        options={[
          { value: 'existing-first', label: 'Existing first' },
          {
            value: 'tokenplan/qwen3.8-max',
            label: 'Qwen 3.8 Max',
            groupLabel: 'Included in the Token Plan',
          },
          {
            value: 'tokenplan/qwen3.8-flash',
            label: 'Qwen 3.8 Flash',
            groupLabel: 'Included in the Token Plan',
          },
          { value: 'existing-last', label: 'Existing last' },
        ]}
        value={null}
        onValueChange={onValueChange}
      />
    )

    await user.click(screen.getByRole('combobox', { name: 'Company' }))
    expect(await screen.findByText('Included in the Token Plan')).toBeVisible()
    expect(screen.getAllByText('Included in the Token Plan')).toHaveLength(1)
    expect(
      screen.getAllByRole('option').map((option) => option.getAttribute('data-option-value'))
    ).toEqual([
      'existing-first',
      'tokenplan/qwen3.8-max',
      'tokenplan/qwen3.8-flash',
      'existing-last',
    ])

    await user.click(screen.getByText('Qwen 3.8 Max'))
    expect(onValueChange).toHaveBeenCalledWith('tokenplan/qwen3.8-max')
  })

  it('forwards the trigger ref, merges class names, and selects one option by keyboard', async () => {
    const onValueChange = vi.fn()
    const ref = createRef<HTMLButtonElement>()
    const user = userEvent.setup()
    render(
      <>
        <p id="company-help">Choose from the known companies.</p>
        <p id="company-error">Choose a valid company.</p>
        <Combobox
          {...staticCopy}
          ref={ref}
          className="consumer-combobox"
          data-testid="company-combobox"
          aria-describedby="company-help"
          aria-errormessage="company-error"
          options={options}
          value={null}
          onValueChange={onValueChange}
        />
      </>
    )

    const trigger = screen.getByRole('combobox', { name: 'Company' })
    expect(ref.current).toBe(trigger)
    expect(screen.getByTestId('company-combobox')).toBe(trigger)
    expect(trigger).toHaveClass('consumer-combobox')
    expect(trigger).toHaveAttribute('aria-describedby', 'company-help')
    expect(trigger).toHaveAttribute('aria-errormessage', 'company-error')
    trigger.focus()
    await user.keyboard('{Enter}')
    const input = await screen.findByRole('combobox', { name: 'Search companies' })
    expect(input).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
    await user.keyboard('{ArrowDown}')
    const activeOptionId = input.getAttribute('aria-activedescendant')
    expect(activeOptionId).toBeTruthy()
    expect(document.getElementById(activeOptionId!)).toHaveAttribute('role', 'option')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onValueChange).toHaveBeenCalledWith('beta'))
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  })

  it('uses option values as unique identities when labels are duplicated', async () => {
    const onValueChange = vi.fn()
    const user = userEvent.setup()
    render(
      <Combobox
        {...staticCopy}
        options={[
          { value: 'berlin', label: 'Operations' },
          { value: 'hamburg', label: 'Operations' },
        ]}
        value={null}
        onValueChange={onValueChange}
      />
    )

    const trigger = screen.getByRole('combobox', { name: 'Company' })
    trigger.focus()
    await user.keyboard('{Enter}')
    const input = await screen.findByRole('combobox', { name: 'Search companies' })
    expect(input).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    const activeOptionId = input.getAttribute('aria-activedescendant')
    expect(activeOptionId).toBeTruthy()
    expect(document.getElementById(activeOptionId!)).toHaveAttribute('data-option-value', 'hamburg')
    await user.keyboard('{Enter}')

    expect(onValueChange).toHaveBeenCalledWith('hamburg')
  })

  it('supports controlled multiple selection without closing', async () => {
    const onValueChange = vi.fn()
    render(
      <Combobox
        {...staticCopy}
        multiple
        options={options}
        value={['alpha']}
        onValueChange={onValueChange}
      />
    )

    const trigger = screen.getByRole('combobox', { name: 'Company' })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByText('Beta AG'))
    expect(onValueChange).toHaveBeenCalledWith(['alpha', 'beta'])
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
  })

  it('renders a custom icon trigger, hides search on request and offsets the list', async () => {
    render(
      <Combobox
        {...staticCopy}
        multiple
        showSearch={false}
        sideOffset={8}
        trigger={<button type="button" aria-label="Mailboxes" />}
        options={options}
        value={[]}
        onValueChange={() => undefined}
      />
    )

    const trigger = screen.getByRole('combobox', { name: 'Mailboxes' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox')
    fireEvent.click(trigger)
    expect(await screen.findByText('Beta AG')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Search companies' })).not.toBeInTheDocument()
  })

  it('opens filtered by the typed character and continues the word', async () => {
    const onValueChange = vi.fn()
    const onOuterKeyDown = vi.fn()
    const user = userEvent.setup()
    render(
      <div onKeyDown={onOuterKeyDown}>
        <Combobox {...staticCopy} options={options} value={null} onValueChange={onValueChange} />
      </div>
    )

    const trigger = screen.getByRole('combobox', { name: 'Company' })
    trigger.focus()
    await user.keyboard('b')
    const input = await screen.findByRole('combobox', { name: 'Search companies' })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('b')
    expect(onOuterKeyDown).not.toHaveBeenCalled()
    await user.keyboard('eta')
    expect(input).toHaveValue('beta')
    expect(screen.queryByRole('option', { name: /Alpha/ })).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(onValueChange).toHaveBeenCalledWith('beta')

    await waitFor(() => expect(trigger).toHaveFocus())
    await user.keyboard('{ArrowDown}')
    expect(await screen.findByRole('combobox', { name: 'Search companies' })).toHaveValue('')
    expect(screen.getAllByRole('option')).toHaveLength(2)
  })

  it('leaves shortcuts, a disabled field and a list without search alone', () => {
    const { rerender } = render(
      <Combobox {...staticCopy} options={options} value={null} onValueChange={vi.fn()} />
    )
    const trigger = screen.getByRole('combobox', { name: 'Company' })
    fireEvent.keyDown(trigger, { key: 'k', ctrlKey: true })
    fireEvent.keyDown(trigger, { key: 'k', metaKey: true })
    fireEvent.keyDown(trigger, { key: 'Tab' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    rerender(<Combobox {...staticCopy} disabled options={options} value={null} onValueChange={vi.fn()} />)
    fireEvent.keyDown(trigger, { key: 'b' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    rerender(<Combobox {...staticCopy} showSearch={false} options={options} value={null} onValueChange={vi.fn()} />)
    fireEvent.keyDown(trigger, { key: 'b' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
  })

  it('hands the typed character to a controlled search and keeps the handler of a custom trigger', async () => {
    const onInputValueChange = vi.fn()
    const onKeyDown = vi.fn()
    render(
      <Combobox
        {...staticCopy}
        options={options}
        value={null}
        onValueChange={vi.fn()}
        inputValue=""
        onInputValueChange={onInputValueChange}
        trigger={<button type="button" aria-label="Filter" onKeyDown={onKeyDown} />}
      />
    )
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Filter' }), { key: 'a' })
    expect(onKeyDown).toHaveBeenCalledTimes(1)
    expect(onInputValueChange).toHaveBeenCalledWith('a')
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
  })

  it('keeps a non-portalled searchable listbox inside its containing dialog', async () => {
    const user = userEvent.setup()
    render(
      <div role="dialog" aria-label="Workspace selector">
        <Combobox
          {...staticCopy}
          portalled={false}
          options={options}
          value={null}
          onValueChange={() => undefined}
        />
      </div>
    )

    await user.click(screen.getByRole('combobox', { name: 'Company' }))
    const dialog = screen.getByRole('dialog', { name: 'Workspace selector' })
    expect(screen.getByRole('combobox', { name: 'Search companies' })).toBeInTheDocument()
    expect(dialog).toContainElement(screen.getByRole('listbox'))
  })

  it('keeps loading, empty, error with retry, and success states distinct', async () => {
    const first = deferred<readonly ComboboxOption[]>()
    const second = deferred<readonly ComboboxOption[]>()
    const third = deferred<readonly ComboboxOption[]>()
    const loadOptions = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)

    render(
      <Combobox
        {...asyncCopy}
        loadOptions={loadOptions}
        value={null}
        onValueChange={() => undefined}
      />
    )

    fireEvent.click(screen.getByRole('combobox', { name: 'Company' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Loading companies')

    first.resolve([])
    expect(await screen.findByText('No matching companies')).toHaveAttribute(
      'data-load-state',
      'empty'
    )

    const input = screen.getByRole('combobox', { name: 'Search companies' })
    fireEvent.change(input, { target: { value: 'b' } })
    second.reject(new Error('network'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Companies could not be loaded')

    fireEvent.click(screen.getByRole('button', { name: /Retry loading/ }))
    expect(await screen.findByRole('status')).toHaveTextContent('Loading companies')
    third.resolve(options)
    expect(await screen.findByText('Beta AG')).toBeVisible()
    expect(screen.getByRole('listbox')).toHaveAttribute('data-load-state', 'success')
  })

  it('ignores stale out-of-order async results', async () => {
    const requests = new Map<string, ReturnType<typeof deferred<readonly ComboboxOption[]>>>()
    const loadOptions = vi.fn((query: string) => {
      const request = deferred<readonly ComboboxOption[]>()
      requests.set(query, request)
      return request.promise
    })

    render(
      <Combobox
        {...asyncCopy}
        loadOptions={loadOptions}
        value={null}
        onValueChange={() => undefined}
      />
    )

    fireEvent.click(screen.getByRole('combobox', { name: 'Company' }))
    const input = await screen.findByRole('combobox', { name: 'Search companies' })
    fireEvent.change(input, { target: { value: 'a' } })
    await waitFor(() => expect(requests.has('a')).toBe(true))
    fireEvent.change(input, { target: { value: 'ab' } })
    await waitFor(() => expect(requests.has('ab')).toBe(true))

    requests.get('ab')!.resolve([{ value: 'new', label: 'New result' }])
    expect(await screen.findByText('New result')).toBeVisible()
    requests.get('a')!.resolve([{ value: 'stale', label: 'Stale result' }])
    await Promise.resolve()
    expect(screen.getByText('New result')).toBeVisible()
    expect(screen.queryByText('Stale result')).not.toBeInTheDocument()
  })

  it('pads the trigger with fixed space tokens, never scaled by density', () => {
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Combobox/Combobox.module.css'), 'utf8')
    expect(css).not.toContain('density-factor')
    for (const [size, token] of [['sizeXs', 'space-2'], ['sizeSm', 'space-3'], ['sizeMd', 'space-3'], ['sizeLg', 'space-4']]) {
      expect(css).toMatch(new RegExp(`\\.${size}\\s*\\{[^}]*padding-inline:\\s*var\\(--sara-${token}\\)`))
    }
  })

  // Taken over from the legacy combobox: contact and company pickers live in forms, the field label must reach the
  // element with the combobox role.
  it('carries id, aria-labelledby and the wiring of Field on the trigger', () => {
    render(
      <>
        <span id="company-label">Client company</span>
        <Combobox {...staticCopy} id="company" aria-labelledby="company-label" options={options} value={null} onValueChange={vi.fn()} />
        <Field label="Supplier" error="Choose a supplier">
          <Combobox {...staticCopy} label="Supplier" options={options} value={null} onValueChange={vi.fn()} />
        </Field>
      </>
    )
    expect(screen.getByRole('combobox', { name: 'Client company' })).toHaveAttribute('id', 'company')
    const supplier = screen.getByRole('combobox', { name: 'Supplier' })
    expect(screen.getByLabelText('Supplier', { selector: 'button' })).toBe(supplier)
    expect(supplier).toHaveAttribute('aria-invalid', 'true')
    expect(supplier).toHaveAccessibleDescription('Choose a supplier')
  })

  it('leaves matching to the server and says that the list goes on', async () => {
    const user = userEvent.setup()
    render(
      <Combobox
        {...staticCopy}
        options={[{ ...options[0]!, leading: <span data-testid="mark" /> }]}
        value={null}
        onValueChange={vi.fn()}
        shouldFilter={false}
        note="37 more matches"
      />
    )
    await user.click(screen.getByRole('combobox', { name: 'Company' }))
    await user.type(screen.getByPlaceholderText('Search companies'), 'zzz')
    expect(screen.getByText('Alpha GmbH')).toBeInTheDocument()
    expect(screen.getByTestId('mark')).toBeInTheDocument()
    expect(screen.getByText('37 more matches')).toBeInTheDocument()
  })

  it('looks disabled like Select and Input: dashed frame on the subtle ground', () => {
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Combobox/Combobox.module.css'), 'utf8')
    expect(css).toMatch(/\.trigger:disabled:not\(\[data-loading\]\)\s*\{[^}]*border-style: dashed;[^}]*--sara-color-bg-surface-subtle/)
  })

  it('never searches the value: a UUID matches neither short input nor itself, unless searchText names it', async () => {
    const user = userEvent.setup()
    const first = '12dec0fa-b12c-4d1e-8f12-0a1b2c3d4e5f'
    const second = '9c12fab0-12de-4c12-9abc-12decafbad12'
    render(
      <Combobox
        {...staticCopy}
        options={[
          { value: first, label: 'Rosi Moos', description: 'Wien', groupLabel: 'Team' },
          { value: second, label: 'Uwe Zell', searchText: second },
        ]}
        value={null}
        onValueChange={vi.fn()}
      />
    )
    await user.click(screen.getByRole('combobox', { name: 'Company' }))
    const input = await screen.findByRole('combobox', { name: 'Search companies' })
    const found = () => screen.queryAllByRole('option').map((option) => option.getAttribute('data-option-value'))

    await user.type(input, '12d')
    expect(found()).toEqual([second])
    await user.clear(input)
    await user.type(input, first)
    expect(found()).toEqual([])
    expect(screen.getByText('No matching companies')).toBeInTheDocument()
    for (const [text, value] of [[second, second], ['Moos', first], ['Wien', first], ['Team', first]]) {
      await user.clear(input)
      await user.type(input, text)
      expect(found()).toEqual([value])
    }
  })

  it('tells equal names apart in the closed field when asked', () => {
    const twins = [
      { value: 'a', label: 'Office', description: 'office@one.test' },
      { value: 'b', label: 'Office', description: 'office@two.test' },
    ]
    const field = (shown?: boolean) => (
      <Combobox {...staticCopy} options={twins} value="b" onValueChange={vi.fn()} showSelectedDescription={shown} />
    )
    const { rerender } = render(field())
    const trigger = screen.getByRole('combobox', { name: 'Company' })
    expect(trigger).not.toHaveTextContent('office@two.test')
    rerender(field(true))
    expect(trigger).toHaveTextContent('Office office@two.test')
    expect(trigger).toHaveAttribute('title', 'Office, office@two.test')
  })
})
