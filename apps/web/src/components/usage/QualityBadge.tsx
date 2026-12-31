import { useTranslations } from 'next-intl'

import { Badge } from '@/design-system'
import type { AIUsageQualityLabel } from '@/lib/api/ai-usage-accounting'

const TONES = { complete: 'success', partial: 'warning', unknown: 'neutral' } as const

export function QualityBadge({
  quality,
  ariaLabel,
}: {
  quality: AIUsageQualityLabel
  ariaLabel?: string
}) {
  const t = useTranslations('settings.workspacePage.aiUsage.quality')
  return (
    <Badge
      size="xs"
      tone={TONES[quality]}
      icon={quality === 'unknown' ? 'navigation.help' : undefined}
      aria-label={ariaLabel}
    >
      {t(quality)}
    </Badge>
  )
}
