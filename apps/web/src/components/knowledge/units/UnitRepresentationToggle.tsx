'use client'

import { useTranslations } from 'next-intl'

import { Button } from '@/design-system'

/**
 * The control that opens the representation section for one Unit.
 *
 * It is its own component because it is the only translated thing inside an otherwise untranslated
 * table, and because a toggle that does not say what it controls is not keyboard-reachable in any
 * useful sense: `aria-expanded` and `aria-controls` are the contract, not decoration.
 */
export function UnitRepresentationToggle({
  expanded,
  controls,
  onToggle,
}: {
  expanded: boolean
  controls: string
  onToggle: () => void
}) {
  const t = useTranslations('knowledge')
  return (
    <Button
      variant="neutral"
      size="sm"
      trailingIcon={expanded ? 'navigation.chevronUp' : 'action.expand'}
      aria-expanded={expanded}
      aria-controls={controls}
      data-testid="knowledge-representation-toggle"
      onClick={onToggle}
    >
      {expanded ? t('representations.toggleHide') : t('representations.toggleShow')}
    </Button>
  )
}
