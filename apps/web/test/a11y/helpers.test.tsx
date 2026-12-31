import { render, screen } from '@testing-library/react'

import {
  ColorOnlyStatusFixture,
  EscapableDialogFixture,
  InertCustomControlFixture,
  KeyboardCustomControlFixture,
  KeyboardTrapFixture,
  SuppressedFocusFixture,
} from './fixtures/BrokenFixtures'
import {
  NotVerifiableInJsdom,
  expectAccessibleName,
  expectKeyboardOperable,
  expectMotionRespected,
  expectNotColorOnly,
  expectReflow,
  expectTargetSize,
  expectVisibleFocus,
} from './helpers'
import tokenStyles from './fixtures/token-contract.module.css'
import { assertNonTransparentColorValue } from './helpers/token-resolver'

const TOKEN_SOURCE_FILE = 'test/a11y/fixtures/token-contract.module.css'

describe('manual WCAG helpers', () => {
  it('accepts an explicit two-pixel focus perimeter and rejects suppressed focus', () => {
    const { rerender } = render(
      <button
        type="button"
        onFocus={(event) => {
          event.currentTarget.style.outline = '2px solid rgb(0 0 0)'
        }}
      >
        Save
      </button>
    )
    expect(expectVisibleFocus(screen.getByRole('button'))).toMatchObject({ jsdomProxyOnly: true })

    rerender(<SuppressedFocusFixture />)
    expect(() => expectVisibleFocus(screen.getByRole('button'))).toThrow(/explicit perimeter/i)
  })

  it('resolves frozen focus tokens and fails closed on invalid token contracts', () => {
    render(
      <button type="button" className={tokenStyles.focusTarget}>
        Save
      </button>
    )
    const button = screen.getByRole('button')

    expect(() =>
      expectVisibleFocus(button, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.focusTarget:focus-visible',
          appliedClass: tokenStyles.focusTarget,
        },
      })
    ).not.toThrow()

    button.className = tokenStyles.unlinkedFocusTarget
    expect(() =>
      expectVisibleFocus(button, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.unlinkedFocusTarget:focus-visible',
          appliedClass: tokenStyles.unlinkedFocusTarget,
        },
      })
    ).toThrow(/does not consume/i)

    button.className = tokenStyles.thinFocusTarget
    expect(() =>
      expectVisibleFocus(button, {
        widthToken: '--sara-border-width-default',
        colorToken: '--sara-color-border-focus',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.thinFocusTarget:focus-visible',
          appliedClass: tokenStyles.thinFocusTarget,
        },
      })
    ).toThrow(/at least 2px/i)

    button.className = tokenStyles.unknownColorFocusTarget
    expect(() =>
      expectVisibleFocus(button, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-unknown',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.unknownColorFocusTarget:focus-visible',
          appliedClass: tokenStyles.unknownColorFocusTarget,
        },
      })
    ).toThrow(/unknown SARA token/i)

    button.className = tokenStyles.invalidWidthFocusTarget
    expect(() =>
      expectVisibleFocus(button, {
        widthToken: '--sara-color-border-focus',
        colorToken: '--sara-control-height-lg',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.invalidWidthFocusTarget:focus-visible',
          appliedClass: tokenStyles.invalidWidthFocusTarget,
        },
      })
    ).toThrow(/positive px value/i)

    button.className = ''
    expect(() =>
      expectVisibleFocus(button, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.focusTarget:focus-visible',
          appliedClass: tokenStyles.focusTarget,
        },
      })
    ).toThrow(/does not consume the applied class/i)
  })

  it('accepts explicit SARA target floors and rejects undersized or unmeasurable targets', () => {
    const { rerender } = render(
      <button type="button" style={{ minWidth: 44, minHeight: 44 }}>
        Save
      </button>
    )
    expect(expectTargetSize(screen.getByRole('button'))).toMatchObject({ jsdomProxyOnly: true })

    rerender(
      <button type="button" style={{ width: 20, height: 20 }}>
        Save
      </button>
    )
    expect(() => expectTargetSize(screen.getByRole('button'))).toThrow(/at least 44×44px/i)

    rerender(<button type="button">Save</button>)
    expect(() => expectTargetSize(screen.getByRole('button'))).toThrow(NotVerifiableInJsdom)
  })

  it('resolves frozen target tokens and fails closed on small, unknown, or non-px tokens', () => {
    render(
      <button type="button" className={tokenStyles.target}>
        Save
      </button>
    )
    const button = screen.getByRole('button')

    expect(() =>
      expectTargetSize(button, {
        min: 44,
        token: '--sara-density-hit-target',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.target',
          appliedClass: tokenStyles.target,
        },
      })
    ).not.toThrow()

    button.className = tokenStyles.largeTarget
    expect(() =>
      expectTargetSize(button, {
        min: 44,
        token: '--sara-control-height-lg',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.largeTarget',
          appliedClass: tokenStyles.largeTarget,
        },
      })
    ).not.toThrow()

    button.className = tokenStyles.unlinkedTarget
    expect(() =>
      expectTargetSize(button, {
        min: 44,
        token: '--sara-density-hit-target',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.unlinkedTarget',
          appliedClass: tokenStyles.unlinkedTarget,
        },
      })
    ).toThrow(/both target-size axes/i)

    button.className = tokenStyles.smallTarget
    expect(() =>
      expectTargetSize(button, {
        min: 44,
        token: '--sara-control-height-md',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.smallTarget',
          appliedClass: tokenStyles.smallTarget,
        },
      })
    ).toThrow(/at least 44px/i)

    button.className = tokenStyles.unknownTarget
    expect(() =>
      expectTargetSize(button, {
        token: '--sara-control-height-unknown',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.unknownTarget',
          appliedClass: tokenStyles.unknownTarget,
        },
      })
    ).toThrow(/unknown SARA token/i)

    button.className = tokenStyles.nonPixelTarget
    expect(() =>
      expectTargetSize(button, {
        token: '--sara-color-border-focus',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.nonPixelTarget',
          appliedClass: tokenStyles.nonPixelTarget,
        },
      })
    ).toThrow(/positive px value/i)

    button.className = ''
    expect(() =>
      expectTargetSize(button, {
        token: '--sara-density-hit-target',
        source: {
          file: TOKEN_SOURCE_FILE,
          selector: '.target',
          appliedClass: tokenStyles.target,
        },
      })
    ).toThrow(/does not consume the applied class/i)
  })

  it('accepts native and handled custom activation while rejecting an inert custom control', () => {
    const { rerender } = render(<button type="button">Save</button>)
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).not.toThrow()

    rerender(<KeyboardCustomControlFixture />)
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).not.toThrow()

    rerender(<InertCustomControlFixture />)
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).toThrow(/Enter or Space/i)

    rerender(
      <button type="button" tabIndex={-1}>
        Unreachable
      </button>
    )
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).toThrow(/reachable by Tab/i)

    rerender(
      <button
        type="button"
        onKeyDown={(event) => {
          if (event.key === 'Tab') event.preventDefault()
        }}
      >
        Tab trap
      </button>
    )
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).toThrow(/cancelled Tab/i)
  })

  it('rejects hidden, inert, and disabled controls as keyboard-operable', () => {
    const { rerender } = render(<button hidden>Hidden</button>)
    expect(() => expectKeyboardOperable(screen.getByRole('button', { hidden: true }))).toThrow(
      /perceivable/i
    )

    rerender(
      <div aria-hidden="true">
        <button>ARIA hidden</button>
      </div>
    )
    expect(() => expectKeyboardOperable(screen.getByRole('button', { hidden: true }))).toThrow(
      /perceivable/i
    )

    rerender(
      <div data-testid="inert-parent">
        <button>Inert</button>
      </div>
    )
    screen.getByTestId('inert-parent').setAttribute('inert', '')
    expect(() => expectKeyboardOperable(screen.getByRole('button', { hidden: true }))).toThrow(
      /perceivable/i
    )

    rerender(<button disabled>Disabled</button>)
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).toThrow(/enabled/i)

    rerender(<button aria-disabled="true">ARIA disabled</button>)
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).toThrow(/enabled/i)
  })

  it('accepts an escapable dialog and catches the deliberate keyboard trap', () => {
    const { rerender } = render(<EscapableDialogFixture />)
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).not.toThrow()

    rerender(<KeyboardTrapFixture />)
    expect(() => expectKeyboardOperable(screen.getByRole('button'))).toThrow(
      /keyboard focus is trapped/i
    )
  })

  it('accepts supported accessible-name paths and rejects the missing-name fixture', () => {
    const { rerender } = render(
      <label>
        Email
        <input />
      </label>
    )
    expect(() => expectAccessibleName(screen.getByRole('textbox'))).not.toThrow()

    rerender(<button type="button" />)
    expect(() => expectAccessibleName(screen.getByRole('button'))).toThrow(/accessible name/i)

    rerender(
      <button type="button">
        <span aria-hidden="true">Hidden label</span>
      </button>
    )
    expect(() => expectAccessibleName(screen.getByRole('button'))).toThrow(/accessible name/i)
  })

  it('accepts semantic state text and catches the deliberate colour-only state', () => {
    const { rerender } = render(<span role="status">Complete</span>)
    expect(() => expectNotColorOnly(screen.getByRole('status'), 'complete')).not.toThrow()

    rerender(<textarea aria-label="Notes" data-state-shape="error:triangle" />)
    expect(() => expectNotColorOnly(screen.getByRole('textbox'), 'error')).not.toThrow()

    rerender(
      <div role="status" aria-label="Upload state">
        <span data-state-icon="warning:exclamation">!</span>
      </div>
    )
    expect(() => expectNotColorOnly(screen.getByRole('status'), 'warning')).not.toThrow()

    rerender(<textarea aria-label="Notes" data-state-shape="success:triangle" />)
    expect(() => expectNotColorOnly(screen.getByRole('textbox'), 'error')).toThrow(/colour alone/i)

    rerender(<textarea aria-label="Notes" data-state-shape="not-error:triangle" />)
    expect(() => expectNotColorOnly(screen.getByRole('textbox'), 'error')).toThrow(/colour alone/i)

    rerender(<ColorOnlyStatusFixture />)
    expect(() => expectNotColorOnly(screen.getByText('', { selector: 'span' }), 'failed')).toThrow(
      /colour alone/i
    )
  })

  it('accepts a wrapping proxy and rejects fixed-width overflow', () => {
    const { rerender } = render(<main>Wrapping content</main>)
    expect(expectReflow(screen.getByRole('main'))).toMatchObject({ jsdomProxyOnly: true })

    rerender(<main style={{ width: 480 }}>Fixed content</main>)
    expect(() => expectReflow(screen.getByRole('main'))).toThrow(/exceeds the 320px/i)

    rerender(<main className="w-96">Tailwind fixed content</main>)
    expect(() => expectReflow(screen.getByRole('main'))).toThrow(/384px exceeds/i)

    rerender(<main style={{ minWidth: '30rem' }}>Rem fixed content</main>)
    expect(() => expectReflow(screen.getByRole('main'))).toThrow(/480px exceeds/i)
  })

  it('rejects variant-only target-size utilities that jsdom cannot activate', () => {
    const { rerender } = render(<button className="sm:size-11">Responsive target</button>)
    expect(() => expectTargetSize(screen.getByRole('button'))).toThrow(NotVerifiableInJsdom)

    rerender(<button className="hover:size-11">Hovered target</button>)
    expect(() => expectTargetSize(screen.getByRole('button'))).toThrow(NotVerifiableInJsdom)
  })

  it('accepts zero-duration reduced motion and rejects active motion', () => {
    document.documentElement.setAttribute('data-reduced-motion', 'always')
    const { rerender } = render(
      <div
        data-testid="motion"
        style={{ animationName: 'none', animationDuration: '0ms', transitionDuration: '0ms' }}
      />
    )
    expect(() => expectMotionRespected(screen.getByTestId('motion'))).not.toThrow()

    rerender(
      <div
        data-testid="motion"
        style={{ animationName: 'pulse', animationDuration: '200ms', transitionDuration: '140ms' }}
      />
    )
    expect(() => expectMotionRespected(screen.getByTestId('motion'))).toThrow(/resolve to 0/i)

    rerender(<div data-testid="motion" className="motion-reduce:animate-none" />)
    expect(() => expectMotionRespected(screen.getByTestId('motion'))).toThrow(NotVerifiableInJsdom)
  })

  it('fails closed for transparent color syntaxes', () => {
    for (const value of [
      'transparent',
      '#fff0',
      '#ffffff00',
      'rgba(0, 0, 0, 0)',
      'rgba(0, 0, 0, 0%)',
      'rgb(0 0 0 / 0%)',
      'hsl(0 0% 0% / 0.00)',
    ]) {
      expect(() => assertNonTransparentColorValue(value)).toThrow(/non-transparent color/i)
    }
    expect(() => assertNonTransparentColorValue('#fff')).not.toThrow()
    expect(() => assertNonTransparentColorValue('hsl(0 0% 20% / 1)')).not.toThrow()
  })
})
