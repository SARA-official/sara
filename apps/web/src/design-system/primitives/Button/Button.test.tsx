import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Button } from './Button'
import styles from './Button.module.css'

const buttonCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Button/Button.module.css'),
  'utf8'
)

describe('Button', () => {
  it('opts a full-height text button into compact horizontal padding', () => {
    render(<Button size="lg" compactPadding>Later</Button>)
    expect(screen.getByRole('button', { name: 'Later' })).toHaveAttribute('data-compact-padding', 'true')
  })

  it('uses an inverse focus color only for the primary variant', () => {
    render(
      <>
        <Button>Primary</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="danger">Danger</Button>
      </>
    )

    const [primary, secondary, ghost, danger] = screen.getAllByRole('button')
    expect(primary).toHaveClass(styles.button, styles.variantPrimary)
    expect(secondary).toHaveClass(styles.button, styles.variantSecondary)
    expect(ghost).toHaveClass(styles.button, styles.variantGhost)
    expect(danger).toHaveClass(styles.button, styles.variantDanger)
    expect(buttonCss).toMatch(
      /\.variantPrimary:focus-visible\s*\{[^}]*outline-color:\s*hsl\(var\(--sara-color-bg-inverse\)\)/s
    )
    expect(buttonCss).toMatch(
      /\.button:focus-visible\s*\{[^}]*outline:\s*var\(--sara-border-width-focus\) solid hsl\(var\(--sara-color-border-focus\)\)/s
    )
  })

  it.each(['primary', 'secondary', 'ghost', 'danger'] as const)(
    'renders every size for the %s variant',
    (variant) => {
      const { container } = render(
        <>
          {(['xs', 'sm', 'md', 'lg'] as const).map((size) => (
            <Button key={size} variant={variant} size={size}>
              {size}
            </Button>
          ))}
        </>
      )
      expect(container.querySelectorAll('button')).toHaveLength(4)
    }
  )

  it('blocks loading and disabled clicks while loading wins visually', () => {
    const onClick = vi.fn()
    render(
      <>
        <Button loading disabled onClick={onClick}>
          Save
        </Button>
        <Button disabled onClick={onClick}>
          Delete
        </Button>
      </>
    )
    const [loading, disabled] = screen.getAllByRole('button')
    fireEvent.click(loading)
    fireEvent.click(disabled)
    expect(onClick).not.toHaveBeenCalled()
    expect(loading).toHaveAttribute('aria-busy', 'true')
    expect(loading).toHaveAttribute('data-loading', 'true')
    expect(loading).toHaveAttribute('data-state', 'loading')
    expect(disabled).toHaveAttribute('data-state', 'disabled')
  })

  it('consumes compact density rhythm without reducing the interactive target floor', () => {
    render(<Button size="md">Continue</Button>)
    const button = screen.getByRole('button')
    const content = button.firstElementChild

    expect(button).toHaveClass(styles.sizeMd)
    expect(content).toHaveClass(styles.content)
    expect(buttonCss).toMatch(/\.content\s*\{[^}]*gap:\s*var\(--sara-density-row-gap\)/s)
    expect(buttonCss).toMatch(
      /\.sizeMd\s*\{[^}]*min-block-size:\s*max\([^;]*--sara-density-hit-target[^;]*\)[^}]*min-inline-size:\s*var\(--sara-density-hit-target\)/s
    )
  })

  it('keeps the original content in flow while loading', () => {
    const { rerender } = render(<Button>Eine sehr lange deutsche Beschriftung</Button>)
    rerender(<Button loading>Eine sehr lange deutsche Beschriftung</Button>)
    const button = screen.getByRole('button')
    expect(button).toHaveTextContent('Eine sehr lange deutsche Beschriftung')
    expect(button.querySelector('[data-loading="true"]')).toBeInTheDocument()
    expect(button.querySelector('[data-state-indicator="loading"]')).toBeInTheDocument()
    expect(button.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
  })

  it('renders an asChild link with the default Button classes and allows clicks', () => {
    const onClick = vi.fn((event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
    })
    render(
      <div onClick={onClick}>
        <Button asChild><a href="/x">x</a></Button>
      </div>
    )

    const link = screen.getByRole('link', { name: 'x' })
    expect(link).toHaveAttribute('href', '/x')
    expect(link).toHaveClass(styles.button, styles.variantPrimary, styles.sizeMd)
    fireEvent.click(link)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('renders an asChild anchor and blocks its own handler before Radix composes handlers', () => {
    const childOnClick = vi.fn()
    const buttonOnClick = vi.fn()
    render(
      <Button asChild loading onClick={buttonOnClick}>
        <a href="/destination" onClick={childOnClick}>
          Destination
        </a>
      </Button>
    )
    const link = screen.getByRole('link')
    expect(link).toHaveAttribute('href', '/destination')
    expect(link).toHaveAttribute('aria-disabled', 'true')
    expect(fireEvent.click(link)).toBe(false)
    expect(childOnClick).not.toHaveBeenCalled()
    expect(buttonOnClick).not.toHaveBeenCalled()
  })

  it('preserves child and Button handlers for an enabled asChild anchor', () => {
    const childOnClick = vi.fn()
    const buttonOnClick = vi.fn((event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
    })
    render(
      <Button asChild onClick={buttonOnClick}>
        <a href="/destination" onClick={childOnClick}>
          Destination
        </a>
      </Button>
    )

    fireEvent.click(screen.getByRole('link'))
    expect(childOnClick).toHaveBeenCalledOnce()
    expect(buttonOnClick).toHaveBeenCalledOnce()
  })

  it('marks the link appearance only on a ghost button', () => {
    render(
      <>
        <Button variant="ghost" appearance="link">Cc</Button>
        <Button variant="secondary" appearance="link">Other</Button>
      </>
    )
    expect(screen.getByRole('button', { name: 'Cc' })).toHaveAttribute('data-appearance', 'link')
    expect(screen.getByRole('button', { name: 'Other' })).not.toHaveAttribute('data-appearance')
  })

  it('removes inline insets only for an explicitly flush ghost link', () => {
    render(
      <>
        <Button variant="ghost" appearance="link" flush>Details</Button>
        <Button variant="ghost" appearance="link">Regular link</Button>
        <Button variant="secondary" appearance="link" flush>Secondary</Button>
        <Button variant="ghost" appearance="quiet" flush>Quiet</Button>
      </>
    )
    expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute('data-flush', 'true')
    for (const name of ['Regular link', 'Secondary', 'Quiet']) {
      expect(screen.getByRole('button', { name })).not.toHaveAttribute('data-flush')
    }
    expect(buttonCss).toMatch(
      /\.button\[data-appearance='link'\]\[data-flush='true'\]\s*\{[^}]*padding-inline: 0;[^}]*border-inline-width: 0;/s
    )
  })

  it('never paints a fill behind a flush ghost link, also on hover and when expanded', () => {
    expect(buttonCss).toMatch(
      /\.button\[data-appearance='link'\]\[data-flush='true'\]:is\(:hover, :active, \[aria-expanded='true'\]\)\s*\{[^}]*background-color: transparent;/s
    )
  })

  it('marks the quiet text appearance on a ghost button and mirrors its label for width reservation', () => {
    render(
      <>
        <Button variant="ghost" appearance="quiet">Change</Button>
        <Button variant="secondary" appearance="quiet">Other</Button>
      </>
    )
    const quiet = screen.getByRole('button', { name: 'Change' })
    expect(quiet).toHaveAttribute('data-appearance', 'quiet')
    expect(quiet.querySelector('[data-text="Change"]')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Other' })).not.toHaveAttribute('data-appearance')
  })

  it('marks pill shape and dimmed disabled look, and renders the neutral variant', () => {
    render(
      <>
        <Button variant="neutral" shape="pill">Chip</Button>
        <Button disabled disabledLook="dimmed">Send</Button>
        <Button disabled>Plain</Button>
      </>
    )
    expect(screen.getByRole('button', { name: 'Chip' })).toHaveAttribute('data-shape', 'pill')
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('data-disabled-look', 'dimmed')
    expect(screen.getByRole('button', { name: 'Plain' })).not.toHaveAttribute('data-disabled-look')
  })

  it('uses the quiet icon toggle styling and fills its glyph only when pressed', () => {
    const { rerender } = render(
      <Button appearance="quiet" iconOnly icon="action.thumbsUp" aria-label="Thumbs up" aria-pressed={false} />
    )
    const button = screen.getByRole('button', { name: 'Thumbs up', pressed: false })
    const icon = button.querySelector('svg')

    expect(button).toHaveAttribute('data-appearance', 'quiet')
    expect(button).toHaveClass(styles.variantGhost, styles.sizeMd)
    expect(icon).toHaveStyle({ width: 'var(--sara-icon-size-xs)', height: 'var(--sara-icon-size-xs)' })
    expect(icon).toHaveAttribute('fill', 'none')

    rerender(
      <Button appearance="quiet" iconOnly icon="action.thumbsUp" aria-label="Thumbs up" aria-pressed />
    )
    expect(screen.getByRole('button', { name: 'Thumbs up', pressed: true })).toBe(button)
    expect(icon).toHaveAttribute('data-filled', 'true')
    expect(icon).toHaveAttribute('fill', 'currentColor')
  })
})

describe('Button leadingAvatar and dimmed ghost', () => {
  it('renders the avatar before the label as a sibling, not inside the label', () => {
    render(
      <Button variant="ghost" size="sm" disabled disabledLook="dimmed" leadingAvatar={<span data-testid="av" />}>
        Summarize
      </Button>
    )
    const button = screen.getByRole('button', { name: 'Summarize' })
    const av = screen.getByTestId('av')
    const label = button.querySelector('[class*="label"]')!
    expect(label.contains(av)).toBe(false)
    expect(av.nextElementSibling).toBe(label)
    expect(button).toHaveAttribute('data-disabled-look', 'dimmed')
  })
})

describe('Button align', () => {
  it('marks start alignment and keeps role and checked state', () => {
    render(
      <>
        <Button variant="ghost" align="start" role="radio" aria-checked trailingIcon="action.approve">Row</Button>
        <Button variant="ghost">Plain</Button>
      </>
    )
    const row = screen.getByRole('radio', { name: 'Row' })
    expect(row).toHaveAttribute('data-align', 'start')
    expect(row).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: 'Plain' })).not.toHaveAttribute('data-align')
  })
})

