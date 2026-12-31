import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Button } from './Button'
import styles from './Button.module.css'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Button/Button.module.css'),
  'utf8'
)
const measures = readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/measures.css'), 'utf8')
const sizing = readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/sizing.css'), 'utf8')

describe('Button dense options (Boards v7)', () => {
  it('appearance="toolbar" marks a ghost button and draws 14px icons', () => {
    render(
      <Button variant="ghost" appearance="toolbar" leadingIcon="action.filterList">
        Filter
      </Button>
    )
    const button = screen.getByRole('button', { name: 'Filter' })
    expect(button).toHaveAttribute('data-appearance', 'toolbar')
    expect(button.querySelector('svg')?.getAttribute('style')).toContain('var(--sara-icon-size-sm)')
  })

  it('ignores appearance="toolbar" on a non-ghost variant', () => {
    render(
      <Button variant="secondary" appearance="toolbar">
        Save
      </Button>
    )
    expect(screen.getByRole('button', { name: 'Save' })).not.toHaveAttribute('data-appearance')
  })

  it('toolbar look: 30px box, 9px padding, 6px gap, 8px radius, regular secondary text', () => {
    expect(measures).toContain('--sara-measure-toolbar-button: 30px;')
    expect(measures).toContain('--sara-measure-toolbar-button-padding: 9px;')
    expect(measures).toContain('--sara-measure-toolbar-button-gap: 6px;')
    const rule = css.match(/\.button\[data-appearance='toolbar'\] \{([^}]*)\}/)?.[1]
    expect(rule).toContain('min-block-size: var(--sara-measure-toolbar-button);')
    expect(rule).toContain('border-radius: var(--sara-radius-xs);')
    expect(rule).toContain('color: hsl(var(--sara-color-text-secondary));')
    expect(rule).toContain('font-weight: var(--sara-text-body-weight);')
    expect(css).toMatch(/\.button\[data-appearance='toolbar'\]\[aria-expanded='true'\]/)
  })

  it('size="3xs" is the 20px micro button with the xs glyph and grows on coarse pointers', () => {
    render(<Button variant="ghost" size="3xs" iconOnly icon="action.cancel" aria-label="Remove filter" />)
    const button = screen.getByRole('button', { name: 'Remove filter' })
    expect(button).toHaveClass(styles.sizeXxxs)
    expect(button.querySelector('svg')?.getAttribute('style')).toContain('var(--sara-icon-size-xs)')
    expect(sizing).toContain('--sara-control-height-3xs: 20px;')
    expect(css).toMatch(/\.sizeXxxs \{[^}]*min-block-size: var\(--sara-control-height-3xs\);/)
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{\s*\.sizeXxxs \{\s*min-block-size: var\(--sara-control-height-2xs\);/
    )
  })

  it('variant="neutral" appearance="toolbar" is the bordered toolbar button without teal', () => {
    render(
      <Button variant="neutral" appearance="toolbar" leadingIcon="action.structureGrouped" trailingIcon="action.expand">
        Views
      </Button>
    )
    const button = screen.getByRole('button', { name: 'Views' })
    expect(button).toHaveAttribute('data-appearance', 'toolbar')
    expect(button).toHaveClass(styles.variantNeutral)
    expect(measures).toContain('--sara-measure-toolbar-button-padding-end: 7px;')
    const rule = css.match(/\.variantNeutral\[data-appearance='toolbar'\] \{([^}]*)\}/)?.[1]
    expect(rule).toContain('border-color: hsl(var(--sara-color-border-default));')
    expect(rule).toContain('color: hsl(var(--sara-color-text-secondary));')
    expect(rule).not.toMatch(/text-link|action-primary|border-focus/)
  })

  // Decided 2026-12-04: "Ghost buttons for chevrons never have a background."
  describe('ghost icon-only buttons never paint a fill', () => {
    const noFillStart = css.indexOf('.button.variantGhost.iconOnly,')
    const noFillRule = css.slice(noFillStart, css.indexOf('}', noFillStart))

    it.each([':hover', ':active', ':focus-visible', "[aria-pressed='true']", "[aria-expanded='true']", '[data-state]'])(
      'covers the %s state with a transparent background',
      (state) => {
        expect(noFillStart).toBeGreaterThan(-1)
        expect(noFillRule).toContain(state)
        expect(noFillRule).toContain('background-color: transparent;')
      }
    )

    it('is the last rule that sets a ghost background, so no state re-adds a fill', () => {
      const after = css.slice(noFillStart + noFillRule.length).replace(/\/\*[\s\S]*?\*\//g, '')
      // Later fills must name another variant in every selector: none of them can reach a ghost button.
      const reaching = [...after.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter((rule) => /background(-color)?:\s*hsl/.test(rule[2]!))
        .flatMap((rule) => rule[1]!.split(','))
        .filter((selector) => !/\.variant(?!Ghost)[A-Z]/.test(selector))
      expect(reaching).toEqual([])
    })

    it('gives feedback through the glyph colour: secondary at rest, primary on hover, press and open', () => {
      expect(css).toMatch(
        /\.button\.variantGhost\.iconOnly:not\(\[data-tone\]\):not\(\[data-state='disabled'\]\):not\(\[data-state='loading'\]\) \{\s*color: hsl\(var\(--sara-color-text-secondary\)\);/
      )
      const pressed = css.slice(css.lastIndexOf('.button.variantGhost.iconOnly:not([data-tone])'))
      for (const state of [':hover', ':active', "[aria-pressed='true']", "[aria-expanded='true']"]) {
        expect(pressed).toContain(state)
      }
      expect(pressed).toContain('color: hsl(var(--sara-color-text-primary));')
    })

    it('keeps the focus ring and marks the rendered ghost icon button for the rule', () => {
      expect(css).toMatch(/\.button:focus-visible \{\s*outline:/)
      render(
        <Button variant="ghost" appearance="toolbar" iconOnly icon="action.expand" aria-label="Collapse summary" aria-expanded />
      )
      const button = screen.getByRole('button', { name: 'Collapse summary' })
      expect(button).toHaveClass(styles.button, styles.variantGhost, styles.iconOnly)
      expect(button).toHaveAttribute('aria-expanded', 'true')
    })

    it('drops the resting fill of a pressed or open labelled toolbar button and keeps its hover fill', () => {
      const restingStart = css.indexOf(".button[data-appearance='toolbar'][aria-pressed='true'],")
      const resting = css.slice(restingStart, css.indexOf('}', restingStart))
      expect(resting).not.toContain('background')
      expect(css).toMatch(
        /\.button\[data-appearance='toolbar'\]:hover:not\(\[data-state='disabled'\]\) \{[^}]*background-color: hsl\(var\(--sara-color-bg-hover\)\);/
      )
    })
  })

  it('keeps a disabled or loading ghost button frameless (no dashed outline)', () => {
    expect(css).toMatch(
      /\.button\.variantGhost:is\(\[data-state='disabled'\], \[data-state='loading'\]\) \{[^}]*border-color: transparent;/
    )
  })

  it('leaves the default md button unchanged', () => {
    render(<Button>Continue</Button>)
    const button = screen.getByRole('button', { name: 'Continue' })
    expect(button).toHaveClass(styles.sizeMd)
    expect(button).not.toHaveAttribute('data-appearance')
  })
})
