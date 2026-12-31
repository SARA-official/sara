import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Textarea } from './Textarea'
import styles from './Textarea.module.css'

const textareaCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Textarea/Textarea.module.css'),
  'utf8'
)

describe('Textarea', () => {
  it('opts a framed composer into centered first-line geometry', () => {
    render(<Textarea aria-label="Comment" centeredFrame maxRows={5} trailingAction={<span>Send</span>} />)
    expect(screen.getByRole('textbox')).toHaveAttribute('data-centered-frame', 'true')
    expect(textareaCss).toMatch(/\.textarea\.bare\.framedControl\[data-centered-frame\]/)
  })

  it.each(['xs', 'sm', 'md', 'lg'] as const)('renders the %s size', (size) => {
    render(<Textarea size={size} aria-label={`${size} notes`} />)
    expect(screen.getByRole('textbox')).toHaveAccessibleName(`${size} notes`)
  })

  it('wires invalid state and preserves descriptor ownership', () => {
    render(<Textarea aria-label="Notes" invalid aria-describedby="notes-error" />)
    const textarea = screen.getByRole('textbox')
    expect(textarea).toHaveAttribute('aria-invalid', 'true')
    expect(textarea).toHaveAttribute('aria-describedby', 'notes-error')
    expect(textarea).toHaveAttribute('data-state-shape', 'invalid:double-border')
  })

  it('forwards disabled state to the native control', () => {
    render(<Textarea aria-label="Notes" disabled />)
    expect(screen.getByRole('textbox')).toBeDisabled()
  })

  it('uses density and reading-spacing tokens while retaining the md target floor', () => {
    render(
      <>
        <div data-density="comfortable">
          <Textarea size="md" aria-label="Comfortable notes" />
        </div>
        <div data-density="compact">
          <Textarea size="md" aria-label="Compact notes" />
        </div>
      </>
    )
    const comfortable = screen.getByRole('textbox', { name: 'Comfortable notes' })
    const compact = screen.getByRole('textbox', { name: 'Compact notes' })

    expect(comfortable.closest('[data-density]')).toHaveAttribute('data-density', 'comfortable')
    expect(compact.closest('[data-density]')).toHaveAttribute('data-density', 'compact')
    expect(comfortable).toHaveClass(styles.sizeMd)
    expect(compact).toHaveClass(styles.sizeMd)
    expect(textareaCss).toMatch(
      /\.sizeMd\s*\{[^}]*min-block-size:\s*max\([^;]*--sara-density-hit-target[^;]*\)[^}]*min-inline-size:\s*var\(--sara-density-hit-target\)[^}]*padding:\s*calc\([^;]*--sara-density-factor[^;]*\)/s
    )
    expect(textareaCss).toMatch(
      /\.textarea\s*\{[^}]*letter-spacing:\s*var\(--sara-reading-letter-spacing\)[^}]*word-spacing:\s*var\(--sara-reading-word-spacing\)/s
    )
  })

  it('owns the mobile text-entry floor without reducing larger reading preferences', () => {
    expect(textareaCss).toMatch(/@media \(max-width: 1023px\)\s*\{\s*\.textarea\s*\{\s*font-size: max\(16px, var\(--sara-text-body-size\)\)/)
  })

  it('warns when a placeholder is the only attempted label', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(<Textarea placeholder="Add notes" />)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('keeps boxed text at the 16px platform threshold on coarse pointers', () => {
    expect(textareaCss).toMatch(
      /@media \(pointer: coarse\)\s*\{\s*\.textarea:not\(\.bare\)\s*\{\s*font-size:\s*max\(16px, var\(--sara-text-body-size\)\)/s
    )
  })

  it('renders the default look unchanged when no slot is passed', () => {
    const { container } = render(<Textarea aria-label="Notes" />)
    expect(container.firstElementChild?.tagName).toBe('TEXTAREA')
    expect(screen.getByRole('textbox')).not.toHaveClass(styles.bare)
  })

  it('frames the field with a decorative leading icon and an interactive trailing action', () => {
    render(
      <Textarea
        aria-label="Comment"
        leadingIcon={<svg data-testid="lead" />}
        trailingAction={<button type="button">Send</button>}
        maxRows={5}
      />
    )
    expect(screen.getByTestId('lead').closest('[aria-hidden="true"]')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Send' }).closest('[aria-hidden]')).toBeNull()
    expect(screen.getByRole('textbox')).toHaveClass(styles.bare)
    expect(screen.getByRole('textbox').style.getPropertyValue('--textarea-max-rows')).toBe('5')
  })

  it('keeps the framed field at the 16px platform threshold on coarse pointers', () => {
    expect(textareaCss).toMatch(/@media \(pointer: coarse\)\s*\{\s*\.frame\s*\{\s*font-size:\s*max\(16px/s)
  })
})
