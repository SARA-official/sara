import { render as testingLibraryRender, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it } from 'vitest'

import enKnowledge from '../../../../messages/en/knowledge.json'
import type { WikiItem } from '@sara/contracts'
import { ObjectWikiItemActions } from '../ObjectWikiItemActions'

/** The actions translate from the `knowledge` namespace; wrap them like the other wiki tests. */
function render(ui: ReactElement) {
  return testingLibraryRender(
    <NextIntlClientProvider locale="en" messages={{ knowledge: enKnowledge }}>
      {ui}
    </NextIntlClientProvider>
  )
}

function item(overrides: Partial<WikiItem> = {}): WikiItem {
  return {
    item_key: 'wi_000000000000000000000001',
    section: 'decisions',
    statement: 'Nora moved the Northstar renewal to the annual plan.',
    rendering: 'llm',
    unit_ids: ['10000000-0000-4000-8000-000000000001'],
    unit_heads: [
      {
        unit_id: '10000000-0000-4000-8000-000000000001',
        head_key_hash: 'a'.repeat(64),
        head_version: 3,
      },
    ],
    support_state: 'supported',
    confirmation_state: 'unreviewed',
    contested: false,
    observed_at: '2026-07-29T14:00:00.000Z',
    valid_from: '2026-07-29T14:00:00.000Z',
    valid_until: null,
    limitations: [],
    sources: [],
    last_revision_id: null,
    ...overrides,
  }
}

describe('ObjectWikiItemActions', () => {
  it('names the reason when a historical entry carries no actionable head', () => {
    // Since the historical sections shipped the renderer emits these items with
    // `unit_heads: []`. Before the fix the three controls were disabled with no sentence anywhere.
    render(
      <ObjectWikiItemActions item={item({ unit_heads: [] })} enabled onAction={() => undefined} />
    )

    expect(screen.getByTestId('object-wiki-actions-historical')).toHaveTextContent(
      'This entry is a past event; it has no current version to act on.'
    )
    expect(screen.getByTestId('object-wiki-action-confirm')).toBeDisabled()
    expect(screen.getByTestId('object-wiki-action-correct')).toBeDisabled()
    expect(screen.getByTestId('object-wiki-action-withdraw')).toBeDisabled()
  })

  it('says nothing of the kind for an item that still has a head', () => {
    render(<ObjectWikiItemActions item={item()} enabled onAction={() => undefined} />)

    expect(screen.queryByTestId('object-wiki-actions-historical')).not.toBeInTheDocument()
    expect(screen.getByTestId('object-wiki-action-confirm')).toBeEnabled()
  })
})
