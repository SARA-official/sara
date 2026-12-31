import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SideDrawer } from './SideDrawer'

const stops = () => [
  { id: 'standard', width: 600 },
  { id: 'wide', width: 800 },
  { id: 'full', width: 1200 },
]

function renderDrawer(props: Partial<React.ComponentProps<typeof SideDrawer>> = {}) {
  return render(
    <SideDrawer
      handleLabel="Resize"
      label="Task"
      layer="window"
      onMinimize={vi.fn()}
      open
      stop="standard"
      stops={stops}
      title={<span />}
      {...props}
    >
      body
    </SideDrawer>
  )
}

describe('SideDrawer windowScrim', () => {
  it('keeps the window-layer default: no scrim below the full stop', () => {
    const { container } = renderDrawer()
    expect(container.ownerDocument.querySelector('[data-side-drawer-scrim]')).toBeNull()
  })

  it('windowScrim="always" draws the closing scrim at every stop', () => {
    const onMinimize = vi.fn()
    const { container } = renderDrawer({ windowScrim: 'always', onMinimize })
    const scrim = container.ownerDocument.querySelector<HTMLElement>('[data-side-drawer-scrim]')
    expect(scrim).not.toBeNull()
    scrim?.click()
    expect(onMinimize).toHaveBeenCalledTimes(1)
  })
})
