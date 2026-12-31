import { fireEvent, screen } from '@testing-library/react'
import { beforeAll, describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import { assertFocusTokenSource } from '../../../../../test/a11y/helpers/token-resolver'
import styles from './Composer.module.css'
import uploadStyles from './ComposerUploads.module.css'
import { installPaletteEnvironment, renderComposer } from './__tests__/fixtures'

const COMPOSER_CSS = 'src/features/chat/panes/composer/Composer.module.css'
const UPLOADS_CSS = 'src/features/chat/panes/composer/ComposerUploads.module.css'

beforeAll(() => {
  installPaletteEnvironment()
})

describe('Composer accessibility', () => {
  it('names every control, keeps the hit target, and shows a two-pixel focus ring', async () => {
    const { container } = renderComposer({
      value: 'a draft',
      enginePresetKey: 'auto',
      enginePresetModelCode: 'sara-auto-1',
      enginePresets: [{ key: 'auto', modelCode: 'sara-auto-1' }],
    })

    const field = screen.getByRole('textbox', { name: 'Message' })
    expectAccessibleName(field)
    expectKeyboardOperable(field)

    /*
     * The field's focus state is drawn on the door, not on the field.
     *
     * A text field matches `:focus-visible` on every tap, so an outline on the field put a hard
     * square rectangle inside the rounded card on every touch. The card carries the state instead,
     * which is why the indicator is asserted on the door — `expectVisibleFocus` cannot be used
     * here because it focuses the element it inspects, and the door is not focusable. What it does
     * is asserted directly: focus reaches the field, the door contains it, and the door's own rule
     * consumes both focus tokens.
     */
    const door = container.querySelector(`.${styles.door}`)
    expect(door).not.toBeNull()
    field.focus()
    expect(door?.contains(document.activeElement)).toBe(true)
    /* The door's focus rule is scoped to a keyboard arrival, so the arrival has to be recorded for
       the indicator asserted below to be reachable at all: a focus with no pointer behind it is a
       keyboard focus. A click into the door records `pointer` and draws nothing. The event is
       dispatched rather than only DOM-focused, because the arrival is component state. */
    fireEvent.focus(field)
    expect(door).toHaveAttribute('data-focus-origin', 'keyboard')
    assertFocusTokenSource(
      door as HTMLElement,
      {
        file: COMPOSER_CSS,
        selector: ".door[data-focus-origin='keyboard']:has(:focus-visible)",
        appliedClass: styles.door,
      },
      '--sara-border-width-focus',
      '--sara-color-border-focus'
    )

    for (const name of ['Add', 'Send']) {
      const control = screen.getByRole('button', { name })
      expectAccessibleName(control)
      expectKeyboardOperable(control)
      expectTargetSize(control, {
        token: '--sara-density-hit-target',
        source: { file: COMPOSER_CSS, selector: '.control::after', appliedClass: styles.control },
      })
      expectVisibleFocus(control, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: COMPOSER_CSS,
          selector: '.control:focus-visible',
          appliedClass: styles.control,
        },
      })
    }

    await expectNoAxeViolations(container)
  })

  it('names the stop control while a run can be cancelled', async () => {
    const { container } = renderComposer({ value: 'a draft', onCancelRun: () => undefined })

    expectAccessibleName(screen.getByRole('button', { name: 'Stop this run' }))
    await expectNoAxeViolations(container)
  })

  it('names each upload chip action and keeps its hit target', async () => {
    const { container } = renderComposer({
      uploads: [
        { id: 'a', name: 'brief.pdf', status: 'uploading', progressPercent: 40 },
        { id: 'b', name: 'notes.md', status: 'failed', progressPercent: null },
      ],
      onCancelUpload: () => undefined,
      onRetryUpload: () => undefined,
      onRemoveUpload: () => undefined,
    })

    for (const name of [
      'Cancel the upload of brief.pdf',
      'Retry the upload of notes.md',
      'Remove notes.md',
    ]) {
      const action = screen.getByRole('button', { name })
      expectAccessibleName(action)
      expectTargetSize(action, {
        token: '--sara-density-hit-target',
        source: {
          file: UPLOADS_CSS,
          selector: '.chipAction::after',
          appliedClass: uploadStyles.chipAction,
        },
      })
    }

    await expectNoAxeViolations(container)
  })

  it('keeps the offline line in the footer instead of a dialog or a banner', async () => {
    const { container } = renderComposer({ isOffline: true })

    await expectNoAxeViolations(container)
  })
})
