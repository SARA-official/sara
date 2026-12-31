import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as React from 'react'
import { describe, expect, it } from 'vitest'

import { NavigationDrawer } from './NavigationDrawer'
import styles from './NavigationDrawer.module.css'

function Fixture({ routeKey }: { routeKey?: string }) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open drawer
      </button>
      <NavigationDrawer
        id="test-drawer"
        open={open}
        onOpenChange={setOpen}
        title="History"
        closeLabel="Close history"
        routeKey={routeKey}
      >
        <a href="/chat?conversation=one">Launch plan</a>
      </NavigationDrawer>
    </>
  )
}

describe('NavigationDrawer', () => {
  it('slides in from the leading edge as a named dialog carrying the drawer box', async () => {
    render(<Fixture />)
    fireEvent.click(screen.getByRole('button', { name: 'Open drawer' }))

    const dialog = await screen.findByRole('dialog', { name: 'History' })
    expect(dialog).toHaveAttribute('id', 'test-drawer')
    expect(dialog).toHaveAttribute('data-side', 'left')
    expect(dialog).toHaveClass(styles.drawer)
    expect(screen.getByRole('link', { name: 'Launch plan' })).toBeInTheDocument()
  })

  it('dismisses with Escape and with the close control', async () => {
    render(<Fixture />)
    fireEvent.click(screen.getByRole('button', { name: 'Open drawer' }))
    const dialog = await screen.findByRole('dialog', { name: 'History' })

    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Open drawer' }))
    await screen.findByRole('dialog', { name: 'History' })
    fireEvent.click(screen.getByRole('button', { name: 'Close history' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('closes when the route identity changes under an open drawer', async () => {
    const { rerender } = render(<Fixture routeKey="/chat" />)
    fireEvent.click(screen.getByRole('button', { name: 'Open drawer' }))
    await screen.findByRole('dialog', { name: 'History' })

    rerender(<Fixture routeKey="/tasks" />)

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('does not treat its own mount as a route change', async () => {
    render(<Fixture routeKey="/chat" />)
    fireEvent.click(screen.getByRole('button', { name: 'Open drawer' }))

    expect(await screen.findByRole('dialog', { name: 'History' })).toBeInTheDocument()
  })
})
