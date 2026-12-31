import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Popover, PopoverContent, PopoverTrigger } from '../Popover'
import { Toast, ToastProvider, ToastViewport } from '../Toast'
import { Dialog, DialogContent, DialogTrigger } from './Dialog'

/**
 * `useKeyboardOpen` reads `vv.height` to compute the baseline drop, so — unlike MobileDrawer's
 * bare `EventTarget` fake, which is enough for a handler that never reads `.height` — this fake
 * needs a real, mutable `height` property.
 */
class FakeVisualViewport extends EventTarget {
  height: number
  constructor(height: number) {
    super()
    this.height = height
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Dialog', () => {
  it('closes on an outside pointer interaction and restores trigger focus', async () => {
    render(
      <Dialog>
        <DialogTrigger>Open outside-dismissible dialog</DialogTrigger>
        <DialogContent title="Dialog title" closeLabel="Close dialog">
          Dialog body
        </DialogContent>
      </Dialog>
    )

    const trigger = screen.getByRole('button', { name: 'Open outside-dismissible dialog' })
    fireEvent.click(trigger)
    expect(await screen.findByRole('dialog', { name: 'Dialog title' })).toBeVisible()

    const overlay = document.querySelector('.sara-dialog__overlay')
    expect(overlay).not.toBeNull()
    fireEvent.pointerDown(overlay as HTMLElement)

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('moves focus into the dialog and restores it after Escape', async () => {
    render(
      <Dialog>
        <DialogTrigger>Open dialog</DialogTrigger>
        <DialogContent
          title="Dialog title"
          description="Dialog description"
          closeLabel="Close dialog"
        >
          <button type="button">Inner action</button>
        </DialogContent>
      </Dialog>
    )

    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    fireEvent.click(trigger)

    expect(await screen.findByRole('dialog', { name: 'Dialog title' })).toHaveAccessibleDescription(
      'Dialog description'
    )
    expect(document.body).toHaveAttribute('data-scroll-locked')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Inner action' })).toHaveFocus())

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    await waitFor(() => expect(document.body).not.toHaveAttribute('data-scroll-locked'))
  })

  it('keeps long content in the dialog scroll owner', () => {
    render(
      <Dialog defaultOpen>
        <DialogContent
          title="Long dialog"
          description="Scrollable dialog content"
          closeLabel="Close dialog"
        >
          <div>Long content</div>
        </DialogContent>
      </Dialog>
    )

    expect(screen.getByText('Long content').parentElement).toHaveClass('sara-dialog__body')
  })

  it('opts into the wide layout only when requested', () => {
    const { rerender } = render(
      <Dialog defaultOpen>
        <DialogContent title="Dialog" closeLabel="Close dialog" />
      </Dialog>
    )

    expect(screen.getByRole('dialog')).not.toHaveAttribute('data-width')
    rerender(
      <Dialog defaultOpen>
        <DialogContent title="Dialog" closeLabel="Close dialog" width="wide" />
      </Dialog>
    )
    expect(screen.getByRole('dialog')).toHaveAttribute('data-width', 'wide')
  })

  it('returns focus from a nested dialog to its trigger in the outer dialog', async () => {
    render(
      <Dialog defaultOpen>
        <DialogContent
          title="Outer dialog"
          description="Outer scope"
          closeLabel="Close outer dialog"
        >
          <Dialog>
            <DialogTrigger>Open inner dialog</DialogTrigger>
            <DialogContent
              title="Inner dialog"
              description="Inner scope"
              closeLabel="Close inner dialog"
            >
              <button type="button">Inner action</button>
            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>
    )

    const innerTrigger = screen.getByRole('button', { name: 'Open inner dialog' })
    fireEvent.click(innerTrigger)
    expect(await screen.findByRole('dialog', { name: 'Inner dialog' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Close inner dialog' }))
    await waitFor(() => expect(innerTrigger).toHaveFocus())
    expect(screen.getByRole('dialog', { name: 'Outer dialog' })).toBeVisible()
  })

  it('keeps a non-portalled Popover inside the dialog focus and stacking scope', async () => {
    render(
      <Dialog defaultOpen>
        <DialogContent
          title="Dialog with popover"
          description="Composed overlays"
          closeLabel="Close dialog"
        >
          <Popover>
            <PopoverTrigger>Open inner popover</PopoverTrigger>
            <PopoverContent portalled={false}>
              <button type="button">Popover action</button>
            </PopoverContent>
          </Popover>
        </DialogContent>
      </Dialog>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open inner popover' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Popover action' }))
    expect(screen.getByRole('dialog', { name: 'Dialog with popover' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Popover action' })).toBeVisible()
  })

  it('keeps visible toasts above an open dialog through the frozen z-index ladder', async () => {
    const dialogCss = readFileSync(
      resolve(process.cwd(), 'src/design-system/primitives/Dialog/Dialog.css'),
      'utf8'
    )
    const toastCss = readFileSync(
      resolve(process.cwd(), 'src/design-system/primitives/Toast/Toast.css'),
      'utf8'
    )
    const zIndexCss = readFileSync(
      resolve(process.cwd(), 'src/design-system/tokens/z-index.css'),
      'utf8'
    )

    expect(dialogCss).toContain('z-index: var(--sara-z-dialog);')
    expect(toastCss).toContain('z-index: var(--sara-z-toast);')
    expect(zIndexCss).toMatch(/--sara-z-dialog:\s*60;/)
    expect(zIndexCss).toMatch(/--sara-z-toast:\s*70;/)

    render(
      <ToastProvider label="Notification">
        <Toast defaultOpen title="Saved" closeLabel="Dismiss saved notification" />
        <ToastViewport label="Notifications" />
        <Dialog defaultOpen>
          <DialogContent title="Record" closeLabel="Close record">
            Record content
          </DialogContent>
        </Dialog>
      </ToastProvider>
    )

    expect(await screen.findByRole('dialog', { name: 'Record' })).toBeVisible()
    expect(screen.getByText('Saved')).toBeVisible()
  })

  it('docks to the top instead of centering once the on-screen keyboard opens', async () => {
    const vv = new FakeVisualViewport(800)
    vi.stubGlobal('visualViewport', vv as unknown as VisualViewport)

    render(
      <Dialog defaultOpen>
        <DialogContent title="Keyboard dialog" closeLabel="Close dialog">
          <input aria-label="Search" />
        </DialogContent>
      </Dialog>
    )

    const dialog = await screen.findByRole('dialog', { name: 'Keyboard dialog' })
    await waitFor(() => expect(dialog).not.toHaveAttribute('data-keyboard-open'))

    // 200px of drop clears both the 150px baseline threshold and the 50px focused threshold
    // wired into `DialogContent`, so the assertion holds regardless of which rule fires.
    vv.height = 600
    vv.dispatchEvent(new Event('resize'))

    await waitFor(() => expect(dialog).toHaveAttribute('data-keyboard-open', 'true'))
  })

  it('focuses a prefilled first field without selecting its text, the cursor stands at the end', async () => {
    render(
      <Dialog defaultOpen>
        <DialogContent title="Edit policy" closeLabel="Close dialog">
          <input aria-label="Name" defaultValue="Mail policy" />
        </DialogContent>
      </Dialog>
    )
    const field = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement
    await waitFor(() => expect(field).toHaveFocus())
    expect([field.selectionStart, field.selectionEnd]).toEqual([11, 11])
    // Selecting by hand still works afterwards.
    field.select()
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 11])
  })

  it('leaves the focus to a caller that places it itself', async () => {
    render(
      <Dialog defaultOpen>
        <DialogContent
          title="Rename"
          closeLabel="Close dialog"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            const second = screen.getByLabelText('Second') as HTMLInputElement
            second.focus()
            second.select()
          }}
        >
          <input aria-label="First" defaultValue="one" />
          <input aria-label="Second" defaultValue="two" />
        </DialogContent>
      </Dialog>
    )
    const second = (await screen.findByLabelText('Second')) as HTMLInputElement
    await waitFor(() => expect(second).toHaveFocus())
    expect([second.selectionStart, second.selectionEnd]).toEqual([0, 3])
  })
})
