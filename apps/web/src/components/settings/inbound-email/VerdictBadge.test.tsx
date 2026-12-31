import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { InboundEmailVerdict } from '@/lib/api/settings-inbound-email'

import { VerdictBadge, verdictLabel, verdictSentence } from './VerdictBadge'
import { createInboundEmailTranslator, renderInboundEmail } from './test-utils'

describe('VerdictBadge', () => {
  it.each<[InboundEmailVerdict, string]>([
    ['accepted', 'Accepted'],
    ['blocked', 'Blocked'],
    ['held_back', 'Held back'],
    ['needs_review', 'Needs your review'],
    ['unrated', 'Not rated'],
  ])('carries the verdict %s as the word "%s", never as colour alone', (verdict, word) => {
    renderInboundEmail(<VerdictBadge verdict={verdict} />)
    expect(screen.getByText(word)).toBeInTheDocument()
  })

  it('adds the confidence as its own qualifier next to the verdict', () => {
    renderInboundEmail(<VerdictBadge verdict="accepted" confidence="low" />)

    expect(screen.getByText('Accepted')).toBeInTheDocument()
    expect(screen.getByText('Low confidence')).toBeInTheDocument()
  })

  it('renders no qualifier when the API reported no confidence', () => {
    renderInboundEmail(<VerdictBadge verdict="accepted" confidence={null} />)

    expect(screen.getByText('Accepted')).toBeInTheDocument()
    expect(screen.queryByText(/confidence/i)).not.toBeInTheDocument()
  })

  it('exposes one label and one sentence per verdict so lists and prose cannot drift', () => {
    const t = createInboundEmailTranslator()
    expect(verdictLabel('held_back', t)).toBe('Held back')
    expect(verdictSentence('held_back', t)).toBe('This message was held back for you to decide on.')
    expect(verdictSentence('unrated', t)).toBe('This message has not been rated.')
  })

  it('renders the semantic verdict and qualifier in German', () => {
    renderInboundEmail(<VerdictBadge verdict="held_back" confidence="high" />, { locale: 'de' })

    expect(screen.getByText('Zurückgehalten')).toBeInTheDocument()
    expect(screen.getByText('Hohe Sicherheit')).toBeInTheDocument()
  })
})
