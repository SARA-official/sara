import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import { Dossier } from './Dossier'
import buttonStyles from '../../../../design-system/primitives/Button/Button.module.css'
import type { DossierView } from './dossier-model'
import { renderWithChatMessages } from './__tests__/render'

const source = 'src/design-system/primitives/Button/Button.module.css'

const dossier: DossierView = {
  id: 'dossier-1',
  title: 'The industrial machinery business, 2019–2025',
  summary: 'Every claim carries its source; the open questions are named as such.',
  facts: [
    { id: 'margin', label: 'Marge 2024', value: '6%', source: { sourceId: 's-3', ordinal: 3 } },
  ],
  evidence: [
    {
      id: 'clause',
      claim: 'The 2023 renewal moved maintenance without changing the day rate.',
      quote: 'Die Instandhaltung geht mit dieser Verlängerung auf Sie über.',
      attribution: 'Wiener Anlagen Leasing, 14 March 2023',
      source: { sourceId: 's-6', ordinal: 6 },
    },
  ],
  coverage: { status: 'partial', sourceCount: 24, gapCount: 1 },
  gaps: [
    {
      id: 'commission',
      missing: 'Die Lissabonner Provision wurde mündlich vereinbart.',
      needed: 'Whether the commission stands at 3% or 4%.',
    },
  ],
  byline: 'Written by SARA · today 19:27',
}

/** The card is the largest tree this pane renders; a full axe pass over it outruns the 5s default under host load. */
const AXE_TIMEOUT_MS = 30_000

describe('Dossier accessibility', () => {
  it(
    'names its citations, sizes them and shows a 2px focus ring',
    async () => {
      renderWithChatMessages(
        <Dossier
          dossier={dossier}
          onExportMarkdown={() => undefined}
          onExportPdf={() => undefined}
          onOpenSource={() => undefined}
          onRetryGaps={() => undefined}
        />
      )

      const citation = screen.getByRole('button', { name: 'See source 6' })
      expectAccessibleName(citation)
      expectKeyboardOperable(citation)
      expectTargetSize(citation, {
        token: '--sara-density-hit-target',
        source: { file: source, selector: '.sizeMd', appliedClass: buttonStyles.sizeMd },
      })
      expectVisibleFocus(citation, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: source,
          selector: '.button:focus-visible',
          appliedClass: buttonStyles.button,
        },
      })

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'exposes the gap panel as a region that names what is missing',
    async () => {
      renderWithChatMessages(
        <Dossier
          dossier={dossier}
          onExportMarkdown={() => undefined}
          onExportPdf={() => undefined}
          onOpenSource={() => undefined}
          onRetryGaps={() => undefined}
        />
      )

      const panel = screen.getByRole('region', { name: 'One thing could not be sourced' })
      expect(panel).toHaveTextContent('Die Lissabonner Provision wurde mündlich vereinbart.')
      expectAccessibleName(screen.getByRole('button', { name: 'Try that step again' }))

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'groups the export affordances under one name',
    async () => {
      renderWithChatMessages(
        <Dossier
          dossier={dossier}
          onExportMarkdown={() => undefined}
          onExportPdf={() => undefined}
          onOpenSource={() => undefined}
          onRetryGaps={() => undefined}
        />
      )

      const exports = screen.getByRole('group', { name: 'Export' })
      expect(exports).toBeInTheDocument()
      expectAccessibleName(screen.getByRole('button', { name: 'Export as PDF' }))
      expectAccessibleName(screen.getByRole('button', { name: 'Export as Markdown' }))

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )
})
