import { readFileSync } from 'node:fs'
import path from 'node:path'
import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import { resolveSaraPixelToken } from '../../../../../test/a11y/helpers/token-resolver'
import { SourcesRail } from './SourcesRail'
import buttonStyles from '../../../../design-system/primitives/Button/Button.module.css'
import segmentStyles from '../../../../design-system/primitives/SegmentedControl/SegmentedControl.module.css'
import rowStyles from '../../../../design-system/patterns/ListRow/ListRow.module.css'
import { makeSource, renderWithChatMessages } from './__tests__/render'

const button = 'src/design-system/primitives/Button/Button.module.css'
const segmentSource = 'src/design-system/primitives/SegmentedControl/SegmentedControl.module.css'
const segmentCss = readFileSync(path.resolve(process.cwd(), segmentSource), 'utf8')
const rowSource = 'src/design-system/patterns/ListRow/ListRow.module.css'

const sources = [
  makeSource({ id: 'a', ordinal: 1, kind: 'email', title: 'Verlängerung Oktober 2025' }),
  makeSource({ id: 'b', ordinal: 14, kind: 'note', title: 'Telefonat Porto' }),
]

/** A full axe pass outruns the 5s default under host load; the assertion itself is unchanged. */
const AXE_TIMEOUT_MS = 30_000

describe('SourcesRail accessibility', () => {
  it(
    'names every control, keeps 44px rows and shows a 2px focus ring',
    async () => {
      renderWithChatMessages(
        <SourcesRail
          activeSourceId={null}
          emptyReason={null}
          isLoading={false}
          messageId="message-1"
          onClose={() => undefined}
          onOpenPeek={() => undefined}
          onSelectSource={() => undefined}
          sources={sources}
        />
      )

      const close = screen.getByRole('button', { name: 'Close sources' })
      expectAccessibleName(close)
      expectKeyboardOperable(close)
      expectTargetSize(close, {
        min: 24,
        token: '--sara-control-height-xs',
        source: { file: button, selector: '.sizeXs', appliedClass: buttonStyles.sizeXs },
      })
      expectVisibleFocus(close, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: { file: button, selector: '.button:focus-visible', appliedClass: buttonStyles.button },
      })

      const segment = screen.getByRole('group', { name: 'Filter sources by kind' })
      const emails = within(segment).getByRole('button', { name: /^Emails/ })
      expectAccessibleName(emails)
      // The chip is drawn 26px high; its pseudo element carries the 44px height, with a mouse and on touch.
      // A scrolling track (narrow="scroll") would clip that reach back to the chip, so it must stay off.
      expect(emails).toHaveClass(segmentStyles.option!)
      expect(segment).toHaveAttribute('data-size', 'compact')
      expect(segment).not.toHaveAttribute('data-narrow')
      const reach = segmentCss.match(/^\.option::after \{([^}]*)\}/m)?.[1]
      expect(reach).toContain('block-size: var(--sara-density-hit-target);')
      expect(resolveSaraPixelToken('--sara-density-hit-target')).toBeGreaterThanOrEqual(44)
      const chip = segmentCss.match(/^\.track\[data-size='compact'\] \.option \{([^}]*)\}/m)?.[1]
      expect(chip).toContain('min-block-size: var(--sara-measure-segment-compact-block);')
      expect(chip).toContain('min-inline-size: var(--sara-measure-segment-compact-inline);')
      expect(resolveSaraPixelToken('--sara-measure-segment-compact-block')).toBeGreaterThanOrEqual(24)
      expect(resolveSaraPixelToken('--sara-measure-segment-compact-inline')).toBeGreaterThanOrEqual(24)
      expectVisibleFocus(emails, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: segmentSource,
          selector: '.option:focus-visible',
          appliedClass: segmentStyles.option,
        },
      })

      const row = screen.getByRole('button', { name: /Source 14/ })
      expectAccessibleName(row)
      expectKeyboardOperable(row)
      expectTargetSize(row, {
        token: '--sara-density-hit-target',
        source: { file: rowSource, selector: '.root', appliedClass: rowStyles.root, fullRow: true },
      })
      expectVisibleFocus(row, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: { file: rowSource, selector: '.root:focus-visible', appliedClass: rowStyles.root },
      })

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'announces the loading sentence behind the skeleton rows',
    async () => {
      renderWithChatMessages(
        <SourcesRail
          activeSourceId={null}
          emptyReason={null}
          isLoading
          messageId="message-1"
          onClose={() => undefined}
          onOpenPeek={() => undefined}
          onSelectSource={() => undefined}
          sources={[]}
        />
      )

      const status = screen.getByRole('status')
      expect(status).toHaveAttribute('aria-busy', 'true')
      expect(status).toHaveTextContent('Loading the sources for this answer')

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'keeps the reveal affordance a named 44px target',
    async () => {
      renderWithChatMessages(
        <SourcesRail
          activeSourceId={null}
          emptyReason={null}
          isLoading={false}
          messageId="message-1"
          onClose={() => undefined}
          onOpenPeek={() => undefined}
          onSelectSource={() => undefined}
          sources={Array.from({ length: 24 }, (_unused, index) =>
            makeSource({ id: `s-${index}`, ordinal: index + 1 })
          )}
        />
      )

      const more = screen.getByRole('button', { name: 'Show 10 more sources' })
      expectAccessibleName(more)
      expectKeyboardOperable(more)
      expectTargetSize(more, {
        token: '--sara-density-hit-target',
        source: { file: button, selector: '.sizeMd', appliedClass: buttonStyles.sizeMd },
      })

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'states a partial coverage gap as a named region',
    async () => {
      renderWithChatMessages(
        <SourcesRail
          activeSourceId={null}
          emptyReason="partial_coverage"
          isLoading={false}
          messageId="message-1"
          onClose={() => undefined}
          onOpenPeek={() => undefined}
          onRetryCoverage={() => undefined}
          onSelectSource={() => undefined}
          sources={[
            makeSource({ id: 'gap', ordinal: 2, purpose: 'limitation', title: 'Porto invoices' }),
          ]}
        />
      )

      expect(
        screen.getByRole('region', { name: 'One thing could not be sourced' })
      ).toBeInTheDocument()

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )
})