describe('Button toggle chip', () => {
  it('passes aria-pressed through on a neutral pill so the pressed look can apply', () => {
    render(
      <>
        <Button variant="neutral" shape="pill" aria-pressed>On</Button>
        <Button variant="neutral" shape="pill" tone="amber" aria-pressed={false}>Off</Button>
      </>
    )
    expect(screen.getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('data-tone', 'amber')
  })
})

describe('Button tone', () => {
  it.each(['success', 'amber', 'alert'] as const)('adds the %s tone class and data-tone to every tonable variant', (tone) => {
    render(
      <>
        <Button tone={tone}>Filled</Button>
        <Button variant="secondary" tone={tone}>Outline</Button>
        <Button variant="ghost" tone={tone}>Ghost</Button>
      </>
    )
    const cls = { success: styles.toneSuccess, amber: styles.toneAmber, alert: styles.toneAlert }[tone]
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveClass(cls)
      expect(button).toHaveAttribute('data-tone', tone)
    }
  })

  it('has no tone class or attribute without the prop and uses status tokens only', () => {
    render(<Button>Plain</Button>)
    const button = screen.getByRole('button')
    expect(button).not.toHaveAttribute('data-tone')
    expect(button.className).not.toMatch(/tone/i)
    const toneCss = buttonCss.slice(buttonCss.indexOf('/* Tone:'))
    expect(toneCss).not.toMatch(/#[0-9a-f]{3,8}|rgb\(|hsl\(\d/i)
    expect(toneCss).toMatch(/--sara-color-status-success-text/)
    expect(toneCss).toMatch(/--sara-color-status-warning-text/)
    expect(toneCss).toMatch(/--sara-color-status-danger-text/)
  })

  it('gives a sub-44px button an invisible touch target that never outgrows half the neighbour gap', () => {
    const touch = buttonCss.slice(buttonCss.indexOf('@media (width < 768px), (pointer: coarse)'))
    expect(touch).toMatch(/\.button::after\s*\{[^}]*content: ''[^}]*pointer-events: auto/s)
    expect(touch).toContain('--sara-hit-cap: calc(var(--sara-hit-neighbour-gap, var(--sara-space-1)) / 2)')
    expect(touch).toContain('max(100%, min(var(--sara-hit-reach)')
    // The gap to the left and right says nothing about the room above and below.
    expect(touch).toMatch(/inline-size: max\([^;]*var\(--sara-hit-cap, /)
    expect(touch).toMatch(/block-size: max\([^;]*var\(--sara-hit-cap-block, /)
    expect(touch).toContain('--sara-hit-cap-block: calc(var(--sara-hit-neighbour-gap-block, 2 * var(--sara-space-2)) / 2)')
  })
})

describe('Button ink tone and 2xs size', () => {
  it('adds the ink tone class and data-tone to a filled button and takes its colours from the text tokens', () => {
    render(<Button tone="ink">Send</Button>)
    const button = screen.getByRole('button', { name: 'Send' })
    expect(button.className).toContain(styles.toneInk)
    expect(button).toHaveAttribute('data-tone', 'ink')
    const inkCss = buttonCss.slice(buttonCss.indexOf('/* tone="ink"'))
    expect(inkCss).toMatch(/\.toneInk\.variantPrimary\s*\{[^}]*background-color:\s*hsl\(var\(--sara-color-text-primary\)\)/s)
    expect(inkCss).not.toMatch(/#[0-9a-f]{3,8}|rgb\(|hsl\(\d/i)
  })

  it('keeps the ink look when a dimmed disabled button waits for input', () => {
    render(<Button tone="ink" disabled disabledLook="dimmed">Send</Button>)
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('data-disabled-look', 'dimmed')
    expect(buttonCss).toMatch(/\.toneInk\.variantPrimary\[data-state='disabled'\]\[data-disabled-look='dimmed'\]/)
  })

  it('offers a 26 px 2xs size from the control-height token', () => {
    render(<Button size="2xs" variant="neutral" shape="pill">Chip</Button>)
    expect(screen.getByRole('button', { name: 'Chip' }).className).toContain(styles.sizeXxs)
    expect(buttonCss).toMatch(/\.sizeXxs\s*\{[^}]*min-block-size:\s*var\(--sara-control-height-2xs\)/s)
  })

  it('offers a 30 px compact size (xs + 2 px) whose icon-only button is a square with the sm glyph', () => {
    render(<Button size="compact" variant="primary" tone="ink" shape="pill" iconOnly icon="action.sendUp" aria-label="Send" />)
    const button = screen.getByRole('button', { name: 'Send' })
    expect(button.className).toContain(styles.sizeCompact)
    expect(buttonCss).toMatch(
      /\.sizeCompact\s*\{[^}]*min-block-size:\s*calc\(var\(--sara-control-height-xs\) \+ var\(--sara-space-0-5\)\)[^}]*min-inline-size:\s*calc\(var\(--sara-control-height-xs\) \+ var\(--sara-space-0-5\)\)/s
    )
    expect(button.querySelector('svg')).toHaveStyle({ width: 'var(--sara-icon-size-sm)' })
  })

  it('draws an icon-only link into the empty child element', () => {
    render(
      <Button asChild iconOnly icon="action.call" aria-label="Call">
        <a href="tel:123" />
      </Button>
    )
    const link = screen.getByRole('link', { name: 'Call' })
    expect(link).toHaveAttribute('href', 'tel:123')
    expect(link.querySelector('svg')).not.toBeNull()
  })

  it('explains why it is blocked and stays focusable', () => {
    const onClick = vi.fn()
    render(
      <Button disabledReason="The file has no text yet" onClick={onClick}>
        Keep as note
      </Button>
    )
    const button = screen.getByRole('button', { name: 'Keep as note' })
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
    expect(button).not.toBeDisabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAccessibleDescription('The file has no text yet')
  })

  it('leaves the click to the caller with aria-disabled', () => {
    const onClick = vi.fn()
    render(
      <Button aria-disabled="true" onClick={onClick}>
        Share
      </Button>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('marks a drag handle by its icon and gives it the grab cursor with a mouse', () => {
    render(
      <>
        <Button iconOnly icon="action.drag" aria-label="Move row" />
        <Button iconOnly icon="action.close" aria-label="Close" />
      </>
    )
    expect(screen.getByRole('button', { name: 'Move row' })).toHaveAttribute('data-drag-handle')
    expect(screen.getByRole('button', { name: 'Close' })).not.toHaveAttribute('data-drag-handle')
    expect(buttonCss).toMatch(/\.button\[data-drag-handle\][^{]*\{\s*cursor: grab;/)
  })

  it('has a muted tone that only changes the resting colour', () => {
    render(<Button variant="neutral" tone="muted" aria-pressed="false">Mo</Button>)
    const chip = screen.getByRole('button', { name: 'Mo' })
    expect(chip.className).toContain(styles.toneMuted)
    expect(buttonCss).toMatch(/\.button\.toneMuted[^{]*\[aria-pressed='true'\][^{]*\{\s*color: hsl\(var\(--sara-color-text-muted\)\);/)
  })

  it('takes the block padding away only when asked and fills a glyph on request', () => {
    render(
      <>
        <Button compactPadding="block">Two lines</Button>
        <Button compactPadding>Dense</Button>
        <Button iconOnly icon="action.play" iconFilled aria-label="Play" />
        <Button iconOnly icon="action.play" aria-label="Outline" />
      </>
    )
    expect(screen.getByRole('button', { name: 'Two lines' })).toHaveAttribute('data-compact-padding', 'block')
    expect(screen.getByRole('button', { name: 'Dense' })).toHaveAttribute('data-compact-padding', 'true')
    const html = (name: string) => screen.getByRole('button', { name }).querySelector('svg')?.outerHTML
    expect(html('Play')).not.toBe(html('Outline'))
  })

  it('draws a tile with the large glyph above its label', () => {
    render(<Button variant="ghost" layout="tile" leadingIcon="action.copy">Copy</Button>)
    const tile = screen.getByRole('button', { name: 'Copy' })
    expect(tile).toHaveAttribute('data-layout', 'tile')
    expect(tile.querySelector('svg')).not.toBeNull()
  })
})
