import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Avatar } from './Avatar'

describe('Avatar', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses initials when image loading fails', async () => {
    const images: EventTarget[] = []
    class FailingImage extends EventTarget {
      complete = false
      naturalWidth = 0
      src = ''

      constructor() {
        super()
        images.push(this)
      }
    }
    vi.stubGlobal('Image', FailingImage)
    render(<Avatar name="Ada Lovelace" src="/missing-avatar.jpg" />)
    await waitFor(() => expect(images).toHaveLength(1))
    act(() => images[0]!.dispatchEvent(new Event('error')))
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'Ada Lovelace' })).toHaveAttribute(
        'data-image-failed',
        'true'
      )
    )
    expect(screen.getByText('AL')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Ada Lovelace' })).toBeInTheDocument()
  })

  it('shows initials again when src changes from a loaded photo to undefined', async () => {
    const images: (EventTarget & { src: string })[] = []
    class LoadingImage extends EventTarget {
      complete = false
      naturalWidth = 0
      src = ''

      constructor() {
        super()
        images.push(this)
      }
    }
    vi.stubGlobal('Image', LoadingImage)
    const { rerender } = render(<Avatar name="Ada Lovelace" src="/photo.jpg" />)
    await waitFor(() => expect(images).toHaveLength(1))
    act(() => images[0]!.dispatchEvent(new Event('load')))
    await waitFor(() => expect(screen.queryByText('AL')).not.toBeInTheDocument())
    rerender(<Avatar name="Grace Hopper" />)
    expect(screen.getByText('GH')).toBeInTheDocument()
  })

  it('renders a neutral placeholder with an accessible label when no name exists', () => {
    const { container } = render(<Avatar label="Unassigned user" />)
    expect(screen.getByRole('img', { name: 'Unassigned user' })).toBeInTheDocument()
    expect(container.querySelector('.sara-icon')).toBeInTheDocument()
  })

  it('can be hidden when the adjacent text already names the user', () => {
    const { container } = render(<Avatar name="Grace Hopper" decorative />)
    expect(container.firstChild).toHaveAttribute('aria-hidden', 'true')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('offers a 2xs size for inline use next to a label', () => {
    render(<Avatar name="Grace Hopper" size="2xs" />)
    expect(screen.getByRole('img', { name: 'Grace Hopper' }).className).toMatch(/xxs/)
  })

  it('offers a compact 22 px size without a frame for the portrait beside a field', () => {
    render(<Avatar name="SARA" size="compact" />)
    expect(screen.getByRole('img', { name: 'SARA' }).className).toMatch(/compact/)
    const css = readFileSync(resolve(process.cwd(), 'src/design-system/primitives/Avatar/Avatar.module.css'), 'utf8')
    expect(css).toMatch(/\.compact\s*\{[^}]*width:\s*calc\(var\(--sara-space-5\) \+ var\(--sara-space-0-5\)\)/s)
    expect(css).toMatch(/\.compact\s*\{[^}]*--avatar-line:\s*transparent/s)
  })

  it('gives the picture the whole circle and lays the hairline over it, in every size', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/design-system/primitives/Avatar/Avatar.module.css'), 'utf8')
    // A border would take 2 px from the picture: no size and no variant draws one.
    expect(css).toMatch(/\.root\s*\{[^}]*border:\s*0;/s)
    expect(css.match(/border(?:-width|-color)?:/g)).toHaveLength(1)
    expect(css).toMatch(/\.root::after\s*\{[^}]*inset:\s*0;[^}]*box-shadow:\s*inset 0 0 0 var\(--sara-border-width-hairline\)[^}]*pointer-events:\s*none/s)
    expect(css).toMatch(/\.image\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0/s)
  })

  it('uses the 26 px sizing token for both dimensions of a chat avatar, unless the conversation sets a size', () => {
    render(<Avatar name="Planner" size="chat" />)
    expect(screen.getByRole('img', { name: 'Planner' }).className).toMatch(/chat/)
    const css = readFileSync(resolve(process.cwd(), 'src/design-system/primitives/Avatar/Avatar.module.css'), 'utf8')
    expect(css).toMatch(/\.chat\s*\{[^}]*width: var\(--sara-avatar-chat-size, var\(--sara-control-height-2xs\)\);[^}]*height: var\(--sara-avatar-chat-size, var\(--sara-control-height-2xs\)\);/)
  })

  it('offers a 48 px disc for the floating phone footer', () => {
    render(<Avatar name="SARA" size="disc" />)
    expect(screen.getByRole('img', { name: 'SARA' }).className).toMatch(/disc/)
  })

  it('offers a 56 px stage size without a frame for the centre of a scene', () => {
    render(<Avatar name="SARA" size="stage" />)
    expect(screen.getByRole('img', { name: 'SARA' }).className).toMatch(/stage/)
    const css = readFileSync(resolve(process.cwd(), 'src/design-system/primitives/Avatar/Avatar.module.css'), 'utf8')
    expect(css).toMatch(/\.stage\s*\{[^}]*width:\s*var\(--sara-avatar-stage-size, calc\(var\(--sara-space-12\) \+ var\(--sara-space-2\)\)\)/s)
    expect(css).toMatch(/\.stage\s*\{[^}]*--avatar-line:\s*transparent/s)
  })
})
